import {
  MissingConnectionError,
  MissingParametersError,
  UnsafeQueryError,
} from '../../domain/errors/domainErrors.js';
import { getEngineAdapter } from '../../domain/engines/engineRegistry.js';
import {
  assertSafeProfileConnection,
  resolveProfileEngine,
} from '../../domain/models/connectionProfile.js';
import {
  detectDatabaseEngineFromUri,
  formatEngineLabel,
} from '../../domain/models/databaseEngine.js';
import type { InspectionReport } from '../../domain/models/diagnostic.js';
import type { InspectQueryInput } from '../../domain/models/queryRequest.js';
import type { InspectQueryUseCase } from '../../domain/ports/inbound/inspectQueryUseCase.js';
import type { ConnectionConfigPort } from '../../domain/ports/outbound/connectionConfigPort.js';
import type { LoggerPort } from '../../domain/ports/outbound/loggerPort.js';
import type { QueryExecutorPort } from '../../domain/ports/outbound/queryExecutorPort.js';
import type { ReportPresenterPort } from '../../domain/ports/outbound/reportPresenterPort.js';
import {
  redactExecutionPlanLiterals,
  redactSqlLiterals,
} from '../../domain/services/sqlSecurity.js';

const APPLICATION_CODE_KEYWORDS = new Set([
  'IMPORT',
  'EXPORT',
  'CONST',
  'LET',
  'VAR',
  'FUNCTION',
  'ASYNC',
  'AWAIT',
  'CLASS',
  'INTERFACE',
  'TYPE',
  'PUBLIC',
  'PRIVATE',
  'PROTECTED',
  'RETURN',
  'DEF',
  'PACKAGE',
  'FUNC',
  'USE',
  'NAMESPACE',
]);

export interface InspectQueryDependencies {
  readonly connectionConfig: ConnectionConfigPort;
  readonly queryExecutor: QueryExecutorPort;
  readonly reportPresenter: ReportPresenterPort;
  readonly logger: LoggerPort;
}

export class InspectQueryService implements InspectQueryUseCase {
  constructor(private readonly deps: InspectQueryDependencies) {}

  async execute(input: InspectQueryInput): Promise<InspectionReport> {
    const settings = this.deps.connectionConfig.getRuntimeSettings();
    const [activeProfile, connectionString] = await Promise.all([
      this.deps.connectionConfig.getActiveProfile(),
      this.deps.connectionConfig.getConnectionString(),
    ]);

    const engine = activeProfile
      ? resolveProfileEngine(activeProfile)
      : connectionString
        ? detectDatabaseEngineFromUri(connectionString)
        : 'postgresql';
    const adapter = getEngineAdapter(engine);

    const classified = adapter.classifySql(input.rawSql);
    const isReadOnlyLocked = activeProfile?.readOnlyLocked ?? false;
    const effectiveAllowWriteAnalyze =
      settings.allowWriteAnalyze && !isReadOnlyLocked;

    if (classified.kind === 'DDL') {
      const ddlLabel = classified.leadingKeyword ?? 'DDL';
      throw new UnsafeQueryError(
        `"${ddlLabel}" is a schema DDL statement (CREATE, ALTER, DROP, TRUNCATE, etc.) and cannot be inspected via EXPLAIN. Databases only generate EXPLAIN plans for data queries (SELECT, WITH, INSERT, UPDATE, DELETE).`,
      );
    }

    if (classified.kind === 'UNKNOWN') {
      const lead = classified.leadingKeyword;
      if (lead && APPLICATION_CODE_KEYWORDS.has(lead)) {
        throw new UnsafeQueryError(
          `Selected application code (starts with "${lead}") instead of a SQL query. Select only the SQL string (SELECT / WITH / INSERT / UPDATE / DELETE) or click the QueryAutopsy CodeLens above the query.`,
        );
      }
      throw new UnsafeQueryError(
        lead
          ? `Unsupported statement starting with "${lead}". QueryAutopsy inspects SQL data queries (SELECT, WITH, VALUES, INSERT, UPDATE, DELETE).`
          : 'Unsupported SQL statement. QueryAutopsy supports SELECT, WITH, VALUES, and DML (INSERT/UPDATE/DELETE).',
      );
    }

    if (
      classified.kind === 'WRITE' &&
      input.mode === 'analyze' &&
      !effectiveAllowWriteAnalyze
    ) {
      if (isReadOnlyLocked && activeProfile) {
        throw new UnsafeQueryError(
          `Active profile "${activeProfile.name}" is Read-Only locked. EXPLAIN ANALYZE on write queries is blocked; use "Estimate Plan" instead.`,
        );
      }
      throw new UnsafeQueryError(
        'EXPLAIN ANALYZE on write queries (INSERT/UPDATE/DELETE/MERGE) is disabled by default. Use "Inspect Query Plan Only" or enable "queryAutopsy.postgres.allowWriteAnalyze" (executes inside a ROLLBACK-only transaction).',
      );
    }

    const parameters = input.parameters ?? [];
    if (classified.parameterIndices.length > 0) {
      const highestIndex =
        classified.parameterIndices[classified.parameterIndices.length - 1]!;
      if (parameters.length < highestIndex) {
        throw new MissingParametersError(classified.parameterIndices);
      }
    }

    if (!connectionString) {
      throw new MissingConnectionError();
    }

    assertSafeProfileConnection(activeProfile, connectionString);

    const startedAt = Date.now();
    this.deps.logger.info(
      `Executing ${formatEngineLabel(engine)} EXPLAIN inspection`,
      {
        engine,
        mode: input.mode,
        statementKind: classified.kind,
        parameterCount: classified.parameterIndices.length,
        timeoutMs: settings.statementTimeoutMs,
      },
    );

    const rawPlan = await this.deps.queryExecutor.executeExplain(
      connectionString,
      {
        engine,
        sql: classified.normalizedSql,
        kind: classified.kind,
        mode: input.mode,
        parameters,
        statementTimeoutMs: settings.statementTimeoutMs,
        allowWriteAnalyze: effectiveAllowWriteAnalyze,
      },
    );

    const parsedPlan = adapter.parsePlan(rawPlan, input.mode);
    const shouldRedact = settings.redactLiteralsInReports === true;
    const plan = shouldRedact
      ? redactExecutionPlanLiterals(parsedPlan, engine)
      : parsedPlan;
    const reportSql = shouldRedact
      ? redactSqlLiterals(classified.normalizedSql, engine, {
          stripComments: false,
        })
      : classified.normalizedSql;
    const diagnostics = adapter.analyzePlan(plan, {
      seqScanRowThreshold: settings.seqScanRowThreshold,
      sql: reportSql,
      workloadProfile: settings.workloadProfile,
      warnUnindexedSmallTables: settings.warnUnindexedSmallTables,
    });

    const report: InspectionReport = {
      engine,
      sql: reportSql,
      statementKind: classified.kind,
      mode: input.mode,
      plan,
      diagnostics,
      inspectedAtIso: new Date().toISOString(),
      profileName: activeProfile?.name,
      readOnlyLocked: activeProfile?.readOnlyLocked,
    };

    await this.deps.reportPresenter.present(report);

    this.deps.logger.info('Inspection completed', {
      engine,
      durationMs: Date.now() - startedAt,
      diagnosticsCount: diagnostics.length,
      executionTimeMs: plan.executionTimeMs,
    });

    return report;
  }
}
