import {
  EMPTY_BUFFERS,
  type InspectionReport,
  type InspectQueryUseCase,
  type LoggerPort,
  MissingParametersError,
} from '@query-autopsy/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const vscodeMock = vi.hoisted(() => ({
  showInputBox: vi.fn(),
  showInformationMessage: vi.fn(),
  showWarningMessage: vi.fn(),
  showErrorMessage: vi.fn(),
  withProgress: vi.fn(async (_opts: unknown, task: () => Promise<unknown>) => task()),
}));

vi.mock('vscode', () => ({
  ProgressLocation: { Notification: 15 },
  window: {
    showInputBox: vscodeMock.showInputBox,
    showInformationMessage: vscodeMock.showInformationMessage,
    showWarningMessage: vscodeMock.showWarningMessage,
    showErrorMessage: vscodeMock.showErrorMessage,
    withProgress: vscodeMock.withProgress,
  },
}));

import {
  clearSessionParameterCache,
  executeInspectionWithUi,
  getCachedParametersForSql,
} from '../../src/presentation/vscode/commands/inspectSelectionCommand.js';

const silentLogger: LoggerPort = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

function createFakeReport(sql: string): InspectionReport {
  return {
    engine: 'postgresql',
    sql,
    statementKind: 'READ',
    mode: 'analyze',
    plan: {
      engine: 'postgresql',
      mode: 'analyze',
      executionTimeMs: 2.5,
      root: {
        id: '0',
        nodeType: 'Seq Scan',
        relationName: 'orders',
        startupCost: 0,
        totalCost: 25,
        planRows: 50,
        planWidth: 16,
        parallelAware: false,
        buffers: {
          ...EMPTY_BUFFERS,
          sharedHitBlocks: 4,
          cacheHitRatio: 1,
        },
        children: [],
      },
      totalBuffers: {
        ...EMPTY_BUFFERS,
        sharedHitBlocks: 4,
        cacheHitRatio: 1,
      },
      rawJson: {},
    },
    diagnostics: [],
    inspectedAtIso: '2026-11-29T21:30:00.000Z',
  };
}

describe('inspectSelectionCommand parameter memory', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearSessionParameterCache();
  });

  it('caches confirmed parameter inputs in memory by SQL fingerprint and pre-fills subsequent prompts', async () => {
    const querySql = 'SELECT * FROM orders WHERE user_id = $1 AND status = $2;';
    const useCase: InspectQueryUseCase = {
      execute: vi.fn(async ({ rawSql, parameters }) => {
        if (!parameters || parameters.length < 2) {
          throw new MissingParametersError([1, 2]);
        }
        return createFakeReport(rawSql);
      }),
    };

    vscodeMock.showInputBox.mockResolvedValueOnce('42, pending');

    await executeInspectionWithUi(
      useCase,
      querySql,
      'analyze',
      vi.fn().mockResolvedValue(true),
      silentLogger,
    );

    expect(getCachedParametersForSql(querySql)).toEqual({
      rawInput: '42, pending',
      values: [42, 'pending'],
    });

    // Next manual run on same normalized SQL pre-fills the InputBox value
    vscodeMock.showInputBox.mockResolvedValueOnce('42, paid');
    await executeInspectionWithUi(
      useCase,
      '  SELECT * FROM orders   WHERE user_id = $1 AND status = $2 ',
      'analyze',
      vi.fn().mockResolvedValue(true),
      silentLogger,
    );

    expect(vscodeMock.showInputBox).toHaveBeenLastCalledWith(
      expect.objectContaining({
        value: '42, pending',
      }),
    );

    // Re-running with reuseCachedParameters avoids prompting again
    await executeInspectionWithUi(
      useCase,
      querySql,
      'estimate',
      vi.fn().mockResolvedValue(true),
      silentLogger,
      undefined,
      undefined,
      undefined,
      { reuseCachedParameters: true },
    );

    expect(vscodeMock.showInputBox).toHaveBeenCalledTimes(2);
    expect(useCase.execute).toHaveBeenLastCalledWith(
      expect.objectContaining({
        mode: 'estimate',
        parameters: [42, 'paid'],
      }),
    );
  });
});
