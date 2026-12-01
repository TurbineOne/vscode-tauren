import * as assert from 'assert';
import {
  createOptimisticNewSessionState,
  initialWebviewState,
  parseWebviewStateMessage
} from '../../webview/state';

suite('Webview state helpers', () => {
  test('initial state uses chat loading defaults without cached session metadata', () => {
    assert.deepStrictEqual(initialWebviewState.messages, []);
    assert.strictEqual(initialWebviewState.busy, false);
    assert.strictEqual(initialWebviewState.modelLabel, '');
    assert.strictEqual(initialWebviewState.contextUsageLabel, '');
    assert.strictEqual(initialWebviewState.metadataRefreshing, true);
    assert.strictEqual(initialWebviewState.sessionLoading, true);
    assert.deepStrictEqual(initialWebviewState.workspaceDiffStats, { addedLines: 0, removedLines: 0 });
    assert.strictEqual(initialWebviewState.lane, 'chat');
    assert.strictEqual(initialWebviewState.chatFace, 'main');
    assert.strictEqual(initialWebviewState.settingsSection, 'appearance');
    assert.strictEqual(initialWebviewState.customUiTheme, 'default');
    assert.deepStrictEqual(initialWebviewState.extensionStatus, []);
    assert.deepStrictEqual(initialWebviewState.startupResources, []);
    assert.strictEqual(initialWebviewState.startupResourcesLoaded, false);
    assert.strictEqual(initialWebviewState.allowRemoteImages, false);
    assert.strictEqual(initialWebviewState.welcomeDismissed, false);
    assert.deepStrictEqual(initialWebviewState.auth, { providers: [] });
    assert.deepStrictEqual(initialWebviewState.promptImages, []);
    assert.deepStrictEqual(initialWebviewState.sessions, []);
  });

  test('parses state messages with safe defaults', () => {
    const parsed = parseWebviewStateMessage({
      messages: [{ role: 'assistant', text: 'Hello' }],
      busy: true,
      modelLabel: 'gpt-test',
      modelProvider: 'openai',
      modelId: 'gpt-test',
      modelReasoning: true,
      thinkingLevel: 'high',
      modelOptions: [{ provider: 'openai', id: 'gpt-test', name: 'GPT Test', reasoning: true }],
      contextUsageLabel: '10%',
      contextUsageTitle: 'Context used: 10%',
      contextUsageLevel: 'low',
      metadataRefreshing: true,
      workspaceDiffStats: { addedLines: 300, removedLines: 200 },
      slashCommands: [{ name: 'test', description: '', source: 'prompt' }],
      slashCommandsRefreshing: true,
      customUiTheme: 'modern',
      extensionStatus: [{ key: 'plan-mode', text: 'Planning', extra: 'ignored' }],
      startupResources: [{ name: 'Context', items: ['AGENTS.md', '', 1] }, { name: '', items: ['ignored'] }],
      allowRemoteImages: false,
      welcomeDismissed: true,
      promptContext: [{ id: 'context-1', kind: 'file', label: 'file.ts', title: 'src/file.ts' }],
      promptImages: [{ id: 'prompt-image-1', label: 'screenshot.png', title: '/tmp/screenshot.png', mimeType: 'image/png', sizeBytes: 123 }],
      composerText: 'draft',
      composerTextRevision: 2,
      composerTextMode: 'append',
      composerPaste: { text: 'paste', revision: 3 },
      lane: 'sessions',
      chatFace: 'settings',
      settingsSection: 'runtime',
      auth: {
        providers: [{
          id: 'anthropic',
          name: 'Anthropic',
          authType: 'oauth',
          configured: true,
          canLogout: true,
          storedCredentialType: 'oauth',
          secret: 'not-kept'
        }],
        progress: { message: 'Waiting', userCode: 'ABCD-EFGH' }
      },
      sessions: [{ path: '/session.jsonl' }],
      sessionsRefreshing: true,
      sessionsError: 'failed',
      sessionSearch: {
        requestId: 2,
        query: 'needle',
        namedOnly: true,
        status: 'indexing',
        matchedSessionPaths: ['/session.jsonl', 42],
        indexedCount: 1,
        totalCount: 2
      },
      currentSessionFile: '/session.jsonl',
      currentSessionName: 'Session',
      treeItems: [{ entryId: 'entry-1', role: 'user', text: 'Prompt', current: true }],
      treeRefreshing: true,
      treeError: 'tree failed',
      sessionLoading: true
    });

    assert.strictEqual(parsed.busy, true);
    assert.strictEqual(parsed.modelLabel, 'gpt-test');
    assert.deepStrictEqual(parsed.workspaceDiffStats, { addedLines: 300, removedLines: 200 });
    assert.strictEqual(parsed.lane, 'sessions');
    assert.strictEqual(parsed.chatFace, 'main');
    assert.strictEqual(parsed.settingsSection, 'runtime');
    assert.strictEqual(parsed.customUiTheme, 'modern');
    assert.deepStrictEqual(parsed.extensionStatus, [{ key: 'plan-mode', text: 'Planning' }]);
    assert.deepStrictEqual(parsed.startupResources, [{ name: 'Context', items: ['AGENTS.md'] }]);
    assert.strictEqual(parsed.allowRemoteImages, false);
    assert.strictEqual(parsed.welcomeDismissed, true);
    assert.deepStrictEqual(parsed.auth.providers[0], {
      id: 'anthropic',
      name: 'Anthropic',
      authType: 'oauth',
      configured: true,
      canLogout: true,
      storedCredentialType: 'oauth'
    });
    assert.strictEqual(parsed.auth.progress?.userCode, 'ABCD-EFGH');
    assert.strictEqual(parsed.sessions[0]?.path, '/session.jsonl');
    assert.deepStrictEqual(parsed.sessionSearch, {
      requestId: 2,
      query: 'needle',
      namedOnly: true,
      status: 'indexing',
      matchedSessionPaths: ['/session.jsonl'],
      indexedCount: 1,
      totalCount: 2
    });
    assert.strictEqual(parsed.treeItems[0]?.entryId, 'entry-1');
    assert.strictEqual(parsed.sessionLoading, true);
    assert.strictEqual(parsed.composerTextMode, 'append');
    assert.deepStrictEqual(parsed.composerPaste, { text: 'paste', revision: 3 });
    assert.deepStrictEqual(parsed.promptImages, [{ id: 'prompt-image-1', label: 'screenshot.png', title: '/tmp/screenshot.png', mimeType: 'image/png', sizeBytes: 123 }]);

    const settingsParsed = parseWebviewStateMessage({ lane: 'chat', chatFace: 'settings' });
    assert.strictEqual(settingsParsed.lane, 'chat');
    assert.strictEqual(settingsParsed.chatFace, 'settings');
  });

  test('applies message patches and preserves omitted image payloads', () => {
    const previous = parseWebviewStateMessage({
      messages: [
        {
          id: 'message-1',
          revision: 1,
          role: 'assistant',
          text: 'Hello',
          images: [{ type: 'image', data: 'abc', mimeType: 'image/png' }],
          activities: [{ id: 'activity-1', title: 'Read', images: [{ type: 'image', data: 'def', mimeType: 'image/png' }] }]
        }
      ]
    });

    const parsed = parseWebviewStateMessage({
      messagePatch: {
        upserts: [
          {
            index: 0,
            message: {
              id: 'message-1',
              revision: 2,
              role: 'assistant',
              text: 'Hello again',
              activities: [{ id: 'activity-1', title: 'Read updated' }]
            }
          },
          { index: 1, message: { id: 'message-2', revision: 1, role: 'user', text: 'Next' } }
        ]
      }
    }, previous);

    assert.strictEqual(parsed.messages[0].text, 'Hello again');
    assert.deepStrictEqual(parsed.messages[0].images, previous.messages[0].images);
    assert.deepStrictEqual(parsed.messages[0].activities?.[0]?.images, previous.messages[0].activities?.[0]?.images);
    assert.strictEqual(parsed.messages[1].text, 'Next');
  });

  test('creates optimistic new session loading state without preserving cached session metadata or extension UI', () => {
    const previous = parseWebviewStateMessage({
      messages: [{ role: 'assistant', text: 'Working response' }],
      busy: true,
      modelLabel: 'gpt-test',
      modelProvider: 'openai',
      modelId: 'gpt-test',
      modelReasoning: true,
      thinkingLevel: 'high',
      modelOptions: [{ provider: 'openai', id: 'gpt-test', name: 'GPT Test', reasoning: true }],
      contextUsageLabel: '50%',
      contextUsageTitle: 'half full',
      contextUsageLevel: 'medium',
      workspaceDiffStats: { addedLines: 5, removedLines: 2 },
      extensionFooter: { line: 'Footer line' },
      extensionStatus: [{ key: 'status-1', text: 'Old status' }],
      extensionWidgets: [{ key: 'widget-1', placement: 'aboveEditor', lines: ['Widget line'] }],
      startupResources: [{ name: 'Skills', items: ['old-skill'] }],
      startupResourcesLoaded: true,
      promptContext: [{ id: 'context-1', kind: 'file', label: 'file.ts', title: 'src/file.ts' }],
      lane: 'sessions',
      currentSessionFile: '/session.jsonl',
      currentSessionName: 'Old session',
      sessionLoading: false
    });

    const optimistic = createOptimisticNewSessionState(previous);

    assert.deepStrictEqual(optimistic.messages, []);
    assert.strictEqual(optimistic.busy, false);
    assert.strictEqual(optimistic.lane, 'chat');
    assert.strictEqual(optimistic.chatFace, 'main');
    assert.strictEqual(optimistic.currentSessionFile, '');
    assert.strictEqual(optimistic.currentSessionName, '');
    assert.deepStrictEqual(optimistic.workspaceDiffStats, { addedLines: 0, removedLines: 0 });
    assert.strictEqual(optimistic.contextUsageLabel, '');
    assert.strictEqual(optimistic.sessionLoading, true);
    assert.strictEqual(optimistic.metadataRefreshing, true);
    assert.strictEqual(optimistic.modelLabel, '');
    assert.strictEqual(optimistic.modelProvider, '');
    assert.strictEqual(optimistic.modelId, '');
    assert.deepStrictEqual(optimistic.modelOptions, []);
    assert.deepStrictEqual(optimistic.startupResources, []);
    assert.strictEqual(optimistic.startupResourcesLoaded, false);
    assert.deepStrictEqual(optimistic.promptContext, previous.promptContext);
    assert.strictEqual(optimistic.extensionFooter, undefined);
    assert.deepStrictEqual(optimistic.extensionStatus, []);
    assert.deepStrictEqual(optimistic.extensionWidgets, []);
  });

  test('falls back for malformed fields', () => {
    const parsed = parseWebviewStateMessage({
      messages: 'bad',
      modelLabel: 1,
      workspaceDiffStats: { addedLines: -1, removedLines: 'bad' },
      composerTextRevision: 'bad',
      composerPaste: { text: 1, revision: 'bad' },
      customUiTheme: 'bad',
      lane: 'unknown',
      chatFace: 'bad',
      settingsSection: 'bad',
      sessions: 'bad'
    });

    assert.deepStrictEqual(parsed.messages, []);
    assert.strictEqual(parsed.modelLabel, '');
    assert.deepStrictEqual(parsed.workspaceDiffStats, { addedLines: 0, removedLines: 0 });
    assert.strictEqual(parsed.composerTextRevision, 0);
    assert.strictEqual(parsed.composerTextMode, 'replace');
    assert.strictEqual(parsed.composerPaste, undefined);
    assert.strictEqual(parsed.lane, 'chat');
    assert.strictEqual(parsed.chatFace, 'main');
    assert.strictEqual(parsed.settingsSection, 'appearance');
    assert.strictEqual(parsed.customUiTheme, 'default');
    assert.deepStrictEqual(parsed.extensionStatus, []);
    assert.deepStrictEqual(parsed.startupResources, []);
    assert.strictEqual(parsed.allowRemoteImages, false);
    assert.strictEqual(parsed.welcomeDismissed, false);
    assert.deepStrictEqual(parsed.sessions, []);
  });

  test('parses voice state with safe hands-free defaults', () => {
    const parsed = parseWebviewStateMessage({
      voice: {
        enabled: true,
        selectedModelId: 'base',
        transcriptAction: 'submit',
        mode: 'handsFree',
        activationMode: 'hold',
        maxRecordingSeconds: 120,
        handsFreeSensitivity: 'high',
        handsFreeSilenceSeconds: 1.5,
        language: 'de',
        effectiveLanguage: 'de',
        languageForced: false,
        models: [],
        binary: { status: 'downloaded', label: 'whisper.cpp', download: { status: 'downloaded' } },
        inputDevices: { selectedId: 'default', status: 'ready', devices: [{ id: 'default', label: 'Default microphone' }] },
        recordingStatus: 'listening',
        audioLevel: 2
      }
    });

    assert.strictEqual(parsed.voice?.mode, 'handsFree');
    assert.strictEqual(parsed.voice?.handsFreeSensitivity, 'high');
    assert.strictEqual(parsed.voice?.handsFreeSilenceSeconds, 1.5);
    assert.strictEqual(parsed.voice?.audioLevel, 1);
  });
});
