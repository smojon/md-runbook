import * as vscode from 'vscode';
import { registerAi } from './ai/commands';
import { registerLmTools } from './ai/tools';
import { registerApproval } from './approval';
import { registerAutoSave } from './autoSave';
import { registerOpenTiming } from './openTiming';
import { registerAiContext } from './aiCommands';
import { registerCodeLens } from './codeLens';
import { clearOutputBlocks } from '@md-runbook/core';
import { RunbookController } from './controller';
import { registerReport } from './exportReport';
import { registerHistory } from './history';
import { registerCalls } from './calls';
import { registerLineRuns } from './lineRuns';
import { registerLint } from './lint';
import { MarkdownIt, blockGroupPlugin } from '../renderer/blockGroupPlugin';
import { RunPipeline } from './pipeline';
import { registerEstimates } from './estimates';
import { registerProgress } from './progress';
import { registerRuns } from './runs';
import { registerRunReports } from './runReports';
import { registerWaiting } from './waiting';
import { PreflightSources, registerStepsView } from './stepsView';
import { registerCurrentRunbook } from './currentRunbook';
import { registerFailedActions } from './failedActions';
import { registerStepMarks } from './stepMarks';
import { registerCheckLine } from './checkLine';
import { registerOpenHint } from './openHint';
import { registerNotifications } from './notify';
import { registerRemoteHosts } from './remoteHosts';
import { registerSafety } from './safety';
import { isTestMode, registerSecrets } from './secrets';
import { registerLinkHandler } from './linkHandler';
import { NOTEBOOK_TYPE, RunbookSerializer } from './serializer';
import { registerSessions } from './session';
import { registerSigning } from './signing';
import { registerDerive } from './deriveCommands';
import { registerLibraryPublish } from './libraryPublish';
import { registerLibraryView } from './libraryView';
import { registerTrustedSigners } from './trustedSigners';
import { registerOpenInApp } from './openInApp';
import { registerMakeQr } from './makeQr';
import { registerIncidentCommands } from './incidentCommands';
import { registerRunbookEnv } from './runbookEnv';
import { registerRunningStatus } from './runningStatus';
import { registerTaskLists } from './taskLists';
import { registerTerminal } from './terminal';
import { registerToolbarButtons } from './toolbarButtons';
import { registerWalkthrough } from './walkthrough';
import { registerTranscriptCommands } from './transcript';

function targetUri(uri: unknown): vscode.Uri | undefined {
  if (uri instanceof vscode.Uri) return uri;
  return vscode.window.activeNotebookEditor?.notebook.uri ?? vscode.window.activeTextEditor?.document.uri;
}

const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
const encoder = new TextEncoder();

async function clearAllOutputs(uri?: unknown): Promise<void> {
  const target = targetUri(uri);
  if (!target) return;

  const notebook = vscode.workspace.notebookDocuments.find(
    (d) => d.notebookType === NOTEBOOK_TYPE && d.uri.toString() === target.toString(),
  );
  if (notebook) {
    await vscode.window.showNotebookDocument(notebook);
    await vscode.commands.executeCommand('notebook.clearAllCellsOutputs');
    if (!notebook.isUntitled) await notebook.save();
    return;
  }

  const textDoc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === target.toString());
  if (textDoc) {
    // Open as text: edit through the editor so unsaved changes and undo are kept.
    const cleared = clearOutputBlocks(textDoc.getText());
    if (cleared === textDoc.getText()) return void vscode.window.showInformationMessage('md-runbook: no output blocks found.');
    const edit = new vscode.WorkspaceEdit();
    edit.replace(target, new vscode.Range(textDoc.positionAt(0), textDoc.positionAt(textDoc.getText().length)), cleared);
    await vscode.workspace.applyEdit(edit);
    await textDoc.save();
    return;
  }

  // Not open: rewrite the bytes directly, so line endings stay exactly as they were.
  const text = decoder.decode(await vscode.workspace.fs.readFile(target));
  const cleared = clearOutputBlocks(text);
  if (cleared === text) return void vscode.window.showInformationMessage('md-runbook: no output blocks found.');
  await vscode.workspace.fs.writeFile(target, encoder.encode(cleared));
}

/** What VS Code's Markdown preview gets (markdown.markdownItPlugins): blocks grouped with their ↓ and ↑ lines. */
interface MarkdownPreview {
  extendMarkdownIt<T extends MarkdownIt>(md: T): T;
}

export function activate(context: vscode.ExtensionContext): MarkdownPreview {
  const pipeline = new RunPipeline();
  // Feature modules register preparers/observers/executor on `pipeline` here. Preparers run in
  // registration order: the approval gate first, so proposed cells never prompt for anything;
  // then safety (cell options, confirmation when no context is recorded), so skipped or declined
  // cells never prompt for secrets.
  const approval = registerApproval(context, pipeline);
  // Remote hosts (host=, Run on a Group, Practice): where a cell runs is known before it is confirmed.
  const remote = registerRemoteHosts(context, pipeline, isTestMode(context));
  const safety = registerSafety(context, pipeline, remote);
  const secrets = registerSecrets(context, pipeline);
  registerHistory(context, pipeline);
  registerSessions(context, pipeline);
  registerTerminal(context, pipeline);
  // Cells for a host run there, whatever session or terminal mode this machine's cells use.
  remote.wrapExecutor(pipeline);
  // Read-only credentials of AI-proposed cells win over cell options and secrets.
  pipeline.preparers.push(approval.credentials);
  // kube-context-mode: pin goes in front of the kubeconfig the cell would use (read-only ones too).
  pipeline.preparers.push(registerRunbookEnv(context));
  // A group run's checks and retry= are judged on each host (after secrets filled them in).
  pipeline.preparers.push(remote.late);
  // Last, once the environment is final: record the context (cluster, ...) the cell really runs
  // against, and ask for a pending confirmation showing it.
  pipeline.preparers.push(safety.final);
  const controller = new RunbookController(pipeline);
  remote.attach((cell) => controller.run([cell], cell.notebook));
  registerCalls(context, pipeline, controller);
  // Before progress: a run is recorded before the status bar tooltip (last ran green) redraws.
  registerRuns(context, pipeline);
  registerProgress(context, pipeline, controller);
  registerEstimates(context, pipeline);
  registerWaiting(context);
  registerCurrentRunbook(context);
  registerFailedActions(context);
  registerStepMarks(context);
  registerCheckLine(context);
  registerOpenHint(context);
  // What a step will need before it runs: the Steps view's preflight line, and the agent-mode tools.
  const preflight: PreflightSources = { confirmation: (cell, source) => safety.confirmation(cell, source), values: (nb, source) => secrets.values(nb, source) };
  registerStepsView(
    context,
    pipeline,
    preflight,
    // The launch form before a Run All (launch.ts).
    {
      confirmation: (cell, source) => safety.confirmation(cell, source),
      launchValues: (nb, cells) => secrets.launchValues(nb, cells),
      setSessionValues: (nb, values) => secrets.setSessionValues(nb, values),
      setSecret: (name) => secrets.setSecret(name),
      context: (nb) => safety.context(nb),
    },
  );
  registerNotifications(pipeline, context);
  // Run reports (report-runs: in the front matter): after the launch form, which may cancel a Run All.
  registerRunReports(context, pipeline, secrets);
  registerLineRuns(context, controller, { safety, secrets });
  registerAutoSave(pipeline);
  registerOpenTiming(context);
  registerCodeLens(context);
  registerReport(context);
  registerAi(context);
  // Agent mode: read the run state, add a proposed step (only where VS Code has the tools API).
  registerLmTools(context, preflight);
  registerAiContext(context);
  registerTaskLists(context);
  registerRunningStatus(context);
  registerWalkthrough(context);
  registerTranscriptCommands(context);
  registerToolbarButtons(context);
  registerLint(context);
  registerSigning(context);
  registerLibraryPublish(context);
  const library = registerLibraryView(context, isTestMode(context));
  registerDerive(context, library, isTestMode(context));
  registerTrustedSigners(context, library);
  registerOpenInApp(context);
  registerLinkHandler(context, secrets, isTestMode(context));
  registerMakeQr(context);
  registerIncidentCommands(context);
  context.subscriptions.push(
    vscode.workspace.registerNotebookSerializer(NOTEBOOK_TYPE, new RunbookSerializer(), {
      transientOutputs: false,
      transientCellMetadata: {},
      transientDocumentMetadata: {},
    }),
    controller,
    vscode.commands.registerCommand('mdRunbook.openAsRunbook', async (uri?: unknown) => {
      const target = targetUri(uri);
      if (target) await vscode.commands.executeCommand('vscode.openWith', target, NOTEBOOK_TYPE);
    }),
    vscode.commands.registerCommand('mdRunbook.openAsText', async (uri?: unknown) => {
      const target = targetUri(uri);
      if (target) await vscode.commands.executeCommand('vscode.openWith', target, 'default');
    }),
    vscode.commands.registerCommand('mdRunbook.clearAllOutputs', clearAllOutputs),
  );
  return {
    extendMarkdownIt: (md) => {
      blockGroupPlugin(md);
      return md;
    },
  };
}

export function deactivate(): void {}
