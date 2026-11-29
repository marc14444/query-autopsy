import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { LoggerPort } from '@query-autopsy/core';
import * as vscode from 'vscode';

export const SETUP_TRACE_BRIDGE_COMMAND = 'queryAutopsy.setupTraceBridge';

export type TraceBridgeStack = 'symfony' | 'laravel' | 'node' | 'python';

export interface TraceBridgeTemplate {
  readonly stack: TraceBridgeStack;
  readonly label: string;
  readonly installCommand: string;
  readonly snippetLanguage: string;
  readonly snippet: string;
}

interface StackPickItem extends vscode.QuickPickItem {
  readonly template: TraceBridgeTemplate;
}

const TEMPLATES: Record<TraceBridgeStack, TraceBridgeTemplate> = {
  symfony: {
    stack: 'symfony',
    label: 'Symfony / Doctrine ORM',
    installCommand: 'composer require --dev marc14444/symfony-query-autopsy',
    snippetLanguage: 'php',
    snippet: `<?php
// 1) Install dev-only bundle:
//    composer require --dev marc14444/symfony-query-autopsy
//
// 2) Enable for dev/test only in config/bundles.php (if Flex didn't add it):
return [
    // ...
    QueryAutopsy\\Symfony\\QueryAutopsyBundle::class => ['dev' => true, 'test' => true],
];

// 3) Optional: customize in config/packages/dev/query_autopsy.yaml:
// query_autopsy:
//   redact_bindings: true
//   trace_path: '%kernel.project_dir%/.query-autopsy/traces.jsonl'
//
// 4) Browse endpoints locally, then open the QueryAutopsy Activity Bar view -> "Runtime Traces (N+1)"
//    or run: php bin/console query:autopsy trace --explain-top=5 --uri="$DATABASE_URL"
`,
  },
  laravel: {
    stack: 'laravel',
    label: 'Laravel / Eloquent',
    installCommand: 'composer require --dev marc14444/laravel-query-autopsy',
    snippetLanguage: 'php',
    snippet: `<?php
// 1) Install dev-only Composer bridge (auto-discovered via Laravel Package Discovery):
//    composer require --dev marc14444/laravel-query-autopsy
//
// 2) Optional: publish config to customize redaction or ignore patterns:
//    php artisan vendor:publish --tag=query-autopsy-config
//
// 3) Trigger routes locally; traces stream to .query-autopsy/traces.jsonl (local/testing only)
//    or run: php artisan query:autopsy trace --explain-top=5 --uri="$DATABASE_URL"
`,
  },
  node: {
    stack: 'node',
    label: 'Node.js / TypeScript (Prisma, Drizzle, TypeORM)',
    installCommand: 'npm install -D @query-autopsy/trace',
    snippetLanguage: 'typescript',
    snippet: `// 1) Install devDependency:
//    npm install -D @query-autopsy/trace

import {
  attachPrismaTracing,
  createExpressTraceMiddleware,
  JsonlTraceWriter,
} from '@query-autopsy/trace';

const traceWriter = new JsonlTraceWriter({
  // Automatically disabled when NODE_ENV === 'production'
  engine: 'postgresql', // or 'mysql' | 'sqlite'
});

// Express / HTTP request correlation (optional)
app.use(createExpressTraceMiddleware(traceWriter));

// Prisma client hook (also available: createDrizzleLogger, createTypeOrmLogger)
attachPrismaTracing(prisma, traceWriter);
`,
  },
  python: {
    stack: 'python',
    label: 'Python (Django, SQLAlchemy, FastAPI)',
    installCommand: 'pip install query-autopsy-trace',
    snippetLanguage: 'python',
    snippet: `# 1) Install lightweight stdlib-only package:
#    pip install query-autopsy-trace

# Django (settings.py — dev only):
MIDDLEWARE = [
    "query_autopsy_trace.QueryAutopsyDjangoMiddleware",
    # ...
]

# OR SQLAlchemy (sync Engine):
# from sqlalchemy import create_engine
# from query_autopsy_trace import attach_sqlalchemy_tracing
# engine = create_engine("postgresql+psycopg://...")
# attach_sqlalchemy_tracing(engine, engine_name="postgresql")
`,
  },
};

/**
 * Pure heuristic stack detector from root project manifest contents.
 */
export function detectTraceBridgeStacks(manifests: {
  readonly composerJson?: string | undefined;
  readonly packageJson?: string | undefined;
  readonly pythonManifest?: string | undefined;
}): readonly TraceBridgeStack[] {
  const detected: TraceBridgeStack[] = [];

  if (manifests.composerJson) {
    const lower = manifests.composerJson.toLowerCase();
    if (
      lower.includes('symfony/framework-bundle') ||
      lower.includes('symfony/http-kernel') ||
      lower.includes('doctrine/doctrine-bundle') ||
      lower.includes('doctrine/orm')
    ) {
      detected.push('symfony');
    }
    if (
      lower.includes('laravel/framework') ||
      lower.includes('illuminate/database')
    ) {
      detected.push('laravel');
    }
  }

  if (manifests.packageJson) {
    const lower = manifests.packageJson.toLowerCase();
    if (
      lower.includes('prisma') ||
      lower.includes('drizzle-orm') ||
      lower.includes('typeorm') ||
      lower.includes('pg') ||
      lower.includes('mysql2') ||
      lower.includes('express') ||
      lower.includes('fastify')
    ) {
      detected.push('node');
    }
  }

  if (manifests.pythonManifest) {
    const lower = manifests.pythonManifest.toLowerCase();
    if (
      lower.includes('django') ||
      lower.includes('sqlalchemy') ||
      lower.includes('fastapi') ||
      lower.includes('psycopg')
    ) {
      detected.push('python');
    }
  }

  return detected;
}

async function readOptionalUtf8(filePath: string): Promise<string | undefined> {
  try {
    return await fs.readFile(filePath, 'utf-8');
  } catch {
    return undefined;
  }
}

/**
 * Interactive guided setup for installing and wiring QueryAutopsy's dev-only N+1 trace bridges
 * without mutating application dependencies silently.
 */
export async function runSetupTraceBridgeCommand(
  logger: LoggerPort,
): Promise<boolean> {
  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const detectedStacks = workspaceRoot
    ? detectTraceBridgeStacks({
        composerJson: await readOptionalUtf8(
          path.join(workspaceRoot, 'composer.json'),
        ),
        packageJson: await readOptionalUtf8(
          path.join(workspaceRoot, 'package.json'),
        ),
        pythonManifest:
          (await readOptionalUtf8(
            path.join(workspaceRoot, 'pyproject.toml'),
          )) ??
          (await readOptionalUtf8(
            path.join(workspaceRoot, 'requirements.txt'),
          )),
      })
    : [];

  const detectedSet = new Set(detectedStacks);
  const orderedStacks: TraceBridgeStack[] = [
    ...detectedStacks,
    ...(['symfony', 'laravel', 'node', 'python'] as const).filter(
      (s) => !detectedSet.has(s),
    ),
  ];

  const picked = await vscode.window.showQuickPick<StackPickItem>(
    orderedStacks.map((stack) => {
      const tpl = TEMPLATES[stack];
      const isDetected = detectedSet.has(stack);
      return {
        label: `${isDetected ? '$(sparkle) ' : ''}${tpl.label}`,
        description: tpl.installCommand,
        detail: isDetected
          ? 'Detected in workspace manifest — emits sanitized .query-autopsy/traces.jsonl'
          : 'Dev-only trace bridge emitting .query-autopsy/traces.jsonl (blocked in production)',
        template: tpl,
      };
    }),
    {
      title: 'QueryAutopsy: Setup Runtime Trace Bridge (N+1)',
      placeHolder:
        'Select your framework to copy the install command and open the integration snippet',
      ignoreFocusOut: true,
    },
  );

  if (!picked) {
    return false;
  }

  const { template } = picked;
  await vscode.env.clipboard.writeText(template.installCommand);

  const doc = await vscode.workspace.openTextDocument({
    language: template.snippetLanguage,
    content: template.snippet,
  });
  await vscode.window.showTextDocument(doc, vscode.ViewColumn.One, false);

  logger.info('Opened runtime trace bridge setup guide', {
    stack: template.stack,
  });

  const action = await vscode.window.showInformationMessage(
    `Copied install command for ${template.label}: ${template.installCommand}`,
    ...(vscode.workspace.isTrusted ? ['Pre-fill in Terminal'] : []),
  );

  if (action === 'Pre-fill in Terminal') {
    const terminal = vscode.window.createTerminal(
      'QueryAutopsy Trace Bridge Setup',
    );
    terminal.show(true);
    // Send without executing automatically (`false`) so developer reviews before hitting Enter.
    terminal.sendText(template.installCommand, false);
  }

  return true;
}
