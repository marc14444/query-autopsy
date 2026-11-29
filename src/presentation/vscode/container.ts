import {
  ApplyIndexService,
  classifySqlStatement,
  detectDatabaseEngineFromUri,
  type ExplainMode,
  FetchSlowQueriesService,
  type InspectionReport,
  InspectQueryService,
  MissingParametersError,
  resolveProfileEngine,
  resolveTraceExplainParameters,
  SimulateIndexService,
  type SlowQueryEntry,
} from '@query-autopsy/core';
import {
  MultiEngineQueryExecutor,
  MultiEngineSlowQueryReader,
} from '@query-autopsy/executors';
import * as vscode from 'vscode';
import { CompositeReportPresenter } from '../../infrastructure/vscode/compositeReportPresenter.js';
import { OutputChannelLogger } from '../../infrastructure/vscode/logger.js';
import { OutputChannelReportPresenter } from '../../infrastructure/vscode/outputChannelPresenter.js';
import { VsCodeConnectionStore } from '../../infrastructure/vscode/vscodeConnectionStore.js';
import {
  discoverWorkspaceDatabaseConnections,
} from '../../infrastructure/vscode/workspaceEnvDiscovery.js';
import {
  discoverWorkspaceTraceFiles,
  readSafeWorkspaceTraceFile,
  type ResolvedTraceSourceTarget,
  resolveSafeWorkspaceSourceTarget,
} from '../../infrastructure/vscode/workspaceTraceDiscovery.js';
import {
  type ApplyIndexHandler,
  type RerunQueryHandler,
  WebviewReportPresenter,
} from '../../infrastructure/vscode/webview/webviewReportPresenter.js';
import {
  type CodeLensDisplayMode,
  type CodeLensInspectArgs,
  INSPECT_CODELENS_COMMAND,
  INSPECT_CODELENS_QUICKPICK_COMMAND,
  SqlCodeLensProvider,
  TOGGLE_CODELENS_MODE_COMMAND,
} from './codelens/sqlCodeLensProvider.js';
import {
  runAutoDetectConnectionCommand,
  runClearConnectionCommand,
  runConfigureConnectionCommand,
} from './commands/configureConnectionCommand.js';
import {
  CONFIGURE_MCP_COMMAND,
  runConfigureMcpCommand,
} from './commands/configureMcpCommand.js';
import {
  runSetupTraceBridgeCommand,
  SETUP_TRACE_BRIDGE_COMMAND,
} from './commands/setupTraceBridgeCommand.js';
import {
  executeInspectionWithUi,
  getCachedParametersForSql,
  type InspectionTarget,
  promptForParameters,
  runInspectCodeLensCommand,
  runInspectSelectionCommand,
} from './commands/inspectSelectionCommand.js';
import {
  APPLY_SUGGESTED_INDEX_COMMAND,
  type ApplySuggestedIndexArgs,
  COPY_SUGGESTED_INDEX_COMMAND,
  EditorDiagnosticsManager,
} from './diagnostics/editorDiagnosticsManager.js';
import { ConnectionStatusBar } from './statusbar/connectionStatusBar.js';
import {
  CLEAR_SLOW_QUERY_FILTER_COMMAND,
  ESTIMATE_SLOW_QUERY_COMMAND,
  FILTER_SLOW_QUERIES_COMMAND,
  INSPECT_SLOW_QUERY_COMMAND,
  REFRESH_SLOW_QUERIES_COMMAND,
  SlowQueriesTreeProvider,
  type SlowQueryTreeNode,
  TOGGLE_SLOW_QUERY_SORT_COMMAND,
} from './views/slowQueriesTreeProvider.js';
import {
  ANALYZE_TRACE_QUERY_COMMAND,
  ESTIMATE_TRACE_QUERY_COMMAND,
  OPEN_TRACE_FILE_COMMAND,
  OPEN_TRACE_SOURCE_COMMAND,
  REFRESH_TRACES_COMMAND,
  TraceExplorerTreeProvider,
  type TraceTreeNode,
} from './views/traceExplorerTreeProvider.js';

export interface ExtensionContainer {
  dispose(): Promise<void>;
}

const SUPPORTED_DOCUMENT_SELECTORS: vscode.DocumentSelector = [
  { language: 'sql' },
  { language: 'postgres' },
  { language: 'pgsql' },
  { language: 'mysql' },
  { language: 'sqlite' },
  { language: 'mssql' },
  { language: 'typescript' },
  { language: 'javascript' },
  { language: 'typescriptreact' },
  { language: 'javascriptreact' },
  { language: 'python' },
  { language: 'go' },
  { language: 'php' },
  { pattern: '**/*.sql' },
  { pattern: '**/*.ipynb' },
];

/**
 * Guards all database-touching actions behind VS Code Workspace Trust to prevent
 * untrusted cloned repositories from triggering SSRF, .env harvesting, or DB writes.
 */
async function ensureWorkspaceTrusted(
  actionLabel: string,
  logger: OutputChannelLogger,
): Promise<boolean> {
  if (vscode.workspace.isTrusted) {
    return true;
  }

  logger.warn('Blocked database action in untrusted workspace', {
    action: actionLabel,
  });

  const choice = await vscode.window.showWarningMessage(
    `QueryAutopsy: "${actionLabel}" is disabled in Untrusted Workspaces to protect against untrusted .env files and unintended database connections.`,
    'Manage Workspace Trust',
  );
  if (choice === 'Manage Workspace Trust') {
    await vscode.commands.executeCommand('workbench.trust.manage');
  }
  return false;
}

/**
 * Composition Root wiring hexagonal ports, domain/application services, and VS Code adapters.
 */
export function createExtensionContainer(
  context: vscode.ExtensionContext,
): ExtensionContainer {
  const reportChannel = vscode.window.createOutputChannel('QueryAutopsy');
  const logChannel = vscode.window.createOutputChannel('QueryAutopsy Logs');

  const logger = new OutputChannelLogger(logChannel);
  const connectionConfig = new VsCodeConnectionStore(
    context.secrets,
    context.globalState,
  );
  const queryExecutor = new MultiEngineQueryExecutor(logger, undefined, {
    workspaceRoot: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
  });
  const statusBar = new ConnectionStatusBar(connectionConfig);

  let activeProfileReadOnly = false;
  const syncProfileUiState = async (): Promise<void> => {
    const active = await connectionConfig.getActiveProfile();
    activeProfileReadOnly = active?.readOnlyLocked ?? false;
    await statusBar.refresh();
    await webviewPresenter.refreshRender();
  };

  void syncProfileUiState();

  const diagnosticsManager = new EditorDiagnosticsManager(
    () => activeProfileReadOnly || !vscode.workspace.isTrusted,
  );
  const codeLensProvider = new SqlCodeLensProvider();

  const configureHandler = async (): Promise<boolean> => {
    if (!(await ensureWorkspaceTrusted('Configure Database Connection', logger))) {
      return false;
    }
    return runConfigureConnectionCommand(
      connectionConfig,
      queryExecutor,
      discoverWorkspaceDatabaseConnections,
      logger,
    );
  };

  let lastInspectionTarget: InspectionTarget | undefined;
  let lastPresentedReportSql: string | undefined;
  let lastExecutedRawSql: string | undefined;

  const resolveOriginalSql = (candidateSql: string): string =>
    candidateSql === lastPresentedReportSql && lastExecutedRawSql !== undefined
      ? lastExecutedRawSql
      : candidateSql;

  const handleReportProduced = (
    report: InspectionReport,
    target?: InspectionTarget,
    executedRawSql?: string,
  ): void => {
    lastPresentedReportSql = report.sql;
    if (executedRawSql !== undefined) {
      lastExecutedRawSql = executedRawSql;
    }
    if (target) {
      lastInspectionTarget = target;
      diagnosticsManager.applyReport(target.uri, target.range, report);
    }
  };

  const rerunHandlerRef: { current?: RerunQueryHandler | undefined } = {};
  const applyIndexHandlerRef: { current?: ApplyIndexHandler | undefined } = {};

  const applyIndexUseCase = new ApplyIndexService({
    connectionConfig,
    queryExecutor,
    logger,
  });

  const simulateIndexUseCase = new SimulateIndexService({
    connectionConfig,
    queryExecutor,
    logger,
  });

  const confirmAndApplyIndex = async (args: {
    readonly indexSql: string;
    readonly querySql: string;
    readonly mode: ExplainMode;
    readonly target?: InspectionTarget | undefined;
  }): Promise<void> => {
    if (!(await ensureWorkspaceTrusted('Create Suggested Index', logger))) {
      return;
    }
    if (!args.indexSql.trim()) {
      return;
    }
    if (activeProfileReadOnly) {
      void vscode.window.showWarningMessage(
        'QueryAutopsy: Active profile is Read-Only locked. Disable Read-Only lock before creating indexes.',
      );
      return;
    }

    const confirm = await vscode.window.showWarningMessage(
      `Execute this index creation on your configured database?\n\n${args.indexSql}`,
      { modal: true },
      'Create Index & Re-analyze',
    );
    if (confirm !== 'Create Index & Re-analyze') {
      return;
    }

    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'QueryAutopsy: Creating suggested index...',
          cancellable: false,
        },
        async () => applyIndexUseCase.execute(args.indexSql),
      );

      void vscode.window.showInformationMessage(
        `QueryAutopsy: Created index (${args.indexSql})`,
      );

      await executeInspectionWithUi(
        inspectQueryUseCase,
        resolveOriginalSql(args.querySql),
        args.mode,
        configureHandler,
        logger,
        args.target ?? lastInspectionTarget,
        handleReportProduced,
        undefined,
        { reuseCachedParameters: true },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error('Failed to create suggested index', { message });
      void vscode.window.showErrorMessage(`QueryAutopsy: ${message}`);
    }
  };

  applyIndexHandlerRef.current = async (querySql, indexSql, mode) => {
    await confirmAndApplyIndex({
      querySql,
      indexSql,
      mode,
      target: lastInspectionTarget,
    });
  };

  const webviewPresenter = new WebviewReportPresenter(
    context.extensionUri,
    logger,
    async (sql, mode) => {
      await rerunHandlerRef.current?.(sql, mode);
    },
    async (querySql, indexSql, baselineCost) => {
      if (!(await ensureWorkspaceTrusted('Simulate Hypothetical Index', logger))) {
        throw new Error(
          'Simulate Hypothetical Index is disabled in Untrusted Workspaces.',
        );
      }
      const effectiveSql = resolveOriginalSql(querySql);
      const cachedParams = getCachedParametersForSql(effectiveSql)?.values;
      try {
        return await simulateIndexUseCase.execute({
          querySql: effectiveSql,
          indexSql,
          baselineCost,
          parameters: cachedParams,
        });
      } catch (err) {
        if (err instanceof MissingParametersError) {
          const params = await promptForParameters(err.parameterIndices, {
            fingerprintSql: effectiveSql,
          });
          if (params) {
            return simulateIndexUseCase.execute({
              querySql: effectiveSql,
              indexSql,
              baselineCost,
              parameters: params,
            });
          }
        }
        throw err;
      }
    },
    async (querySql, indexSql, mode) => {
      await applyIndexHandlerRef.current?.(querySql, indexSql, mode);
    },
    () => {
      if (!vscode.workspace.isTrusted) {
        return {
          allowed: false,
          reason: 'Disabled in Untrusted Workspaces.',
        };
      }
      if (activeProfileReadOnly) {
        return {
          allowed: false,
          reason: 'Active profile is Read-Only locked.',
        };
      }
      return { allowed: true };
    },
  );

  const outputPresenter = new OutputChannelReportPresenter(
    reportChannel,
    connectionConfig,
    { revealOnPresent: false },
  );

  const reportPresenter = new CompositeReportPresenter([
    webviewPresenter,
    outputPresenter,
  ]);

  const inspectQueryUseCase = new InspectQueryService({
    connectionConfig,
    queryExecutor,
    reportPresenter,
    logger,
  });

  const slowQueryReader = new MultiEngineSlowQueryReader(logger);
  const fetchSlowQueriesUseCase = new FetchSlowQueriesService({
    connectionConfig,
    slowQueryReader,
    logger,
  });

  const inspectSqlInTemporaryDocument = async (
    sql: string,
    mode: ExplainMode,
    preboundParameters?: readonly unknown[],
  ): Promise<void> => {
    const doc = await vscode.workspace.openTextDocument({
      language: 'sql',
      content: `${sql}\n`,
    });
    await vscode.window.showTextDocument(doc, vscode.ViewColumn.One, false);
    const fullRange = new vscode.Range(
      new vscode.Position(0, 0),
      doc.lineAt(Math.max(0, doc.lineCount - 1)).range.end,
    );
    await executeInspectionWithUi(
      inspectQueryUseCase,
      sql,
      mode,
      configureHandler,
      logger,
      { uri: doc.uri, range: fullRange },
      handleReportProduced,
      preboundParameters,
    );
  };

  const inspectSlowQueryFromTree = async (
    entry: SlowQueryEntry,
    mode: ExplainMode,
  ): Promise<void> => inspectSqlInTemporaryDocument(entry.query, mode);

  const slowQueriesTreeProvider = new SlowQueriesTreeProvider(
    fetchSlowQueriesUseCase,
    inspectSlowQueryFromTree,
    configureHandler,
    logger,
    (actionLabel) => ensureWorkspaceTrusted(actionLabel, logger),
  );

  const openTraceSourceTarget = async (
    target: ResolvedTraceSourceTarget,
  ): Promise<void> => {
    const doc = await vscode.workspace.openTextDocument(target.uri);
    const editor = await vscode.window.showTextDocument(
      doc,
      vscode.ViewColumn.One,
      false,
    );
    const lineIdx = Math.max(
      0,
      Math.min(doc.lineCount - 1, target.line - 1),
    );
    const lineRange = doc.lineAt(lineIdx).range;
    editor.selection = new vscode.Selection(lineRange.start, lineRange.start);
    editor.revealRange(lineRange, vscode.TextEditorRevealType.InCenter);
  };

  const traceExplorerTreeProvider = new TraceExplorerTreeProvider({
    discoverFiles: discoverWorkspaceTraceFiles,
    readTraceFile: (file) =>
      readSafeWorkspaceTraceFile(
        file.uri,
        vscode.workspace.getWorkspaceFolder(file.uri)?.uri,
      ),
    resolveSourceTarget: resolveSafeWorkspaceSourceTarget,
    onInspectCandidate: async (sql, bindings, mode) => {
      if (!(await ensureWorkspaceTrusted('Inspect Trace Query Plan', logger))) {
        return;
      }
      let effectiveBindings = bindings;
      if (mode === 'estimate' && (!effectiveBindings || effectiveBindings.length === 0)) {
        try {
          const [activeProfile, connStr] = await Promise.all([
            connectionConfig.getActiveProfile(),
            connectionConfig.getConnectionString(),
          ]);
          const engine = activeProfile
            ? resolveProfileEngine(activeProfile)
            : connStr
              ? detectDatabaseEngineFromUri(connStr)
              : 'postgresql';
          const classified = classifySqlStatement(sql, engine);
          if (classified.parameterIndices.length > 0) {
            const resolved = resolveTraceExplainParameters(
              sql,
              classified.parameterIndices,
              engine,
              bindings,
            );
            effectiveBindings = resolved.parameters;
          }
        } catch {
          // Fall back to regular prompt handling if classification or config lookup fails.
        }
      }
      await inspectSqlInTemporaryDocument(sql, mode, effectiveBindings);
    },
    onOpenSource: openTraceSourceTarget,
    getConfig: () => {
      const traceCfg = vscode.workspace.getConfiguration('queryAutopsy.traces');
      const privacyCfg = vscode.workspace.getConfiguration(
        'queryAutopsy.privacy',
      );
      return {
        nPlusOneThreshold: traceCfg.get<number>('nPlusOneThreshold', 3),
        slowQueryMsThreshold: traceCfg.get<number>('slowQueryMsThreshold', 200),
        redactLiterals: privacyCfg.get<boolean>('redactLiteralsInReports', false),
      };
    },
    logger,
  });

  const traceWatcher = vscode.workspace.createFileSystemWatcher(
    '**/.query-autopsy/*.{jsonl,ndjson}',
  );
  traceWatcher.onDidCreate(() => traceExplorerTreeProvider.scheduleRefresh());
  traceWatcher.onDidChange(() => traceExplorerTreeProvider.scheduleRefresh());
  traceWatcher.onDidDelete(() => traceExplorerTreeProvider.scheduleRefresh());

  rerunHandlerRef.current = async (sql, mode) => {
    if (!(await ensureWorkspaceTrusted('Re-run EXPLAIN Inspection', logger))) {
      return;
    }
    await executeInspectionWithUi(
      inspectQueryUseCase,
      resolveOriginalSql(sql),
      mode,
      configureHandler,
      logger,
      lastInspectionTarget,
      handleReportProduced,
      undefined,
      { reuseCachedParameters: true },
    );
  };

  context.subscriptions.push(
    reportChannel,
    logChannel,
    connectionConfig,
    statusBar,
    diagnosticsManager,
    codeLensProvider,
    slowQueriesTreeProvider,
    traceExplorerTreeProvider,
    traceWatcher,
    vscode.window.registerTreeDataProvider(
      'queryAutopsy.slowQueries',
      slowQueriesTreeProvider,
    ),
    vscode.window.registerTreeDataProvider(
      'queryAutopsy.traces',
      traceExplorerTreeProvider,
    ),
    connectionConfig.onDidChangeProfile(() => {
      void syncProfileUiState();
      slowQueriesTreeProvider.resetToIdle();
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('queryAutopsy.postgres')) {
        void syncProfileUiState();
      }
      if (
        event.affectsConfiguration('queryAutopsy.traces') ||
        event.affectsConfiguration('queryAutopsy.privacy')
      ) {
        traceExplorerTreeProvider.scheduleRefresh(150);
      }
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      void syncProfileUiState();
      slowQueriesTreeProvider.resetToIdle();
    }),
    vscode.languages.registerCodeLensProvider(
      SUPPORTED_DOCUMENT_SELECTORS,
      codeLensProvider,
    ),
    vscode.languages.registerCodeActionsProvider(
      SUPPORTED_DOCUMENT_SELECTORS,
      diagnosticsManager.createCodeActionProvider(),
      {
        providedCodeActionKinds: [vscode.CodeActionKind.QuickFix],
      },
    ),
    vscode.commands.registerCommand('queryAutopsy.inspectSelection', async () => {
      if (!(await ensureWorkspaceTrusted('Inspect Query (ANALYZE)', logger))) {
        return;
      }
      await runInspectSelectionCommand(
        inspectQueryUseCase,
        'analyze',
        configureHandler,
        logger,
        handleReportProduced,
      );
    }),
    vscode.commands.registerCommand(
      'queryAutopsy.inspectSelectionEstimate',
      async () => {
        if (!(await ensureWorkspaceTrusted('Estimate Query Plan', logger))) {
          return;
        }
        await runInspectSelectionCommand(
          inspectQueryUseCase,
          'estimate',
          configureHandler,
          logger,
          handleReportProduced,
        );
      },
    ),
    vscode.commands.registerCommand(
      INSPECT_CODELENS_COMMAND,
      async (args?: CodeLensInspectArgs) => {
        if (!(await ensureWorkspaceTrusted('Inspect CodeLens Query', logger))) {
          return;
        }
        await runInspectCodeLensCommand(
          inspectQueryUseCase,
          args,
          configureHandler,
          logger,
          handleReportProduced,
        );
      },
    ),
    vscode.commands.registerCommand(
      INSPECT_CODELENS_QUICKPICK_COMMAND,
      async (args?: CodeLensInspectArgs) => {
        if (!args || !args.sql.trim()) {
          return;
        }

        interface LensActionItem extends vscode.QuickPickItem {
          readonly action: 'estimate' | 'analyze' | 'copy';
        }

        const pick = await vscode.window.showQuickPick<LensActionItem>(
          [
            {
              label: '$(eye) Estimate Plan (No Execution)',
              description: 'EXPLAIN only — safe default',
              action: 'estimate',
            },
            {
              label: '$(play) Inspect Plan (ANALYZE + ROLLBACK)',
              description: 'Measures actual rows, timings, and buffers safely',
              action: 'analyze',
            },
            {
              label: '$(clippy) Copy Extracted SQL',
              description: 'Copy statement to clipboard',
              action: 'copy',
            },
          ],
          {
            title: 'QueryAutopsy: Choose CodeLens Action',
            ignoreFocusOut: true,
          },
        );

        if (!pick) {
          return;
        }

        if (pick.action === 'copy') {
          await vscode.env.clipboard.writeText(args.sql);
          void vscode.window.showInformationMessage(
            'QueryAutopsy: Copied extracted SQL to clipboard.',
          );
          return;
        }

        if (!(await ensureWorkspaceTrusted('Inspect CodeLens Query', logger))) {
          return;
        }

        await runInspectCodeLensCommand(
          inspectQueryUseCase,
          { ...args, mode: pick.action },
          configureHandler,
          logger,
          handleReportProduced,
        );
      },
    ),
    vscode.commands.registerCommand(TOGGLE_CODELENS_MODE_COMMAND, async () => {
      const cfg = vscode.workspace.getConfiguration('queryAutopsy');
      const current = cfg.get<CodeLensDisplayMode>('codeLens.mode', 'inline');
      const next: CodeLensDisplayMode =
        current === 'inline' ? 'compact' : 'inline';
      await cfg.update(
        'codeLens.mode',
        next,
        vscode.ConfigurationTarget.Global,
      );
      void vscode.window.showInformationMessage(
        `QueryAutopsy: CodeLens display set to "${next}".`,
      );
    }),
    vscode.commands.registerCommand(
      COPY_SUGGESTED_INDEX_COMMAND,
      async (sql?: string) => {
        if (typeof sql === 'string' && sql.trim().length > 0) {
          await vscode.env.clipboard.writeText(sql);
          void vscode.window.showInformationMessage(
            'QueryAutopsy: Copied suggested index SQL to clipboard.',
          );
        }
      },
    ),
    vscode.commands.registerCommand(
      APPLY_SUGGESTED_INDEX_COMMAND,
      async (args?: ApplySuggestedIndexArgs) => {
        if (!args || !args.indexSql.trim()) {
          return;
        }
        await confirmAndApplyIndex({
          indexSql: args.indexSql,
          querySql: args.querySql,
          mode: args.mode,
          target: {
            uri: vscode.Uri.parse(args.uri),
            range: new vscode.Range(
              args.startLine,
              args.startColumn,
              args.endLine,
              args.endColumn,
            ),
          },
        });
      },
    ),
    vscode.commands.registerCommand(
      'queryAutopsy.configureConnection',
      configureHandler,
    ),
    vscode.commands.registerCommand('queryAutopsy.discoverConnections', async () => {
      if (!(await ensureWorkspaceTrusted('Auto-Detect Local Databases', logger))) {
        return;
      }
      await runAutoDetectConnectionCommand(
        connectionConfig,
        queryExecutor,
        discoverWorkspaceDatabaseConnections,
        logger,
      );
    }),
    vscode.commands.registerCommand('queryAutopsy.clearConnection', () =>
      runClearConnectionCommand(connectionConfig, logger),
    ),
    vscode.commands.registerCommand(REFRESH_SLOW_QUERIES_COMMAND, () =>
      slowQueriesTreeProvider.refresh(),
    ),
    vscode.commands.registerCommand(TOGGLE_SLOW_QUERY_SORT_COMMAND, () =>
      slowQueriesTreeProvider.toggleSortAndRefresh(),
    ),
    vscode.commands.registerCommand(FILTER_SLOW_QUERIES_COMMAND, () =>
      slowQueriesTreeProvider.promptFilter(),
    ),
    vscode.commands.registerCommand(CLEAR_SLOW_QUERY_FILTER_COMMAND, () =>
      slowQueriesTreeProvider.clearFilter(),
    ),
    vscode.commands.registerCommand(
      INSPECT_SLOW_QUERY_COMMAND,
      async (node?: SlowQueryTreeNode) => {
        if (node?.kind === 'entry') {
          await slowQueriesTreeProvider.handleInspect(node.entry, 'analyze');
        }
      },
    ),
    vscode.commands.registerCommand(
      ESTIMATE_SLOW_QUERY_COMMAND,
      async (node?: SlowQueryTreeNode) => {
        if (node?.kind === 'entry') {
          await slowQueriesTreeProvider.handleInspect(node.entry, 'estimate');
        }
      },
    ),
    vscode.commands.registerCommand(REFRESH_TRACES_COMMAND, () =>
      traceExplorerTreeProvider.refresh(),
    ),
    vscode.commands.registerCommand(OPEN_TRACE_FILE_COMMAND, async () => {
      const picked = await vscode.window.showOpenDialog({
        canSelectMany: false,
        title: 'Select QueryAutopsy Trace File (.jsonl / .ndjson)',
        filters: {
          'JSONL Traces': ['jsonl', 'ndjson'],
        },
      });
      const uri = picked?.[0];
      if (!uri) {
        return;
      }
      const folder =
        vscode.workspace.getWorkspaceFolder(uri) ??
        vscode.workspace.workspaceFolders?.[0];
      traceExplorerTreeProvider.setCustomTraceFile({
        uri,
        relativePath: vscode.workspace.asRelativePath(uri, false),
        folderUri: folder?.uri ?? uri,
        folderName: folder?.name ?? 'Trace',
      });
      await traceExplorerTreeProvider.refresh();
    }),
    vscode.commands.registerCommand(
      OPEN_TRACE_SOURCE_COMMAND,
      async (node?: TraceTreeNode) => {
        await traceExplorerTreeProvider.handleOpenSource(node);
      },
    ),
    vscode.commands.registerCommand(
      ESTIMATE_TRACE_QUERY_COMMAND,
      async (node?: TraceTreeNode) => {
        await traceExplorerTreeProvider.handleInspect(node, 'estimate');
      },
    ),
    vscode.commands.registerCommand(
      ANALYZE_TRACE_QUERY_COMMAND,
      async (node?: TraceTreeNode) => {
        await traceExplorerTreeProvider.handleInspect(node, 'analyze');
      },
    ),
    vscode.commands.registerCommand(CONFIGURE_MCP_COMMAND, async () => {
      if (
        !(await ensureWorkspaceTrusted('Configure Safe AI MCP Server', logger))
      ) {
        return;
      }
      await runConfigureMcpCommand(connectionConfig, logger);
    }),
    vscode.commands.registerCommand(SETUP_TRACE_BRIDGE_COMMAND, async () => {
      await runSetupTraceBridgeCommand(logger);
    }),
  );

  void traceExplorerTreeProvider.refresh();

  logger.info('QueryAutopsy extension activated');

  return {
    dispose: async () => {
      webviewPresenter.dispose();
      await queryExecutor.dispose();
    },
  };
}
