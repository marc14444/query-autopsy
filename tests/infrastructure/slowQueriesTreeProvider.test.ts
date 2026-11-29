import { describe, expect, it, vi } from 'vitest';

const vscodeMock = vi.hoisted(() => ({
  executeCommand: vi.fn().mockResolvedValue(undefined),
  showQuickPick: vi.fn(),
  showInputBox: vi.fn(),
}));

vi.mock('vscode', () => {
  class MockEventEmitter {
    event = vi.fn();
    fire = vi.fn();
    dispose = vi.fn();
  }

  class MockTreeItem {
    description?: string;
    tooltip?: unknown;
    iconPath?: unknown;
    contextValue?: string;
    command?: unknown;

    constructor(
      public readonly label: string,
      public readonly collapsibleState: number,
    ) {}
  }

  class MockMarkdownString {
    value = '';
    appendMarkdown(text: string): void {
      this.value += text;
    }
    appendCodeblock(code: string): void {
      this.value += `\n${code}\n`;
    }
  }

  class MockThemeIcon {
    constructor(public readonly id: string) {}
  }

  return {
    EventEmitter: MockEventEmitter,
    TreeItem: MockTreeItem,
    TreeItemCollapsibleState: { None: 0 },
    MarkdownString: MockMarkdownString,
    ThemeIcon: MockThemeIcon,
    commands: { executeCommand: vscodeMock.executeCommand },
    workspace: { isTrusted: true },
    window: {
      showInformationMessage: vi.fn(),
      showQuickPick: vscodeMock.showQuickPick,
      showInputBox: vscodeMock.showInputBox,
    },
  };
});

import type {
  FetchSlowQueriesUseCase,
  LoggerPort,
  SlowQueryEntry,
} from '@query-autopsy/core';
import {
  CLEAR_SLOW_QUERY_FILTER_COMMAND,
  ESTIMATE_SLOW_QUERY_COMMAND,
  filterSlowQueryEntries,
  SlowQueriesTreeProvider,
} from '../../src/presentation/vscode/views/slowQueriesTreeProvider.js';

const silentLogger: LoggerPort = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

const sampleEntries: SlowQueryEntry[] = [
  {
    queryId: 'q-compta',
    query: 'SELECT * FROM compta_preinscription WHERE etat = ?',
    calls: 120,
    totalExecTimeMs: 420,
    meanExecTimeMs: 3.5,
    rows: 120,
    sharedBlksHit: 0,
    sharedBlksRead: 0,
    noIndexUsedCount: 120,
    sortRows: 0,
    createdTmpTables: 0,
  },
  {
    queryId: 'q-orders',
    query: 'SELECT * FROM orders ORDER BY created_at DESC',
    calls: 15,
    totalExecTimeMs: 1800,
    meanExecTimeMs: 120,
    rows: 1500,
    sharedBlksHit: 100,
    sharedBlksRead: 25,
    noIndexUsedCount: 0,
    sortRows: 1500,
    createdTmpTables: 2,
  },
];

describe('SlowQueriesTreeProvider', () => {
  it('filters slow queries cleanly by SQL keyword and MySQL performance signals', () => {
    expect(
      filterSlowQueryEntries(sampleEntries, { badgeFilter: 'no-index' }),
    ).toHaveLength(1);
    expect(
      filterSlowQueryEntries(sampleEntries, { badgeFilter: 'filesort' })[0]?.query,
    ).toContain('orders');
    expect(
      filterSlowQueryEntries(sampleEntries, {
        badgeFilter: 'all',
        searchQuery: 'compta',
      }),
    ).toHaveLength(1);
  });

  it('defaults single click to Estimate (Safety-first), supports local filters, and uses configurable limit', async () => {
    const execute = vi.fn().mockResolvedValue({
      supported: true,
      entries: sampleEntries,
    });
    const useCase: FetchSlowQueriesUseCase = { execute };

    const provider = new SlowQueriesTreeProvider(
      useCase,
      vi.fn().mockResolvedValue(undefined),
      vi.fn().mockResolvedValue(true),
      silentLogger,
      async () => true,
      () => 25,
    );

    // Idle returns [] so VS Code displays native viewsWelcome onboarding
    expect(provider.getChildren()).toEqual([]);

    await provider.refresh();
    expect(execute).toHaveBeenCalledWith({
      limit: 25,
      sortBy: 'mean_exec_time',
    });

    const loadedRoots = provider.getChildren();
    expect(loadedRoots).toHaveLength(2);
    const firstItem = provider.getTreeItem(loadedRoots[0]!);
    expect((firstItem.command as { command: string }).command).toBe(
      ESTIMATE_SLOW_QUERY_COMMAND,
    );

    provider.setFilter({ badgeFilter: 'no-index', searchQuery: 'compta' });
    const filteredRoots = provider.getChildren();
    expect(filteredRoots).toHaveLength(2); // filter status chip + 1 matching row
    expect(filteredRoots[0]?.kind).toBe('status');
    expect((filteredRoots[0] as { commandId?: string }).commandId).toBe(
      CLEAR_SLOW_QUERY_FILTER_COMMAND,
    );
    expect(filteredRoots[1]?.kind).toBe('entry');

    provider.clearFilter();
    expect(provider.getChildren()).toHaveLength(2);
    expect(vscodeMock.executeCommand).toHaveBeenCalledWith(
      'setContext',
      'queryAutopsy.slowQueriesLoaded',
      true,
    );

    // Changing database profile calls resetToIdle(), which clears any active filter cleanly
    provider.setFilter({ badgeFilter: 'filesort', searchQuery: 'orders' });
    expect(provider.hasActiveFilter()).toBe(true);
    provider.resetToIdle();
    expect(provider.hasActiveFilter()).toBe(false);
    expect(provider.getChildren()).toEqual([]);
    expect(vscodeMock.executeCommand).toHaveBeenLastCalledWith(
      'setContext',
      'queryAutopsy.slowQueriesLoaded',
      false,
    );

    // Hides MySQL-only filter badges when loaded entries lack MySQL signals (e.g., PostgreSQL)
    const pgProvider = new SlowQueriesTreeProvider(
      {
        execute: vi.fn().mockResolvedValue({
          supported: true,
          entries: [
            {
              queryId: 'pg-1',
              query: 'SELECT * FROM users WHERE id = $1',
              calls: 10,
              totalExecTimeMs: 40,
              meanExecTimeMs: 4,
              rows: 10,
              sharedBlksHit: 80,
              sharedBlksRead: 2,
            },
          ],
        }),
      },
      vi.fn().mockResolvedValue(undefined),
      vi.fn().mockResolvedValue(true),
      silentLogger,
      async () => true,
      () => 25,
    );
    await pgProvider.refresh();
    vscodeMock.showQuickPick.mockResolvedValueOnce(undefined);
    await pgProvider.promptFilter();
    const pgPickItems = vscodeMock.showQuickPick.mock.calls[0]?.[0] as Array<{
      action: string;
    }>;
    expect(pgPickItems.some((item) => item.action === 'no-index')).toBe(false);

    pgProvider.dispose();
    provider.dispose();
  });
});
