import * as assert from 'assert';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { resolveSessionDiffLabelUri } from '../../diff/sessionDiffViewer';
import { createTraceOriginInputs } from '../../origin/originPromptContext';
import { createPromptContextFromEditor } from '../../prompt/editorContext';
import { parseDroppedPromptImageUri } from '../../prompt/imageAttachmentFactory';
import { WorkspacePathMapper } from '../../workspace/workspacePathMapper';
import {
  isUriInsideWorkspace,
  resolveWorkspaceFileUri,
  resolveWorkspaceFileUriInFolders,
  resolveWorkspaceImageUri
} from '../../workspace/workspaceUris';

const devContainerHex = Buffer.from(
  JSON.stringify({ hostPath: '/home/dev/project' }),
  'utf8'
).toString('hex');

suite('WorkspacePathMapper', () => {
  const topologies = [
    {
      name: 'local file:// workspace',
      workspaceUri: vscode.Uri.file('/Users/dev/project'),
      sandboxHostRoot: '/Users/dev/project',
      expectedRemote: false
    },
    {
      name: 'Remote - SSH (ssh-remote+<host>) workspace',
      workspaceUri: vscode.Uri.parse(
        'vscode-remote://ssh-remote+devbox/home/dev/project'
      ),
      sandboxHostRoot: '/home/dev/project',
      expectedRemote: true
    },
    {
      name: 'local devcontainer (dev-container+<hex>) workspace',
      workspaceUri: vscode.Uri.parse(
        `vscode-remote://dev-container+${devContainerHex}/workspaces/project`
      ),
      sandboxHostRoot: '/Users/dev/project',
      expectedRemote: true
    },
    {
      name: 'Remote - SSH + devcontainer (dev-container+<hex>@ssh-remote+<host>) workspace',
      workspaceUri: vscode.Uri.parse(
        `vscode-remote://dev-container+${devContainerHex}@ssh-remote+devbox/workspaces/project`
      ),
      sandboxHostRoot: '/home/dev/project',
      expectedRemote: true
    }
  ];

  for (const topology of topologies) {
    test(`round-trips paths for ${topology.name}`, () => {
      const mapper = new WorkspacePathMapper({
        workspaceUri: topology.workspaceUri,
        sandboxHostRoot: topology.sandboxHostRoot
      });

      assert.strictEqual(mapper.isRemote, topology.expectedRemote);

      const relativePath = 'src/nested/file with spaces.ts';
      const sandboxPath = path.posix.join(topology.sandboxHostRoot, relativePath);
      const expectedUri = vscode.Uri.joinPath(
        topology.workspaceUri,
        'src',
        'nested',
        'file with spaces.ts'
      );

      // Sandbox absolute path -> workspace URI -> sandbox absolute path.
      const mappedFromAbs = mapper.sandboxPathToUri(sandboxPath);
      assert.strictEqual(mappedFromAbs?.toString(), expectedUri.toString());
      assert.strictEqual(mapper.uriToSandboxPath(mappedFromAbs!), sandboxPath);
      assert.strictEqual(mapper.uriToRelativePath(mappedFromAbs!), relativePath);

      // Sandbox relative path -> workspace URI -> sandbox absolute path.
      const mappedFromRel = mapper.sandboxPathToUri(relativePath);
      assert.strictEqual(mappedFromRel?.toString(), expectedUri.toString());
      assert.strictEqual(mapper.sandboxPathToRelativePath(sandboxPath), relativePath);
      assert.strictEqual(mapper.isUriInsideWorkspace(expectedUri), true);
      assert.strictEqual(mapper.isSandboxPathInsideWorkspace(sandboxPath), true);

      // Workspace root itself round-trips cleanly.
      assert.strictEqual(
        mapper.sandboxPathToUri(topology.sandboxHostRoot)?.toString(),
        topology.workspaceUri.toString()
      );
      assert.strictEqual(
        mapper.uriToSandboxPath(topology.workspaceUri),
        topology.sandboxHostRoot
      );
      assert.strictEqual(mapper.uriToRelativePath(topology.workspaceUri), '');
    });

    test(`rejects path traversal and outside paths for ${topology.name}`, () => {
      const mapper = new WorkspacePathMapper({
        workspaceUri: topology.workspaceUri,
        sandboxHostRoot: topology.sandboxHostRoot
      });

      const siblingRoot = `${topology.sandboxHostRoot}-other/file.ts`;
      const parentFile = path.posix.resolve(topology.sandboxHostRoot, '../secret.txt');

      assert.strictEqual(mapper.sandboxPathToUri('../secret.txt'), undefined);
      assert.strictEqual(mapper.sandboxPathToUri('src/../../secret.txt'), undefined);
      assert.strictEqual(mapper.sandboxPathToUri(siblingRoot), undefined);
      assert.strictEqual(mapper.sandboxPathToUri(parentFile), undefined);
      assert.strictEqual(mapper.sandboxPathToUri('/etc/passwd'), undefined);
      assert.strictEqual(mapper.sandboxPathToUri('https://example.com/a.ts'), undefined);
      assert.strictEqual(mapper.sandboxPathToUri(''), undefined);

      // URI path traversal outside the workspace root.
      const escapedUri = topology.workspaceUri.with({
        path: `${topology.workspaceUri.path}/../secret.txt`
      });
      assert.strictEqual(mapper.uriToSandboxPath(escapedUri), undefined);
      assert.strictEqual(mapper.isUriInsideWorkspace(escapedUri), false);

      // Sibling directory prefix collision on URI side.
      const siblingUri = topology.workspaceUri.with({
        path: `${topology.workspaceUri.path}-other/file.ts`
      });
      assert.strictEqual(mapper.uriToSandboxPath(siblingUri), undefined);
      assert.strictEqual(mapper.isUriInsideWorkspace(siblingUri), false);
    });
  }

  test('rejects scheme and authority mismatches across remote workspaces', () => {
    const remoteUri = vscode.Uri.parse(
      `vscode-remote://dev-container+${devContainerHex}@ssh-remote+devbox/workspaces/project`
    );
    const mapper = new WorkspacePathMapper({
      workspaceUri: remoteUri,
      sandboxHostRoot: '/home/dev/project'
    });

    // Local file:// URI with the same path must not match a remote workspace.
    const localFileUri = vscode.Uri.file('/workspaces/project/src/app.ts');
    assert.strictEqual(mapper.uriToSandboxPath(localFileUri), undefined);
    assert.strictEqual(mapper.isUriInsideWorkspace(localFileUri), false);
    assert.strictEqual(mapper.sandboxPathToUri(localFileUri.toString()), undefined);

    // Different remote authority must not match.
    const otherHostUri = vscode.Uri.parse(
      'vscode-remote://ssh-remote+otherbox/workspaces/project/src/app.ts'
    );
    assert.strictEqual(mapper.uriToSandboxPath(otherHostUri), undefined);
    assert.strictEqual(mapper.sandboxPathToUri(otherHostUri.toString()), undefined);
  });

  test('routes workspaceUris, editorContext, Trace Origin, and dropped images through mapper', () => {
    const workspaceUri = vscode.Uri.parse(
      `vscode-remote://dev-container+${devContainerHex}@ssh-remote+devbox/workspaces/project`
    );
    const mapper = new WorkspacePathMapper({
      workspaceUri,
      sandboxHostRoot: '/home/dev/project'
    });

    // Clickable file links and workspace images.
    const fileUri = resolveWorkspaceFileUri('/home/dev/project/src/index.ts', mapper);
    assert.strictEqual(
      fileUri?.toString(),
      vscode.Uri.joinPath(workspaceUri, 'src', 'index.ts').toString()
    );
    assert.strictEqual(isUriInsideWorkspace(fileUri!, mapper), true);

    const imageUri = resolveWorkspaceImageUri('docs/diagram.png?v=1#top', mapper);
    assert.strictEqual(
      imageUri?.toString(),
      vscode.Uri.joinPath(workspaceUri, 'docs', 'diagram.png').toString()
    );

    // Remote workspace folders work directly in resolveWorkspaceFileUriInFolders.
    const sshFolderUri = vscode.Uri.parse(
      'vscode-remote://ssh-remote+devbox/home/dev/project'
    );
    const resolvedInFolders = resolveWorkspaceFileUriInFolders('src/app.ts', [
      { uri: sshFolderUri }
    ]);
    assert.strictEqual(
      resolvedInFolders?.toString(),
      vscode.Uri.joinPath(sshFolderUri, 'src', 'app.ts').toString()
    );

    // Prompt context and Trace Origin use relative path and canonical sandbox-host path.
    const fakeDocument = {
      uri: fileUri!,
      languageId: 'typescript',
      getText: () => ''
    } as unknown as vscode.TextDocument;
    const fakeEditor = {
      document: fakeDocument,
      selections: []
    } as unknown as vscode.TextEditor;

    const context = createPromptContextFromEditor(fakeEditor, mapper);
    assert.strictEqual(context.length, 1);
    assert.strictEqual(context[0].path, 'src/index.ts');

    const traceInputs = createTraceOriginInputs(context, fakeDocument, mapper);
    assert.strictEqual(traceInputs.length, 1);
    assert.strictEqual(traceInputs[0].path, 'src/index.ts');
    assert.strictEqual(traceInputs[0].absolutePath, '/home/dev/project/src/index.ts');

    // Dropped image paths inside sandbox host map to the remote workspace URI.
    const droppedRemote = parseDroppedPromptImageUri(
      '/home/dev/project/docs/diagram.png',
      mapper
    );
    assert.strictEqual(
      droppedRemote?.toString(),
      vscode.Uri.joinPath(workspaceUri, 'docs', 'diagram.png').toString()
    );

    // Dropped local laptop image outside sandbox host still falls back to file:// URI.
    const droppedLocal = parseDroppedPromptImageUri(
      '/Users/laptop/Desktop/screenshot.png',
      mapper
    );
    assert.strictEqual(
      droppedLocal?.toString(),
      vscode.Uri.file('/Users/laptop/Desktop/screenshot.png').toString()
    );

    // Session Changes diff label URIs resolve to the remote workspace URI.
    const diffLabelUri = resolveSessionDiffLabelUri(
      { path: 'src/index.ts', absolutePath: '/home/dev/project/src/index.ts' },
      (filePath) => mapper.sandboxPathToUri(filePath)
    );
    assert.strictEqual(
      diffLabelUri.toString(),
      vscode.Uri.joinPath(workspaceUri, 'src', 'index.ts').toString()
    );
  });
});
