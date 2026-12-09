# 0006 — Tightly couple Tauren with the `pi-sbx` backend

## Status

Accepted

## Context

Tauren currently supports three agent backends behind the `AgentClient` contract: the bundled in-process Pi SDK backend (`PiSdkClient`), an experimental Kward JSON-RPC backend (`KwardClient`), and the Docker Sandboxes backend (`SbxClient`). When the Docker Sandboxes backend was introduced in [decision 0004](./0004-adding-sbx-backend.md), Tauren kept its coupling to `pi-sbx` loose so that the changes could eventually be merged upstream. That loose coupling required keeping all three backends working side by side, shipping a standalone bundled Pi sandbox kit (`resources/sbx-kit/sandbox.yaml`), and exposing a generic `tauren.sbx.commandProvider` setting that could invoke any host executable.

That upstream-compatibility goal no longer reflects how this repository is maintained. The upstream maintainer has not been responding, and this fork is maintained internally for company workflows built around `pi-sbx`, which wraps `sbx` (Docker Sandboxes) to configure and launch company sandboxes. Continuing to maintain the in-process Pi SDK bundle, the Kward adapter, the standalone sandbox kit, and multi-backend branching adds substantial build complexity, test surface, and settings clutter without serving any internal user.

Tightly coupling Tauren to `pi-sbx` lets us remove the unused backends and packaging machinery while keeping the architectural boundary that works well: `pi-sbx command` describes how to create the sandbox, and Tauren manages sandbox creation, inspection, server-mixin attachment, and SSH transport.

## Decision

Tauren will become a `pi-sbx`-only extension. The in-process Pi SDK backend and the Kward backend will be removed, and `SbxClient` will become the only production `AgentClient` implementation.

### Keep the `AgentClient` interface and the command-spec boundary

Although `SbxClient` will be the only runtime backend, Tauren will keep the `AgentClient` interface in `src/agent/clientTypes.ts`. Retaining that boundary allows unit tests for `TaurenChatController`, `TaurenSessionManager`, and related host controllers to inject lightweight in-memory fakes without spawning `sbx`, `pi-sbx`, or SSH processes.

Tauren will also keep the version 1 JSON command specification contract (`PiSbxCommandSpecV1`) rather than delegating container startup to `pi-sbx`. Because Tauren must attach its own server mixin kit (`resources/generated-sbx-kit`) through `--kit` and validate the resulting sandbox workspace and session mounts, the extension needs to compose and execute the `sbx create` invocation itself. `pi-sbx command` remains responsible for describing the base sandbox configuration, and Tauren remains responsible for composing the final `sbx create` arguments, checking prerequisites, inspecting existing sandboxes, and opening the SSH pipe to the in-sandbox server.

### Hardcode `pi-sbx command` with user-configurable arguments

Tauren will replace the generic `tauren.sbx.commandProvider` object setting with a hardcoded executable and subcommand. Whenever Tauren resolves a sandbox specification, it will invoke `pi-sbx` with `command` as the first argument followed by any user-configured arguments, executed directly with `shell: false` in a trusted workspace. Because `pi-sbx` is resolved from `PATH`, the user never configures an arbitrary host executable, and the minimum invocation is always `pi-sbx command`.

Users still need to pass flags to `pi-sbx command` (for example, to select a profile, kit option, or sandbox flavor). To support that without reintroducing shell parsing, Tauren will expose a `tauren.piSbx.commandArgs` setting typed as an array of strings with a default of `[]`. Each array entry is validated to reject NUL characters and passed verbatim after `command`.

### Consolidate sandbox settings under `tauren.piSbx.*`

Removing backend selection lets Tauren simplify its configuration surface and move sandbox settings into the `tauren.piSbx.*` namespace. The extension will remove `tauren.backend`, `tauren.kward.path`, `tauren.sbx.commandProvider`, and `tauren.rejectEditWriteOutsideWorkspace`.

The remaining sandbox settings will be renamed and surfaced in both VS Code Settings and the Settings Face:

- `tauren.piSbx.commandArgs`: an array of additional arguments appended to `pi-sbx command` (default `[]`). In the Settings Face, this setting will provide an editor for the argument list that saves directly to the string array without shell splitting and makes clear that `pi-sbx command` is always prepended.
- `tauren.piSbx.sandboxName`: an optional sandbox name override (default `""`). When empty, Tauren uses `options.name` from `pi-sbx command` or derives the name from the workspace directory basename.
- `tauren.piSbx.storageRoot`: the fallback host directory for sandbox sessions when `pi-sbx command` does not define `PI_CODING_AGENT_SESSION_DIR` (default `"~/.tauren"`).

Because Tauren no longer runs an in-process Pi runtime, `tauren.rejectEditWriteOutsideWorkspace` and `src/sdk/workspaceMutationGuard.ts` have no effect and will be removed. Filesystem isolation is enforced by the Docker Sandbox microVM rather than by an in-process tool wrapper.

### Remove the in-process Pi SDK runtime and the Kward backend

Removing the in-process Pi SDK backend eliminates the extension-host SDK bundle and its build pipeline. The following components will be removed:

- The in-process SDK client and helpers under `src/sdk/` (`piSdkClient.ts`, `piSdkLoader.ts`, `piSdkEventMapper.ts`, `extensionUiBridge.ts`, and `workspaceMutationGuard.ts`).
- The bundled runtime output under `resources/pi-sdk-runtime/` and the build and verification scripts that produce it (`scripts/build-sdk-bundle.js`, `scripts/pi-sdk-peer-runtime.js`, `scripts/verify-pi-sdk-peer-runtime.js`, and `scripts/update-pi-sdk.js`).
- The `@earendil-works/pi-coding-agent` dependency in the root `package.json`. The `sandbox-server` and `shared` packages will continue to pin `@earendil-works/pi-coding-agent` because the in-sandbox server compiles and tests against the Pi SDK contract. `scripts/verify-sandbox-sdk-version.js` will be updated to verify version alignment between `sandbox-server` and `shared` instead of comparing against the removed root lockfile entry.
- The local host Pi session discovery path (`listPiSessions` in `src/sessions/piSessionList.ts`) and backend dispatch in `src/sessions/agentSessionList.ts`, leaving only sandbox session discovery.

Removing the Kward backend eliminates all Kward-specific transport, UI, and memory code:

- The entire `src/kward/` directory and its test suites.
- The `src/agent/memory.ts` module and the 13 `tauren.memory.*` commands contributed in `package.json` and registered in `src/extension.ts`.
- The Kward question surface in `src/webview/kwardQuestion.ts`, along with Kward-specific branches in `src/taurenChatController.ts`, `src/taurenChatViewProvider.ts`, `src/settings/`, `src/commands/slashCommands.ts`, and `src/webview/`.

### Remove the bundled standalone sandbox kit and use a test-only fixture

Because Tauren always obtains its base sandbox specification from `pi-sbx command`, the extension no longer needs to ship a standalone Pi sandbox kit. We will remove `resources/sbx-kit/sandbox.yaml`, the staged `resources/generated-sbx-sandbox` directory, `scripts/sbx-kit-config.json`, `defaultCommandProvider()`, and the `@tauren/bundled-pi-kit` sentinel handling in `src/sbx/commandComposition.ts`. `scripts/build-sandbox-kit.js` will stage only the server mixin (`resources/sbx-kit/mixin.yaml` into `resources/generated-sbx-kit`).

Real-SBX smoke and packaging tests (`scripts/smoke-sbx-kit.js` and `scripts/sandbox-package.sbx.test.js`) still need a runnable base sandbox descriptor so developers and CI can test the staged server mixin without requiring `pi-sbx` to be installed on the host. Those opt-in tests will use a small test-only sandbox fixture under `scripts/fixtures/` (never packaged into the VSIX) that supplies a pinned Pi sandbox descriptor for test execution only.

### Remove host login UI and simplify `/changelog`

Docker Sandboxes and `pi-sbx` manage model credentials on the host outside Tauren, so Tauren never collects API keys or runs OAuth login flows. Instead of keeping a stub `Login` section in the Settings Face that opens a documentation link, we will remove the `login` section from the Settings Face, remove the auth-provider state and login handlers from the webview and controller, and remove `src/sbx/credentials.ts`.

Similarly, `/changelog` (`src/controller/changelogReader.ts`) currently combines `resources/pi-sdk-runtime/CHANGELOG.md` with Tauren's `CHANGELOG.md`. Because `resources/pi-sdk-runtime/` will no longer exist, `/changelog` will be simplified to read and render only Tauren's `CHANGELOG.md`.

### Supersede earlier multi-backend decisions

This decision supersedes [0001 — SDK over RPC](./0001-sdk-over-rpc.md) (the extension host no longer embeds the Pi SDK in-process; the in-sandbox server loads the sandbox's installed Pi SDK instead) and supersedes the multi-backend, generic command-provider, and bundled standalone kit parts of [0004 — Add an SBX backend](./0004-adding-sbx-backend.md). The server protocol, SSH transport, session directory model, and server mixin design from decision 0004 remain in force.

## Consequences

- **Smaller extension and simpler builds.** Dropping `resources/pi-sdk-runtime/` and `resources/generated-sbx-sandbox/` removes the largest generated assets from the VSIX and eliminates the extension-host SDK bundling and peer-shim scripts.
- **Single runtime path.** Controllers, session discovery, settings, slash commands, and webview state no longer branch on three backends, reducing the surface area for regressions and dead code.
- **Hard requirement on `pi-sbx` and a trusted workspace.** Tauren can no longer run without `pi-sbx` on `PATH` or without an open, trusted local workspace folder. Users who previously configured `tauren.sbx.commandProvider`, `tauren.sbx.sandboxName`, or `tauren.sbx.storageRoot` will need to migrate custom flags to `tauren.piSbx.commandArgs` and move any overrides to `tauren.piSbx.sandboxName` or `tauren.piSbx.storageRoot`.
- **Cleaner testing story.** Keeping `AgentClient` preserves fast host unit tests with mock clients, while the test-only sandbox fixture allows opt-in real-SBX verification without coupling test machines to a `pi-sbx` installation.

## Implementation Plan

Implement the change in six small, independently verifiable increments. Run `npm run compile` and `npm test` after each increment so regressions are isolated to the step that introduced them.

### ~~1. Remove the Kward backend and memory commands~~

~~Remove all Kward runtime code, memory commands, and Kward-specific UI so the remaining codebase only deals with Pi-compatible backends.~~

- ~~Delete `src/kward/`, `src/agent/memory.ts`, `src/webview/kwardQuestion.ts`, and the Kward test suites (`src/test/suite/kward*.test.ts`).~~
- ~~Remove the 13 `tauren.memory.*` commands, their command-palette menu entries, `tauren.kward.path`, and the `kward` enum value from `package.json`, `src/extension.ts`, `src/settings/settingsRegistry.ts`, and `src/settings/taurenSettings.ts`.~~
- ~~Remove Kward branches from `src/taurenChatViewProvider.ts`, `src/taurenChatController.ts`, `src/sessions/agentSessionList.ts`, `src/sessions/taurenSessionManager.ts`, `src/commands/slashCommands.ts`, `src/controller/localSlashCommandController.ts`, `src/shared/agentRuntimeLabels.ts`, and `src/webview/`.~~
- ~~**Test gate:** `npm run compile` and `npm test` pass with no remaining `kward` references (`rg -i kward src/ package.json` returns empty).~~

### ~~2. Remove the in-process Pi SDK backend and build pipeline~~

~~Remove `PiSdkClient`, the workspace mutation guard, and the extension-host SDK bundle while preserving `sandbox-server` and `shared` intact.~~

- ~~Delete `src/sdk/`, `resources/pi-sdk-runtime/`, `scripts/build-sdk-bundle.js`, `scripts/pi-sdk-peer-runtime.js`, `scripts/verify-pi-sdk-peer-runtime.js`, `scripts/update-pi-sdk.js`, and the Pi SDK-only tests (`piSdkClient.test.ts`, `piSdkIntegration.test.ts`, `piSdkPeerRuntime.test.ts`, `workspaceMutationGuard.test.ts`).~~
- ~~Remove `@earendil-works/pi-coding-agent` from the root `package.json` `devDependencies`, remove `compile:sdk`, `verify:pi-sdk`, and `update:pi-sdk` from root `package.json` scripts, and update `scripts/verify-sandbox-sdk-version.js` (and its test) to validate version alignment between `sandbox-server` and `shared` instead of the root lockfile.~~
- ~~Remove `tauren.rejectEditWriteOutsideWorkspace` from `package.json`, `src/settings/`, `src/workspace/cwdSafety.ts`, and `src/taurenChatViewProvider.ts`.~~
- ~~Remove `resources/pi-sdk-runtime/` exclusions from `src/diff/sessionDiffTracker.ts` and `.vscodeignore`.~~
- ~~Remove `listPiSessions` and the backend switch in `src/sessions/agentSessionList.ts`, routing session discovery directly to `listSbxSessions`.~~
- ~~**Test gate:** `npm run compile`, `npm run test:shared`, `npm run test:sandbox-server`, and `npm test` pass, and `out/` contains no references to `pi-sdk-runtime`.~~

### ~~3. Remove backend selection, host login UI, and Pi SDK changelog~~

~~Collapse the remaining multi-backend plumbing so Tauren always runs through `SbxClient`, remove login UI, and simplify `/changelog`.~~

- ~~Remove `tauren.backend` and `TaurenBackend` from `package.json`, `src/settings/settingsRegistry.ts`, `src/settings/taurenSettings.ts`, `src/taurenChatViewProvider.ts`, `src/taurenChatController.ts`, `src/sessions/taurenSessionManager.ts`, `src/origin/sessionOriginTracer.ts`, `src/shared/agentRuntimeLabels.ts`, and `src/webview/`.~~
- ~~Remove the `login` section from `src/settings/settingsRegistry.ts`, `src/webview/settings/settingsPane.ts`, `src/webviewProtocol/types.ts`, and `src/taurenChatController.ts`, along with `src/sbx/credentials.ts` and login-only methods on `AgentClient` and `SbxClient` if no callers remain.~~
- ~~Update `src/controller/changelogReader.ts` to read and format only Tauren's `CHANGELOG.md`.~~
- ~~**Test gate:** `npm run compile` and `npm test` pass; Settings Face tests confirm the `login` section is gone and `/changelog` renders Tauren's changelog cleanly.~~

### ~~4. Hardcode `pi-sbx command` and migrate settings to `tauren.piSbx.*`~~

~~Replace the generic command provider with a hardcoded `pi-sbx command` invocation and move all sandbox settings to `tauren.piSbx.*`.~~

- ~~Replace `tauren.sbx.commandProvider`, `tauren.sbx.sandboxName`, and `tauren.sbx.storageRoot` in `package.json`, `src/settings/settingsRegistry.ts`, and `src/settings/taurenSettings.ts` with `tauren.piSbx.commandArgs` (`string[]`, default `[]`), `tauren.piSbx.sandboxName` (`string`, default `""`), and `tauren.piSbx.storageRoot` (`string`, default `"~/.tauren"`).~~
- ~~Update `src/sbx/commandProvider.ts`, `src/sbx/extensionClient.ts`, and `src/sbx/lifecycle.ts` so Tauren always invokes `{ executable: 'pi-sbx', args: ['command', ...commandArgs] }` with `shell: false` in a trusted workspace, while keeping the `commandProvider` function injection seam in `SandboxLifecycleOptions` for unit tests.~~
- ~~Add `tauren.piSbx.commandArgs`, `tauren.piSbx.sandboxName`, and `tauren.piSbx.storageRoot` to the Settings Face (`src/webview/settings/settingsPane.ts`, `src/settings/taurenSettings.ts`, `src/webviewProtocol/types.ts`) so users can edit `pi-sbx command` arguments directly from the sidebar.~~
- ~~Update `src/test/suite/taurenSettings.test.ts`, `src/test/suite/sbxCommandProvider.test.ts`, `src/test/suite/sbxLifecycle.test.ts`, and `src/test/suite/settingsRegistry.test.ts` to cover the new settings and hardcoded invocation.~~
- ~~**Test gate:** `npm run compile` and `npm test` pass; unit tests verify that empty `commandArgs` runs `pi-sbx command`, configured args are appended verbatim without shell parsing, and untrusted workspaces are rejected before spawning `pi-sbx`.~~

### ~~5. Remove the bundled standalone sandbox kit and switch real-SBX tests to a test-only fixture~~

~~Remove the shipped standalone sandbox kit so only the server mixin is built and packaged, while keeping real-SBX tests self-contained.~~

- ~~Delete `resources/sbx-kit/sandbox.yaml`, `scripts/sbx-kit-config.json`, `defaultCommandProvider()` in `src/sbx/commandProvider.ts`, and the `@tauren/bundled-pi-kit` handling in `src/sbx/commandComposition.ts`.~~
- ~~Update `scripts/build-sandbox-kit.js`, `scripts/clean.js`, and `packagedSandboxKits()` in `src/sbx/commandProvider.ts` so only `resources/generated-sbx-kit` (the server mixin) is staged and referenced.~~
- ~~Move the minimal pinned sandbox descriptor used for opt-in real-SBX verification into a test-only fixture under `scripts/fixtures/` and update `scripts/smoke-sbx-kit.js`, `scripts/sbx-kit.test.js`, `scripts/sandbox-package.test.js`, and `scripts/sandbox-package.sbx.test.js` to use that fixture.~~
- ~~**Test gate:** `npm run compile`, `npm run test:sbx-kit`, `npm run test:sandbox-package`, and `npm test` pass; inspecting the packaged VSIX confirms `resources/generated-sbx-kit` is present and `resources/generated-sbx-sandbox` and `resources/pi-sdk-runtime` are absent.~~

### ~~6. Update documentation, ADRs, and run full verification~~

~~Bring repository documentation in line with the single-backend architecture and verify the complete build.~~

- ~~Update the status sections of `docs/decisions/0001-sdk-over-rpc.md` and `docs/decisions/0004-adding-sbx-backend.md` to note that they are superseded by this decision, and add decisions `0004`, `0005`, and `0006` to `docs/.vitepress/config.mts`.~~
- ~~Update `AGENTS.md`, `CHANGELOG.md` (under `## [Unreleased]`), and relevant pages in `docs/development/` and `docs/reference/` to reflect the `pi-sbx`-only architecture and the `tauren.piSbx.*` settings.~~
- ~~**Test gate:** Run `npm run compile`, `npm test`, `npm run analyze`, `npm run docs:build`, and `git diff --check`. On a Docker Sandboxes host outside the sandbox, run `npm run test:all` and manually verify opening a workspace, editing `tauren.piSbx.commandArgs` in the Settings Face, and running a session in the VS Code Extension Host.~~
