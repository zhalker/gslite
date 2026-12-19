# Bundled install

GSLite supports two installation paths: as a Pi package (`pi install`) and as the standalone `gslite` command powered by pi-rust (see [Standalone GSLite](standalone.md)).

## GSLite owned launcher

The global npm/pnpm command is a bootstrap: the first non-linked session without a bundle installs and verifies the latest release under `<GSLITE_HOME>` (`~/.gslite` by default), then starts it. `gslite bundled-install` explicitly repeats that install. Once a bundle is selected, the bootstrap always delegates sessions (including `--link`), help, version and commands to it without changing PATH or removing anything just to delegate. `gslite upgrade [--channel release|main]` then upgrades the bundled home, not the global package.

After the first-run install and `bundled-install`, an interactive terminal offers guided PATH configuration and removal of only the verified global `@zhalker/gslite`. Both stdin and stderr must be TTYs; CI, RPC/JSON and `-p/--print` never prompt, change PATH or remove anything, and the post-install flow prints manual instructions and the exact removal command when ownership is verified. Windows prepends the owned bin to the user Path in `HKCU\Environment`, preserving the registry kind; POSIX adds one marked line to the profile chosen from `$SHELL`. Open a new terminal afterward. Receipts and migration state are `<GSLITE_HOME>/gslite/path-entry.json` and `<GSLITE_HOME>/gslite/migration.json`.

Questions use `[y/N]` (EOF/Ctrl+C = No). npm removal runs in the same migration; pnpm removal waits for the next interactive run started through the owned launcher, not the global shim, because deleting pnpm's running Windows `.cmd` shim breaks its exit code. A declined removal is remembered; `bundled-install` offers again. Failed removal keeps the bundled launcher and its PATH entry, prints the manual command and may leave the global package partially removed: `bundled-install` exits 1, but first run warns and still starts the verified session. Like [Gentle Shell](https://redirect.github.com/Gentleman-Programming/gentle-shell), there is no global-package rollback. See [Guided migration](standalone.md#guided-migration) for exact questions, messages and manual fallbacks.

## Legacy Gentle Shell prefix

The older bundled Gentle Shell that carried its own pinned Node, pnpm, Go, Pi and Engram in a private prefix is retired: its launcher, web and bundled installers, `gentle-shell update`, its main channel and release distribution assets are gone. GSLite's owned home above is separate; it does not create that legacy prefix.

What remains is the code that recognizes a prefix such an install left behind, so a gentle-pi running from inside one keeps its state there instead of writing the user's. Outside such a prefix every legacy isolation rule below is off, and everything behaves as in an ordinary pnpm or npm install.

## Isolation from the user's Gentle AI

- **Running bundled.** `runningBundledPrefix` (`lib/gentle-shell-bundled.ts`) decides it for every rule below. `GENTLE_SHELL_PREFIX` must be absolute and name the root of the bundled install that this gentle-pi runs from, and `resolveBundledInstall` must find a finished version of that prefix around the package (its version marker). A gentle-pi installed elsewhere (npm, pnpm, nvm) and started from a shell that inherits the variable is not bundled. The answer is remembered per package root and prefix value.
- **gentle-pi's config home.** In bundled mode, `gentlePiConfigHome` (`lib/agent-home.ts`) is `<prefix>/config/gentle-ai`. The profile reader and pin resolution in `extensions/gentle-shell.ts`, the banner settings in `extensions/startup-banner.ts` and the dev-binary registration in `lib/gentle-ai-binary.ts` use the same rule. It is derived, never exported to Pi, and a `GENTLE_PI_CONFIG_HOME` the user set is ignored by gentle-pi in bundled mode while still reaching the agent's shell unchanged. Outside bundled mode it stays `GENTLE_PI_CONFIG_HOME`, else `~/.pi/gentle-ai`.
- **Gentle AI's variables never reach Pi.** `gentleAiIsolationEnv` (`lib/gentle-ai-binary.ts`) adds `GENTLE_AI_HOME=<prefix>/gentle-ai`, `GENTLE_AI_PI_CONFIG_DIR=<prefix>/config/gentle-ai`, `GENTLE_AI_NO_SELF_UPDATE=1`, `GENTLE_PI_CONFIG_HOME=<prefix>/config` and, when the prefix holds the pinned Engram (`runtime/engram-<v>/engram`, version from `scripts/installer-downloads.mjs`), `GENTLE_AI_ENGRAM_BIN` with that Engram's folder first on `PATH`, only to the `gentle-ai` processes a bundled gentle-pi starts itself (for example native review and the review relay). Pi's own environment never gets them, so a `gentle-ai` the user runs in the agent's shell keeps the user's state.
- **pi-pretty and prompt history.** In bundled mode only, the pi-pretty wrapper passes `deps.sdk` with Pi's tool factories and `getAgentDir`, so its FFF database lands in `<agent home>/pi-pretty/fff`, and prompt history keeps its store under `<agent home>/history` ([Prompt history](prompt-history.md)). Elsewhere both keep their existing locations.

What always stays the user's: `git` and `gh` from the user's `PATH`, and Engram's memory data in `~/.engram`.
