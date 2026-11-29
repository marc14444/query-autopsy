import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { type CliIo, runCli } from '@query-autopsy/cli';
import {
  analyzeQueryTraces,
  parseQueryTraceStream,
} from '@query-autopsy/core';
import { McpFirewallServer } from '@query-autopsy/mcp';
import { afterEach, describe, expect, it } from 'vitest';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('Symfony Doctrine Composer Bridge contract & trace interoperability', () => {
  it('ships valid Symfony Bundle metadata and zero-production-impact Doctrine middleware guards', async () => {
    const composerRaw = await fs.readFile(
      path.join(process.cwd(), 'packages', 'symfony', 'composer.json'),
      'utf-8',
    );
    const composer = JSON.parse(composerRaw) as {
      name: string;
      type: string;
      require: Record<string, string>;
      autoload: { 'psr-4': Record<string, string> };
    };

    expect(composer.name).toBe('marc14444/symfony-query-autopsy');
    expect(composer.type).toBe('symfony-bundle');
    expect(composer.require['php']).toBe('^8.1');
    expect(composer.require['doctrine/dbal']).toBe('^3.6|^4.0');
    expect(composer.require['symfony/http-kernel']).toBe('^6.3|^7.0');
    expect(composer.require['symfony/console']).toBe('^6.3|^7.0');
    expect(composer.autoload['psr-4']['QueryAutopsy\\Symfony\\']).toBe('src/');

    const bundlePhp = await fs.readFile(
      path.join(process.cwd(), 'packages', 'symfony', 'src', 'QueryAutopsyBundle.php'),
      'utf-8',
    );
    expect(bundlePhp).toContain('EnvironmentGuard::shouldEnable');
    expect(bundlePhp).toContain("->tag('doctrine.middleware')");
    expect(bundlePhp).toContain("->tag('kernel.event_subscriber')");
    expect(bundlePhp).toContain("->tag('console.command')");
    expect(bundlePhp).toContain("['dev', 'test', 'local', 'testing']");

    const guardPhp = await fs.readFile(
      path.join(process.cwd(), 'packages', 'symfony', 'src', 'EnvironmentGuard.php'),
      'utf-8',
    );
    expect(guardPhp).toContain("'prod'");
    expect(guardPhp).toContain("'production'");
  });

  it('ingests Symfony/Doctrine .query-autopsy/traces.jsonl into @query-autopsy/core, CLI, and MCP Firewall', async () => {
    const workspaceDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'query-autopsy-symfony-bridge-'),
    );
    tempDirs.push(workspaceDir);

    const traceDir = path.join(workspaceDir, '.query-autopsy');
    await fs.mkdir(traceDir, { recursive: true });
    const traceFile = path.join(traceDir, 'traces.jsonl');

    // Exact JSONL structure emitted by QueryAutopsy\Symfony\Trace\JsonlTraceWriter
    const symfonyLines = [
      ...Array.from({ length: 6 }, (_, idx) =>
        JSON.stringify({
          timestamp: `2026-11-29T18:10:0${idx}.250Z`,
          sql: "SELECT e0_.id FROM `etudiant` e0_ INNER JOIN `inscription` i1_ ON e0_.id = i1_.etudiant_id WHERE i1_.annee_id = ? AND e0_.nom = '[REDACTED]'",
          bindings: [],
          durationMs: 1.45,
          requestId: 'req-sf-89abcdef01234567',
          engine: 'mysql',
          file: 'src/Controller/InscriptionController.php',
          line: 88,
        }),
      ),
      JSON.stringify({
        timestamp: '2026-11-29T18:10:09.005Z',
        sql: "SELECT count(c0_.id) FROM `compta_preinscription` c0_ WHERE c0_.etat = '[REDACTED]'",
        bindings: [],
        durationMs: 285.4,
        requestId: 'req-sf-89abcdef01234567',
        engine: 'mysql',
        file: 'src/Repository/ComptaRepository.php',
        line: 112,
      }),
    ].join('\n');

    await fs.writeFile(traceFile, `${symfonyLines}\n`, 'utf-8');

    const parsed = parseQueryTraceStream(symfonyLines);
    expect(parsed.entries).toHaveLength(7);
    expect(parsed.skippedLines).toBe(0);

    const analysis = analyzeQueryTraces(parsed.entries, {
      nPlusOneWarningThreshold: 3,
      slowQueryMsThreshold: 200,
    });
    expect(analysis.diagnostics.some((d) => d.ruleId === 'N_PLUS_ONE_BURST')).toBe(
      true,
    );
    expect(analysis.diagnostics.some((d) => d.ruleId === 'SLOW_TRACE_QUERY')).toBe(
      true,
    );

    let cliStdout = '';
    const cliIo: CliIo = {
      readStdin: async () => '',
      stdout: (t) => {
        cliStdout += t;
      },
      stderr: () => undefined,
      env: {},
    };
    const exitCode = await runCli(
      ['trace', '--file', traceFile, '--fail-on', 'warning', '--format', 'json'],
      cliIo,
    );
    expect(exitCode).toBe(2);
    expect(cliStdout).toContain('N_PLUS_ONE_BURST');
    expect(cliStdout).toContain('InscriptionController.php');

    const firewall = new McpFirewallServer({ workspaceRoot: workspaceDir });
    const mcpResult = await firewall.callTool('autopsy_analyze_traces', {});
    expect(mcpResult.isError).toBeUndefined();
    const mcpPayload = mcpResult.structuredContent as {
      diagnostics: Array<{ ruleId: string; file?: string }>;
    };
    expect(
      mcpPayload.diagnostics.some(
        (d) =>
          d.ruleId === 'N_PLUS_ONE_BURST' &&
          d.file === 'src/Controller/InscriptionController.php',
      ),
    ).toBe(true);
  });
});
