# Architecture

Tauren is a VS Code extension with a native sidebar-style webview UI. It connects to the Pi coding agent running inside a Docker Sandbox configured through `pi-sbx`, and keeps transport details behind Tauren's own `AgentClient` contract.

## High-level shape

```text
VS Code extension host
├─ Tauren provider/controller
├─ SbxClient + SandboxLifecycle (pi-sbx command + SSH JSON-RPC)
├─ session, diff, metadata, prompt, and settings services
└─ webview HTML + bundled browser code
```

The extension host owns VS Code integration. The browser webview owns interaction rendering. Pi inside the Docker Sandbox owns agent runtime behavior.

## Extension shell

`src/extension.ts` is intentionally small. It activates commands and views, then delegates real work to the provider and controller layers.

`package.json` defines:

- contributed commands,
- the Tauren Activity Bar view,
- configuration settings,
- keybindings,
- build and test scripts.

## Provider and controller

`src/taurenChatViewProvider.ts` owns VS Code webview/provider integration:

- focus and visibility,
- webview lifecycle,
- workspace `cwd`,
- notifications,
- Tauren session-manager lifecycle.

`src/taurenChatController.ts` owns chat orchestration. Supporting controller code under `src/controller/` handles parsing, type guards, error classification, transcript formatting, local slash commands, Pi lifecycle, and event handling.

## Webview

Browser code lives under `src/webview` and bundles to `resources/webview/chat.js`.

The extension host composes webview HTML in `src/sidebar/chatWebview.ts`; static sidebar CSS lives in `src/sidebar/chatWebviewStyles.ts` and `src/sidebar/styles/`.

## Sessions

Tauren keeps session state separate from VS Code and Pi process details. `src/chat/chatSession.ts` is pure in-memory transcript/session state.

Open-session coordination lives in `src/sessions/taurenSessionManager.ts`, with supporting session view, history, formatting, and client-action helpers under `src/sessions/`.

## Pi transport

Tauren uses a normalized `AgentClient` contract (`src/agent/clientTypes.ts`) for chat orchestration. `SbxClient` (`src/sbx/sbxClient.ts`) is the only production implementation, and unit tests inject lightweight in-memory fakes against the same interface.

Sandbox provisioning, `pi-sbx command` evaluation, SSH transport, and protocol validation live under `src/sbx/`. Shared Pi-compatible event and message helpers live under `src/pi/`, and shared Tauren-facing backend types live under `src/agent/`.

See [ADR 0006](../decisions/0006-tightly-couple-with-pi-sbx.md) for why Tauren runs exclusively through `pi-sbx` and Docker Sandboxes.

## Diff lifecycle

Session diff behavior lives under `src/diff/`. Tauren tracks session-specific changes rather than using Git as the sidebar diff source.

## Shared Node helpers

`shared/` is a private third Node project, installed by the extension and
`sandbox-server/` as the local `@tauren/shared` dependency. It owns pure completion,
component rendering/facades, session tree/summary parsing and origin scanning.
It also owns the shared sandbox wire contract and JSON-RPC framing helpers;
`vscode-jsonrpc` is its runtime dependency. Transport-specific UI hosts remain separate. Conditional exports provide CommonJS
for the extension and ESM for the server; each consumer builds the shared package
first. Install its independent lockfile with `npm ci --prefix shared`.

Consumers import `@tauren/shared` helper subpaths directly; only adapters with
backend-specific behavior remain local. Do not copy helpers between projects. There is no generated source staging step;
`shared/dist` is build output, and installed package artifacts must contain it.

## Sandbox UI and rendering flow

The sketch below shows how Tauren renders Pi tool results and extension UI across the SSH boundary. `SbxClient` connects to the in-sandbox server over framed JSON-RPC using `SandboxLifecycle` and `SbxSshTransport`; see [Sandbox lifecycle and SSH transport](./sbx-lifecycle.md) and [Sandbox AgentClient adapter](./sbx-client.md) for details.

```text
                    shared/ — @tauren/shared
                 One maintained Node library, not a service
                 ┌──────────────────────────────────────┐
                 │ Component → text/image rendering     │
                 │ Tool/custom-message renderers        │
                 │ Theme, keybinding and TUI facades    │
                 │ Composer completion registry         │
                 └────────────┬─────────────┬───────────┘
                     imported │             │ imported
                       as ESM ▼             ▼ as CommonJS
 ┌──────────────────────────────┐   ┌─────────────────────────────────┐
 │ Sandbox                      │   │ Tauren / VS Code host           │
 │                              │   │                                 │
 │ Pi SDK + Pi extensions       │   │ SbxClient + SbxExtensionUiBridge│
 │   │                          │   │                                 │
 │   ├─ Tool/message callbacks  │   │                                 │
 │   │    → shared renderer     │   │                                 │
 │   │    → transcript DTOs ────┼──►│   → transcript presentation     │
 │   │                          │   │                                 │
 │   └─ ctx.ui calls            │   │                                 │
 │        → RemoteExtensionUi ──┼──►│   → dialogs, status, Composer   │
 │        → local components    │   │   → widgets/footer/custom UI    │
 │                  ▲           │   │                │                │
 │                  │           │   │                ▼                │
 │      ui.render request ◄─────┼───┤ Layout dimensions               │
 │      shared render helper    │   │                                 │
 │      text/image blocks ──────┼──►│ Webview draws the surface       │
 │                  ▲           │   │                │                │
 │      input/focus/dispose ◄───┼───┤ Keyboard and surface lifecycle  │
 │      handleInput / cleanup   │   │                                 │
 │      redraw notification ────┼──►│ Request another render          │
 └──────────────────────────────┘   └─────────────────────────────────┘
                   Boundary: framed JSON-RPC over SSH stdio
```

There are two rendering paths:

- **Transcript:** Pi tool/custom-message callbacks return components. Shared
  helpers render them beside Pi and attach `body`, optional `expandedBody`, and
  `code` presentation fields to tool/message events. Original SDK content remains
  available. Restored custom messages are rendered afresh from Pi history.
- **Interactive surfaces:** `RemoteExtensionUi` retains widget/footer/custom
  components under opaque surface IDs. The host supplies dimensions via
  `ui.render`; the server returns ANSI-styled text lines and optional text/image
  blocks. Input returns to the component; invalidation asks the host to redraw.
  A surface is not a captured Pi terminal screen or remotely executed HTML.

Dialogs use reverse requests and host responses; status, notifications and
Composer changes use UI-intent notifications. Completion factories and cached
suggestions remain beside Pi; the host exchanges text/cursor positions, suggestion
labels, opaque item IDs and applied text/cursor results.

Each JSON-RPC request names a handler already registered by the receiving
process and supplies data for it. For example, the host sends dimensions to the
sandbox’s `ui.render` handler, while the sandbox sends choices to the host’s
`ui.select` handler. The requests do not carry JavaScript functions. Pi extension
components, render callbacks, and custom `done(value)` results stay inside the
Pi process. The host handles display and user input.
`shared/` supplies code to both processes; it neither connects them nor owns UI
lifetimes. The host-specific UI hosts and `RemoteExtensionUi` therefore remain
separate implementations.

## Build outputs

- Extension host TypeScript compiles to `out/`.
- The standalone `devcontainer_bash` stdio MCP server bundles into a single
  self-contained `out/devcontainerMcp.js` via `npm run compile:devcontainer-mcp`.
- Shared Node helpers compile to `shared/dist/cjs` and `shared/dist/esm`.

## Real-Docker and Multipass Remote - SSH test suites

In addition to fast Mocha unit tests (`npm test`), Tauren includes real-Docker
and Multipass Remote - SSH integration suites that exercise devcontainer
discovery, OpenSSH asset staging, `bubblewrap` isolation, and `sbx mcp`
registration against live containers and a Linux VM:

- `npm run test:docker:discovery` and `npm run test:docker:mcp` run real
  labeled containers against the local Docker daemon to verify the local
  devcontainer path.
- `npm run test:multipass` launches or reuses a named Ubuntu Multipass VM
  (`tauren-remote-test`) using an isolated temporary OpenSSH config
  (`-F <temp-config>`) and runs the transport, discovery, `bwrap` isolation,
  and MCP bridge tests sequentially over real OpenSSH. Per-test containers,
  MCP registrations, and temporary files are removed in each test's `finally`
  block while the VM itself is retained by default (set
  `TAUREN_MULTIPASS_KEEP_VM=0` to purge the VM on disposal).
- `npm run test:all` runs the full suite, including unit tests, sandbox
  packaging checks, local Docker tests, and Multipass Remote - SSH tests.
- Browser webview bundle outputs to `resources/webview/chat.js`.
- The SBX server mixin builds to `resources/generated-sbx-kit/`, with only bundled
  server, shared, and JSON-RPC code under `files/home/.tauren/server/`. Its entrypoints
  are `dist/main.js` and the installed-Pi resolver `dist/sandboxPi.js`; no second
  SDK runtime, SDK assets, Jiti, extension peer shims, or standalone sandbox kit
  are packaged into the VSIX.
- Documentation builds to `docs/.vitepress/dist/`, which is ignored.

### Sandbox Pi ownership

The packaged resolver uses the first executable `pi` on sandbox `PATH`, follows
its symlink with `realpath`, and walks ancestors to the package named
`@earendil-works/pi-coding-agent`. It imports that installation's public root SDK
export (`exports['.'].import`, or a string root export), not the CLI or private
SDK files. An unusable first Pi fails explicitly; there is no server-owned SDK
fallback. Assets, Jiti and extension peers keep their existing package layout and
module identity unchanged.

Server metadata `sandboxPiSdkVersion` records the build compatibility baseline:
stable major/minor must match, patches may differ, and prereleases must match
exactly. The imported SDK's `VERSION` must also match its package metadata. The
handshake reports this actual loaded version, never merely the expected baseline.
Standalone development and subprocess tests still use the server's pinned SDK.
The passing extracted-VSIX gate instead provisions an independent installed Pi
tree outside the checkout, exposes its correct CLI via an isolated `PATH` symlink,
and verifies missing/incompatible Pi failures and real SDK behavior.

## Design rule

Keep ownership boundaries clear. Extension-host code owns VS Code integration, browser code owns DOM interaction, and Pi inside the Docker Sandbox remains the source of truth for agent runtime behavior.

Controller and UI code depend on `AgentClient` and `AgentEvent` rather than concrete wire shapes, so `SbxClient` normalizes sandbox events before they reach the controller and tests can inject lightweight fake clients.
