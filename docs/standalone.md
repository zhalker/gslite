# Standalone GSLite

GSLite can run as a standalone global command named `gslite`, with its own state under a `.gslite` folder and pi-rust as the agent host. The package keeps its Pi package installation path (`pi install npm:@zhalker/gslite`) unchanged.

## Install from Git

Until the package is published on npm, install the global command from the repository:

```sh
pnpm add -g "github:zhalker/gslite#<tag-or-commit>"
```

Use a tag or commit instead of a moving branch so an installation stays reproducible. After installation, start GSLite with:

```sh
gslite
```

The same command accepts every pi-rust argument unchanged, including RPC mode:

```sh
gslite --mode rpc
```

## Home and runtime

GSLite keeps its own state in `~/.gslite` (override with an absolute `GSLITE_HOME`):

| Path | Contents |
| --- | --- |
| `~/.gslite/agent/` | Pi-compatible agent settings, credentials, models and sessions (isolated mode, default) |
| `~/.gslite/gentle-ai/` | GSLite configuration, profiles, banner settings and policies |
| `~/.gslite/config.json` | Saved default home mode (`link` or `isolated`) |
| `~/.gslite/runtime/pi-rust/v0.12.56/` | The pinned pi-rust binary provisioned on first use |
| `~/.gslite/runtime/pi-rust/current.json` | The active pi-rust version chosen by `gslite upgrade` |

By default the launcher does not use `~/.pi` as its own home and removes inherited `GENTLE_PI_CONFIG_HOME` and `GENTLE_SHELL_PREFIX` overrides for the process it starts. Explicit `--link` mode opts into reusing the user's Pi agent home as described below.

On first use, `gslite` downloads the pinned pi-rust release for the current platform and architecture, verifies the archive SHA-256, extracts the binary into `<GSLITE_HOME>/runtime/pi-rust/<version>`, and records a manifest. Later launches reuse the verified binary. The launcher never resolves pi-rust from `PATH`.

Run only the provisioning step without starting a session:

```sh
gslite setup
```

`gslite --help` prints the launcher options and `gslite --version` prints both versions without downloading the runtime. If provisioning fails, rerun `gslite` with network access or point `GSLITE_PI_RUST_BIN` to an existing absolute pi-rust binary for development.

The launcher starts pi-rust with the GSLite package extensions injected and installed extension discovery enabled, so delegated subagents inherit the same package and binary plus the extensions installed in the selected agent home. Extensions run with `PI_EXTENSION_RUNTIME=node` by default because GSLite uses Node APIs; an explicit `PI_EXTENSION_RUNTIME` value is preserved.

## Home modes and Pi sessions

`gslite` starts in the isolated `~/.gslite/agent` home by default. To reuse the user's existing Pi home instead (sessions, credentials, models and chats):

```sh
gslite --link
gslite --link --session <id-or-path>
```

`--link` resolves the user's Pi agent home from `GENTLE_SHELL_USER_PI_HOME`, then `PI_CODING_AGENT_DIR`, then `~/.pi/agent`. The GSLite launcher never auto-provisions that home or modifies its settings/theme on its own; pi-rust sessions (including session files and MCP caches) and explicit package/extension commands you run against the linked home write there as Pi normally does. The GSLite runtime and configuration stay under `<GSLITE_HOME>` (`~/.gslite` by default). `--isolated` explicitly selects the isolated home, and `--home <absolute-dir>` uses a custom agent home. These leading flags are mutually exclusive; a flag overrides a saved preference for that run only.

Persist the default home mode and inspect the effective selection:

```sh
gslite home                 # print the effective mode and agent directory
gslite home link            # make --link the default
gslite home isolated        # restore the isolated default
```

The choice is stored in `<GSLITE_HOME>/config.json` as `{"home":"link"}` or `{"home":"isolated"}`.

To copy Pi sign-ins into a separate isolated home instead of sharing Pi's home:

```sh
gslite home import-pi --dry-run
gslite home import-pi

# launch the isolated home that received the import
gslite --isolated
# or make the isolated home the permanent default
gslite home isolated
```

`home import-pi` reads the resolved Pi home and targets the isolated `<GSLITE_HOME>/agent` home. It copies only the Pi credential store (created with private permissions), the MCP configuration file (preserving its mode), and the missing `defaultProvider`, `defaultModel`, and `defaultThinkingLevel` keys from Pi settings. Existing target files and keys are never overwritten. It never copies sessions, packages, extensions, caches, or project context files, never follows symlinks, and never writes to the source Pi home. The command refuses when the source and target resolve to the same or overlapping directories, supports `--dry-run` without writing anything, and reports each item and a summary.

## Upgrade pi-rust

`gslite upgrade` installs the latest published pi-rust release (or a chosen version) into the active runtime slot without compiling anything:

```sh
gslite upgrade
gslite upgrade 0.12.57
```

The launcher resolves the release, downloads the archive for the current platform, verifies its SHA-256 against the release `SHA256SUMS` (the pinned version uses the hashes shipped with GSLite), extracts the binary, and writes `<GSLITE_HOME>/runtime/pi-rust/current.json`. Subsequent `gslite` launches and `gslite --version` use that active version. Release resolution, download, checksum, extraction and unsupported-platform failures exit with an error and leave the previously active runtime unchanged.

Updating the GSLite package itself is intentionally not implemented yet: `gslite update` prints a clear message and exits non-zero. Update the package through pnpm instead.

## Extensions

Extensions installed in the selected agent home are discoverable and loaded by pi-rust at launch (the isolated home by default, or the linked Pi home with `--link` / a persisted `link` preference). Manage them through pi-rust's package commands:

```sh
gslite extensions list
gslite extensions install npm:some-extension
gslite extensions remove npm:some-extension
gslite extensions enable <name-or-path>
gslite extensions disable <name-or-path>
gslite update --extensions
gslite update npm:some-extension
```

`gslite extensions ...`, `gslite install`, `gslite remove`, `gslite list`, and extension-only `gslite update` commands pass straight through to pi-rust against the selected home (isolated by default; link with `--link` or a persisted `link` preference). A bare `gslite update` or a self-update request is deferred so pi-rust cannot bypass the launcher's verified runtime.

## Native review runtime

The package `postinstall` provisions the package-local Gentle AI binary used by native review. Package managers that skip lifecycle scripts leave that binary absent, which only affects native review operations and reports explicit recovery guidance. From the installed package directory, run `node scripts/install-gentle-ai.mjs` to provision it; on Windows that path builds from source and requires Go 1.25.10 or newer.
