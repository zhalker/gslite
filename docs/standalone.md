# Standalone GSLite

GSLite can run as a standalone global command named `gslite`, with its own state under a `.gslite` folder and pi-rust as the agent host. The package keeps its Pi package installation path (`pi install npm:@zhalker/gslite`) unchanged.

## Install from Git

Until the package is published on npm, install the global command from the repository:

```sh
pnpm add -g "github:zhalker/gslite#<tag-or-commit>"
```

Use a tag or commit instead of a moving branch so the bootstrap is reproducible. The tag pins only the bootstrap command; the first run installs the latest published release into `~/.gslite`, not necessarily the tagged version. After installation, start GSLite with:

```sh
gslite
```

The same command accepts every pi-rust argument unchanged, including RPC mode:

```sh
gslite --mode rpc
```

### Owned launcher (first run and migration)

The install above starts through the package manager's global shim. Once a bundled version is selected, the bootstrap always delegates to that version before parsing commands, including normal sessions, `--link`, help, version and management commands. Delegation itself neither changes `PATH` nor removes the global package; you do not have to finish migration to use the selected version.

**First run.** A bootstrap that provides the owned launcher provisions it on its own: the first `gslite` session run (`gslite`, `gslite --mode rpc`, `gslite -p ...`, also with `--isolated` or `--home <dir>`) that finds no bundled install in `<GSLITE_HOME>` (no `gslite/current.json` store pointer) installs the owned launcher and the latest GSLite release there through the same release-channel composition as `gslite bundled-install`, without an install prompt, then verifies the launcher and runs the migration flow below before handing off. Progress, the install report, migration questions/messages and the hand-off notice go to stderr, so stdout stays the session's (RPC/JSON modes). On macOS and Linux the release's Gentle AI is a prebuilt binary; on Windows it is built from source with Go, so the first run can take a few minutes there, as in gentle-shell. The launcher then hands the session off to the owned launcher dispatcher (`<GSLITE_HOME>/bin/gslite-dispatch.mjs`, run with the same Node) with the original arguments, so the first run already runs the bundled version. It shares `<GSLITE_HOME>/agent` and `<GSLITE_HOME>/runtime`, so sessions and the pi-rust runtime are kept. Later runs find the pointer and never provision again.

The first-run install never happens for a linked run (`--link` or a persisted `link` home mode, which reuse an existing Pi home) or for the non-session commands: `--help`, `--version`, `home`, `setup`, `update`, `upgrade`, `bundled-install` and the pi-rust management subcommands such as `extensions` or `update --extensions`. It fails closed: a store pointer that exists but cannot be validated, a failed install or a dispatcher that cannot start exits non-zero and never falls through to the bootstrap pi-rust session.

**Migration and re-run.** `gslite bundled-install` stays the explicit command to run the release install again or to migrate an existing global install; the main channel stays `gslite upgrade --channel main`.

> **Note:** `v0.1.0` and earlier tags predate the owned launcher and have neither
> the first-run install nor `gslite bundled-install`. The bootstrap must come from a
> ref that actually provides them — `v0.2.0` (or later) or `main`. Install that ref
> first, then start `gslite` or run the explicit install into `~/.gslite`:

```sh
pnpm add -g "github:zhalker/gslite#v0.2.0"
```

```powershell
gslite bundled-install
```

Both report the installed version and `gslite: owned launcher: <launcherPath>`; the explicit install report goes to stdout, the first-run report to stderr. A failed install leaves the previous version selected. With no selected bundle, this package's `gslite upgrade` installs into the bundled home too. Only an older global release may still reinstall the global package (`pnpm add -g` / `npm install -g`); use the first run or `bundled-install` to migrate. `gslite bundled-install` can repair a missing owned dispatcher when the selection and ownership marker are valid; foreign or changed dispatchers still fail closed.

### Guided migration

After a successful `gslite bundled-install` or first-run install, GSLite verifies the owned launcher before offering migration. Interactive means **both stdin and stderr are TTYs**, no `CI` environment variable is present, and no `--mode rpc`, `--mode json`, `-p` or `--print` is used (including `--mode=rpc|json` and `--print=...`). Otherwise it never asks, writes `PATH`/a shell profile or migration state, or removes the global package. The install and delegation still work; the post-install flow prints the PATH instruction and, only when ownership is verified, the exact manual removal command to stderr.

The interactive introduction is:

```text
gslite: Complete the migration to the verified bundled GSLite launcher
```

**PATH.** When an entry is needed and can be safely written, the question is `Add <binDir> to your PATH (<target>)? [y/N]` (placeholders are replaced with actual paths). On Windows, `<target>` is `HKCU\Environment\Path`: the owned bin is **prepended** to the user Path, preserving its existing `REG_SZ`/`REG_EXPAND_SZ` kind and unexpanded values. On POSIX, one line marked `# gslite bundled install` is added to the profile chosen from `$SHELL`:

| Shell | Profile |
| --- | --- |
| zsh | `$ZDOTDIR/.zshrc` if `ZDOTDIR` is absolute, otherwise `~/.zshrc` |
| fish | `$XDG_CONFIG_HOME/fish/conf.d/gslite.fish` if `XDG_CONFIG_HOME` is absolute, otherwise `~/.config/fish/conf.d/gslite.fish` |
| bash on macOS | First existing `~/.bash_profile`, `~/.bash_login`, `~/.profile`; otherwise `~/.bash_profile` |
| Other bash | `~/.bashrc` |
| Other shells | `~/.profile` |

Linux Bash planning targets non-login shells (`~/.bashrc`); `$SHELL` alone cannot identify login mode. For login shells (for example SSH), manually add the printed line to the first startup file Bash reads (`~/.bash_profile`, `~/.bash_login`, `~/.profile`), or ensure that file sources `~/.bashrc`.

The line is `export PATH="<binDir>:$PATH" # gslite bundled install`, or `set -gx PATH '<binDir>' $PATH # gslite bundled install` for fish. Existing entries are not duplicated; unsafe or linked profiles get manual instructions instead. If the bin path itself cannot be quoted safely, no rejected shell line is printed: `gslite: The bin path cannot be safely quoted; choose a quoting-safe owned launcher path`. A successful change records `<GSLITE_HOME>/gslite/path-entry.json` and prints:

```text
gslite: Open a new terminal so it finds the owned `gslite` launcher.
```

If receipt persistence fails, GSLite attempts to undo only its exact PATH entry, preserving original bytes (including non-UTF-8 bytes), not restore a full snapshot. An added separator is removed only while the owned line is last and every byte before the separator has the original length and SHA-256 recorded in the receipt. Otherwise the separator stays: after a prepend, for example, reverting leaves `prefix\noriginal\n`, including the extra harmless final newline. Inserted or appended lines keep their newlines, even when they repeat the original tail; an edited owned line is kept. Legacy receipts without a full-prefix proof keep the separator too; any old tail metadata is ignored. An append that fails partway is cleaned up only when the original prefix and partial suffix can be verified; otherwise it reports `Profile append failed; profile may be partially modified; inspect it before retrying`. Windows retains unrelated PATH components, including empty ones. It warns if another executable may shadow the owned launcher: `gslite: warning: <path> may shadow the owned gslite launcher on PATH` (Windows machine PATH can still precede user Path).

**Global removal.** Only a uniquely verified npm/pnpm installation of `@zhalker/gslite` is eligible. For bootstrap-side migration, the running package's real path must match that global installation; npm must resolve exactly to `<npm root -g>/@zhalker/gslite`, pnpm must be inside the resolved `PNPM_HOME`. Flat pnpm roots before v11 may contain a non-link package directory or a link into that install's `node_modules/.pnpm/` virtual store. pnpm 11 uses a `global/v11/<64-hex sha256>` directory link (a junction on Windows) to a plain sibling install directory such as `<nnnn-16hex-0>`. GSLite resolves that install directory first and accepts it only when it is a real directory that is a direct child of the same `global/v11` directory, either directly or through one hash-named link (never a chain of links). It then requires `node_modules/@zhalker/gslite` to be a link into that real install's own `node_modules/.pnpm/` tree, with real (non-link) directories along the way. **Default global virtual store limitation:** pnpm 11 can instead link the package to its shared global virtual store outside that tree. GSLite does not currently verify that layout, so it leaves such an installation untouched and does not offer automatic removal. A hand-made direct package directory is refused for pnpm 11, and so is a hash-named link to any directory that is not a direct child of `global/v11`, even inside `PNPM_HOME`. Links to a foreign checkout, a sibling install's store or another global version, a store linked to a foreign tree, and nested links escaping the store are unverified even inside `PNPM_HOME`. A customized pnpm global directory outside `PNPM_HOME` remains unverified and is not automatically removed. Install-group semantics are not inferred from the `global` spelling alone: any `v11` root, including one under a customized global directory inside `PNPM_HOME`, gets the same pnpm 11 proof. A pnpm root that is neither a pre-v11 `node_modules` root nor a `v11` root (for example `global/v12`, or a `node_modules` below a `v11` directory) has removal semantics GSLite cannot prove, so an `@zhalker/gslite` found there is unverified and never removed. For pnpm 11, `PNPM_HOME` (or pnpm's platform default) must be spelled as its real path: pnpm resolves a link or alias again when it runs, possibly to another directory, so a pnpm 11 install is not removed through an aliased `PNPM_HOME` (older flat layouts keep alias support).

**pnpm 11 install groups.** pnpm 11 `pnpm remove -g` removes the whole install group that contains the package, together with every other direct dependency of that group. pnpm takes group membership from the `dependencies` of the group's root `package.json` (the install directory above). Packages added together in one command (for example a comma-separated `pnpm add -g` list, or space-separated packages on pnpm 11.0) can share one group, and groups created that way remain shared after a pnpm upgrade, so GSLite does not assume each package has its own group. GSLite only offers or runs the pnpm 11 removal when that `package.json` is a regular file (not a link, directory or other special file) of at most 64 KiB, is strict UTF-8 JSON without a byte-order mark or duplicate keys, has an own `dependencies` object that includes `@zhalker/gslite` as a direct dependency with a non-empty string spec, and declares no `devDependencies`, `optionalDependencies`, `peerDependencies`, `bundleDependencies` or `bundledDependencies`. Every declared member name must be a well-formed npm package name (lowercase, no control characters or terminal escapes) and every spec a non-empty string. A missing, unreadable, malformed, ambiguous, linked, oversized or otherwise invalid manifest makes the installation unverified: nothing is offered and nothing is removed. Because pnpm removes the whole group directory, the manifest alone is not enough: the group root may contain only `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml` (regular files) and a real `node_modules` directory; `node_modules` only the pnpm-owned `.pnpm` virtual store and `.bin` shim directories, the `.modules.yaml` and `.pnpm-workspace-state*.json` metadata files, one `@scope` directory per declared scoped member and one link per declared unscoped member; each `@scope` directory holds only links to its declared members. Any other entry, such as an unlisted `node_modules/typescript`, an undeclared `@scope` package, a `.ignored` directory, a linked lock file or a user file or directory in the group root, makes the installation unverified with `pnpm 11 global install group <dir> contains unexpected <entry>`. pnpm-owned metadata GSLite does not know yet is refused the same way. Every pnpm 11 consent is bound to the exact verified group directory identity and its complete member list, never mutable state or prompt text alone. A sole-member group (only `@zhalker/gslite`) is confirmed with the ordinary removal question; a group with other direct members is still eligible, but GSLite first lists every other member (sorted, untruncated — a list it cannot enumerate completely and safely is refused, never truncated) and asks an explicit confirmation that the whole group and those members will also be removed. Right before the package manager runs, GSLite re-proves the group and refuses if its identity or membership changed after consent (a member added or removed, an alias retargeted, or a sole-member directory replaced at the same path while the prompt was open). Each check binds the group directory's device and file identity: the complete layout is proven, then the manifest and contents are read, then the layout is proven again while the directory keeps the same identity and alias resolution. This happens during discovery, again during the removal-time location, and once more immediately before the package manager runs, where the group, its identity and the package must match the removal-time location; a swapped group directory, a retargeted package link or store, or a membership change in between refuses the removal. The manifest is read without following a link at its own path: it is opened only if its device and file identity match before the open, after the open and after the read, using `O_NOFOLLOW` where available (not on Windows). These checks have limits: a same-user process changing the group, its parent directories or `PNPM_HOME` after the last check, while pnpm starts or runs, cannot be excluded; and pnpm can still remove part of the group if it fails. Before any manual pnpm removal, inspect the group yourself (its `package.json` and `node_modules`); if it is shared or holds other content, remove `@zhalker/gslite` only when you accept that `pnpm remove -g @zhalker/gslite` also removes everything else in that group, and reinstall the packages you need afterwards.

Deferred owned-launcher runs locate and re-verify the saved global installation instead. Linked npm installs, unknown or ambiguous ownership are not automatically removed. Ownership is checked again immediately before removal; saved migration state is not ownership proof. The questions are exactly:

```text
Remove the old global @zhalker/gslite with npm (npm uninstall -g @zhalker/gslite)? [y/N]
Remove the old global @zhalker/gslite with pnpm (pnpm remove -g @zhalker/gslite)? [y/N]
```

A shared pnpm 11 group lists its other members first and asks a distinct confirmation (all members shown, untruncated):

```text
Remove the old global @zhalker/gslite with pnpm (pnpm remove -g @zhalker/gslite)?
pnpm 11 remove -g removes the entire install group, which also contains:
  @other/tool
  typescript
Those packages will be removed too. Remove the whole group and all the packages above? [y/N]
```

For both PATH and removal questions, only `y` or `yes` (case-insensitive, surrounding whitespace ignored) accepts; Enter, EOF and Ctrl+C mean No. A terminal read error instead reports a migration failure without recording a decline. **npm** is offered and removed in the same run. **pnpm** is deferred when the owned bin has been added or is already on PATH:

```text
gslite: Global pnpm removal will be offered on the next interactive run from the owned launcher in a new terminal
```

Open a new terminal and run `gslite` through the owned wrapper. pnpm's Windows `.cmd` shim can corrupt the exit code if deleted while it is running, so pnpm removal is never offered from that global shim. The new owned wrappers pass a private first argument (`--gslite-owned-launcher-v1`) to the dispatcher only; the dispatcher removes it from the arguments before anything else sees them and passes process-local evidence. An inherited environment variable never counts as evidence (a leftover `GSLITE_OWNED_LAUNCHER` is deleted), so child processes cannot inherit it. Bootstrap hand-offs strip leading occurrences of that private argument even when typed by hand, but preserve non-leading occurrences used as user values (for example `-p --gslite-owned-launcher-v1`). Older wrappers do not pass it, so neither a bootstrap hand-off nor an older wrapper triggers the deferred offer. This is provenance for the prompt, not authentication: code running as the same user can still invoke the dispatcher with the argument. Pending removal is checked before the owned launcher's command, including help/version; an explicit `gslite bundled-install` from that wrapper can also offer it.

Declining removal is recorded once in `<GSLITE_HOME>/gslite/migration.json` and suppresses subsequent automatic offers; `gslite bundled-install` offers again when ownership is verified. That file also records pending pnpm removal. If the owned bin is not on PATH and its addition was declined, pnpm gets the manual command instead of a deferred offer.

**Failure and recovery.** Removal affects only the global package, not the bundled launcher. A failed removal may leave the global package **partially removed**. The bundled launcher and its PATH entry stay installed; `gslite bundled-install` exits 1. First run instead prints `gslite: warning: migration was not completed; continuing with the verified bundled session` and still starts that session, returning its exit code. For npm the failure message is:

```text
gslite: could not remove the global @zhalker/gslite with npm; it may be partially removed. The bundled GSLite launcher stays installed. Remove it manually with: npm uninstall -g @zhalker/gslite
```

For pnpm it never prints a removal command: the failure may have changed or partially removed the install group, so no current group proof exists. Inspect the group (its `package.json` and `node_modules`) before removing anything manually:

```text
gslite: could not remove the global @zhalker/gslite with pnpm; it may be partially removed. The bundled GSLite launcher stays installed. No pnpm removal command is suggested: pnpm 11 removes a whole global install group, so check which packages share that group before removing anything manually
```

A **refused** removal runs no package manager and removes nothing: GSLite prints the refusal reason, keeps any pending removal, and does not record a decline. For npm it then prints `gslite: Remove the old global @zhalker/gslite manually with: npm uninstall -g @zhalker/gslite`. For pnpm it never prints a removal command, because the refusal means the pnpm 11 install group was not proven safe to remove right before the runner (for example its membership changed after consent, or it became shared without a recorded confirmation):

```text
gslite: The old global @zhalker/gslite was not removed; the bundled launcher stays installed. No pnpm removal command is suggested: pnpm 11 removes a whole global install group, so check which packages share that group before removing anything manually
```

If the pnpm removal stops with an unexpected internal error after you accepted, the same pnpm failure message is printed, followed by the error detail on the next line:

```text
gslite: could not remove the global @zhalker/gslite with pnpm; it may be partially removed. The bundled GSLite launcher stays installed. No pnpm removal command is suggested: pnpm 11 removes a whole global install group, so check which packages share that group before removing anything manually
```

This matches [Gentle Shell](https://redirect.github.com/Gentleman-Programming/gentle-shell): neither provides backup/rollback of the global package. Do not assume a failed removal preserved it.

**Manual fallback.** For non-interactive runs or declined PATH changes, follow the printed instruction. POSIX prints `gslite: Add this line to <file>, then open a new terminal: <line>` for a profile plan. Windows normally prints the following (with `<binDir>` replaced by the actual owned bin):

```text
gslite: Add the owned launcher to your user PATH, then open a new terminal (PowerShell): [Environment]::SetEnvironmentVariable('Path', '<binDir>;' + [Environment]::GetEnvironmentVariable('Path', 'User'), 'User')
```

For the default home, this fallback is PowerShell-pasteable (substitute your absolute `GSLITE_HOME` if set):

```powershell
[Environment]::SetEnvironmentVariable('Path', "${env:USERPROFILE}\.gslite\bin;" + [Environment]::GetEnvironmentVariable('Path', 'User'), 'User')
```

Open a new terminal, check `gslite --version`, then remove the old global package with the verified owner's command only. The flow prints `gslite: Remove the old global @zhalker/gslite manually with: npm uninstall -g @zhalker/gslite` or `gslite: Remove the old global @zhalker/gslite manually with: pnpm remove -g @zhalker/gslite`.

## Home and runtime

GSLite keeps its own state in `~/.gslite` (override with an absolute `GSLITE_HOME`):

| Path | Contents |
| --- | --- |
| `~/.gslite/agent/` | Pi-compatible agent settings, credentials, models and sessions (isolated mode, default) |
| `~/.gslite/gentle-ai/` | GSLite configuration, profiles, banner settings and policies (isolated and `--home` modes; `--link` uses the linked Pi config home instead and never creates this directory) |
| `~/.gslite/config.json` | Saved default home mode (`link` or `isolated`) |
| `~/.gslite/runtime/pi-rust/v0.12.77/` | The pinned pi-rust binary provisioned on first use |
| `~/.gslite/runtime/pi-rust/current.json` | The active pi-rust version chosen by `gslite update` |
| `~/.gslite/bin/` | The owned `gslite` launcher written by the first session run or `gslite bundled-install` |
| `~/.gslite/gslite/versions/<id>/` | GSLite versions installed by the first session run, `gslite bundled-install` or `gslite upgrade` |
| `~/.gslite/gslite/current.json` | The selected bundled GSLite version (the store pointer) |
| `~/.gslite/gslite/path-entry.json` | Receipt for the exact guided PATH entry |
| `~/.gslite/gslite/migration.json` | Pending pnpm removal or a remembered removal decline |

By default the launcher does not use `~/.pi` as its own home and removes inherited `GENTLE_PI_CONFIG_HOME` and `GENTLE_SHELL_PREFIX` overrides for the process it starts. Explicit `--link` mode opts into reusing the user's Pi agent home as described below.

On first use, `gslite` downloads the pinned pi-rust release for the current platform and architecture, verifies the archive SHA-256, extracts the binary into `<GSLITE_HOME>/runtime/pi-rust/<version>`, and records a manifest. Later launches reuse the verified binary. The launcher never resolves pi-rust from `PATH`.

Run only the provisioning step without starting a session:

```sh
gslite setup
```

`gslite --help` prints the launcher options and `gslite --version` prints both versions without downloading the runtime. If provisioning fails, rerun `gslite` with network access or point `GSLITE_PI_RUST_BIN` to an existing absolute pi-rust binary for development.

The launcher starts pi-rust with the GSLite package extensions injected and installed extension discovery enabled, so delegated subagents inherit the same package and binary plus the extensions installed in the selected agent home. A linked Pi home that already declares `gentle-pi` is the one exception: it is taken over or deferred to (see Home modes and Pi sessions). Extensions run with `PI_EXTENSION_RUNTIME=node` by default because GSLite uses Node APIs; an explicit `PI_EXTENSION_RUNTIME` value is preserved.

## Home modes and Pi sessions

`gslite` starts in the isolated `~/.gslite/agent` home by default. To reuse the user's existing Pi home instead (sessions, credentials, models and chats):

```sh
gslite --link
gslite --link --session <id-or-path>
```

`--link` resolves the user's Pi agent home from `GENTLE_SHELL_USER_PI_HOME`, then `PI_CODING_AGENT_DIR`, then `~/.pi/agent`, expanding a leading `~` in either environment value to the home directory as pi-rust does (so `PI_CODING_AGENT_DIR=~/.pi/agent` names the same home the child opens). The GSLite launcher never auto-provisions that home or modifies its settings/theme on its own; pi-rust sessions (including session files and MCP caches) and explicit package/extension commands you run against the linked home write there as Pi normally does. The GSLite runtime stays under `<GSLITE_HOME>` (`~/.gslite` by default), while the Gentle AI configuration (model profiles, banner settings, policies) comes from the linked Pi config home: an absolute `GENTLE_PI_CONFIG_HOME` wins (a relative or empty value is ignored), else `~/.pi/gentle-ai`. The session receives it as `GENTLE_SHELL_CONFIG_HOME` (nested launches resolve the same one, recorded in `GENTLE_SHELL_USER_PI_CONFIG_HOME`); the launcher never creates or writes it, and a linked launch no longer creates `<GSLITE_HOME>/gentle-ai`. `--isolated` explicitly selects the isolated home, and `--home <absolute-dir>` uses a custom agent home. These leading flags are mutually exclusive; a flag overrides a saved preference for that run only.

A linked Pi home that already installs `gentle-pi` loads it from its own settings, so injecting GSLite as well would register the same skills, prompts and themes twice and Pi would warn about name collisions. A linked session therefore never injects the GSLite package root next to the home's package: when the linked home's `settings.json` lists `npm:gentle-pi` in `packages`, with or without a version spec (`npm:gentle-pi@5.3.0`, `npm:gentle-pi@>=5.0.0 <6.0.0`, `npm:gentle-pi@latest`), as a plain string or as an object holding only `source`, where a JSON `null` on `autoload`, `extensions`, `skills`, `prompts` or `themes` also counts as absent because pi-rust reads those fields as `Option<T>` and deserializes null to `None` (pi-rust trims the text after `npm:` before matching the package name, so `npm:gentle-pi ` and `npm: gentle-pi` also count; a leading space before `npm:` does not), and pi-rust would load the whole package from where it installs it (`<linked home>/npm/node_modules/gentle-pi/package.json` naming `gentle-pi`, with a string `version` that every declared spec accepts under npm range rules (and is at most 256 bytes when a range is checked, since pi-rust's parser rejects a longer installed version), its `pi` manifest listing at least one extension, each holding a script pi-rust loads, and every `skills`, `prompts` and `themes` path it lists present as a file or as a directory in which pi-rust discovers a resource of that kind), `gslite --link` (and a persisted `link` preference) starts pi-rust without `--extension <GSLite package root>` and takes the home's gentle-pi over with GSLite's extensions (see Linked takeover below) or, when it cannot reproduce the home faithfully, defers to it as before: no injection and no `GENTLE_SHELL_CHILD_PACKAGE_INJECTION` signal, dropping one inherited from an outer launch, so the session runs the home's gentle-pi. The launcher only reads `settings.json`, that `package.json`, the listed resource paths, the project's `.pi/settings.json` and Git worktree metadata (below), never writes them. Leading UTF-8 BOMs in either JSON file, in a project's `.pi/settings.json` and in an extension directory's own `package.json` are stripped, however many there are, as pi-rust strips them. The installed manifest and an extension directory's own `package.json` are decoded as strict UTF-8, so an invalid byte in either keeps the injection (pi-rust reads both with `read_to_string`), while `settings.json` stays lossy, as pi-rust decodes settings. In every other case GSLite is still injected:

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

**Linked takeover (issue #45).** An upstream gentle-pi in the linked home cannot mount GSLite's sidebar on pi-rust, so after the checks above pass, the launcher starts pi-rust with `--no-extensions` and passes back, each with `--extension` and in this order: GSLite's `<package>/extensions` directory (not the package root, so GSLite's skills, prompts and themes are not loaded and cannot collide with the home's gentle-pi resources, which pi-rust still resolves from the settings packages under `--no-extensions`); every other linked home `packages` entry as its local directory (`<linked home>/npm/node_modules/<name>` for `npm:<name>[@<spec>]`, installed, naming that package and with a version the spec accepts; a local path resolved against the linked home), skipping `npm:gentle-pi`, `npm:@zhalker/gslite` and duplicates; `<linked home>/extensions` when it exists; and the enabled built-ins `builtin:llama.cpp`, `builtin:codemode`, `builtin:tool-search` and `builtin:mcp`, honoring the home's top-level `extensions` overrides on them (`!builtin:<glob>` with `*`/`?`, `+builtin:<name>`, `-builtin:<name>`). `GENTLE_SHELL_CHILD_PACKAGE_INJECTION` records the same list with `noExtensions: true` and the checked project directory, so delegated children start the same way only when their working directory is that same project; a child in another project keeps its own settings discovery. It falls back to the deferral above, without a warning, whenever it cannot reproduce what pi-rust would load: a package entry with options (a non-null `autoload`, `extensions`, `skills`, `prompts`, `themes` or any other key), a `git:`, `github:`, URL, `ssh`, `marketplace:`, `~` or other unsupported source, a missing local path or npm package, a manifest naming another package or a version its spec rejects or cannot check, a top-level `extensions` entry that is not such a `builtin:` override (a local extension path, `!*`, a brace, character-class or `**` glob, an unknown built-in), project settings with `packages` or `extensions` entries or that are not a JSON object, a project `.pi/extensions` directory, or `--no-approve` (the project is then never read).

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

## Fullscreen panels and pi-rust versions

GSLite's fullscreen layout shows the live-work rail (Todos, Jobs, Agents) in a side panel beside the transcript and the Status bar in a bottom panel below the dock. On pi-rust these mount on the host's native fullscreen slots (`setSidePanel` and `setBottomBar`), which pi-rust first ships in v0.12.72. pi-rust owns the slot layout: GSLite hands it a fixed-width side component and a bottom component instead of replacing the whole fullscreen layout tree, so the side panel sits beside the transcript (not the whole dock) and the bottom panel sits below the dock. With header placement set to `top`, its model, context, cost, and usage information is shown in that bottom panel rather than above the transcript; this leaves the host's startup header intact.

The bundled runtime is pinned to pi-rust v0.12.77, which ships the slot API, so the fullscreen panels appear on the default runtime. GSLite still detects the slots when the host loads and installs the panels only when both are present; on an older host it keeps the earlier behavior, so the fullscreen layout shows no side or bottom panels and the regular-mode dock is unchanged.

Current limitation: pi-rust does not forward mouse input to the JavaScript components mounted in its slots, so the fullscreen panels are visual only there. Handling mouse input in the slots is a separate follow-up and is not addressed here.

## Upgrade GSLite

With a selected bundle, `gslite upgrade` upgrades GSLite inside the owned, versioned bundled home under `<GSLITE_HOME>` (`~/.gslite` by default), even through the bootstrap shim. The upgrade itself never runs a global `pnpm add -g` / `npm install -g`, writes `PATH` or a shell profile, or removes the old global install. A pending pnpm removal offer can precede the command on an interactive owned-launcher run (see [Guided migration](#guided-migration)).

```powershell
gslite upgrade                    # release channel (default)
gslite upgrade --channel release
gslite upgrade --channel main     # GSLite main + Gentle AI main from source (needs Go)
```

A failed upgrade never replaces the previously selected version: the whole candidate is installed into a private stage, its package identity, dependencies and package-local Gentle AI are verified against the running installation's trusted resolver, and only then is it published and selected under the store's activation lock. A failure before the selection leaves the previous version and pointer untouched.

**Release channel.** GSLite resolves the latest published version from the npm registry (`@zhalker/gslite`, exact stable `x.y.z` only). When npm is unavailable or has no stable version, it falls back to the latest GitHub release tag (an immutable `github:zhalker/gslite#<commit>`). It never falls back to the `main` branch: when there is no release, the command fails closed without changing anything. The candidate is fetched with the npm-cli.js bundled with the running Node into an isolated stage with empty user/global npm config, sealed Git config and no inherited credentials; the release pin is never substituted for a `main` build.

**Main channel.** `gslite upgrade --channel main` installs GSLite `main` at its immutable main commit and builds Gentle AI `main` from source at its own immutable main commit (needs Go 1.25.10 or newer on `PATH`). The built binary is registered as the GSLite-isolated dev binary and the version is selected only after both are verified; there is no release Gentle AI fallback, so a missing Go, a failed build or a verification mismatch leaves the previous version and pointer untouched.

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
