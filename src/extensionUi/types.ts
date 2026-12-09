/**
 * This module defines the host-facing contract through which Pi adapters request
 * extension UI from Tauren. It reuses Pi SDK types for component factories and
 * dialog options so existing extensions remain compatible, while Tauren's hosts
 * handle presentation and user input. The prompt and editor message types describe
 * how those hosts communicate with the webview. When no interactive host is
 * available, createCancellingExtensionUi supplies a fallback that forwards
 * notifications and returns no selection or result from interactive requests.
 *
 * @packageDocumentation
 */
import type { CustomUiComponent } from '@tauren/shared/extensionUi/facades';

export type MaybePromise<T> = T | PromiseLike<T>;

export type ExtensionUIDialogOptions = {
  signal?: AbortSignal;
  timeout?: number;
};

export type TerminalInputHandler = (
  data: string
) => { consume?: boolean; data?: string } | undefined | void;

export type ReadonlyFooterDataProvider = {
  getGitBranch(): string | null;
  getExtensionStatuses(): ReadonlyMap<string, string>;
  getAvailableProviderCount(): number;
  onBranchChange(callback: () => void): () => void;
};

export type ExtensionCustomUiFactory<T> = (
  tui: unknown,
  theme: unknown,
  keybindings: unknown,
  done: (result: T) => void
) => MaybePromise<CustomUiComponent>;

export type ExtensionCustomUiOptions = {
  overlay?: boolean;
  overlayOptions?: unknown;
  onHandle?: (handle: {
    setHidden(hidden: boolean): void;
    hide(): void;
    isHidden(): boolean;
    focus(): void;
    unfocus(): void;
    isFocused(): boolean;
  }) => void;
};

export type ExtensionWidgetPlacement = 'aboveEditor' | 'belowEditor';
export type ExtensionWidgetContent =
  | string[]
  | ((tui: unknown, theme: unknown) => { render(width: number): string[]; invalidate(): void; dispose?(): void; focused?: boolean });
export type ExtensionWidgetSetOptions = { placement?: ExtensionWidgetPlacement };
export type ExtensionFooterFactory = (
  tui: unknown,
  theme: unknown,
  footerData: ReadonlyFooterDataProvider
) => CustomUiComponent & { dispose?(): void };

export type ExtensionEditorHostMessage =
  | { type: 'extensionEditorShow'; id: string; title: string; prefill: string }
  | { type: 'extensionEditorHide'; id: string };

export type ExtensionPromptKind = 'select' | 'confirm' | 'input';

export type ExtensionPromptHostMessage =
  | {
    type: 'extensionPromptShow';
    id: string;
    kind: ExtensionPromptKind;
    title: string;
    message?: string;
    placeholder?: string;
    options?: string[];
  }
  | { type: 'extensionPromptHide'; id: string };

export type ExtensionUi = {
  notify(message: string, notifyType: string): void;
  select(title: string, options: string[], dialogOptions?: ExtensionUIDialogOptions): MaybePromise<string | undefined>;
  confirm(title: string, message: string | undefined, dialogOptions?: ExtensionUIDialogOptions): MaybePromise<boolean | undefined>;
  input(title: string, placeholder: string | undefined, dialogOptions?: ExtensionUIDialogOptions): MaybePromise<string | undefined>;
  editor?(title: string, prefill: string | undefined, dialogOptions?: ExtensionUIDialogOptions): MaybePromise<string | undefined>;
  custom?<T>(factory: ExtensionCustomUiFactory<T>, options?: ExtensionCustomUiOptions): MaybePromise<T | undefined>;
  setStatus?(key: string, text: string | undefined): void;
  clearStatuses?(): void;
  setFooter?(factory: ExtensionFooterFactory | undefined): void;
  setFooterText?(text: string | undefined): void;
  setWidget?(key: string, content: ExtensionWidgetContent | undefined, options?: ExtensionWidgetSetOptions): void;
  clearWidgets?(): void;
  onTerminalInput?(handler: TerminalInputHandler): () => void;
  /** Remote interceptors need an awaited request/result, not a synchronous SDK hook. */
  onTerminalInputAsync?(handler: (data: string) => Promise<ReturnType<TerminalInputHandler>>): () => void;
  getToolsExpanded?(): boolean;
  setToolsExpanded?(expanded: boolean): void;
  setEditorText?(text: string): void;
  pasteToEditor?(text: string): void;
};

export function createCancellingExtensionUi(
  notify: (message: string, notifyType: string) => void
): ExtensionUi {
  return {
    notify,
    select: async () => undefined,
    confirm: async () => undefined,
    input: async () => undefined,
    custom: async () => undefined
  };
}
