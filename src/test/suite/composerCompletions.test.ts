import * as assert from 'assert';
import { SuggestionMenuController } from '../../webview/composer/suggestionMenuController';

suite('Composer completions', () => {
  test('accepts completion results with untagged capabilities', () => {
    const textarea = {
      value: '@read',
      selectionStart: 5,
      selectionEnd: 5
    };
    const messages: unknown[] = [];
    const controller = new SuggestionMenuController({
      getState: () => { throw new Error('Expected to stay in completion mode'); },
      postMessage: message => messages.push(message),
      textarea: textarea as unknown as HTMLTextAreaElement,
      slashMenuElement: undefined,
      closeModelMenu() {},
      cancelSessionNameEdit() {},
      syncComposer() {},
      focusPromptInput() {}
    });
    const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { activeElement: textarea } });
    try {
      const capabilities = { triggerCharacters: ['@'], generation: 1 };
      assert.strictEqual(controller.handleHostMessage({ type: 'composerCompletionCapabilities', ...capabilities }), true);
      const request = messages[0] as { type: string; id: string; revision: number };
      assert.strictEqual(request.type, 'requestComposerCompletions');
      const { id, revision } = request;

      assert.strictEqual(controller.handleHostMessage({
        type: 'composerCompletionsResult', id, revision, capabilities,
        items: [{ id: 'readme', label: 'README.md', value: '@README.md' }]
      }), true);
    } finally {
      if (originalDocument) {
        Object.defineProperty(globalThis, 'document', originalDocument);
      } else {
        Reflect.deleteProperty(globalThis, 'document');
      }
    }
  });
});
