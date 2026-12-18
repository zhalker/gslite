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
| `~/.gslite/runtime/pi-rust/current.json` | The active pi-rust version chosen by `gslite update` |
| `~/.gslite/channel.json` | The GSLite upgrade channel recorded by `gslite upgrade` (missing means `release`) |
| `~/.gslite/main/gentle-ai/<commit>/` | Gentle AI binaries built by `gslite upgrade --channel main` |
| `~/.gslite/gentle-ai/dev-binary.json` | The GSLite-only Gentle AI dev-binary registration of the main channel |

By default the launcher does not use `~/.pi` as its own home and removes inherited `GENTLE_PI_CONFIG_HOME` and `GENTLE_SHELL_PREFIX` overrides for the process it starts. Explicit `--link` mode opts into reusing the user's Pi agent home as described below.

On first use, `gslite` downloads the pinned pi-rust release for the current platform and architecture, verifies the archive SHA-256, extracts the binary into `<GSLITE_HOME>/runtime/pi-rust/<version>`, and records a manifest. Later launches reuse the verified binary. The launcher never resolves pi-rust from `PATH`.

Run only the provisioning step without starting a session:

```sh
gslite setup
```

`gslite --help` prints the launcher options and `gslite --version` prints both versions without downloading the runtime. If provisioning fails, rerun `gslite` with network access or point `GSLITE_PI_RUST_BIN` to an existing absolute pi-rust binary for development.

The launcher starts pi-rust with the GSLite package extensions injected and installed extension discovery enabled, so delegated subagents inherit the same package and binary plus the extensions installed in the selected agent home. A linked Pi home that already declares `gentle-pi` is the one exception (see Home modes and Pi sessions). Extensions run with `PI_EXTENSION_RUNTIME=node` by default because GSLite uses Node APIs; an explicit `PI_EXTENSION_RUNTIME` value is preserved.

## Home modes and Pi sessions

`gslite` starts in the isolated `~/.gslite/agent` home by default. To reuse the user's existing Pi home instead (sessions, credentials, models and chats):

```sh
gslite --link
gslite --link --session <id-or-path>
```

`--link` resolves the user's Pi agent home from `GENTLE_SHELL_USER_PI_HOME`, then `PI_CODING_AGENT_DIR`, then `~/.pi/agent`, expanding a leading `~` in either environment value to the home directory as pi-rust does (so `PI_CODING_AGENT_DIR=~/.pi/agent` names the same home the child opens). The GSLite launcher never auto-provisions that home or modifies its settings/theme on its own; pi-rust sessions (including session files and MCP caches) and explicit package/extension commands you run against the linked home write there as Pi normally does. The GSLite runtime and configuration stay under `<GSLITE_HOME>` (`~/.gslite` by default). `--isolated` explicitly selects the isolated home, and `--home <absolute-dir>` uses a custom agent home. These leading flags are mutually exclusive; a flag overrides a saved preference for that run only.

A linked Pi home that already installs `gentle-pi` loads it from its own settings, so injecting GSLite as well would register the same skills, prompts and themes twice and Pi would warn about name collisions. Like gentle-shell, a linked session therefore defers to the home's package: when the linked home's `settings.json` lists `npm:gentle-pi` in `packages`, with or without a version spec (`npm:gentle-pi@5.3.0`, `npm:gentle-pi@>=5.0.0 <6.0.0`, `npm:gentle-pi@latest`), as a plain string or as an object holding only `source`, where a JSON `null` on `autoload`, `extensions`, `skills`, `prompts` or `themes` also counts as absent because pi-rust reads those fields as `Option<T>` and deserializes null to `None` (pi-rust trims the text after `npm:` before matching the package name, so `npm:gentle-pi ` and `npm: gentle-pi` also count; a leading space before `npm:` does not), and pi-rust would load the whole package from where it installs it (`<linked home>/npm/node_modules/gentle-pi/package.json` naming `gentle-pi`, with a string `version` that every declared spec accepts under npm range rules (and is at most 256 bytes when a range is checked, since pi-rust's parser rejects a longer installed version), its `pi` manifest listing at least one extension, each holding a script pi-rust loads, and every `skills`, `prompts` and `themes` path it lists present as a file or as a directory in which pi-rust discovers a resource of that kind), `gslite --link` (and a persisted `link` preference) starts pi-rust without `--extension <GSLite>` and without the `GENTLE_SHELL_CHILD_PACKAGE_INJECTION` signal, dropping one inherited from an outer launch. The session then runs the home's gentle-pi, not GSLite; every other package in the home loads as before, and the launcher only reads `settings.json`, that `package.json`, the listed resource paths, the project's `.pi/settings.json` and Git worktree metadata (below), never writes them. Leading UTF-8 BOMs in either JSON file, in a project's `.pi/settings.json` and in an extension directory's own `package.json` are stripped, however many there are, as pi-rust strips them. The installed manifest and an extension directory's own `package.json` are decoded as strict UTF-8, so an invalid byte in either keeps the injection (pi-rust reads both with `read_to_string`), while `settings.json` stays lossy, as pi-rust decodes settings. In every other case GSLite is still injected:

- no `settings.json`, a file that is not a JSON object, no `packages` array, a `packages` entry that fails pi-rust's package-entry schema (for example `null`, a number, an array, or an object whose `source` is not a string or whose `autoload`/`extensions`/`skills`/`prompts`/`themes` field is a wrong type such as a string; a `null` on those five fields is not a failure), which drops the whole `packages` key, or no `npm:gentle-pi` entry (other sources such as `git:` or a local path naming gentle-pi are not recognized); duplicate `npm:gentle-pi` entries dedupe as pi-rust does — the first wins in the home, the last in a project's settings — so only the surviving entry's version and filters are checked;
- a `gentle-pi` entry with a real package option (a non-null `autoload`, `extensions`, `skills`, `prompts` or `themes` value, or any other key; a `null` on the five optional fields is absent, not an option), which may leave part of the package unloaded (`gslite extensions disable` records a disabled package extension this way, as an `extensions` filter on the entry); the launcher then warns `gslite: <settings> declares npm:gentle-pi with package options GSLite cannot confirm load all of it; injecting the GSLite package, so Pi may report resource name collisions`;
- a declared `gentle-pi` that is not installed in the linked home or whose `package.json` has no string `version` (pi-rust loads nothing for it), reported as `gslite: <settings> declares npm:gentle-pi, but <linked home>/npm/node_modules/gentle-pi/package.json is not an installed gentle-pi package; injecting the GSLite package`;
- an installed version the declared spec rejects (`npm:gentle-pi@5.3.0` with 5.2.0 installed), reported as `gslite: <settings> declares <source>, but the installed gentle-pi <version> (<package.json>) does not satisfy it; injecting the GSLite package`; a spec that is neither an npm range nor a dist-tag, or a range checked against a version that is not semver, is reported as `gslite: <settings> declares <source>, a version spec GSLite cannot check; ...` or `gslite: <settings> declares <source>, but GSLite cannot check the installed gentle-pi version "<version>" (<package.json>) against it; ...`, both ending `injecting the GSLite package, so Pi may report resource name collisions`; an installed version string longer than 256 bytes, or one with a major, minor or patch number above 900719925474099 (the bound of pi-rust's semver parser), is rejected the same way when a range is checked, while a no-spec or dist-tag source accepts any version, as pi-rust does; a digit-only prerelease identifier is compared exactly, so two different identifiers above JavaScript's `Number.MAX_SAFE_INTEGER` stay distinct (pi-rust stores them as u64);
- an installed `package.json` whose `pi` manifest lists no extension (GSLite's harness is the package's extensions, so skills, prompts or themes alone are not enough), lists an extension without a script pi-rust 0.12.56 loads, lists another resource that is missing or a directory without a resource of its kind, or has an entry GSLite does not check (a glob, a leading `-` or `+` override, a `!` exclusion, an absolute path or one outside the package), reported as `gslite: <package.json> lists no gentle-pi extension pi-rust would load, or resources GSLite cannot find in the installed package; injecting the GSLite package`. A listed extension file counts when its name ends in `.ts` or `.js`. A listed directory, and each of its subdirectories, first resolves its own entries as pi-rust does: the `pi.extensions` entries of its own `package.json` that exist, else its `index.ts` or `index.js`; once one exists the directory is not walked further, and it counts only when a resolved entry is a regular `.ts` or `.js` file (an existing `.mjs` entry, which pi-rust loads instead of the rest, keeps the injection, as does an unreadable `package.json`). A listed directory without its own entries counts when it holds a top-level non-hidden `.ts` or `.js` file or a subdirectory whose own entries count (`.mjs`, `.cjs`, `.mts`, `.tsx`, `.d.ts`, upper-case extensions, hidden files and deeper files do not count). The walk applies pi-rust's discovery ignore rules: the listed directory's own entries resolve before any ignore file is read, a top-level script or subdirectory excluded by a `.gitignore`, `.ignore` or `.fdignore` in that directory does not count, while a kept subdirectory's own entries are not filtered again; a pattern the launcher cannot evaluate (`**`, character classes, escapes or `{a,b}` brace alternatives, which pi-rust expands) keeps the injection. A listed `skills`, `prompts` or `themes` file counts as present, while a listed directory must hold a resource pi-rust discovers for its kind: for skills a `SKILL.md` anywhere below it or a `.md` file at its root, for prompts any `.md` file below it, and for themes any `.json` file below it (a `README.md` alone is no theme, so the bundled themes stay injected). These walks skip hidden entries and `node_modules` and apply every `.gitignore`, `.ignore` and `.fdignore` they enter, each pattern prefixed with its directory as pi-rust does (a leading `/` is dropped first, so a root `/dark.json` matches at any depth while a nested `dark.json` matches only beside its ignore file); a nested ignore file the launcher cannot evaluate hides its directory. An ignore file that is not valid UTF-8, which pi-rust skips whole (including any `!` negation in it), counts as one the launcher cannot evaluate, so a `!dark.json` in it never re-includes a theme another ignore file excludes. This is presence, not a load test: a script that fails to load still fails the pi-rust launch;
- a project `.pi/settings.json` in the working directory with any `npm:gentle-pi` entry (in a linked Git worktree without its own `.pi/settings.json`, pi-rust reads the main checkout's at the same relative directory and installs project packages beside it, so the launcher checks that file and the `npm/node_modules/gentle-pi` beside it instead, e.g. `<main checkout>/sub/.pi/settings.json` and `<main checkout>/sub/.pi/npm/node_modules/gentle-pi` for a launch in the worktree's `sub/`; a worktree's own settings path wins whenever it exists (one that appears after the launcher first read it as missing is read again, and one that disappears again before that re-read keeps the injection, since pi-rust would then read the main checkout's settings), and a worktree is linked when its nearest `.git` is a `gitdir:` file naming a git directory with a `HEAD` and a `commondir` inside a `.git` directory whose `gitdir` file links back. When the launcher cannot read that metadata or match the back-link, it keeps the injection with `gslite: could not establish whether <dir> is a linked Git worktree whose project settings Pi reads from its main checkout; injecting the GSLite package`): pi-rust gives a trusted project's entry precedence over the home's, whatever its version or filters, and ignores an untrusted project's. Without `--approve`/`-a` or `--no-approve`/`-na` (the last one given wins, as in pi-rust) the launcher cannot know the project's trust, so it warns `gslite: <project>/.pi/settings.json declares npm:gentle-pi, which replaces the linked home's package when Pi trusts this project; injecting the GSLite package, so Pi may report resource name collisions`. With `--no-approve` it defers to the home's package without reading the project; with `--approve` it defers only when the project's own entry passes the checks above against `<project>/.pi/npm/node_modules/gentle-pi`;
- a resumed session opened with `--session <path>`: pi-rust runs it in the session's stored working directory, so the launcher checks that directory's `.pi/settings.json` instead of the launch directory. As in pi-rust, the last `--session <value>` wins (`--session=<value>` is not the option), `--no-session` ignores `--session` and `--resume`, and a value containing `/` or `\` or ending in `.jsonl` is a path resolved lexically against the launch directory (so `missing/../b.jsonl` names `b.jsonl` even when `missing` does not exist); any other value is a session id, which is never read as a file. pi-rust looks an exact or partial id up in its default session directory, `<agent home>/sessions/--<working directory with /, \ and : replaced by ->--`, which working directories such as `/work/a-b` and `/work/a/b` share, and opens a match there in the session's own project without checking it, so a session id keeps the injection with `gslite: --session <id> is a session id Pi looks up in its default session directory without checking the session's project, so it may open another project's session whose settings GSLite cannot check before the launch; injecting the GSLite package, so Pi may report resource name collisions`. An exact `--session-id <id>` (the last one wins) is looked up the same way when no `--session` id applies, so it keeps the injection with the same warning naming `--session-id <id>`; with `--no-session` pi-rust creates a new session with that id without a lookup, so it defers as before. A custom session directory (`--session-dir`, else a non-empty `PI_CODING_AGENT_SESSION_DIR`, else a non-empty `sessionDir` setting, the project's replacing the home's, with a leading `~` expanded) that differs from the default only resolves sessions of the launch project (Pi offers to fork another project's or aborts), so there the launch project is checked as before; `--no-session` and `--no-approve` keep their behavior. A path to a missing file starts a new session in the launch directory. If the session's project cannot be established (the file is unreadable or has no `cwd`), GSLite stays injected and the launcher warns `gslite: could not establish the resumed session's project from <path>; injecting the GSLite package`; when the stored working directory no longer exists (pi-rust then fails, or continues in the launch directory after a prompt), it stays injected with `gslite: the resumed session <path> records the working directory <dir>, which does not exist, so Pi may continue it in the launch directory; injecting the GSLite package, so Pi may report resource name collisions`;
- `--resume` or `-r` without an explicit `--session` (and without `--no-session`): its picker can open a session from another project after the launch, so GSLite stays injected with `gslite: --resume lets Pi open a session from another project, whose settings GSLite cannot check before the launch; injecting the GSLite package, so Pi may report resource name collisions`, unless `--no-approve` makes Pi ignore every project's settings;
- an explicit `--no-extensions` or `-ne` outside an option value and before a bare `--`: pi-rust then loads no settings package extensions but still loads `--extension`, so GSLite stays injected and the flag is passed through unchanged. Options that take a value consume the next argument as pi-rust does, so `--name -ne` names the session and still defers, while `--name -- -ne` names it `--` and keeps the injection. `--mode`, `--use-theme`, `--tui-mode` and `--extension-runtime` consume the next argument only when it does not start with `-`, so `--mode -ne` and `--mode --no-extensions` read the flag (and pi-rust then reports the missing mode), `--mode --foo` leaves `--foo` an unknown option, and `--mode -- -ne` ends the options before `-ne`; `--mode acp` keeps the injection, because an ACP server serves sessions for the projects its clients choose rather than the launch directory, unless `--no-approve` makes Pi ignore every project's settings;
- a `settings.json` or installed `package.json` that cannot be read, reported as `gslite: could not read <file> (<reason>); injecting the GSLite package`.

Isolated and `--home` sessions always inject GSLite, and pass-through subcommands (`gslite --link extensions ...`, `install`, `remove`, `list`, extension updates) are unchanged.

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

## Update pi-rust

`gslite update` installs the latest published pi-rust release (or a chosen version) into the active runtime slot without compiling anything:

```sh
gslite update
gslite update 0.12.57
```

The launcher resolves the release, downloads the archive for the current platform, verifies its SHA-256 against the release `SHA256SUMS` (the pinned version uses the hashes shipped with GSLite), extracts the binary, and writes `<GSLITE_HOME>/runtime/pi-rust/current.json`. Subsequent `gslite` launches and `gslite --version` use that active version. Release resolution, download, checksum, extraction and unsupported-platform failures exit with an error and leave the previously active runtime unchanged.

`gslite update` takes at most one version; `gslite update --extensions` and `gslite update <package>` keep passing through to pi-rust (see Extensions), and self-update requests such as `gslite update --self` exit non-zero with a pointer to `gslite update` and `gslite upgrade`.

## Upgrade GSLite

`gslite upgrade` updates the GSLite package itself along a channel:

```sh
gslite upgrade                    # release channel (default)
gslite upgrade --channel release
gslite upgrade --channel main
```

It reinstalls GSLite globally with the package manager that owns the running installation: pnpm when the package lives under the pnpm home (`PNPM_HOME`, else pnpm's platform default), npm when it is `$(npm root -g)/@zhalker/gslite`. A linked source checkout or an installation whose package manager is not on `PATH` is refused without changing anything. The install runs from a private temporary directory (so a project's `packageManager` pin never applies); pnpm runs `pnpm add -g <spec> --allow-build=@zhalker/gslite` so the package postinstall runs, npm runs `npm install -g <spec>`. A failed install reports the tail of the package manager's output and records nothing.

**Release channel.** GSLite resolves the latest published version from the npm registry (`@zhalker/gslite`, exact stable `x.y.z` only). When npm is unavailable or has no stable version, it falls back to the latest GitHub release tag (`github:zhalker/gslite#<tag>`), and when there is no release, to the latest `main` commit (`github:zhalker/gslite#<sha>`). The new package's postinstall installs and verifies its pinned Gentle AI; where the installed package can be located (npm), `gslite upgrade` checks that the pinned binary is present and fails with recovery guidance otherwise. Switching back to release removes the main channel's dev-binary registration only when it names a binary under `<GSLITE_HOME>/main/gentle-ai/`; any other registration is left untouched. It then records `{"schema":"gslite.channel/v1","channel":"release"}` in `<GSLITE_HOME>/channel.json`.

**Main channel.** GSLite resolves the latest `main` commits of `zhalker/gslite` and `Gentleman-Programming/gentle-ai`. `channel.json` belongs to a GSLite home while the package install is global, so GSLite main is reinstalled even when the saved commits match; a malformed `channel.json` fails closed with instructions to fix or delete it. Gentle AI is rebuilt when its commit changed or when this home's dev-binary registration does not point at the existing built binary for the resolved commit. It installs `github:zhalker/gslite#<commit>` and, when needed, builds Gentle AI from `<commit>` with `go install github.com/gentleman-programming/gentle-ai/v5/cmd/gentle-ai@<commit>` through the Go module proxy and checksum database (SumDB). The build runs in a sealed environment under `<GSLITE_HOME>/main/.build` (`GOTOOLCHAIN=local`, `CGO_ENABLED=0`, no user `GOFLAGS`/`GOPROXY`/`GONOSUMDB`), which is always removed. The binary is published to `<GSLITE_HOME>/main/gentle-ai/<commit>/` only after `go list -m` confirms the module origin is that commit, `go version -m` confirms the embedded module version, and the binary reports the same version. It is then registered as the Gentle AI dev binary in `<GSLITE_HOME>/gentle-ai/dev-binary.json`, never in the user's Pi configuration, and `channel.json` records both commits.

The main channel requires a local Go toolchain **1.25.10 or newer on `PATH`**; GSLite does not download Go and stops before installing anything when Go is missing or older. If GSLite main installs but the Gentle AI build fails, the command exits non-zero saying GSLite was updated but Gentle AI was not, records no channel and registers nothing; rerun `gslite upgrade --channel main` to retry.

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

`gslite extensions ...`, `gslite install`, `gslite remove`, `gslite list`, and extension-only `gslite update` commands (`--extensions`, `--extension`, or a package source) pass straight through to pi-rust against the selected home (isolated by default; link with `--link` or a persisted `link` preference). A bare `gslite update` updates pi-rust itself, and a pi-rust self-update request (`--self`, `--all`, `pi`, `self`) is refused so pi-rust cannot bypass the launcher's verified runtime.

## Native review runtime

The package `postinstall` provisions the package-local Gentle AI binary used by native review. Package managers that skip lifecycle scripts leave that binary absent, which only affects native review operations and reports explicit recovery guidance. From the installed package directory, run `node scripts/install-gentle-ai.mjs` to provision it; on Windows that path builds from source and requires Go 1.25.10 or newer.
