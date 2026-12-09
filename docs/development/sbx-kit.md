# SBX mixin installation contract

Tauren packages only the Docker Sandboxes v2 server mixin (`resources/sbx-kit/mixin.yaml` staged into `resources/generated-sbx-kit/`), because `pi-sbx command` supplies the base sandbox descriptor at runtime. See [ADR 0004](../decisions/0004-adding-sbx-backend.md) and [ADR 0006](../decisions/0006-tightly-couple-with-pi-sbx.md).

## Source and installed layout

`resources/sbx-kit/mixin.yaml` defines the **v2 server mixin** requiring the Pi agent. During `npm run compile:sbx-kit`, `scripts/build-sandbox-kit.js` stages that descriptor as `spec.yaml` under `resources/generated-sbx-kit/` alongside the bundled `sandbox-server` entrypoints.

For opt-in real-SBX verification without requiring `pi-sbx` on the test machine, `scripts/fixtures/sbx-test-sandbox/spec.yaml` provides a test-only pinned Pi sandbox descriptor that is never packaged into the VSIX. The probe helper in `scripts/test-helpers/sbx-kit.js` stages that fixture and a disposable probe payload in a temporary directory:

```text
files/home/.tauren/server/installation-probe.mjs
```

SBX v2 automatically copies the sibling `files/home/` tree into `/home/agent/`. The fixed installation directory for the server is **`/home/agent/.tauren/server`**. It must be traversable and readable by `agent` (UID/GID 1000); this directory is not the persisted session store.

Generated directories use `0755` and JavaScript modules `0644`. The probe checks installed ownership and exact modes and is invoked through `node`, just like the production server. No executable wrapper is required; executable-bit preservation must not be assumed for home-file injection. Node must be at least `22.19.0`, matching the current Pi SDK requirement. No root execution, extra network permission, daemon, or port is needed.

There are no install/startup hooks or launch overrides. In v2, static home injection follows install hooks, so an install-time `chmod` of a not-yet-injected file is not appropriate.

## Tests

Local fixture and quoting checks (no VS Code, model credentials, SSH server, or SBX):

```sh
npm run test:sbx-kit
```

The real installation gate is **explicitly invoked**, never part of compile or ordinary tests. Run on a host with Docker Sandboxes supporting v2 kits, OpenSSH, `sbx login`, and `sbx setup ssh` already configured:

```sh
npm run test:sbx-kit:smoke
```

The smoke test uses the digest-pinned `docker.io/sbx/pi-image` reference in `scripts/fixtures/sbx-test-sandbox/spec.yaml`.

The runner checks actual `pi --version` inside the sandbox against the SDK version in `sandbox-server/package-lock.json`. Stable releases must have the same major/minor version; patch differences are allowed (for example, sandbox `1.5.0` with SDK `1.5.1`). Prereleases must match exactly. This is a version gate, not proof of behavioral compatibility. Update the test fixture image digest alongside SDK updates and run the smoke test to verify compatibility.

The test:

1. Stages the standalone Pi sandbox kit, server mixin, and a disposable workspace outside the checkout.
2. Creates one uniquely named detached sandbox using the rendered sandbox kit and `--kit <staged-mixin>`.
3. Uses **`ssh -T <name>.sbx`**, not `sbx exec`, for every remote check. Local execution uses executable/argv without a shell; remote arguments are separately POSIX-quoted. No environment forwarding, interactive shell initialization, PTY, or host-published port is assumed.
4. Explicitly invokes the installed probe through Node and verifies its successful exit, Node version, and non-root ownership/modes.
5. Removes the test sandbox and temporary fixture tree on success or failure. Cleanup failures fail the test and print the generated name for manual removal. Forced termination of the host runner can leave the test sandbox behind.

The local tests also assert that the mixin descriptor has no startup hooks or service declarations.

## Verification status and sources

Local tests cover staging, version comparison, and remote argument quoting; the real-SBX smoke test verifies runtime composition, SSH execution, and installed ownership/access/modes. Run it after changes to the descriptors, image reference, or staging logic. A passing installation probe does not validate the full SDK server, packaged VSIX, or other platforms; those have separate implementation gates.

Source references (pinned to the inspected v2 revision):

- [V2 schema, composition, static files, and lifecycle](https://github.com/docker/sbx-kits-contrib/blob/1de3c1e3313a4cc8f2ac4d93646ab204f2b3b769/spec/SPEC-v2.md)
- [Pi contrib descriptor](https://github.com/docker/sbx-kits-contrib/blob/1de3c1e3313a4cc8f2ac4d93646ab204f2b3b769/pi/spec.yaml)
- [V2 source file loader (runtime installation modes require verification)](https://github.com/docker/sbx-kits-contrib/blob/1de3c1e3313a4cc8f2ac4d93646ab204f2b3b769/spec/artifact.go)
- [V2 lifecycle authoring notes](https://github.com/docker/sbx-kits-contrib/blob/1de3c1e3313a4cc8f2ac4d93646ab204f2b3b769/skills/kit-author/topics/lifecycle.md)
