/**
 * What a block checks (expect=, expect-not=, expect-exit=), on its status line: `✓ Expects
 * "Running"`. Shown always, also next to a ↑ line: that says what a reader sees, this what the
 * tool checks, and side by side one can tell when they disagree.
 */

import * as vscode from 'vscode';
import { isCodeMeta } from '@md-runbook/core';
import { checkLines } from '@md-runbook/core/cellOptions';
import { SECTION } from './config';
import { META_KEY } from './outputs';
import { NOTEBOOK_TYPE } from './serializer';

/** The status line's text: VS Code would read `$(name)` in a pattern as an icon. */
export function checkItemText(lines: readonly string[]): string {
  return `$(pass) ${lines.join(' · ').replace(/\$\(/g, '\\$(')}`;
}

export function registerCheckLine(context: vscode.ExtensionContext): void {
  const changed = new vscode.EventEmitter<void>();
  const provider: vscode.NotebookCellStatusBarItemProvider = {
    onDidChangeCellStatusBarItems: changed.event,
    provideCellStatusBarItems(cell) {
      if (cell.kind !== vscode.NotebookCellKind.Code) return [];
      // Without cell options nothing is checked, so nothing is said.
      if (!vscode.workspace.getConfiguration(SECTION).get<boolean>('cellOptions.enabled', true)) return [];
      const meta: unknown = cell.metadata?.[META_KEY];
      const lines = isCodeMeta(meta) ? checkLines(meta.info) : [];
      if (lines.length === 0) return [];
      const item = new vscode.NotebookCellStatusBarItem(checkItemText(lines), vscode.NotebookCellStatusBarAlignment.Left);
      item.tooltip = 'What md-runbook checks when this block runs: the block fails otherwise.';
      return [item];
    },
  };
  context.subscriptions.push(
    changed,
    vscode.notebooks.registerNotebookCellStatusBarItemProvider(NOTEBOOK_TYPE, provider),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration(`${SECTION}.cellOptions.enabled`)) changed.fire();
    }),
  );
}
