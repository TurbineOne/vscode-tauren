# 0007 — Support local and Remote-SSH devcontainers with host-side execution and a sandboxed MCP bridge

## Status

Draft

## Context

Tauren is a `pi-sbx`-only extension ([decision 0006](./0006-tightly-couple-with-pi-sbx.md)) that provisions Docker Sandboxes (`sbx`) microVMs through `pi-sbx command` and communicates with Pi inside the sandbox over SSH. That architecture works directly when a user opens a local workspace folder on the machine running `sbx`, because the extension host has direct access to `pi-sbx`, `sbx`, the OpenSSH configuration for `<name>.sbx`, the session directory, and the canonical workspace path.

In day-to-day development, however, the primary workflow uses a three-hop topology: VS Code runs on a developer's laptop, connects to a remote Linux development host over SSH (managed internally by Tailscale SSH), and reloads the window inside a devcontainer running on that Linux host. In that topology, VS Code's workspace extension host runs inside the devcontainer, while VS Code's UI extension host runs on the laptop. Neither extension host runs directly on the Linux host where Docker, `pi-sbx`, and `sbx` live.

That three-hop topology creates three distinct problems for Tauren. First, `sbx` cannot start microVMs from inside a devcontainer, and the host SSH configuration for `<name>.sbx` does not exist inside the container. Second, workspace paths inside the devcontainer (such as `/workspaces/project`) differ from the Linux host paths that `sbx create` must mount, and the VS Code window's remote URI uses a compound authority (`vscode-remote://dev-container+<hex>@ssh-remote+<host>/...`). Third, even when `sbx` runs on the Linux host against the bind-mounted repository, the `sbx` microVM and the devcontainer are separate Linux environments, so Pi's built-in `bash` tool inside the sandbox cannot access the devcontainer's compilers, language runtimes, or Docker Compose sidecar services.

Several alternative designs were considered and rejected because they create high operational friction or weaken security unnecessarily:

- **Building a derived `sbx` image from the devcontainer image.** Pointing `sbx` at a project's devcontainer base image requires layering UID `1000` (`/home/agent`), Node 22.19+, and a compatible pinned Pi installation on top of every project's built Dockerfile and Dev Container Features. Even with a derived image, the sandbox still cannot reach Docker Compose sidecar services or named volumes attached to the devcontainer.
- **Keeping Tauren inside the devcontainer and running a custom host broker daemon.** Running the extension inside the devcontainer would require installing and maintaining a custom broker daemon on every Linux development host and modifying every project's `devcontainer.json` to mount the broker socket. That adds a new host service to maintain and creates another sensitive socket inside the devcontainer that would need to be masked from agent commands.
- **Executing devcontainer commands as a second, unprivileged Linux user.** Running `docker exec` as a dedicated user without `docker` or `sudo` group membership blocks `/var/run/docker.sock` and private `$HOME` files through standard Unix permissions. However, a separate UID causes ongoing developer friction: build caches (`go`, `npm`, `ruff`) are duplicated, workspace directories require POSIX ACLs or setgid groups for two-way writes, and permission drift causes recurring `EACCES` failures.

## Decision

Tauren will run in VS Code's UI extension host on the laptop, execute sandbox and Docker operations either locally or over SSH to the remote Linux development host, translate paths between the Linux host workspace and the remote VS Code workspace, and expose devcontainer tooling to Pi through a per-sandbox `sbx mcp` bridge isolated with `bubblewrap` (`bwrap`).

### Run Tauren in the UI extension host and support four workspace topologies

Tauren will declare `"extensionKind": ["ui"]` in `package.json` so that VS Code always runs the extension on the user's laptop rather than installing it inside a devcontainer. Because [decision 0006](./0006-tightly-couple-with-pi-sbx.md) removed the in-process Pi SDK backend, Tauren no longer executes agent code in the extension host and only acts as a UI and control plane. Running in the UI extension host keeps sandbox control outside the devcontainer and lets one unified architecture cover all four workspace topologies:

- **Local workspace (`file://`)**: Tauren runs `pi-sbx`, `sbx`, and `ssh -T <name>.sbx` directly on the local machine.
- **Local devcontainer (`vscode-remote://dev-container+<hex>/...`)**: Tauren runs `pi-sbx`, `sbx`, `docker`, and `ssh -T <name>.sbx` directly on the local machine and translates editor URIs to the devcontainer.
- **Remote - SSH (`vscode-remote://ssh-remote+<host>/...`)**: Tauren runs `pi-sbx`, `sbx`, and `ssh -T <name>.sbx` on `<host>` over SSH and translates editor URIs to `ssh-remote+<host>`.
- **Remote - SSH + devcontainer (`vscode-remote://dev-container+<hex>@ssh-remote+<host>/...`)**: Tauren runs `pi-sbx`, `sbx`, `docker`, and `ssh -T <name>.sbx` on `<host>` over SSH, attaches the `devcontainer_bash` MCP bridge on `<host>`, and translates editor URIs to the remote devcontainer.

Other remote schemes that do not expose an SSH-reachable sandbox host (such as GitHub Codespaces or tunnel-only remotes) are deliberately unsupported, and Tauren will surface an explicit error explaining which workspace topologies are supported.

### Execute sandbox-host operations over OpenSSH when targeting a Remote - SSH host

VS Code's Remote - SSH extension does not expose a public API for other extensions to multiplex onto its internal SSH tunnel. Instead, when the workspace authority includes `ssh-remote+<host>`, Tauren will invoke the laptop's `ssh` executable directly against `<host>` with `BatchMode=yes` and `shell: false`. Passing `BatchMode=yes` prevents background SSH calls from hanging on interactive password, host-key, or Tailscale check-mode prompts and causes them to fail immediately so Tauren can report an actionable error. Spawning `ssh` with `shell: false` passes arguments directly as an array rather than through a local shell, preventing shell injection from workspace paths, hostnames, or configured arguments. Because the team uses Tailscale SSH (which manages SSH connectivity without local key files), non-interactive `ssh <host>` connections work without extra user setup, and Tauren will follow the user's existing OpenSSH configuration rather than forcing connection multiplexing on or off. If reaching `<host>` over SSH fails, Tauren will classify the failure and display actionable troubleshooting instructions (for example, checking Tailscale status and verifying `ssh -o BatchMode=yes <host> true` from a local terminal).

When targeting a Remote - SSH host, every operation that previously assumed a local sandbox host must run through a small host-execution abstraction:

- **Staging bundled assets on the Linux host**: `sbx create --kit` and `sbx mcp add --command` execute on the Linux host, so paths inside the laptop's VS Code extension directory are not visible there. Tauren will stage its server mixin kit (`resources/generated-sbx-kit`) and its bundled stdio MCP server script into a versioned directory on the Linux host (for example, `~/.tauren/runtime/<version>/`) over SSH, updating it atomically when the extension version changes.
- **Sandbox lifecycle and SSH transport**: `pi-sbx command`, `sbx --version`, `sbx ls`, `sbx inspect`, `sbx create`, `sbx mcp`, and `docker ps`/`docker inspect` execute on `<host>` over SSH. The long-lived Pi protocol channel opens via a nested SSH invocation (`ssh -T <host> ssh -T <sandbox>.sbx ...`) so JSON-RPC framing travels end-to-end without opening extra network ports on the Linux host.
- **Session store discovery and deletion**: Because `PI_CODING_AGENT_SESSION_DIR` (or `~/.tauren/<name>/sessions`) resides on `<host>`, the Session List Lane, Trace Origin, and session deletion will read and manage session files on `<host>` through the same host abstraction rather than calling Node's local `fs` directly on the laptop.

### Discover the active devcontainer from Docker labels

VS Code and the Dev Containers extension do not expose a public API for querying a devcontainer's container ID, mounts, or host workspace path. Instead of requiring users to add custom environment variables to `devcontainer.json`, Tauren will query the Docker daemon on the sandbox host (locally for a local devcontainer, or over SSH for a Remote - SSH devcontainer) whenever `vscode.env.remoteName` is `"dev-container"` or `"attached-container"`.

Containers started by the Dev Containers CLI carry `devcontainer.local_folder`, `devcontainer.config_file`, and `devcontainer.metadata` labels, and their `Mounts` array records where the host workspace is mounted inside the container. Tauren will run `docker ps` and `docker inspect` on the sandbox host to read those fields and correlate them with the active VS Code window using the `dev-container+<hex>` portion of the workspace URI authority. If multiple containers match or the authority cannot be decoded (for example, in an `"attached-container"` window), Tauren will fall back to an explicit user selection or setting rather than guessing a container.

### Translate paths between the sandbox host and the remote workspace

In any remote or devcontainer window, the sandbox and VS Code refer to the same files using different roots. `pi-sbx`, `sbx`, and the in-sandbox Pi server operate on the canonical Linux host path (from `devcontainer.local_folder` in a devcontainer, or the remote folder path in plain Remote - SSH), whereas VS Code editors and workspace folders use `vscode-remote://` URIs rooted at the container mount path (for example, `/workspaces/repo`).

Tauren will introduce a workspace path mapping layer so that every surface resolves files consistently without leaking local `file://` URIs into a remote editor window. Sandbox paths inside the workspace root will map to the corresponding `vscode-remote://` URI for clickable file references, Session Changes diffs, Trace Origin, and image attachments. Conversely, active editor selections and context paths from VS Code will map from the remote workspace URI back to the Linux host path before being sent to Pi.

### Expose devcontainer tooling through a per-sandbox `sbx mcp` bridge

To give Pi access to the devcontainer's toolchain and Docker Compose services without cloning the devcontainer image into `sbx`, Tauren will bundle a small stdio MCP server and attach it dynamically to the active sandbox on the Linux host using `sbx mcp`. Because `pi-sbx` sandboxes already configure `http://mcp-gateway.docker.internal/mcp` in `mcp.json` as the `sbx-gateway` MCP server, registering a server on the sandbox host and loading it into the sandbox makes its tools available to Pi without modifying sandbox network rules or per-project MCP configuration.

The MCP server will expose a single `devcontainer_bash` tool rather than separate wrappers such as `devcontainer_make`, `devcontainer_go`, or `devcontainer_npm`. Restricting the MCP surface to specific build commands does not create a security boundary, because build and test tools execute arbitrary code from the workspace and CLI flags. A single `devcontainer_bash` tool avoids maintaining per-language wrappers while letting the OS-level sandbox inside the container enforce what commands may touch.

Tauren will manage the MCP registration per sandbox using a deterministic name derived from the sandbox name (for example, `tauren-dc-<sandboxName>`). Registering one server per sandbox rather than a single shared router enforces cross-sandbox isolation: the target `devcontainer.local_folder` is fixed in `--args` on the host rather than passed as a tool argument, so an agent in one sandbox can never target another repository's devcontainer. When a devcontainer workspace opens with the bridge enabled, Tauren will register the staged stdio server on the sandbox host with `sbx mcp add` and attach it to the sandbox with `sbx mcp load <name> --sandbox <sandbox>`. On window close or disposal, Tauren will unload and remove the registration with `sbx mcp unload` and `sbx mcp rm` so stale entries do not accumulate.

#### `devcontainer_bash` tool specification

The MCP server runs as a lightweight stdio Node process spawned and managed by `sbx-gateway` while the server is loaded into the sandbox. It opens no listening ports, requires no standalone background daemon, and keeps no persistent shell session between calls. On every tool invocation, the server resolves the currently running container matching its configured `devcontainer.local_folder` label (so rebuilding the devcontainer does not break tool calls with a stale container ID) and executes a fresh, stateless `docker exec` invocation wrapped in `bwrap`.

The server exposes one tool named `devcontainer_bash` with a description written to help the model choose cleanly between the devcontainer and the sandbox's built-in `bash` tool:

> Run a bash command inside this project's VS Code devcontainer using the project's installed build toolchain, compilers, language runtimes, and Docker Compose sidecar services. Use this tool instead of `bash` for project builds, tests, linters, code generation, and commands that depend on devcontainer packages or Compose services. Commands start in the project workspace directory inside the container and run in a restricted sandbox: the workspace and configured build caches are writable, while the container root filesystem is read-only and `$HOME` secrets, `/var/run/docker.sock`, and `sudo` are unavailable.

The tool accepts the following JSON input parameters:

- `command` (`string`, required): the bash command string executed via `bash -lc <command>` inside `bwrap`.
- `cwd` (`string`, optional): a subdirectory relative to the container workspace root (for example, `"services/api"`). Relative paths that escape the workspace root (such as `"../.."`) and absolute paths outside the container workspace are rejected before invoking `docker exec`.
- `timeoutSeconds` (`number`, optional): maximum runtime for the command in seconds, clamped to `tauren.devcontainer.commandTimeoutSeconds` so the agent cannot request an unbounded timeout.
- `disableTruncation` (`boolean`, optional, default `false`): when `true`, disables the default tail-truncation limit so the full command output is returned.

Each call returns a plain-text result containing the command's exit code and captured stdout/stderr. By default, output is truncated to a bounded byte limit (for example, 64 KiB, preserving the tail where build and test errors appear) with a notice when output was truncated; passing `disableTruncation: true` returns the complete output instead. If the command exceeds its timeout or the client cancels the MCP request (for example, when the user clicks Stop in Tauren), the server terminates the `docker exec` process and its `bwrap` child session (`--die-with-parent` and `--new-session`) and reports the timeout or cancellation explicitly. If no running container matches `devcontainer.local_folder`, or if `bwrap` is missing or blocked inside the container, the tool returns an MCP error (`isError: true`) with an actionable message rather than falling back to an unrestricted shell.

### Isolate `devcontainer_bash` inside the devcontainer with `bubblewrap`

Development containers frequently run with `privileged: true` and bind-mount sensitive host paths such as `/var/run/docker.sock` and the user's `$HOME` directory so that the human developer can use Docker, Git, SSH keys, and cloud credentials from the terminal. Executing `devcontainer_bash` directly via `docker exec` as the container's `remoteUser` would expose those host sockets and secrets to the agent and bypass `sbx`'s filesystem isolation.

To keep the developer's UID (`1000`) and shared build caches while preventing the agent from accessing host secrets or Docker, the MCP server will wrap every `devcontainer_bash` invocation in `bubblewrap` (`bwrap`) executed as `remoteUser` via `docker exec -u <remoteUser>`. Each command will run in a private mount and user namespace with:

- `--ro-bind / /` to keep the container root filesystem readable without allowing rootfs mutations.
- `--dev /dev` and `--proc /proc` to replace a privileged container's host device tree with a minimal `/dev`.
- `--tmpfs /tmp` and `--tmpfs "$HOME"` to mask the bind-mounted host home directory (hiding `~/.ssh`, `~/.aws`, `~/.gnupg`, and other host secrets).
- `--ro-bind /dev/null /var/run/docker.sock` to mask the host Docker socket when present.
- `--bind <containerWorkspace> <containerWorkspace>` to expose only the project workspace read-write.
- Optional `--bind` entries for explicitly configured build-cache directories (such as `~/go`, `~/.cache/go-build`, or `~/.npm`) so agent builds share caches with the user's own terminal without exposing the rest of `$HOME`.
- `--cap-drop ALL`, `--die-with-parent`, and `--new-session` so the command cannot escalate privileges via `sudo`, cannot outlive cancellation, and cannot inject terminal input.

The MCP server will fail closed if `bwrap` is not installed in the devcontainer or if the container's security profile blocks unprivileged user namespaces. Instead of silently falling back to an unrestricted `docker exec`, it will return an actionable diagnostic telling the user what is missing (for example, installing `bubblewrap` in the devcontainer image).

### Configuration and opt-in controls

Because `devcontainer_bash` runs inside the devcontainer's network namespace rather than `sbx`'s outbound network proxy, Tauren will make the bridge configurable under `tauren.devcontainer.*`:

- `tauren.devcontainer.enableBashMcp` (`boolean`, default `true` or opt-in depending on rollout): controls whether Tauren registers and loads the `devcontainer_bash` MCP server when a devcontainer is detected.
- `tauren.devcontainer.cacheDirs` (`string[]`, default `[]`): optional paths relative to the container user's `$HOME` (for example, `go`, `.cache/go-build`, `.npm`) that the `bwrap` wrapper bind-mounts read-write when they exist, allowing shared build caches without exposing `$HOME`.
- `tauren.devcontainer.commandTimeoutSeconds` (`number`, default `300`): upper bound for a single `devcontainer_bash` invocation before the MCP server terminates the process group.

### Verify Remote - SSH and devcontainer flows with a shared Multipass VM test tier

Because real-world regressions in SSH quoting, remote asset staging, nested `ssh -T <host> ssh -T <sandbox>.sbx` framing, Docker label discovery, `sbx mcp`, and `bwrap` isolation cannot be caught by unit mocks alone, Tauren will add a third, opt-in **Multipass Remote - SSH integration test tier**, separate from fast host unit tests and VM installer tests.

A Multipass VM can run Docker, devcontainers, `bwrap`, `sbx` microVMs, and LiteLLM inside the VM, which makes it an accurate stand-in for a remote Linux development host. To allow automated host-side tests to connect over standard OpenSSH without relying on `multipass shell`, the test harness will provision each suite's VM with a `cloud-init.yaml` file that injects a generated test SSH public key for a dedicated test user (such as `vmuser`), look up the VM's IPv4 address via `multipass info`, and write a temporary SSH config file (`-F <temp-ssh-config>` with `StrictHostKeyChecking=no` and `UserKnownHostsFile=/dev/null`). Passing `-F <temp-ssh-config>` through `SandboxHostTransport`'s optional `sshArgs` seam exercises the exact `ssh-remote+<alias>` code path without modifying the developer's `~/.ssh/config` or `known_hosts`.

To keep test runs fast, the harness will share one Multipass VM per test suite rather than launching a fresh VM for every test case, tearing down per-test containers, sandboxes, and MCP registrations between tests while keeping the VM alive across the suite (with an option to retain the VM for local debugging).

## Consequences

- **Unified support for local, Remote - SSH, and Remote - SSH + devcontainer workflows.** Running Tauren in the UI extension host with an SSH host transport covers the primary three-hop development workflow without requiring a custom host broker daemon or changes to `devcontainer.json`.
- **Automatic remote asset staging.** Staging the server mixin kit and stdio MCP script into `~/.tauren/runtime/<version>/` on the remote Linux host keeps the laptop extension and remote sandbox host in sync without manual host-side installation.
- **Native UID and shared caches without ACL drift.** Running `bwrap` as `remoteUser` avoids the duplicate caches, POSIX ACL maintenance, and `EACCES` errors of a separate restricted user while still blocking `/var/run/docker.sock`, host `/dev` devices, `sudo`, and `$HOME` secrets.
- **Prerequisite on non-interactive SSH to the Linux host.** Remote - SSH and Remote - SSH + devcontainer modes require `ssh -o BatchMode=yes <host>` to succeed from the laptop (automatic under Tailscale SSH). Clear diagnostics will guide users if Tailscale or SSH configuration prevents connection.
- **Image requirement for `bwrap`.** Devcontainers that enable `devcontainer_bash` must have `bubblewrap` installed and must allow unprivileged user namespaces (already allowed when `privileged: true`, or via AppArmor/seccomp configuration on non-privileged containers).
- **Network boundary distinction.** Commands run through `devcontainer_bash` use the devcontainer's network and can reach Docker Compose sidecars, which means they do not pass through `sbx`'s outbound HTTP proxy filter. Model API keys remain isolated inside `sbx` on the Linux host, but users should be aware that `devcontainer_bash` has the devcontainer's network access.

## Implementation Plan

Implement this design in seven small, independently verifiable increments. Run `npm run compile` and `npm test` after each increment, and run the Multipass Remote - SSH integration suite from Increment 2 onward so regressions in real SSH, Docker, `sbx`, and `bwrap` flows are caught immediately.

### ~~1. Audit and adapt workspace URI and path handling for remote windows~~

~~Audit every extension-host module that assumes workspace files are local `file://` URIs so Tauren can operate cleanly when the VS Code window is attached to a `vscode-remote` workspace while `sbx` uses a Linux host path.~~

- ~~Audit `src/workspace/workspaceUris.ts`, `src/workspace/cwdSafety.ts`, `src/diff/sessionDiffTracker.ts`, `src/diff/sessionDiffViewer.ts`, `src/origin/`, `src/prompt/imageAttachmentFactory.ts`, `src/taurenChatController.ts`, and `src/taurenChatViewProvider.ts` for direct `vscode.Uri.file(...)`, `uri.scheme === 'file'`, and `uri.fsPath` assumptions.~~
- ~~Introduce a `WorkspacePathMapper` helper in `src/workspace/` that converts between canonical sandbox-host workspace paths (used by `pi-sbx`, `sbx`, and Pi) and VS Code workspace URIs (`file://`, `vscode-remote://ssh-remote+...`, and `vscode-remote://dev-container+...@ssh-remote+...`).~~
- ~~Route clickable file links, Trace Origin navigation, Session Changes diffs, and context/image attachments through the mapper.~~
- ~~**Test gate:** Unit tests verify round-trip path mapping for local `file://`, `ssh-remote+<host>`, `dev-container+<hex>`, and `dev-container+<hex>@ssh-remote+<host>` workspaces, including path traversal rejection outside the workspace root. `npm run compile` and `npm test` pass with no behavior change for local workspaces.~~

### ~~2. Build the shared Multipass Remote - SSH test harness~~

~~Create the reusable Multipass VM test fixture so every subsequent increment can be verified end to end over real OpenSSH against a Linux VM running Docker and `sbx`.~~

- ~~Add a test-only harness under `scripts/fixtures/multipass-remote/` (never packaged into the VSIX) that generates an ephemeral SSH keypair, renders a `cloud-init.yaml` adding `vmuser` with that public key, launches or reuses one named Multipass VM per test suite, resolves its IPv4 address via `multipass info`, and writes a temporary OpenSSH config file (`-F <temp-ssh-config>`).~~
- ~~Add a helper to verify SSH reachability (`ssh -F <temp-ssh-config> -o BatchMode=yes tauren-test-vm true`), verify Docker and `sbx` availability inside the VM, and clean up per-test containers, sandboxes, and MCP registrations between test cases while sharing the VM across the suite.~~
- ~~**Test gate:** Running the opt-in Multipass harness smoke test on a host with Multipass installed launches (or reuses) the suite VM, connects over non-interactive OpenSSH using the temporary config without modifying `~/.ssh/config`, and verifies Docker and `sbx` are reachable inside the VM.~~

### ~~3. Add the sandbox-host execution and asset-staging abstraction for Remote - SSH~~

~~Decouple host command execution, session-store file access, and server-mixin kit staging from local-only `child_process` and `fs` calls so `SandboxLifecycle` and session discovery can target either the local machine or a Remote - SSH Linux host.~~

- ~~Parse the VS Code workspace authority to identify whether the sandbox host is local or a Remote - SSH host (`ssh-remote+<host>` or `dev-container+<hex>@ssh-remote+<host>`).~~
- ~~Introduce a `SandboxHostTransport` abstraction supporting local execution and OpenSSH execution (`ssh -T -o BatchMode=yes <host> ...` with `shell: false`, optional `sshArgs` for test `-F` configs, and following the user's OpenSSH configuration), plus clear SSH troubleshooting errors when connectivity or authentication fails.~~
- ~~Implement versioned staging of `resources/generated-sbx-kit` (and later `devcontainerMcp.js`) into `~/.tauren/runtime/<version>/` on a Remote - SSH host.~~
- ~~Adapt `SandboxLifecycle`, `SbxSshTransport` (nested `ssh -T <host> ssh -T <sandbox>.sbx ...`), `listSbxSessions`, Trace Origin session reading, and session deletion to use `SandboxHostTransport`.~~
- ~~**Test gate:** Unit tests with fake SSH executables verify remote command quoting, nested SSH transport startup and disposal, remote asset staging, remote session listing/deletion, and actionable SSH failure diagnostics. In the Multipass Remote - SSH suite, verify staging `resources/generated-sbx-kit` into the VM, running `sbx` lifecycle commands over SSH, opening a nested `ssh -T <vm> ssh -T <sandbox>.sbx` protocol handshake, and listing/deleting persisted sessions in the VM.~~

### ~~4. Switch Tauren to the UI extension host and add Docker devcontainer discovery~~

~~Move Tauren to the UI extension host and implement host-side discovery of the active devcontainer's Linux host path, container mount path, and `remoteUser` over `SandboxHostTransport`.~~

- ~~Add `"extensionKind": ["ui"]` to `package.json`.~~
- ~~Add a `src/devcontainer/discovery.ts` module that detects `vscode.env.remoteName` (`"dev-container"` or `"attached-container"`), decodes the `dev-container+<hex>` authority when present, runs `docker ps` and `docker inspect` via `SandboxHostTransport`, and resolves `{ containerId, localFolder, containerWorkspace, remoteUser, hasDockerSock }`.~~
- ~~Reject unsupported remote environments (such as Codespaces or tunnel-only remotes) with a clear error message, and provide an explicit fallback picker when container matching is ambiguous.~~
- ~~Connect the discovered `localFolder` to `SbxClient` and `WorkspacePathMapper` so `pi-sbx command` and `sbx` receive the Linux host workspace path.~~
- ~~**Test gate:** Unit tests verify `extensionKind: ["ui"]`, `dev-container+<hex>` authority decoding, and unsupported-remote rejection. Real-Docker integration tests run labeled containers directly on both the local Docker daemon (local devcontainer path) and inside the Multipass Remote - SSH VM (Remote - SSH devcontainer path) to verify that `discovery.ts` resolves `localFolder`, `containerWorkspace`, `remoteUser` (from `devcontainer.metadata`), `hasDockerSock`, authority matching, and ambiguous-container fallback picking against real `docker ps`/`docker inspect`.~~

### ~~5. Prototype and verify the host-side `devcontainer_bash` stdio MCP server~~

~~Build the standalone stdio MCP server that runs on the Linux sandbox host and wraps `docker exec` and `bwrap`, and verify it directly against a real devcontainer and `sbx mcp` inside the Multipass VM before integrating it into Tauren's lifecycle.~~

- ~~Implement a standalone stdio MCP server entrypoint (for example, `src/devcontainer/mcpServer.ts` compiled to `out/devcontainerMcp.js`) exposing `devcontainer_bash` with `command`, optional `cwd` (relative to the container workspace), optional `timeoutSeconds`, and optional `disableTruncation` (default `false`).~~
- ~~Resolve the running container by `devcontainer.local_folder` label on each call so devcontainer rebuilds do not require re-registering the MCP server.~~
- ~~Construct the `docker exec -u <remoteUser> -i <containerId> bwrap ...` argument vector directly with `shell: false`, masking `/dev`, `$HOME`, and `/var/run/docker.sock`, binding the container workspace and configured `cacheDirs`, dropping all capabilities (`--cap-drop ALL`), and enforcing `--die-with-parent`, `--new-session`, output truncation, timeouts, and process-group cleanup on cancellation.~~
- ~~Fail closed with an actionable error message if `bwrap` is missing or blocked by the container's security profile.~~
- ~~**Test gate:** Unit tests cover MCP JSON-RPC framing, argument-vector construction, `cacheDirs` validation (rejecting `..` traversal and absolute paths outside `$HOME`), timeout/cancellation handling, and fail-closed diagnostics. In the Multipass Remote - SSH suite, run a privileged test devcontainer with `bubblewrap`, bind-mounted `$HOME`, and `/var/run/docker.sock` inside the VM, register the staged MCP server with `sbx mcp add` and `sbx mcp load`, verify that `devcontainer_bash` executes workspace commands as `remoteUser` and writes to configured `cacheDirs`, verify that reading `$HOME/.ssh`, accessing `/var/run/docker.sock`, and running `sudo` all fail inside `bwrap`, and verify fail-closed behavior against a container without `bwrap`.~~

### ~~6. Integrate per-sandbox `sbx mcp` lifecycle and settings into Tauren~~

~~Wire automatic staging, registration, loading, and cleanup of the devcontainer MCP server into Tauren's sandbox lifecycle and expose user settings.~~

- ~~Add `src/devcontainer/mcpBridge.ts` to stage `devcontainerMcp.js` (when targeting a Remote - SSH host) and run `sbx mcp add`, `sbx mcp load <name> --sandbox <sandbox>`, `sbx mcp unload`, and `sbx mcp rm` via `SandboxHostTransport` using a sandbox-scoped server name (`tauren-dc-<sandboxName>`).~~
- ~~Add `tauren.devcontainer.enableBashMcp`, `tauren.devcontainer.cacheDirs`, and `tauren.devcontainer.commandTimeoutSeconds` to `package.json`, `src/settings/settingsRegistry.ts`, and `src/settings/taurenSettings.ts`.~~
- ~~Verify how Pi inside the sandbox reacts to `tools/list_changed` after `sbx mcp load`, ensuring `devcontainer_bash` is registered before or immediately upon session initialization so users do not need a manual `/reload`.~~
- ~~Ensure clean teardown on extension deactivation and safe idempotent re-registration if a previous VS Code window crashed and left a stale `tauren-dc-<sandboxName>` entry.~~
- ~~**Test gate:** Unit tests verify `sbx mcp` command composition (local and Remote - SSH), idempotent re-registration, cleanup on disposal, and opt-out behavior when `enableBashMcp` is disabled. In the Multipass Remote - SSH suite, verify the full automated lifecycle over SSH into the VM: staging `devcontainerMcp.js`, registering and loading `tauren-dc-<sandboxName>`, confirming Pi discovers `devcontainer_bash` inside the `sbx` microVM, and confirming `sbx mcp unload` and `sbx mcp rm` leave no stale registrations on disposal.~~

### ~~7. Update documentation and run end-to-end verification~~

~~Document the local and Remote - SSH devcontainer workflows, SSH troubleshooting, security model, Multipass integration test suite, and `bubblewrap` prerequisites, and verify the full flow in a live VS Code window.~~

- ~~Add `0007-devcontainer-support` to `docs/.vitepress/config.mts`, document devcontainer setup, Tailscale/SSH troubleshooting, `bubblewrap` prerequisites, and the Multipass test suite in `docs/guide/` and `docs/development/`, and add a concise entry under `## [Unreleased]` in `CHANGELOG.md`.~~
- ~~**Test gate:** Run `npm run compile`, `npm test`, `npm run docs:build`, `git diff --check`, and the full Multipass Remote - SSH integration test suite. In a live VS Code Extension Host connected via Remote - SSH and reloaded into a devcontainer on a Linux host, manually verify opening Tauren, starting a `pi-sbx` session, clicking file links and Session Changes diffs into remote editors, running build/test commands via `devcontainer_bash`, and confirming that `$HOME` secrets and `/var/run/docker.sock` remain inaccessible to the agent.~~
