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
| `~/.gslite/agent/` | Pi-compatible agent settings, credentials, models and sessions |
| `~/.gslite/gentle-ai/` | GSLite configuration, profiles, banner settings and policies |
| `~/.gslite/runtime/pi-rust/v0.12.56/` | The pinned pi-rust binary provisioned on first use |

The launcher does not use `~/.pi` as its own home and removes inherited `GENTLE_PI_CONFIG_HOME` and `GENTLE_SHELL_PREFIX` overrides for the process it starts.

On first use, `gslite` downloads the pinned pi-rust release for the current platform and architecture, verifies the archive SHA-256, extracts the binary into `<GSLITE_HOME>/runtime/pi-rust/<version>`, and records a manifest. Later launches reuse the verified binary. The launcher never resolves pi-rust from `PATH`.

Run only the provisioning step without starting a session:

```sh
gslite setup
```

`gslite --help` prints the launcher options and `gslite --version` prints both versions without downloading the runtime. If provisioning fails, rerun `gslite` with network access or point `GSLITE_PI_RUST_BIN` to an existing absolute pi-rust binary for development.

The launcher starts pi-rust with the package extensions injected as the only extension set, so delegated subagents inherit the same package and binary. Extensions run with `PI_EXTENSION_RUNTIME=node` by default because GSLite uses Node APIs; an explicit `PI_EXTENSION_RUNTIME` value is preserved.

## Native review runtime

The package `postinstall` provisions the package-local Gentle AI binary used by native review. Package managers that skip lifecycle scripts leave that binary absent, which only affects native review operations and reports explicit recovery guidance. From the installed package directory, run `node scripts/install-gentle-ai.mjs` to provision it; on Windows that path builds from source and requires Go 1.25.10 or newer.
