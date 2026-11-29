import {
  EMPTY_BUFFERS,
  type InspectionReport,
  type LoggerPort,
} from '@query-autopsy/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const vscodeMock = vi.hoisted(() => {
  let receiveHandler: ((msg: unknown) => Promise<void>) | undefined;
  let disposeHandler: (() => void) | undefined;
  const postMessage = vi.fn().mockResolvedValue(true);

  const panel = {
    webview: {
      cspSource: 'vscode-webview://test',
      html: '',
      asWebviewUri: (u: { fsPath: string }) => ({
        toString: () => `vscode-webview://test${u.fsPath}`,
      }),
      postMessage,
      onDidReceiveMessage: (cb: (msg: unknown) => Promise<void>) => {
        receiveHandler = cb;
        return { dispose: vi.fn() };
      },
    },
    reveal: vi.fn(),
    dispose: vi.fn(),
    onDidDispose: (cb: () => void) => {
      disposeHandler = cb;
      return { dispose: vi.fn() };
    },
  };

  return {
    postMessage,
    panel,
    emitMessage: async (msg: unknown) => receiveHandler?.(msg),
    emitDispose: () => disposeHandler?.(),
    createWebviewPanel: vi.fn(() => panel),
  };
});

vi.mock('vscode', () => ({
  Uri: {
    joinPath: (base: { fsPath: string }, ...parts: string[]) => ({
      fsPath: [base.fsPath, ...parts].join('/'),
    }),
  },
  ViewColumn: { Beside: 2 },
  env: { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } },
  window: {
    createWebviewPanel: vscodeMock.createWebviewPanel,
    showInformationMessage: vi.fn(),
    showErrorMessage: vi.fn(),
  },
}));

import { WebviewReportPresenter } from '../../src/infrastructure/vscode/webview/webviewReportPresenter.js';

const silentLogger: LoggerPort = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

function makeReport(overrides?: Partial<InspectionReport>): InspectionReport {
  return {
    engine: 'mysql',
    sql: 'SELECT id FROM compta_preinscription WHERE etat = ?',
    statementKind: 'READ',
    mode: 'estimate',
    readOnlyLocked: false,
    plan: {
      engine: 'mysql',
      mode: 'estimate',
      root: {
        id: '0',
        nodeType: 'Table Scan (ALL)',
        relationName: 'compta_preinscription',
        startupCost: 0,
        totalCost: 11.33,
        planRows: 120,
        planWidth: 16,
        parallelAware: false,
        buffers: EMPTY_BUFFERS,
        children: [],
      },
      totalBuffers: EMPTY_BUFFERS,
      rawJson: {},
    },
    diagnostics: [],
    inspectedAtIso: '2026-11-29T21:30:00.000Z',
    ...overrides,
  };
}

describe('WebviewReportPresenter APPLY_INDEX & Safety Guards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('forwards APPLY_INDEX from webview when allowed and disables Apply Index on Read-Only profiles', async () => {
    const onApplyIndex = vi.fn().mockResolvedValue(undefined);
    let roLocked = false;

    const presenter = new WebviewReportPresenter(
      { fsPath: '/ext' } as never,
      silentLogger,
      vi.fn().mockResolvedValue(undefined),
      vi.fn(),
      onApplyIndex,
      () =>
        roLocked
          ? { allowed: false, reason: 'Active profile is Read-Only locked.' }
          : { allowed: true },
    );

    await presenter.present(makeReport());
    await vscodeMock.emitMessage({ type: 'READY' });

    expect(vscodeMock.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'RENDER_REPORT',
        payload: expect.objectContaining({
          canApplyIndex: true,
        }),
      }),
    );

    await vscodeMock.emitMessage({
      type: 'APPLY_INDEX',
      payload: {
        querySql: 'SELECT id FROM compta_preinscription WHERE etat = ?',
        indexSql: 'CREATE INDEX idx_compta_etat ON compta_preinscription (etat);',
        mode: 'estimate',
      },
    });
    expect(onApplyIndex).toHaveBeenCalledWith(
      'SELECT id FROM compta_preinscription WHERE etat = ?',
      'CREATE INDEX idx_compta_etat ON compta_preinscription (etat);',
      'estimate',
    );

    // Switching profile to Read-Only dynamically refreshes capability flag to false
    roLocked = true;
    await presenter.refreshRender();
    expect(vscodeMock.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: 'RENDER_REPORT',
        payload: expect.objectContaining({
          canApplyIndex: false,
          applyIndexDisabledReason: 'Active profile is Read-Only locked.',
        }),
      }),
    );

    // Unlocking a report that was originally generated under Read-Only lock re-enables Apply Index live
    await presenter.present(makeReport({ readOnlyLocked: true }));
    expect(vscodeMock.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: 'RENDER_REPORT',
        payload: expect.objectContaining({
          canApplyIndex: false,
        }),
      }),
    );

    roLocked = false;
    await presenter.refreshRender();
    expect(vscodeMock.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: 'RENDER_REPORT',
        payload: expect.objectContaining({
          canApplyIndex: true,
        }),
      }),
    );

    presenter.dispose();
  });
});
