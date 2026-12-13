# Devcontainers and Remote - SSH

Tauren runs in VS Code's UI extension host (`extensionKind: ["ui"]`) so that
sandbox control stays outside the devcontainer on the host where `pi-sbx`,
`sbx`, and Docker run. This architecture lets one extension installation cover
both local workspaces and remote Linux development hosts without installing a
custom broker daemon or editing `devcontainer.json`.

## Supported workspace topologies

Tauren supports four workspace topologies and maps file paths between the
sandbox host and VS Code editors automatically:

- **Local workspace (`file://`)**: Tauren runs `pi-sbx`, `sbx`, and
  `ssh -T <sandbox>.sbx` directly on your local machine.
- **Local devcontainer (`vscode-remote://dev-container+<hex>/...`)**: Tauren
  discovers the running container from Docker on your local machine, passes the
  host folder path to `pi-sbx` and `sbx`, translates editor links and diffs into
  the devcontainer, and attaches the `devcontainer_bash` MCP bridge locally.
- **Remote - SSH (`vscode-remote://ssh-remote+<host>/...`)**: Tauren executes
  `pi-sbx`, `sbx`, and session-store operations on `<host>` over OpenSSH, stages
  its runtime kit under `~/.tauren/runtime/<version>/`, and opens the Pi
  protocol channel through a nested SSH tunnel (`ssh -T <host> ssh -T <sandbox>.sbx`).
- **Remote - SSH + devcontainer (`vscode-remote://dev-container+<hex>@ssh-remote+<host>/...`)**:
  Tauren executes Docker discovery, `pi-sbx`, `sbx`, and `sbx mcp` on `<host>`
  over OpenSSH while translating file links, Session Changes diffs, Trace Origin
  navigation, and context attachments into the remote devcontainer window.

Remote environments that do not expose an SSH-reachable Linux sandbox host,
such as GitHub Codespaces or tunnel-only remotes, are not supported. Opening
Tauren in an unsupported remote displays an error listing the four supported
topologies.

## How `devcontainer_bash` works and why `bubblewrap` is required

When Tauren opens in a devcontainer workspace with
`tauren.devcontainer.enableBashMcp` enabled, it registers a per-sandbox stdio
MCP server (`tauren-dc-<sandboxName>`) on the sandbox host via `sbx mcp add` and
loads it into the active sandbox via `sbx mcp load` before Pi initializes. That
makes the `devcontainer_bash` tool available to Pi immediately so builds, tests,
and linters can use the devcontainer's installed toolchains and Docker Compose
sidecar services without duplicating the devcontainer image inside `sbx`.

Because devcontainers often run with `privileged: true` and bind-mount the
host's `$HOME` directory and `/var/run/docker.sock`, every `devcontainer_bash`
call wraps the command in `bubblewrap` (`bwrap`) and drops privileges with
`setpriv` to the container's `remoteUser` before executing `bash -lc`:

- The container root filesystem is mounted read-only (`--ro-bind / /`), while
  only the project workspace and explicitly configured cache directories are
  mounted read-write.
- `/dev` and `/proc` are replaced with minimal mounts (`--dev /dev`,
  `--proc /proc`), and `/tmp` and `$HOME` are masked with fresh `tmpfs` mounts
  so `$HOME/.ssh`, `$HOME/.aws`, and other host credentials cannot be read.
- `/var/run/docker.sock` (resolved through `/run/docker.sock` when `/var/run` is
  a symlink) is masked with `/dev/null`, so agent commands cannot access the
  host Docker daemon.
- All Linux capabilities are dropped, supplementary groups are cleared, and
  `PR_SET_NO_NEW_PRIVS` is enabled so `sudo` cannot escalate privileges.

If `bubblewrap` is not installed in the devcontainer image or the container's
security profile blocks mount namespaces, `devcontainer_bash` fails closed with
an actionable error rather than falling back to an unrestricted shell. Install
`bubblewrap` in your devcontainer image (for example,
`apt-get update && apt-get install -y bubblewrap`) to enable the tool.

## Devcontainer settings

You can configure the devcontainer bridge from the Settings Face or VS Code
settings:

- `tauren.devcontainer.enableBashMcp` (default `true`): Controls whether Tauren
  registers and loads `devcontainer_bash` when a devcontainer is active. Turn
  this off to keep Pi strictly inside the `sbx` microVM.
- `tauren.devcontainer.cacheDirs` (default `[]`): Optional directories inside
  the container user's `$HOME` (such as `go`, `.cache/go-build`, or `.npm`)
  that `bwrap` bind-mounts read-write when they exist. Paths containing `..` or
  pointing outside `$HOME` are rejected.
- `tauren.devcontainer.commandTimeoutSeconds` (default `300`): Maximum runtime
  in seconds for a single `devcontainer_bash` invocation before the MCP server
  terminates the process group.

## Troubleshooting Remote - SSH and Tailscale

Tauren invokes your laptop's `ssh` executable with `-T -o BatchMode=yes` and
follows your existing OpenSSH configuration. Because `BatchMode=yes` disables
interactive prompts, non-interactive authentication must already work for the
Remote - SSH host before Tauren can connect.

If Tauren reports that it could not reach the Remote - SSH host:

1. Verify Tailscale (or your VPN) is connected if the host is accessed over
   Tailscale SSH.
2. Run `ssh -o BatchMode=yes <host> true` from a local terminal and confirm it
   exits with status `0` without prompting for a password, host-key approval, or
   Tailscale check-mode re-authentication.
3. Confirm that `docker`, `sbx`, `pi-sbx`, and `node` are installed and on the
   default non-interactive `PATH` on `<host>`, and that `sbx login` and
   `sbx setup ssh` have been completed on `<host>`.
