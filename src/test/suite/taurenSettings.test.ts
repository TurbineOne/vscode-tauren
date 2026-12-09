import * as assert from 'assert';
import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import path from 'node:path';
import { createConfiguredAgentClient } from '../../taurenChatViewProvider';
import { resolveSbxWorkspace } from '../../sbx/extensionClient';
import { SbxClient } from '../../sbx/sbxClient';
import { createCancellingExtensionUi } from '../../extensionUi/types';
import { affectsAnyTaurenExtensionSetting, affectsAnyTaurenSetting, getSbxSettings, getTaurenSettingValues, updateTaurenSetting } from '../../settings/taurenSettings';
import { settingDefinitions } from '../../settings/settingsRegistry';

suite('Tauren settings', () => {
  test('selects a distinct client per conversation without starting a backend', async () => {
    const root = path.resolve(__dirname, '../../..');
    const dependencies = {
      extensionUi: createCancellingExtensionUi(() => {}), showNotification: () => {},
      onExtensionLoadError: () => {},
      sbx: { extensionDirectory: root, workspace: root, onDiagnostic: () => {} }
    };
    const first = createConfiguredAgentClient({}, dependencies);
    const second = createConfiguredAgentClient({}, dependencies);
    try {
      assert.ok(first instanceof SbxClient);
      assert.ok(second instanceof SbxClient);
      assert.notStrictEqual(first, second);
      assert.strictEqual(first.isRunning(), false);
    } finally { first.dispose(); second.dispose(); }
  });

  test('uses the pi-sbx defaults without explicit arguments or sandbox name', async () => {
    await withGlobalSettings({ 'piSbx.commandArgs': undefined, 'piSbx.storageRoot': undefined, 'piSbx.sandboxName': '' }, () => {
      assert.deepStrictEqual(getSbxSettings(), { commandArgs: [], storageRoot: '~/.tauren' });
    });
  });

  test('preserves pi-sbx argument boundaries without shell parsing', async () => {
    const commandArgs = ['--profile', 'dev & test', '', '$(literal)'];
    await withGlobalSettings({ 'piSbx.commandArgs': commandArgs, 'piSbx.storageRoot': '~/session data', 'piSbx.sandboxName': 'test-1' }, () => {
      assert.deepStrictEqual(getSbxSettings(), { commandArgs, storageRoot: '~/session data', sandboxName: 'test-1' });
      assert.deepStrictEqual(getTaurenSettingValues()['tauren.piSbx.commandArgs'], commandArgs);
    });
  });

  test('saves tauren.piSbx.commandArgs as a string array through updateTaurenSetting', async () => {
    await withGlobalSettings({ 'piSbx.commandArgs': [] }, async () => {
      await updateTaurenSetting('tauren.piSbx.commandArgs', ['--profile', 'two words']);
      assert.deepStrictEqual(getSbxSettings().commandArgs, ['--profile', 'two words']);
    });
  });

  test('resolves SBX workspace session store and sandbox name via pi-sbx command', async () => {
    const extensionRoot = path.resolve(__dirname, '../../..');
    const tempRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tauren-sbx-settings-')));
    try {
      const workspace = path.join(tempRoot, 'My Workspace');
      const fakeBin = path.join(tempRoot, 'bin');
      const providerAgents = path.join(tempRoot, 'pi-sbx', 'agents');
      const providerSessions = path.join(tempRoot, 'pi-sbx', 'sessions');
      const providerKit = path.join(tempRoot, 'pi-sbx', 'kit');
      await Promise.all([workspace, fakeBin, providerAgents, providerSessions, providerKit].map(dir => fs.mkdir(dir, { recursive: true })));

      const providerSpec = {
        version: 1,
        command: ['sbx', 'create'],
        agent: '@tauren/bundled-pi-kit',
        workspaces: [workspace, providerAgents, providerSessions],
        options: {
          kit: [providerKit],
          name: 'Custom_From.Provider',
          env: {
            PI_CODING_AGENT_DIR: providerAgents,
            PI_CODING_AGENT_SESSION_DIR: providerSessions
          }
        }
      };
      const argsRecordPath = path.join(tempRoot, 'argv.json');
      const fakePiSbx = path.join(fakeBin, 'pi-sbx');
      await fs.writeFile(
        fakePiSbx,
        `#!${process.execPath}\n`
        + `require('node:fs').writeFileSync(${JSON.stringify(argsRecordPath)}, JSON.stringify(process.argv.slice(2)));\n`
        + `process.stderr.write('staging ready\\n');\n`
        + `process.stdout.write(${JSON.stringify(`${JSON.stringify(providerSpec)}\n`)});\n`,
        { mode: 0o755 }
      );
      const diagnostics: string[] = [];
      const testEnv = { ...process.env, PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ''}` };

      await withGlobalSettings({
        'piSbx.commandArgs': ['--profile', 'dev & test'],
        'piSbx.storageRoot': path.join(tempRoot, 'unused-tauren-store'),
        'piSbx.sandboxName': ''
      }, async () => {
        const resolved = await resolveSbxWorkspace(workspace, extensionRoot, text => diagnostics.push(text), testEnv);
        assert.strictEqual(resolved.workspace, workspace);
        assert.strictEqual(resolved.sandboxName, 'Custom_From.Provider');
        assert.strictEqual(resolved.sessionDirectory, providerSessions);
        assert.deepStrictEqual(resolved.env, {
          PI_CODING_AGENT_DIR: providerAgents,
          PI_CODING_AGENT_SESSION_DIR: providerSessions
        });
        assert.deepStrictEqual(diagnostics, ['staging ready\n']);
        assert.deepStrictEqual(
          JSON.parse(await fs.readFile(argsRecordPath, 'utf8')),
          ['command', '--profile', 'dev & test']
        );
      });
    } finally {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });

  test('reports malformed pi-sbx settings only when read for SBX', async () => {
    const malformed = [
      ['piSbx.commandArgs', 'provider --profile dev'],
      ['piSbx.commandArgs', {}],
      ['piSbx.commandArgs', [1]],
      ['piSbx.commandArgs', ['ok', 'bad\0arg']],
      ['piSbx.storageRoot', false],
      ['piSbx.sandboxName', ['test']]
    ] as const;
    for (const [key, value] of malformed) {
      await withGlobalSettings({ [key]: value }, () => {
        assert.doesNotThrow(() => getTaurenSettingValues());
        assert.throws(() => getSbxSettings(), (error) => error instanceof Error && error.message.startsWith(`tauren.${key} `));
      });
    }
  });

  test('detects every Tauren-owned setting change from the registry', () => {
    for (const setting of settingDefinitions) {
      if (setting.owner !== 'tauren') {
        continue;
      }

      assert.strictEqual(
        affectsAnyTaurenSetting(createConfigurationChangeEvent(setting.id)),
        true,
        `${setting.id} should trigger Tauren state refresh`
      );
    }
  });

  test('does not treat Pi-owned settings as Tauren-owned setting changes', () => {
    for (const setting of settingDefinitions) {
      if (setting.owner !== 'pi') {
        continue;
      }

      assert.strictEqual(
        affectsAnyTaurenSetting(createConfigurationChangeEvent(setting.id)),
        false,
        `${setting.id} should not trigger Tauren state refresh`
      );
    }
  });

  test('detects only Tauren extension setting changes for extension settings', () => {
    assert.strictEqual(
      affectsAnyTaurenExtensionSetting(createConfigurationChangeEvent('tauren.extensions.statusBarEnabled')),
      true
    );
    assert.strictEqual(
      affectsAnyTaurenExtensionSetting(createConfigurationChangeEvent('tauren.readyScript')),
      false
    );
  });
});

async function withGlobalSettings(values: Record<string, unknown>, callback: () => void | Promise<void>): Promise<void> {
  const configuration = vscode.workspace.getConfiguration('tauren');
  const previous = Object.keys(values).map((key) => [key, configuration.inspect(key)?.globalValue] as const);
  try {
    for (const [key, value] of Object.entries(values)) {
      await configuration.update(key, value, vscode.ConfigurationTarget.Global);
    }
    await callback();
  } finally {
    for (const [key, value] of previous) {
      await configuration.update(key, value, vscode.ConfigurationTarget.Global);
    }
  }
}

function createConfigurationChangeEvent(affectedSetting: string): vscode.ConfigurationChangeEvent {
  return {
    affectsConfiguration: (section: string) => section === affectedSetting
  } as vscode.ConfigurationChangeEvent;
}
