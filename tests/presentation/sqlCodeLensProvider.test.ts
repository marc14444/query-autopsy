import { describe, expect, it, vi } from 'vitest';

const vscodeMock = vi.hoisted(() => ({
  codeLensEnabled: true,
  codeLensMode: 'inline' as 'inline' | 'compact',
  configListeners: [] as Array<(e: { affectsConfiguration(s: string): boolean }) => void>,
}));

vi.mock('vscode', () => {
  class MockEventEmitter {
    event = vi.fn();
    fire = vi.fn();
    dispose = vi.fn();
  }

  class MockPosition {
    constructor(
      public readonly line: number,
      public readonly character: number,
    ) {}
  }

  class MockRange {
    public readonly start: MockPosition;
    public readonly end: MockPosition;
    constructor(
      startLine: number,
      startColumn: number,
      endLine: number,
      endColumn: number,
    ) {
      this.start = new MockPosition(startLine, startColumn);
      this.end = new MockPosition(endLine, endColumn);
    }
  }

  class MockCodeLens {
    constructor(
      public readonly range: MockRange,
      public readonly command?: {
        title: string;
        command: string;
        tooltip?: string;
        arguments?: unknown[];
      },
    ) {}
  }

  return {
    EventEmitter: MockEventEmitter,
    Position: MockPosition,
    Range: MockRange,
    CodeLens: MockCodeLens,
    workspace: {
      getConfiguration: () => ({
        get: (key: string, fallback: unknown) => {
          if (key === 'codeLens.enabled') {
            return vscodeMock.codeLensEnabled;
          }
          if (key === 'codeLens.mode') {
            return vscodeMock.codeLensMode;
          }
          return fallback;
        },
      }),
      onDidChangeConfiguration: (
        listener: (e: { affectsConfiguration(s: string): boolean }) => void,
      ) => {
        vscodeMock.configListeners.push(listener);
        return { dispose: vi.fn() };
      },
    },
  };
});

import type * as vscode from 'vscode';
import {
  INSPECT_CODELENS_COMMAND,
  INSPECT_CODELENS_QUICKPICK_COMMAND,
  SqlCodeLensProvider,
} from '../../src/presentation/vscode/codelens/sqlCodeLensProvider.js';

function createFakeDocument(text: string): vscode.TextDocument {
  return {
    uri: { toString: () => 'file:///repo/queries.sql' },
    languageId: 'sql',
    fileName: '/repo/queries.sql',
    getText: () => text,
  } as unknown as vscode.TextDocument;
}

describe('SqlCodeLensProvider', () => {
  it('renders both Inspect (ANALYZE) and Estimate CodeLens buttons in default inline mode', () => {
    vscodeMock.codeLensEnabled = true;
    vscodeMock.codeLensMode = 'inline';

    const provider = new SqlCodeLensProvider();
    const doc = createFakeDocument('SELECT * FROM orders WHERE status = $1;\nSELECT * FROM users;');
    const lenses = provider.provideCodeLenses(doc);

    expect(lenses).toHaveLength(4);
    expect(lenses[0]?.command?.command).toBe(INSPECT_CODELENS_COMMAND);
    expect(lenses[0]?.command?.title).toContain('Inspect Plan (ANALYZE)');
    expect(lenses[1]?.command?.title).toContain('Estimate Plan');
    provider.dispose();
  });

  it('renders a single compact QuickPick CodeLens per query when codeLens.mode=compact', () => {
    vscodeMock.codeLensEnabled = true;
    vscodeMock.codeLensMode = 'compact';

    const provider = new SqlCodeLensProvider();
    const doc = createFakeDocument('SELECT * FROM orders WHERE status = $1;\nSELECT * FROM users;');
    const lenses = provider.provideCodeLenses(doc);

    expect(lenses).toHaveLength(2);
    expect(lenses[0]?.command?.command).toBe(INSPECT_CODELENS_QUICKPICK_COMMAND);
    expect(lenses[0]?.command?.title).toContain('QueryAutopsy: Inspect');
    provider.dispose();
  });
});
