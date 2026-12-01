import * as assert from 'assert';
import {
  SessionMetadataRefreshController,
  SessionMetadataState,
  formatContextStatusTooltip,
  formatContextUsage
} from '../../metadata/sessionMetadata';

suite('SessionMetadataState', () => {
  test('starts empty and tracks initial metadata loading until first refresh succeeds', () => {
    const state = new SessionMetadataState();

    assert.deepStrictEqual(state.getWebviewState().model, {
      label: '',
      provider: '',
      id: '',
      reasoning: false,
      thinkingLevel: '',
      options: []
    });
    assert.deepStrictEqual(state.getWebviewState().contextUsage, {
      label: '',
      title: '',
      level: ''
    });
    assert.strictEqual(state.isInitialMetadataLoading, false);

    state.setMetadataRefreshing(true);
    assert.strictEqual(state.isInitialMetadataLoading, true);

    state.completeMetadataRefresh(false);
    assert.strictEqual(state.isInitialMetadataLoading, false);
    state.setMetadataRefreshing(true);
    assert.strictEqual(state.isInitialMetadataLoading, true);

    state.completeMetadataRefresh(true);
    assert.strictEqual(state.isInitialMetadataLoading, false);
    state.setMetadataRefreshing(true);
    assert.strictEqual(state.isInitialMetadataLoading, false);

    state.resetAll();
    assert.strictEqual(state.isInitialMetadataLoading, true);
  });

  test('applies model state and available models', () => {
    const state = new SessionMetadataState();

    assert.strictEqual(state.applyModelState({
      model: { provider: 'openai', id: 'gpt', reasoning: true },
      thinkingLevel: 'medium'
    }), true);
    assert.strictEqual(state.applyAvailableModels([
      { provider: 'openai', id: 'gpt', name: 'GPT', reasoning: true }
    ]), true);

    assert.deepStrictEqual(state.getWebviewState().model, {
      label: 'gpt Medium',
      provider: 'openai',
      id: 'gpt',
      reasoning: true,
      thinkingLevel: 'medium',
      options: [{ provider: 'openai', id: 'gpt', name: 'GPT', reasoning: true }]
    });
  });

  test('applies active persona label from runtime state', () => {
    const state = new SessionMetadataState();

    assert.strictEqual(state.applyModelState({ activePersonaLabel: 'Samantha' }), true);
    assert.strictEqual(state.getWebviewState().activePersonaLabel, 'Samantha');
  });

  test('applies startup resources for webview state only', () => {
    const state = new SessionMetadataState();

    assert.strictEqual(state.getWebviewState().startupResourcesLoaded, false);
    assert.strictEqual(state.applyStartupResources({ sections: [] }), true);
    assert.strictEqual(state.getWebviewState().startupResourcesLoaded, true);
    assert.deepStrictEqual(state.getWebviewState().startupResources, []);
    assert.strictEqual(state.applyStartupResources({ sections: [] }), false);

    assert.strictEqual(state.applyStartupResources({
      sections: [
        { name: 'Context', items: ['AGENTS.md'] },
        { name: '', items: ['ignored'] },
        { name: 'Skills', items: [] }
      ]
    }), true);

    assert.deepStrictEqual(state.getWebviewState().startupResources, [
      { name: 'Context', items: ['AGENTS.md'] }
    ]);
    assert.strictEqual(state.getWebviewState().startupResourcesLoaded, true);

    assert.strictEqual(state.applyStartupResources({ sections: [{ name: 'Context', items: ['AGENTS.md'] }] }), false);
    state.resetAll();
    assert.deepStrictEqual(state.getWebviewState().startupResources, []);
    assert.strictEqual(state.getWebviewState().startupResourcesLoaded, false);
  });

  test('formats known and unknown context usage with compact status tooltip', () => {
    assert.deepStrictEqual(formatContextUsage({
      tokens: { input: 83000, output: 2400, cacheRead: 468000, cacheWrite: 0, total: 553400 },
      cost: 0.723,
      usingSubscription: true,
      autoCompactionEnabled: true,
      contextUsage: { tokens: 42704, contextWindow: 272000, percent: 15.7 }
    }), {
      label: '16% (42.7k)',
      title: '↑83k ↓2.4k\nR468k\n$0.723 (sub)\n15.7%/272k (auto)',
      level: 'low'
    });

    assert.deepStrictEqual(formatContextUsage({ contextUsage: { tokens: null, contextWindow: 100, percent: null } }), {
      label: '?%',
      title: '?/100',
      level: 'low'
    });
  });

  test('formats context token counts to one decimal place across k and M scales and applies token-count color levels', () => {
    assert.deepStrictEqual(
      formatContextUsage({ contextUsage: { tokens: 0, contextWindow: 200_000, percent: 0 } }),
      { label: '0% (0.0k)', title: '0.0%/200k', level: 'low' }
    );
    assert.deepStrictEqual(
      formatContextUsage({ contextUsage: { tokens: 500, contextWindow: 200_000 } }),
      { label: '0% (0.5k)', title: '0.3%/200k', level: 'low' }
    );
    assert.deepStrictEqual(
      formatContextUsage({ contextUsage: { tokens: 1_200, contextWindow: 200_000 } }),
      { label: '1% (1.2k)', title: '0.6%/200k', level: 'low' }
    );
    assert.deepStrictEqual(
      formatContextUsage({ contextUsage: { tokens: 123_500, contextWindow: 200_000 } }),
      { label: '62% (123.5k)', title: '61.8%/200k', level: 'low' }
    );
    assert.deepStrictEqual(
      formatContextUsage({ contextUsage: { tokens: 200_000, contextWindow: 272_000 } }),
      { label: '74% (200.0k)', title: '73.5%/272k', level: 'low' }
    );
    assert.deepStrictEqual(
      formatContextUsage({ contextUsage: { tokens: 200_001, contextWindow: 272_000 } }),
      { label: '74% (200.0k)', title: '73.5%/272k', level: 'medium' }
    );
    assert.deepStrictEqual(
      formatContextUsage({ contextUsage: { tokens: 250_000, contextWindow: 272_000 } }),
      { label: '92% (250.0k)', title: '91.9%/272k', level: 'medium' }
    );
    assert.deepStrictEqual(
      formatContextUsage({ contextUsage: { tokens: 250_001, contextWindow: 272_000 } }),
      { label: '92% (250.0k)', title: '91.9%/272k', level: 'high' }
    );
    assert.deepStrictEqual(
      formatContextUsage({ contextUsage: { tokens: 999_949, contextWindow: 2_000_000 } }),
      { label: '50% (999.9k)', title: '50.0%/2.0M', level: 'high' }
    );
    assert.deepStrictEqual(
      formatContextUsage({ contextUsage: { tokens: 999_950, contextWindow: 2_000_000 } }),
      { label: '50% (1.0M)', title: '50.0%/2.0M', level: 'high' }
    );
    assert.deepStrictEqual(
      formatContextUsage({ contextUsage: { tokens: 1_200_000, contextWindow: 2_000_000 } }),
      { label: '60% (1.2M)', title: '60.0%/2.0M', level: 'high' }
    );
  });

  test('formats compact context status tooltip with Pi-style gaps', () => {
    assert.strictEqual(formatContextStatusTooltip({
      tokens: { input: 999, output: 1000, cacheRead: 9999, cacheWrite: 10000, total: 21998 },
      cost: 0,
      usingSubscription: false,
      autoCompactionEnabled: false,
      contextUsage: { tokens: 250, contextWindow: 1000 }
    }), '↑999 ↓1.0k\nR10.0k W10k\n25.0%/1.0k');
  });

  test('ignores stale Kward refresh errors without clearing existing context usage', async () => {
    const state = new SessionMetadataState();
    state.applySessionStats({ contextUsage: { tokens: 40, contextWindow: 100, percent: 40 } });
    let errorCount = 0;
    const staleError = new Error('Stale Kward session response ignored.');
    staleError.name = 'StaleKwardSessionRequestError';
    const refresh = new SessionMetadataRefreshController({
      state,
      getSessionGeneration: () => 1,
      getClient: () => ({
        getSessionStats: async () => Promise.reject(staleError)
      } as FakeMetadataClient),
      restoreInitialSessionHistory: async () => {},
      applySessionState: () => ({ sessionFileChanged: false, sessionNameChanged: false }),
      applySessionStatsIdentity: () => ({ sessionFileChanged: false, sessionNameChanged: false }),
      refreshSessions: () => {},
      postState: () => {},
      onMetadataStartError: () => {},
      onError: () => { errorCount += 1; },
      getErrorMessage: (error) => error instanceof Error ? error.message : String(error)
    });

    await refresh.refreshContextUsage({ startClient: true });

    assert.strictEqual(errorCount, 0);
    assert.strictEqual(state.getWebviewState().contextUsage.label, '40% (0.0k)');
  });

  test('refresh controller dedupes session metadata refreshes', async () => {
    const state = new SessionMetadataState();
    const client = new FakeMetadataClient();
    let postCount = 0;
    const refresh = new SessionMetadataRefreshController({
      state,
      getSessionGeneration: () => 1,
      getClient: () => client,
      restoreInitialSessionHistory: async () => {},
      applySessionState: () => ({ sessionFileChanged: false, sessionNameChanged: false }),
      applySessionStatsIdentity: () => ({ sessionFileChanged: false, sessionNameChanged: false }),
      refreshSessions: () => {},
      postState: () => { postCount += 1; },
      onMetadataStartError: (message) => { throw new Error(message); },
      onError: (message) => { throw new Error(message); },
      getErrorMessage: (error) => error instanceof Error ? error.message : String(error)
    });

    await Promise.all([
      refresh.refreshSessionMeta({ startClient: true }),
      refresh.refreshSessionMeta({ startClient: true })
    ]);

    assert.strictEqual(client.stateCalls, 1);
    assert.strictEqual(client.statsCalls, 1);
    assert.strictEqual(client.modelsCalls, 1);
    assert.strictEqual(client.startupResourcesCalls, 1);
    assert.strictEqual(postCount > 0, true);
    assert.strictEqual(state.getWebviewState().model.id, 'live-model');
    assert.strictEqual(state.getWebviewState().contextUsage.label, '25% (0.0k)');
    assert.strictEqual(state.getWebviewState().piSettings.quietStartup, false);
    assert.deepStrictEqual(state.getWebviewState().startupResources, [{ name: 'Context', items: ['AGENTS.md'] }]);
  });
});

class FakeMetadataClient {
  public stateCalls = 0;
  public statsCalls = 0;
  public modelsCalls = 0;
  public startupResourcesCalls = 0;

  public async getMessages() {
    return { messages: [] };
  }

  public async getState() {
    this.stateCalls += 1;
    return {
      model: { provider: 'openai', id: 'live-model', reasoning: false },
      thinkingLevel: 'off'
    };
  }

  public async getSessionStats() {
    this.statsCalls += 1;
    return { contextUsage: { tokens: 25, contextWindow: 100, percent: 25 } };
  }

  public async getAvailableModels() {
    this.modelsCalls += 1;
    return { models: [{ provider: 'openai', id: 'live-model', name: 'Live Model', reasoning: false }] };
  }

  public async getCommands() {
    return { commands: [] };
  }

  public async getStartupResources() {
    this.startupResourcesCalls += 1;
    return { sections: [{ name: 'Context', items: ['AGENTS.md'] }] };
  }
}
