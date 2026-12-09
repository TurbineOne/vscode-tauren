# Pi Integration

Tauren connects to Pi running inside a Docker Sandbox provisioned through `pi-sbx`. The in-sandbox server (`sandbox-server/`) loads the sandbox's installed `@earendil-works/pi-coding-agent` SDK directly and exposes it to the VS Code extension host over framed JSON-RPC on SSH standard I/O.

## Why in-sandbox SDK over SSH

Tauren originally ran an external `pi` CLI in RPC mode, and later embedded the Pi SDK directly in the VS Code extension host (see [ADR 0001](../decisions/0001-sdk-over-rpc.md)). Moving Pi into a Docker Sandbox preserves live access to Pi's SDK state, session tree, model metadata, and extension UI hooks while isolating tool execution inside a microVM. See [ADR 0004](../decisions/0004-adding-sbx-backend.md) and [ADR 0006](../decisions/0006-tightly-couple-with-pi-sbx.md) for the full architecture decisions.

## Runtime ownership

Pi inside the sandbox owns:

- provider and model state,
- session state and JSONL persistence,
- tool execution,
- skills, prompts, themes, and extensions,
- tree navigation,
- runtime settings.

Tauren on the VS Code host owns:

- VS Code integration,
- webview rendering,
- sandbox provisioning via `pi-sbx command` and `sbx`,
- session switching UI,
- local slash commands,
- prompt context attachment,
- session diff tracking and per-change diff review,
- diagnostics presentation.

## Key integration files

- `src/sbx/sbxClient.ts`: implements `AgentClient` over SSH JSON-RPC.
- `src/sbx/lifecycle.ts`: runs `pi-sbx command`, composes `sbx create` with the Tauren server mixin, inspects or creates the sandbox, and opens the SSH connection.
- `src/extensionUi/sbxExtensionUi.ts`: bridges reverse JSON-RPC UI requests and notifications into Tauren's VS Code and webview UI hosts.
- `src/pi/eventMapper.ts`, `src/pi/messageContent.ts`, and `src/pi/types.ts`: shared Pi event and message helpers.
- `sandbox-server/`: the in-sandbox JSON-RPC server that loads the sandbox's installed Pi SDK via `dist/sandboxPi.js`.

## Sandbox server project and tests

The private `sandbox-server/` npm project owns the in-sandbox server and its standalone tests. Install its independent lockfile with `npm ci --prefix sandbox-server`, then build and test it with:

```sh
npm run compile:sandbox-server
npm run test:sandbox-server
```

`scripts/verify-sandbox-sdk-version.js` checks that `@earendil-works/pi-coding-agent` in `sandbox-server/` and `shared/` share the same release line (stable major/minor must match; patch differences are allowed). Offline end-to-end client integration tests in `src/test/suite/sbxClient.test.ts` run the real `sandbox-server` with scripted offline extensions and no external credentials.

## Startup behavior

Tauren starts the sandbox server connection in the background when the sidebar opens, the webview becomes ready, the view receives focus, or the view becomes visible. This keeps model and context metadata available before the first prompt.

Tauren requires an open, trusted local workspace folder and mounts that canonical workspace path directly into the sandbox.

## Event mapping

Pi runtime events arrive over JSON-RPC and are mapped into Tauren UI actions:

- `agent_start` means the session is busy.
- `agent_end` means the session is idle.
- assistant text streams through `message_update` text deltas.

## Extension UI bridge

Pi extensions inside the sandbox call Pi's `ctx.ui` API. `sandbox-server` forwards those calls over SSH JSON-RPC to `SbxExtensionUiBridge` (`src/extensionUi/sbxExtensionUi.ts`), which maps them into VS Code dialogs and sidebar surfaces.

```text
Pi extension intent (in sandbox)
→ Pi ctx/ui API
→ sandbox-server RemoteExtensionUi (JSON-RPC over SSH)
→ SbxExtensionUiBridge (host)
→ VS Code / webview surface
```

This keeps Pi extensions runtime-agnostic so plugins never depend on VS Code-specific APIs.

### Composer autocomplete

Tauren supports Pi’s `ctx.ui.addAutocompleteProvider()` contract in the composer. Providers are stacked in registration order: the most recently registered factory wraps the current chain. An extension can return its own items, delegate to the current provider, and delegate `applyCompletion()` for ordinary insertion behavior.

Tauren supplies the base `@` workspace-file provider, so extensions should delegate when they do not handle the current syntax. Registered `triggerCharacters` are unioned and drive automatic composer requests at token boundaries; `shouldTriggerFileCompletion()` can suppress only automatic file completion. Provider results are applied by the extension host, allowing custom multiline text and cursor placement. TUI-only custom editor components remain unsupported.
