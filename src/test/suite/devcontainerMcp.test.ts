import * as assert from 'assert';
import { PassThrough } from 'node:stream';
import {
  buildBwrapExecArgs,
  classifyBwrapFailure,
  DEVCONTAINER_BASH_TOOL_NAME,
  DevcontainerMcpServer,
  parseMcpServerArgs,
  resolveToolCwd,
  runProcess,
  truncateOutputTail,
  validateCacheDir
} from '../../devcontainer/mcpCore';

suite('Devcontainer MCP server (unit)', () => {
  test('parseMcpServerArgs parses flags and rejects missing --local-folder', () => {
    const config = parseMcpServerArgs([
      '--local-folder',
      '/home/dev/proj',
      '--cache-dir',
      'go',
      '--cache-dir',
      '.cache/go-build',
      '--timeout-seconds',
      '120',
      '--container-name',
      '/my_dev'
    ]);

    assert.strictEqual(config.localFolder, '/home/dev/proj');
    assert.deepStrictEqual(config.cacheDirs, ['go', '.cache/go-build']);
    assert.strictEqual(config.maxTimeoutSeconds, 120);
    assert.strictEqual(config.containerName, 'my_dev');

    assert.throws(() => parseMcpServerArgs([]), /Missing required --local-folder/);
    assert.throws(
      () => parseMcpServerArgs(['--local-folder', '/repo', '--timeout-seconds', '0']),
      /Invalid --timeout-seconds/
    );
  });

  test('validateCacheDir allows paths inside $HOME and rejects traversal or outside paths', () => {
    const home = '/home/devuser';
    assert.strictEqual(validateCacheDir('go', home), '/home/devuser/go');
    assert.strictEqual(
      validateCacheDir('.cache/go-build', home),
      '/home/devuser/.cache/go-build'
    );
    assert.strictEqual(validateCacheDir('~/npm', home), '/home/devuser/npm');
    assert.strictEqual(
      validateCacheDir('/home/devuser/.cargo', home),
      '/home/devuser/.cargo'
    );

    for (const bad of [
      '',
      '~',
      '~/',
      '/home/devuser',
      '../.ssh',
      'go/../../.ssh',
      '/etc/passwd',
      '/var/run/docker.sock',
      'go\0bad'
    ]) {
      assert.throws(() => validateCacheDir(bad, home), `Expected rejection for "${bad}"`);
    }
  });

  test('resolveToolCwd allows workspace subdirs and rejects escapes', () => {
    assert.strictEqual(resolveToolCwd('/workspaces/app', undefined), '/workspaces/app');
    assert.strictEqual(
      resolveToolCwd('/workspaces/app', 'services/api'),
      '/workspaces/app/services/api'
    );
    assert.strictEqual(
      resolveToolCwd('/workspaces/app', '/workspaces/app/pkg'),
      '/workspaces/app/pkg'
    );

    assert.throws(() => resolveToolCwd('/workspaces/app', '../secret'));
    assert.throws(() => resolveToolCwd('/workspaces/app', '/etc'));
  });

  test('buildBwrapExecArgs builds exact docker exec + bwrap + setpriv argument vector', () => {
    const args = buildBwrapExecArgs({
      containerId: 'abc123',
      remoteUser: 'devuser',
      userHome: '/home/devuser',
      uid: 1000,
      gid: 1000,
      containerWorkspace: '/workspaces/proj',
      cwd: '/workspaces/proj/api',
      hasDockerSock: true,
      existingCacheDirs: ['/home/devuser/go', '/home/devuser/.npm'],
      command: 'go test ./...'
    });

    assert.deepStrictEqual(args, [
      'exec',
      '-u',
      'root',
      '-i',
      'abc123',
      'bwrap',
      '--ro-bind',
      '/',
      '/',
      '--dev',
      '/dev',
      '--proc',
      '/proc',
      '--tmpfs',
      '/tmp',
      '--tmpfs',
      '/home/devuser',
      '--ro-bind',
      '/dev/null',
      '/var/run/docker.sock',
      '--bind',
      '/workspaces/proj',
      '/workspaces/proj',
      '--bind',
      '/home/devuser/go',
      '/home/devuser/go',
      '--bind',
      '/home/devuser/.npm',
      '/home/devuser/.npm',
      '--chdir',
      '/workspaces/proj/api',
      '--die-with-parent',
      '--new-session',
      '--',
      'setpriv',
      '--reuid',
      '1000',
      '--regid',
      '1000',
      '--clear-groups',
      '--inh-caps',
      '-all',
      '--ambient-caps',
      '-all',
      '--bounding-set',
      '-all',
      '--no-new-privs',
      '--',
      'env',
      'HOME=/home/devuser',
      'USER=devuser',
      'bash',
      '-lc',
      'go test ./...'
    ]);
  });

  test('truncateOutputTail preserves tail and honors disableTruncation', () => {
    const input = 'A'.repeat(100) + 'TAIL_MARKER';
    const truncated = truncateOutputTail(input, 30, false);
    assert.strictEqual(truncated.truncated, true);
    assert.ok(truncated.text.includes('Output truncated'));
    assert.ok(truncated.text.endsWith('TAIL_MARKER'));

    const full = truncateOutputTail(input, 30, true);
    assert.strictEqual(full.truncated, false);
    assert.strictEqual(full.text, input);
  });

  test('classifyBwrapFailure returns fail-closed diagnostics for missing or blocked bwrap', () => {
    const missing = classifyBwrapFailure(
      126,
      'OCI runtime exec failed: exec: "bwrap": executable file not found in $PATH'
    );
    assert.ok(missing && missing.includes('bubblewrap'));

    const blocked = classifyBwrapFailure(
      1,
      'bwrap: Creating new namespace failed: Operation not permitted'
    );
    assert.ok(blocked && blocked.includes('failed closed'));

    assert.strictEqual(classifyBwrapFailure(1, 'go: build failed'), undefined);
  });

  test('DevcontainerMcpServer handles initialize, tools/list, tools/call, and notifications/cancelled', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const responses: Array<Record<string, unknown>> = [];
    let outBuf = '';
    const waiters: Array<() => void> = [];

    output.setEncoding('utf8');
    output.on('data', (chunk: string) => {
      outBuf += chunk;
      let idx = outBuf.indexOf('\n');
      while (idx !== -1) {
        const line = outBuf.slice(0, idx).trim();
        outBuf = outBuf.slice(idx + 1);
        if (line) {
          responses.push(JSON.parse(line) as Record<string, unknown>);
          waiters.splice(0).forEach((fn) => fn());
        }
        idx = outBuf.indexOf('\n');
      }
    });

    const waitForResponseCount = async (count: number) => {
      while (responses.length < count) {
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
    };

    const server = new DevcontainerMcpServer(async (args, signal) => {
      if (args.command === 'slow') {
        const result = await runProcess(
          process.execPath,
          ['-e', 'setTimeout(() => {}, 30000)'],
          { timeoutMs: 30_000, signal }
        );
        return {
          isError: result.cancelled,
          text: result.cancelled ? 'Command cancelled.' : 'done'
        };
      }
      return { isError: false, text: `Exit code: 0\n\nran: ${args.command}` };
    }, output);

    server.attach(input);

    // 1. initialize
    input.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05' }
      }) + '\n'
    );
    await waitForResponseCount(1);
    assert.strictEqual(responses[0].id, 1);

    // 2. tools/list
    input.write(
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n'
    );
    await waitForResponseCount(2);
    const toolsResult = responses[1].result as { tools: Array<{ name: string }> };
    assert.strictEqual(toolsResult.tools[0].name, DEVCONTAINER_BASH_TOOL_NAME);

    // 3. tools/call (fast)
    input.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: DEVCONTAINER_BASH_TOOL_NAME,
          arguments: { command: 'echo ok' }
        }
      }) + '\n'
    );
    await waitForResponseCount(3);
    const callResult = responses[2].result as {
      isError: boolean;
      content: Array<{ text: string }>;
    };
    assert.strictEqual(callResult.isError, false);
    assert.ok(callResult.content[0].text.includes('ran: echo ok'));

    // 4. tools/call cancelled via notifications/cancelled
    input.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: DEVCONTAINER_BASH_TOOL_NAME,
          arguments: { command: 'slow' }
        }
      }) + '\n'
    );
    await new Promise((r) => setTimeout(r, 80));
    input.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 4 }
      }) + '\n'
    );
    await waitForResponseCount(4);
    const cancelResult = responses[3].result as {
      isError: boolean;
      content: Array<{ text: string }>;
    };
    assert.strictEqual(cancelResult.isError, true);
    assert.ok(cancelResult.content[0].text.includes('cancelled'));

    input.end();
  });
});
