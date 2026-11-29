import {
  type ExplainMode,
  type FetchSlowQueriesUseCase,
  type LoggerPort,
  MissingConnectionError,
  type SlowQueryEntry,
  type SlowQuerySortBy,
} from '@query-autopsy/core';
import * as vscode from 'vscode';

export const REFRESH_SLOW_QUERIES_COMMAND = 'queryAutopsy.refreshSlowQueries';
export const TOGGLE_SLOW_QUERY_SORT_COMMAND = 'queryAutopsy.toggleSlowQuerySort';
export const FILTER_SLOW_QUERIES_COMMAND = 'queryAutopsy.filterSlowQueries';
export const CLEAR_SLOW_QUERY_FILTER_COMMAND =
  'queryAutopsy.clearSlowQueryFilter';
export const INSPECT_SLOW_QUERY_COMMAND = 'queryAutopsy.inspectSlowQuery';
export const ESTIMATE_SLOW_QUERY_COMMAND = 'queryAutopsy.estimateSlowQuery';

export type SlowQueryBadgeFilter =
  | 'all'
  | 'no-index'
  | 'filesort'
  | 'tmp-table';

export interface SlowQueryFilterState {
  readonly searchQuery?: string | undefined;
  readonly badgeFilter: SlowQueryBadgeFilter;
}

/**
 * Filters cached slow query statistics client-side by SQL substring and/or MySQL execution signal badge
 * without issuing additional database queries.
 */
export function filterSlowQueryEntries(
  entries: readonly SlowQueryEntry[],
  filter: SlowQueryFilterState,
): readonly SlowQueryEntry[] {
  const needle = filter.searchQuery?.trim().toLowerCase() ?? '';
  return entries.filter((entry) => {
    if (filter.badgeFilter === 'no-index' && (entry.noIndexUsedCount ?? 0) <= 0) {
      return false;
    }
    if (filter.badgeFilter === 'filesort' && (entry.sortRows ?? 0) <= 0) {
      return false;
    }
    if (filter.badgeFilter === 'tmp-table' && (entry.createdTmpTables ?? 0) <= 0) {
      return false;
    }
    if (needle && !entry.query.toLowerCase().includes(needle)) {
      return false;
    }
    return true;
  });
}

export type SlowQueryTreeNode =
  | {
      readonly kind: 'status';
      readonly label: string;
      readonly description?: string | undefined;
      readonly tooltip: string;
      readonly icon: string;
      readonly commandId?: string | undefined;
    }
  | {
      readonly kind: 'entry';
      readonly entry: SlowQueryEntry;
    };

function formatDurationMs(ms: number): string {
  if (ms >= 1000) {
    return `${(ms / 1000).toFixed(2)}s`;
  }
  return `${ms.toFixed(1)}ms`;
}

function summarizeSqlPreview(sql: string, maxLen = 58): string {
  const collapsed = sql.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLen) {
    return collapsed;
  }
  return `${collapsed.slice(0, maxLen - 1)}…`;
}

export class SlowQueriesTreeProvider
  implements vscode.TreeDataProvider<SlowQueryTreeNode>, vscode.Disposable
{
  private readonly changeEmitter = new vscode.EventEmitter<
    SlowQueryTreeNode | undefined
  >();
  readonly onDidChangeTreeData = this.changeEmitter.event;

  private sortBy: SlowQuerySortBy = 'mean_exec_time';
  private filter: SlowQueryFilterState = { badgeFilter: 'all' };
  private state:
    | { readonly kind: 'idle' }
    | { readonly kind: 'loading' }
    | { readonly kind: 'loaded'; readonly entries: readonly SlowQueryEntry[] }
    | { readonly kind: 'unsupported'; readonly message: string }
    | { readonly kind: 'error'; readonly message: string } = { kind: 'idle' };

  constructor(
    private readonly fetchSlowQueriesUseCase: FetchSlowQueriesUseCase,
    private readonly onInspectSlowQuery: (
      entry: SlowQueryEntry,
      mode: ExplainMode,
    ) => Promise<void>,
    private readonly onConfigureConnectionRequested: () => Promise<boolean>,
    private readonly logger: LoggerPort,
    private readonly ensureTrustedWorkspace: (
      actionLabel: string,
    ) => Promise<boolean> = async () => vscode.workspace.isTrusted,
    private readonly getLimit: () => number = () =>
      Math.max(
        5,
        Math.min(
          100,
          Math.trunc(
            vscode.workspace
              .getConfiguration('queryAutopsy')
              .get<number>('slowQueries.limit', 25),
          ),
        ),
      ),
  ) {}

  getSortLabel(): string {
    return this.sortBy === 'mean_exec_time' ? 'Mean Time' : 'Total Time';
  }

  hasActiveFilter(): boolean {
    return (
      this.filter.badgeFilter !== 'all' ||
      Boolean(this.filter.searchQuery?.trim())
    );
  }

  getFilterSummaryLabel(): string {
    const parts: string[] = [];
    if (this.filter.badgeFilter !== 'all') {
      parts.push(this.filter.badgeFilter);
    }
    if (this.filter.searchQuery?.trim()) {
      parts.push(`"${this.filter.searchQuery.trim()}"`);
    }
    return parts.join(' · ');
  }

  setFilter(next: SlowQueryFilterState): void {
    const trimmed = next.searchQuery?.trim();
    this.filter = {
      badgeFilter: next.badgeFilter,
      searchQuery: trimmed ? trimmed : undefined,
    };
    this.changeEmitter.fire(undefined);
  }

  clearFilter(): void {
    this.filter = { badgeFilter: 'all' };
    this.changeEmitter.fire(undefined);
  }

  async promptFilter(): Promise<void> {
    interface FilterPickItem extends vscode.QuickPickItem {
      readonly action:
        | 'search'
        | 'all'
        | 'no-index'
        | 'filesort'
        | 'tmp-table'
        | 'clear';
    }

    const hasMysqlSignals =
      this.state.kind === 'loaded' &&
      this.state.entries.some(
        (entry) =>
          entry.noIndexUsedCount !== undefined ||
          entry.sortRows !== undefined ||
          entry.createdTmpTables !== undefined,
      );

    const picked = await vscode.window.showQuickPick<FilterPickItem>(
      [
        {
          label: '$(search) Search by Table or SQL Keyword...',
          description: this.filter.searchQuery
            ? `Current: "${this.filter.searchQuery}"`
            : 'Filter cached slow queries locally',
          action: 'search',
        },
        ...(hasMysqlSignals
          ? [
              {
                label: '$(warning) Badge: no-index Only (MySQL)',
                description: 'Show queries with no_index_used > 0',
                action: 'no-index' as const,
              },
              {
                label: '$(sort-precedence) Badge: filesort Only (MySQL)',
                description: 'Show queries performing server sort_rows > 0',
                action: 'filesort' as const,
              },
              {
                label: '$(database) Badge: tmp-table Only (MySQL)',
                description: 'Show queries creating temporary tables',
                action: 'tmp-table' as const,
              },
            ]
          : []),
        {
          label: '$(list-flat) Show All Slow Queries',
          description: hasMysqlSignals
            ? 'Reset badge filter while keeping text search optional'
            : 'Clear badge filter',
          action: 'all',
        },
        ...(this.hasActiveFilter()
          ? [
              {
                label: '$(clear-all) Clear Active Filters',
                action: 'clear' as const,
              },
            ]
          : []),
      ],
      {
        title: 'QueryAutopsy: Filter Slow Queries',
        ignoreFocusOut: true,
      },
    );

    if (!picked) {
      return;
    }

    if (picked.action === 'clear') {
      this.clearFilter();
      return;
    }

    if (picked.action === 'search') {
      const searchInput = await vscode.window.showInputBox({
        title: 'Filter Slow Queries by Table / SQL Substring',
        placeHolder: 'e.g. orders, compta_preinscription, JOIN',
        value: this.filter.searchQuery ?? '',
        ignoreFocusOut: true,
      });
      if (searchInput === undefined) {
        return;
      }
      this.setFilter({
        badgeFilter: this.filter.badgeFilter,
        searchQuery: searchInput,
      });
      return;
    }

    this.setFilter({
      badgeFilter: picked.action,
      searchQuery: this.filter.searchQuery,
    });
  }

  private syncSlowQueriesLoadedContext(loadedWithEntries: boolean): void {
    try {
      const executeCommand = (
        vscode.commands as
          | { executeCommand?: (cmd: string, ...args: unknown[]) => unknown }
          | undefined
      )?.executeCommand;
      if (typeof executeCommand === 'function') {
        void Promise.resolve(
          executeCommand(
            'setContext',
            'queryAutopsy.slowQueriesLoaded',
            loadedWithEntries,
          ),
        ).catch(() => undefined);
      }
    } catch {
      // Minimal test mocks may omit `vscode.commands`; safe no-op outside VS Code host.
    }
  }

  resetToIdle(): void {
    this.filter = { badgeFilter: 'all' };
    this.state = { kind: 'idle' };
    this.syncSlowQueriesLoadedContext(false);
    this.changeEmitter.fire(undefined);
  }

  async toggleSortAndRefresh(): Promise<void> {
    this.sortBy =
      this.sortBy === 'mean_exec_time' ? 'total_exec_time' : 'mean_exec_time';
    void vscode.window.showInformationMessage(
      `QueryAutopsy Slow Queries: Sorted by ${this.getSortLabel()}.`,
    );
    await this.refresh();
  }

  async refresh(): Promise<void> {
    if (!(await this.ensureTrustedWorkspace('Slow Query Explorer'))) {
      this.state = {
        kind: 'unsupported',
        message:
          'Slow Query Explorer is disabled in Untrusted Workspaces. Trust this workspace to query server statistics.',
      };
      this.syncSlowQueriesLoadedContext(false);
      this.changeEmitter.fire(undefined);
      return;
    }

    this.state = { kind: 'loading' };
    this.syncSlowQueriesLoadedContext(false);
    this.changeEmitter.fire(undefined);

    try {
      const result = await this.fetchSlowQueriesUseCase.execute({
        limit: this.getLimit(),
        sortBy: this.sortBy,
      });

      if (!result.supported) {
        this.state = { kind: 'unsupported', message: result.reason };
        this.syncSlowQueriesLoadedContext(false);
      } else {
        this.state = { kind: 'loaded', entries: result.entries };
        this.syncSlowQueriesLoadedContext(result.entries.length > 0);
      }
    } catch (err) {
      this.syncSlowQueriesLoadedContext(false);
      if (err instanceof MissingConnectionError) {
        this.state = {
          kind: 'unsupported',
          message:
            'No database connection configured yet. Click here to configure a profile.',
        };
      } else {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.error('Failed to load slow queries', { message });
        this.state = { kind: 'error', message };
      }
    }

    this.changeEmitter.fire(undefined);
  }

  async handleInspect(entry: SlowQueryEntry, mode: ExplainMode): Promise<void> {
    if (!(await this.ensureTrustedWorkspace('Inspect Slow Query'))) {
      return;
    }
    await this.onInspectSlowQuery(entry, mode);
  }

  getTreeItem(element: SlowQueryTreeNode): vscode.TreeItem {
    if (element.kind === 'status') {
      const item = new vscode.TreeItem(
        element.label,
        vscode.TreeItemCollapsibleState.None,
      );
      if (element.description !== undefined) {
        item.description = element.description;
      }
      item.tooltip = element.tooltip;
      item.iconPath = new vscode.ThemeIcon(element.icon);
      item.contextValue = 'slowQueryStatus';
      if (element.commandId) {
        item.command = {
          command: element.commandId,
          title: element.label,
        };
      }
      return item;
    }

    const { entry } = element;
    const item = new vscode.TreeItem(
      summarizeSqlPreview(entry.query),
      vscode.TreeItemCollapsibleState.None,
    );

    const avgStr = formatDurationMs(entry.meanExecTimeMs);
    const totalStr = formatDurationMs(entry.totalExecTimeMs);
    const mysqlFlags: string[] = [];
    if ((entry.noIndexUsedCount ?? 0) > 0) {
      mysqlFlags.push('no-index');
    }
    if ((entry.sortRows ?? 0) > 0) {
      mysqlFlags.push('filesort');
    }
    if ((entry.createdTmpTables ?? 0) > 0) {
      mysqlFlags.push('tmp-table');
    }
    const flagSuffix = mysqlFlags.length > 0 ? ` · [${mysqlFlags.join(', ')}]` : '';
    item.description = `avg ${avgStr} · ${entry.calls.toLocaleString('en-US')} calls · total ${totalStr}${flagSuffix}`;

    const md = new vscode.MarkdownString();
    md.appendMarkdown(
      `**Mean:** \`${avgStr}\` | **Total:** \`${totalStr}\` | **Calls:** \`${entry.calls.toLocaleString('en-US')}\` | **Rows:** \`${entry.rows.toLocaleString('en-US')}\`\n\n`,
    );
    if (
      entry.noIndexUsedCount !== undefined ||
      entry.sortRows !== undefined ||
      entry.createdTmpTables !== undefined
    ) {
      md.appendMarkdown(
        `**MySQL Signals:** No-Index \`${(entry.noIndexUsedCount ?? 0).toLocaleString('en-US')}\` | Sort Rows \`${(entry.sortRows ?? 0).toLocaleString('en-US')}\` | Tmp Tables \`${(entry.createdTmpTables ?? 0).toLocaleString('en-US')}\`\n\n`,
      );
    }
    if (entry.sharedBlksHit + entry.sharedBlksRead > 0) {
      const hitRatio = (
        (entry.sharedBlksHit / (entry.sharedBlksHit + entry.sharedBlksRead)) *
        100
      ).toFixed(1);
      md.appendMarkdown(
        `**Cache Hit:** \`${hitRatio}%\` (hit ${entry.sharedBlksHit.toLocaleString('en-US')}, read ${entry.sharedBlksRead.toLocaleString('en-US')})\n\n`,
      );
    }
    md.appendCodeblock(entry.query, 'sql');
    md.appendMarkdown(
      '\nClick to estimate EXPLAIN plan safely (or use context menu for ANALYZE).',
    );
    item.tooltip = md;

    item.iconPath = new vscode.ThemeIcon(
      entry.meanExecTimeMs >= 100
        ? 'flame'
        : entry.meanExecTimeMs >= 20
          ? 'warning'
          : 'pulse',
    );
    item.contextValue = 'slowQueryEntry';
    item.command = {
      command: ESTIMATE_SLOW_QUERY_COMMAND,
      title: 'Estimate Slow Query Plan',
      arguments: [element],
    };

    return item;
  }

  getChildren(element?: SlowQueryTreeNode): SlowQueryTreeNode[] {
    if (element) {
      return [];
    }

    switch (this.state.kind) {
      case 'idle':
        // Empty root list activates VS Code's native `viewsWelcome` buttons until refreshed on demand.
        return [];
      case 'loading':
        return [
          {
            kind: 'status',
            label: 'Loading slow queries from database...',
            icon: 'loading~spin',
            tooltip: 'Querying database statistics',
          },
        ];
      case 'unsupported':
        return [
          {
            kind: 'status',
            label: 'Slow Query stats unavailable',
            description: 'Click for details or configure DB',
            tooltip: this.state.message,
            icon: 'info',
            commandId: this.state.message.includes('configured')
              ? 'queryAutopsy.configureConnection'
              : REFRESH_SLOW_QUERIES_COMMAND,
          },
        ];
      case 'error':
        return [
          {
            kind: 'status',
            label: 'Failed to load slow queries (click to retry)',
            description: this.state.message,
            tooltip: this.state.message,
            icon: 'error',
            commandId: REFRESH_SLOW_QUERIES_COMMAND,
          },
        ];
      case 'loaded': {
        if (this.state.entries.length === 0) {
          return [
            {
              kind: 'status',
              label: 'No slow queries recorded yet',
              description: 'Run queries then refresh',
              tooltip: 'No statements found in server slow query stats',
              icon: 'check',
              commandId: REFRESH_SLOW_QUERIES_COMMAND,
            },
          ];
        }

        const filtered = filterSlowQueryEntries(this.state.entries, this.filter);
        const nodes: SlowQueryTreeNode[] = [];
        if (this.hasActiveFilter()) {
          nodes.push({
            kind: 'status',
            label: `Filter: ${this.getFilterSummaryLabel()} (${filtered.length}/${this.state.entries.length})`,
            description: 'Click to clear',
            tooltip: 'Click to clear active slow query filter',
            icon: 'clear-all',
            commandId: CLEAR_SLOW_QUERY_FILTER_COMMAND,
          });
        }

        if (filtered.length === 0) {
          nodes.push({
            kind: 'status',
            label: 'No slow queries match active filter',
            description: 'Click to clear filter',
            tooltip: 'Reset search/badge filters to view all loaded queries',
            icon: 'filter',
            commandId: CLEAR_SLOW_QUERY_FILTER_COMMAND,
          });
          return nodes;
        }

        for (const entry of filtered) {
          nodes.push({ kind: 'entry', entry });
        }
        return nodes;
      }
    }
  }

  async promptConfigureIfMissing(): Promise<boolean> {
    return this.onConfigureConnectionRequested();
  }

  dispose(): void {
    this.changeEmitter.dispose();
  }
}
