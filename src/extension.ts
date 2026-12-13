import * as vscode from 'vscode';
import { taurenChatViewType, TaurenChatViewProvider } from './taurenChatViewProvider';

let activeProvider: TaurenChatViewProvider | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const provider = new TaurenChatViewProvider(
    context.extensionUri,
    undefined,
    context.workspaceState,
    context.globalState,
    undefined,
    context.extensionMode === vscode.ExtensionMode.Development,
    context.storageUri ?? context.globalStorageUri,
    context.globalStorageUri
  );
  activeProvider = provider;

  context.subscriptions.push(
    provider,
    vscode.window.registerWebviewViewProvider(taurenChatViewType, provider, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand('tauren.newSession', () => provider.newSession()),
    vscode.commands.registerCommand('tauren.resume', () => provider.resume()),
    vscode.commands.registerCommand('tauren.fork', () => provider.fork()),
    vscode.commands.registerCommand('tauren.clone', () => provider.clone()),
    vscode.commands.registerCommand('tauren.showSessionTree', () => provider.toggleSessionTree()),
    vscode.commands.registerCommand('tauren.toggleSessionList', () => provider.toggleSessionList()),
    vscode.commands.registerCommand('tauren.openSessionDiff', () => provider.openSessionDiff()),
    vscode.commands.registerCommand('tauren.renameSession', () => provider.renameSession()),
    vscode.commands.registerCommand('tauren.compactSession', () => provider.compactSession()),
    vscode.commands.registerCommand('tauren.exportSession', () => provider.exportSession()),
    vscode.commands.registerCommand('tauren.moveSessionToTrash', () => provider.moveSessionToTrash()),
    vscode.commands.registerCommand('tauren.reloadPi', () => provider.reloadPi()),
    vscode.commands.registerCommand('tauren.copyLastResponse', () => provider.copyLastResponse()),
    vscode.commands.registerCommand('tauren.searchTranscript', () => provider.searchTranscript()),
    vscode.commands.registerCommand('tauren.scroll', (options?: unknown) => provider.scrollPane(options)),
    vscode.commands.registerCommand('tauren.scrollLineUp', () => provider.scrollPane({ direction: 'up', amount: 'line' })),
    vscode.commands.registerCommand('tauren.scrollLineDown', () => provider.scrollPane({ direction: 'down', amount: 'line' })),
    vscode.commands.registerCommand('tauren.openModelPicker', () => provider.openModelPicker()),
    vscode.commands.registerCommand('tauren.raiseThinkingLevel', () => provider.raiseThinkingLevel()),
    vscode.commands.registerCommand('tauren.lowerThinkingLevel', () => provider.lowerThinkingLevel()),
    vscode.commands.registerCommand('tauren.toggleSettings', () => provider.toggleSettings()),
    vscode.commands.registerCommand('tauren.toggleHelp', () => provider.toggleHelp()),
    vscode.commands.registerCommand('tauren.stop', () => provider.stop()),
    vscode.commands.registerCommand('tauren.toggleSteerFollowUp', () => provider.toggleSteerFollowUp()),
    vscode.commands.registerCommand('tauren.addContext', () => provider.addContext()),
    vscode.commands.registerCommand('tauren.sendSelectionToComposer', () => provider.sendSelectionToComposer()),
    vscode.commands.registerCommand('tauren.traceOrigin', () => provider.traceOrigin()),
    vscode.commands.registerCommand('tauren.showDiagnostics', () => provider.showDiagnostics()),
    vscode.commands.registerCommand('tauren.review.accept', (uri?: vscode.Uri) => provider.acceptChangeReview(uri)),
    vscode.commands.registerCommand('tauren.review.reject', (uri?: vscode.Uri) => provider.rejectChangeReview(uri)),
    vscode.commands.registerCommand('tauren.review.steer', (uri?: vscode.Uri) => provider.steerChangeReview(uri)),
    vscode.commands.registerCommand('tauren.review.approveSession', (uri?: vscode.Uri) => provider.approveSessionChangeReview(uri))
  );
}

export async function deactivate(): Promise<void> {
  const provider = activeProvider;
  activeProvider = undefined;
  if (provider) {
    await provider.disposeAsync();
  }
}
