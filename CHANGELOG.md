# Changelog

## [Unreleased]

## [0.4.1] - 2026-12-13

- Fix Remote - SSH and devcontainer sandbox startup by resolving the remote user's login-shell `PATH` over OpenSSH, registering Pi's built-in `mcp`, `codemode`, and `tool-search` extensions in `sandbox-server`, expanding `${localEnv:VAR}` placeholders in devcontainer `remoteUser` metadata, fixing `TaurenChatViewProvider`'s workspace provider detection so devcontainer discovery and MCP attachment run in production, and hashing `sandbox-server` dist chunks in `build-manifest.json` so remote kit staging updates reliably.

## [0.4.0] - 2026-12-13

- Add support for local devcontainers, Remote - SSH workspaces, and Remote - SSH devcontainers by running Tauren in the UI extension host (`extensionKind: ["ui"]`), translating paths between the sandbox host and `vscode-remote://` URIs, executing `pi-sbx`, `sbx`, Docker discovery, and session operations over OpenSSH when targeting a Remote - SSH host, and attaching a `bubblewrap`-isolated `devcontainer_bash` MCP bridge per sandbox (`tauren.devcontainer.enableBashMcp`, `tauren.devcontainer.cacheDirs`, `tauren.devcontainer.commandTimeoutSeconds`).
- Tightly couple Tauren to the `pi-sbx` Docker Sandboxes backend and remove the bundled in-process Pi SDK backend, the experimental Kward backend, Kward memory commands, host login UI, and the bundled standalone sandbox kit.
- Replace `tauren.backend`, `tauren.kward.path`, `tauren.rejectEditWriteOutsideWorkspace`, `tauren.sbx.commandProvider`, `tauren.sbx.sandboxName`, and `tauren.sbx.storageRoot` with `tauren.piSbx.commandArgs`, `tauren.piSbx.sandboxName`, and `tauren.piSbx.storageRoot`. Tauren now always invokes `pi-sbx command` with any configured `tauren.piSbx.commandArgs` appended verbatim in a trusted workspace, and exposes an argument-list editor in the Settings Face.
- Simplify `/changelog` to display Tauren's changelog directly now that the in-process Pi SDK bundle has been removed.

## [0.3.3] - 2026-12-06

- Fix `@` file completions in the Composer. The Composer now displays returned suggestions instead of getting stuck on “Finding suggestions…”.
- Include the sandbox server’s exit status and standard error in integration test failures when the connection closes before a reply.

## [0.3.2] - 2026-12-01

- Update the Composer context usage indicator to show total context tokens alongside the percentage and color both values together by token count. Token counts are rounded to one decimal place in `k` below one million (such as `0% (0.5k)` or `16% (42.7k)`) and switch to `M` at one million and above (such as `60% (1.2M)`), while both parts of the label appear green from `0` through `200k` tokens, yellow above `200k` through `250k`, and red above `250k` instead of changing color by percentage.

- Replace Chat Lane and Composer startup placeholder caches with animated loading indicators while a session connects and loads its initial runtime state. New and restarted sessions no longer display cached context usage, model labels, startup resources, or extension Footer and widget placeholders from earlier sessions while waiting for backend initialization, such as the Docker Sandboxes (`sbx`) handshake.

## [0.3.1] - 2026-11-26

- Add multi-session selection and bulk deletion in the Session List Lane. Hovering a session row reveals a checkbox next to its `...` menu button, and checking one or more sessions switches the list header into a bulk action bar with `Select all` (or `Select visible` when search or filters are active), `Clear`, and `Delete` using a single confirmation prompt.

- Refresh the Welcome to Tauren startup resource sections, such as `[Skills]`, whenever a new session or restarted backend finishes loading its startup resources instead of keeping the first session's cached list until an explicit `/reload`.

## [0.3.0] - 2026-11-26

- Add opt-in per-change pre-apply diff review (`tauren.review.perChangeDiffEnabled`) for both the bundled Pi SDK and Docker Sandboxes (`sbx`) backends. When enabled, each proposed `edit`, `write`, or `hashline_edit` opens in a native VS Code diff editor where you can accept, reject, steer the model with feedback, auto-approve the rest of the session, or close the diff tab to approve.

## [0.2.0] - 2026-11-23

- Fall back to permanent session deletion when Trash is unavailable, such as in Remote - SSH workspaces where VS Code's remote filesystem provider does not support Trash, instead of failing with a Trash provider error.
- Expose Tauren's ANSI theme facade on `ctx.ui.theme` in both the bundled Pi runtime and the Docker Sandboxes server, and initialize Pi's built-in theme in the sandbox server so Pi extensions such as `pi-show-diffs` can style status text and settings views without failing on `ctx.ui.theme.fg`.
- Rewrite `tauren.sbx.commandProvider` to consume the structured `pi-sbx command` Version 1 JSON specification and use provider-defined configuration values, such as `options.name`, `PI_CODING_AGENT_SESSION_DIR`, and `PI_CODING_AGENT_DIR`, instead of Tauren's generated defaults.
- Ensure host `sessions` and `PI_CODING_AGENT_DIR` directories exist before launching Docker Sandboxes rather than creating them inside the sandbox server, and improve startup error reporting when an existing sandbox lacks the Tauren server kit.
- Configure Pi's `CONNECT`-tunneling HTTP proxy dispatcher in the Docker Sandboxes server and emit `model_catalog_updated` after background catalog refreshes so proxy-authenticated and dynamically discovered models appear in the model picker.

## [0.1.1] - 2026-11-20

- Reduce the VSIX package size by excluding development-only dependencies while retaining the bundled Pi runtime, syntax highlighting, and sandbox kits.

## [0.1.0] - 2026-11-20

- Add an experimental Docker Sandboxes backend for Pi. Tauren lists sessions from the sandbox’s host store, links to Docker’s credential setup, and reconnects with `/reload` without replaying prompts.

- Add the internal SBX lifecycle service and per-client framed SSH transport, with bounded startup/shutdown and offline fixture coverage. Production SBX inspection-schema verification remains outstanding.

### Changed

- Provide whisper.cpp with a German-English software-development vocabulary prompt to improve transcription of technical terms such as “git commit.”
- Made the `/reload` progress message neutral for both Pi and Kward backends.
- Show all Pi-known models for authenticated providers in Tauren's model controls so newly bundled models appear without Tauren allowlist updates.
- Updated the bundled Pi SDK to 0.80.10 and migrated Tauren's model and authentication bridge to Pi's ModelRuntime API.
- Bundled the Pi SDK runtime inside `resources/pi-sdk-runtime` so Pi resolves its own package assets without setting `PI_PACKAGE_DIR` in the extension-host process (avoids leaking the override to `pi` spawned via the bash tool).
- Preserve a user-provided `PI_PACKAGE_DIR` for standalone Pi invocations while using the bundled runtime by default.
- Reduced extension-host memory use by removing a redundant in-memory cache for Session List Lane metadata.

### Fixed

- Reject stale or canceled completion results and handles after newer requests or Pi resets.
- Keep settings scroll position during background refreshes so voice downloads do not interrupt scrolling.
- Match Kward reasoning-effort choices to each provider and model, including Codex-specific `none` and `max` levels.
- Reduce hands-free transcription of non-speech noise by tightening whisper.cpp's no-speech decoding behavior.
- Increase the default hands-free silence wait to 3 seconds and add a 4-second option for longer pauses.
- Honor the voice transcript action setting in hands-free mode, including submitting transcripts after transcription.
- Dock normal Pi Custom UI Surfaces in place of the Composer so permission prompts no longer cover Transcript Entries, while preserving explicitly requested overlays.
- Let custom Pi tool entries reveal their complete arguments separately from tool output.
- Report Pi extension load failures in a dedicated Tauren Extensions output channel.
- Open file-path Markdown links in the transcript, including line, column, and line-range references.
- Keep Pi SDK peer-runtime verification aligned with the packaged runtime layout.
- Remove legacy SDK build artifacts before packaging incremental builds.
- Show Pi provider errors, including Codex transport failures, in the transcript.
- Bundle Pi OAuth flows so stored Codex credentials can resolve in Tauren.
- Support Pi's `max` thinking level in Tauren controls.
- Support Pi's cached WebSocket transport and default transport selection.
- Refresh Pi dynamic model catalogs in the background and update the model controls when they change.
- Preserve Bash command whitespace and numeric filename suffixes in sidebar tool actions.

### Added

- Display Kward RPC turn duration and token usage in the transcript.
- Copy command action on bash tool output in the sidebar.
- Open and Copy path actions on edit and write tool output in the sidebar.

## [1.10.0] - 2026-07-19

### Added

- Rendered Pi extension choices, confirmations, and text questions as inline sidebar prompts instead of native VS Code prompts.

### Fixed

- Restored `@` workspace file suggestions when the Kward backend is selected.
- Kept unchanged transcript nodes connected while streaming so code highlighting and rendered message content remain stable.
- Removed per-word streaming fades so new assistant text remains readable and flows naturally.
- Coalesced transcript follow scrolling and track late content resizing without pulling readers away from their position.
- Limited active assistant Markdown refreshes to 30 frames per second while preserving immediate final output.
- Restored transcript follow mode immediately after sending a prompt so the new user message remains visible above the composer.
- Restored the complete Tauren sidebar state after reopening a retained hidden view, including active extension UI.
- Kept standard Pi extension peer imports working while substantially reducing the packaged SDK dependency payload.
- Excluded development documentation and analysis caches from the VSIX.
- Excluded runtime-unneeded dependency source maps and TypeScript declarations from the VSIX.

## [1.9.1] - 2026-07-11

### Fixed

- Refreshed the Session List Lane in the background when opened so newly created sessions appear without delaying cached results.
- Made streamed agent messages become readable faster by shortening their fade-in effect.

## [1.9.0] - 2026-07-11

### Added

- Added Pi extension autocomplete providers to the composer, including stacked delegation and provider-controlled completion application.
- Added Kward-only MCP and tool discovery via `/mcp` and `/tools`, including MCP server status and MCP tool labels.

### Fixed

- Reduced repeated filesystem and diff work during workspace changes and session listing.
- Reduced repeated filesystem scanning while typing `@` file completions.
- Restored stable transcript rendering by removing browser content skipping from message elements.

## [1.8.0] - 2026-07-05

### Added

- Added local whisper.cpp voice input with downloadable Whisper models, microphone selection, push-to-talk, hold-to-talk, and explicit hands-free listening.
- Added Voice Input documentation covering setup, push-to-talk, hands-free mode, local transcription behavior, and settings.

### Changed

- Made Trace Origin use Kward session history when the Kward backend is selected.
- Updated the bundled Pi SDK to 0.80.2 and surfaced Pi's post-compaction token estimate in Tauren compaction status text.
- Kept Kward RPC integration in sync with advertised notification names and steering-applied events.

## [1.7.2] - 2026-06-26

### Fixed

- Lots of performance issues

## [1.7.1] - 2026-06-14

### Fixed

- Reduced flicker in syntax-highlighted tool boxes by preserving unchanged activity DOM during fast transcript updates.
- Fixed slash command option suggestions so command-specific options appear before typing a space, such as `/me` showing `/memory list`.

## [1.7.0] - 2026-06-14

### Added

- Added support for the Kward agent: https://github.com/kaiwood/kward
- Added a `/restart` command that restarts open backend engines, reconnects persisted sessions, and refreshes session navigation.

### Changed

- Clarified backend-neutral Runtime and Login settings copy while keeping Pi-specific extension settings explicit.
- Changed Login settings to derive authentication providers from the Pi runtime instead of Tauren-maintained built-in provider metadata.
- Update Pi-SDK to 0.79.3

### Fixed

- Fixed the Session List Lane and Session Tree Lane so background renders no longer steal focus back from the editor or terminal.
- Reduced session diff file watcher subprocess churn by ignoring generated/vendor paths and directories during live workspace tracking.
- Fixed Login settings so API-key providers are shown and filtered with Pi `/login` parity.
- Fixed session changes so command-generated files and mixed reconstructable/non-reconstructable edits are included more reliably.
- Fixed external VS Code setting changes so every Tauren-owned setting refreshes the sidebar state immediately.
- Restricted `@` file suggestions to the active workspace cwd so absolute, home, or traversal prefixes cannot browse outside it.
- Hide the Composer Footer when no extension status or footer plugin claims the Footer space.

## [1.6.1] - 2026-05-31

### Fixed

- Fixed mouse wheel, trackpad, and keyboard scrolling in large virtualized Session Lists so scroll renders no longer snap back to the top.

## [1.6.0] - 2026-05-31

### New Features

- **Session navigation shortcuts** - Added Home/End navigation for Session List and Session Tree, plus parent/last-child arrow navigation in Session Tree.
- **Sidebar-scoped model picker shortcut** - Added Ctrl+Alt+. / Alt+Cmd+. for opening the model picker from the sidebar.
- **VS Code-style pane scrolling** - Added active-pane scroll bindings across Tauren lanes and settings, with Alt+PageUp/PageDown paging on Windows/Linux, Cmd+PageUp/PageDown paging on macOS, and default-style top/bottom shortcuts.
- **Tauren share viewer** - Added a Tauren docs share viewer for `/share` links, with a setting to fall back to pi.dev.
- **Tauren-styled share and export pages** - Added Tauren docs-style colors and fonts to HTML exports and shared sessions when the Tauren share/export setting is enabled.

### Added

- Documented manual use of `tauren.sidebarFocus` for custom VS Code keybindings.
- Audited command documentation against current Tauren command registrations and added missing workflow references.
- Linked the installation guide to the VS Code Marketplace page.
- Added a practical Trace Origin workflow example for reviewing suspicious generated code.
- Expanded the Pi Extensions guide with portable status and widget examples plus upstream Pi documentation links.
- Added a Feature Tour guide for new users comparing Tauren workflows to generic AI chat panels.
- Added a Security, Privacy, and Trust guide covering Tauren trust boundaries and safe defaults.

### Changed

- Changed the Tauren changelog to use Pi-style bracketed release headings and grouped release sections.
- Clarified Tauren-owned versus Pi-owned settings with a comparison table and Settings pane names.

### Fixed

- Fixed `/reload` so idle open sessions also refresh Pi extensions instead of keeping stale global extension code.

## [1.5.1] - 2026-05-31

### New Features

- **Local documentation site** - Added a styled local VitePress documentation scaffold and first-pass Tauren documentation structure.

### Fixed

- Fixed busy session-list items so their command menu still opens while blocked commands stay disabled.
- Fixed the Session List right-click menu so it only opens from right-clicks and stays closed during inline rename.

## [1.5.0] - 2026-05-31

### New Features

- **Session sharing** - Added `/share` support for creating secret GitHub Gist session links from the sidebar.
- **Thinking block visibility setting** - Added a Pi-backed setting to hide thinking blocks in the Tauren transcript.
- **Quiet startup** - Added Pi-backed quiet startup support for blank empty transcripts in new sessions.
- **Full-content Session List search** - Added host-side full-content Session List search with progressive indexing.

### Changed

- Updated Pi SDK to 0.78.0.
- Preserved Session List search text and named-only filter when switching sessions.
- Kept the stopped session-list indicator visible for agent responses that end with a question until the user replies.

### Fixed

- Fixed `/changelog` hiding Tauren's unreleased section but still showing Pi's `[Unreleased]` heading.
- Fixed session-list status indicators so running, stopped, and error states align consistently on the right.
- Fixed the Session List to Chat Lane transition drifting diagonally.

## [1.4.0] - 2026-05-29

### New Features

- **Tauren slash-command helpers** - Added `/hotkeys`, `/settings`, `/changelog`, and `/import <path.jsonl>` support in the sidebar.
- **Scoped model cycling settings** - Added scoped model cycling configuration to Settings; `/scoped-models` now opens that Settings category.

### Added

- Added `/hotkeys` support that prints Tauren sidebar shortcuts in the transcript.
- Added `/settings` to open Tauren settings from the composer.
- Added `/changelog` support that shows the Pi changelog and released Tauren changelog in the transcript.
- Added `/import <path.jsonl>` support for importing and resuming Pi JSONL sessions.

### Changed

- Updated the Marketplace display name for better discoverability.
- Updated Pi SDK to 0.77.0.

## [1.3.0] - 2026-05-27

### New Features

- **Trace Origin progress and safety** - Added VS Code progress notification while Trace Origin is running and restricted webview file-reference opens to workspace files by default.
- **Thinking-level commands** - Added commands to raise or lower the active session thinking level.
- **Extension tool-output boxes** - Added support for extension tool-output boxes.

### Added

- Added a VS Code progress notification while Trace Origin is running.
- Added a Safety setting to allow external local file links from webview file references.
- Added support for extension tool-output boxes.
- Added commands to raise or lower the active session thinking level.

### Changed

- Preserved user-prompt line breaks in transcript bubbles.
- Restricted webview file-reference opens to workspace files by default.

### Fixed

- Fixed session-list rename prefill for unnamed sessions.
- Fixed stale Auto retry activity from keeping the busy spinner on retry text.
- Fixed terminal spinners.

## [1.2.0] - 2026-05-26

### New Features

- **Performance-focused release** - Improved startup, live output, diagnostics, metadata loading, and large Session List rendering.

### Added

- Added a smoother new-session startup: the empty transcript now appears immediately while the sidebar finishes loading its controls and cached details.
- Added opt-in structured performance diagnostics for session loading, navigation, and webview rendering.
- Added persisted, progressive session-list metadata loading for faster large session histories.
- Added virtualized session-list rendering for large visible session lists.

### Changed

- Throttled live bash output updates and suppressed background bash output bodies to reduce sidebar slowdown during noisy commands.
- Increased session-list metadata cache capacity and bounded long first-message titles.
- Optimized session-list cache misses with fast summary parsing.

## [1.1.0] - 2026-05-26

### New Features

- **Transcript search and scrolling** - Added searchable transcript UI plus top/bottom scroll commands with sidebar-scoped keyboard shortcuts.
- **Composer file suggestions** - Added `@` file suggestions to the composer.
- **Pi extension footer support** - Added support for Pi extension `ctx.ui.setFooter(factory)`.

### Added

- Added transcript top/bottom scroll commands with sidebar-scoped keyboard shortcuts.
- Added searchable transcript UI with command and keyboard shortcut support.
- Added dynamic Pi startup resource summaries to empty chat screens.
- Added support for Pi extension `ctx.ui.setFooter(factory)`.
- Added `@` file suggestions to the composer.

### Changed

- Optimized the caching and rendering strategy for the Session List to Chat Lane transition.

## [1.0.1] - 2026-05-25

### Changed

- Updated extension keywords and artwork.
- Refined Tauren naming consistency.

## [1.0.0] - 2026-05-25

### New Features

- **Initial Tauren release** - Shipped the first Tauren release.

### Changed

- Completed the Tauren rebrand across public identifiers, internals, styles, tests, and documentation.
