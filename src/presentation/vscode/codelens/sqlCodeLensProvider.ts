import {
  type ExplainMode,
  extractSqlBlocks,
} from '@query-autopsy/core';
import * as vscode from 'vscode';

export const INSPECT_CODELENS_COMMAND = 'queryAutopsy.inspectCodeLens';
export const INSPECT_CODELENS_QUICKPICK_COMMAND =
  'queryAutopsy.inspectCodeLensQuickPick';
export const TOGGLE_CODELENS_MODE_COMMAND = 'queryAutopsy.toggleCodeLensMode';

export type CodeLensDisplayMode = 'inline' | 'compact';

export interface CodeLensInspectArgs {
  readonly sql: string;
  readonly mode: ExplainMode;
  readonly uri: string;
  readonly startLine: number;
  readonly startColumn: number;
  readonly endLine: number;
  readonly endColumn: number;
}

export class SqlCodeLensProvider
  implements vscode.CodeLensProvider, vscode.Disposable
{
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  private readonly configSub: vscode.Disposable;

  readonly onDidChangeCodeLenses = this.changeEmitter.event;

  constructor() {
    this.configSub = vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('queryAutopsy.codeLens')) {
        this.changeEmitter.fire();
      }
    });
  }

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const config = vscode.workspace.getConfiguration('queryAutopsy');
    const enabled = config.get<boolean>('codeLens.enabled', true);
    if (!enabled) {
      return [];
    }

    const displayMode = config.get<CodeLensDisplayMode>(
      'codeLens.mode',
      'inline',
    );

    const blocks = extractSqlBlocks(
      document.getText(),
      document.languageId,
      document.fileName,
    );

    const lenses: vscode.CodeLens[] = [];
    const uriStr = document.uri.toString();

    for (const block of blocks) {
      const anchorRange = new vscode.Range(
        block.startLine,
        block.startColumn,
        block.startLine,
        block.startColumn,
      );

      const baseArgs = {
        sql: block.sql,
        uri: uriStr,
        startLine: block.startLine,
        startColumn: block.startColumn,
        endLine: block.endLine,
        endColumn: block.endColumn,
      };

      if (displayMode === 'compact') {
        lenses.push(
          new vscode.CodeLens(anchorRange, {
            title: '$(pulse) QueryAutopsy: Inspect',
            tooltip: 'Choose Estimate Plan, Inspect Plan (ANALYZE), or Copy SQL',
            command: INSPECT_CODELENS_QUICKPICK_COMMAND,
            arguments: [
              { ...baseArgs, mode: 'estimate' } satisfies CodeLensInspectArgs,
            ],
          }),
        );
        continue;
      }

      lenses.push(
        new vscode.CodeLens(anchorRange, {
          title: '$(play) Inspect Plan (ANALYZE)',
          tooltip: 'Run EXPLAIN (ANALYZE, BUFFERS) inside a safe ROLLBACK transaction',
          command: INSPECT_CODELENS_COMMAND,
          arguments: [
            { ...baseArgs, mode: 'analyze' } satisfies CodeLensInspectArgs,
          ],
        }),
        new vscode.CodeLens(anchorRange, {
          title: '$(eye) Estimate Plan',
          tooltip: 'Compute estimated EXPLAIN plan without executing the query',
          command: INSPECT_CODELENS_COMMAND,
          arguments: [
            { ...baseArgs, mode: 'estimate' } satisfies CodeLensInspectArgs,
          ],
        }),
      );
    }

    return lenses;
  }

  dispose(): void {
    this.configSub.dispose();
    this.changeEmitter.dispose();
  }
}
