import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { LoggerPort } from '@query-autopsy/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const vscodeMock = vi.hoisted(() => ({
  showQuickPick: vi.fn(),
  showInformationMessage: vi.fn(),
  openTextDocument: vi.fn().mockResolvedValue({}),
  showTextDocument: vi.fn().mockResolvedValue({}),
  clipboardWriteText: vi.fn().mockResolvedValue(undefined),
  createTerminal: vi.fn(),
  workspaceFolders: [] as Array<{ readonly uri: { readonly fsPath: string }; readonly name: string }>,
  isTrusted: true,
}));

vi.mock('vscode', () => ({
  ViewColumn: { One: 1 },
  env: {
    clipboard: {
      writeText: vscodeMock.clipboardWriteText,
    },
  },
  window: {
    showQuickPick: vscodeMock.showQuickPick,
    showInformationMessage: vscodeMock.showInformationMessage,
    showTextDocument: vscodeMock.showTextDocument,
    createTerminal: vscodeMock.createTerminal,
  },
  workspace: {
    get workspaceFolders() {
      return vscodeMock.workspaceFolders;
    },
    get isTrusted() {
      return vscodeMock.isTrusted;
    },
    openTextDocument: vscodeMock.openTextDocument,
  },
}));

import {
  detectTraceBridgeStacks,
  runSetupTraceBridgeCommand,
} from '../../src/presentation/vscode/commands/setupTraceBridgeCommand.js';

const tempDirs: string[] = [];

const silentLogger: LoggerPort = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

beforeEach(() => {
  vi.clearAllMocks();
  vscodeMock.isTrusted = true;
});

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('setupTraceBridgeCommand', () => {
  it('detects Symfony, Laravel, Node, and Python stacks from workspace manifests', () => {
    expect(
      detectTraceBridgeStacks({
        composerJson: JSON.stringify({
          require: { 'symfony/framework-bundle': '^6.3', 'doctrine/orm': '^2.15' },
        }),
      }),
    ).toEqual(['symfony']);

    expect(
      detectTraceBridgeStacks({
        composerJson: JSON.stringify({ require: { 'laravel/framework': '^11.0' } }),
        packageJson: JSON.stringify({ dependencies: { prisma: '^5.0.0' } }),
      }),
    ).toEqual(['laravel', 'node']);

    expect(
      detectTraceBridgeStacks({
        pythonManifest: 'django>=5.0\npsycopg[binary]>=3.1\n',
      }),
    ).toEqual(['python']);
  });

  it('auto-prioritizes detected Symfony stack, copies install command, and opens snippet safely', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qa-trace-setup-'));
    tempDirs.push(dir);

    await fs.writeFile(
      path.join(dir, 'composer.json'),
      JSON.stringify({
        require: {
          'symfony/http-kernel': '^6.3',
          'doctrine/doctrine-bundle': '^2.11',
        },
      }),
      'utf-8',
    );
    vscodeMock.workspaceFolders = [{ uri: { fsPath: dir }, name: 'ufr-seg' }];

    vscodeMock.showQuickPick.mockImplementationOnce(
      async (items: Array<{ label: string; template: { stack: string } }>) => {
        expect(items[0]?.template.stack).toBe('symfony');
        expect(items[0]?.label).toContain('$(sparkle)');
        return items[0];
      },
    );
    const sendText = vi.fn();
    vscodeMock.createTerminal.mockReturnValue({ show: vi.fn(), sendText });
    vscodeMock.showInformationMessage.mockResolvedValueOnce('Pre-fill in Terminal');

    const ok = await runSetupTraceBridgeCommand(silentLogger);
    expect(ok).toBe(true);
    expect(vscodeMock.clipboardWriteText).toHaveBeenCalledWith(
      'composer require --dev marc14444/symfony-query-autopsy',
    );
    expect(vscodeMock.openTextDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        language: 'php',
        content: expect.stringContaining('QueryAutopsyBundle::class'),
      }),
    );
    // Must pre-fill (`false`) without auto-executing in terminal
    expect(sendText).toHaveBeenCalledWith(
      'composer require --dev marc14444/symfony-query-autopsy',
      false,
    );
  });
});
