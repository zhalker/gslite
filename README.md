# GSLite

A minimal, independently maintained derivative of [gentle-shell](https://redirect.github.com/Gentleman-Programming/gentle-shell), released under the MIT license. It starts from the gentle-shell codebase and keeps only what a small, focused Pi harness needs: sessions, jobs, profiles, usage, permissions and the ODD workflow with subagents and native review.

> **Status: early releases.** GSLite is distributed as `@zhalker/gslite` from [GitHub releases](https://github.com/zhalker/gslite/releases). It keeps the parts of gentle-shell a small, focused Pi harness needs and drops the rest; the current surface is what this README documents.

## What it is

GSLite is a [Pi](https://redirect.github.com/badlogic/pi-mono) package and a standalone `gslite` command on a pinned pi-rust host. It turns a session into an ODD (Organic Driven Development) harness:

- a persona and workflow prompt for the orchestrator;
- bounded subagents (explorer, writer, verifier) run as isolated `pi`/pi-rust children over RPC;
- task tracking with a feature document and a visible todo list;
- native review for high-risk candidates;
- the retained Desktop RPC bridge that a desktop client uses over Pi's RPC mode.

## What this repository is built on

Three rules decide what stays here and what does not:

- **Speed comes first.** Every change has to keep the harness fast; nothing ships that makes it wait.
- **Memory stays small.** RAM use is a budget, not a detail. A feature that spends it has to earn it.
- **A light harness.** Fewer modules, fewer moving parts, and nothing shipped that no one uses.

## The three gates

Every feature that wants in passes through these three, in this order:

> **1. It has to be useful to me.** Otherwise it has to solve a problem that shows up on a real day of work, and solve it without a manual.
>
> **2. It has to be pleasant to me.** Otherwise it has to be fast, quiet and predictable, with no ceremony: it should feel good on the tenth time, not only the first.
>
> **3. It has to matter to me.** Otherwise it has to change how the work actually goes. Not a roadmap item, not a trend, not another name on a feature list.

A feature that fails one of them turns around at the gate, however popular it is. Those three are the reason this repository has the shape it has, and the reason so much stays outside.

## Where the code comes from

GSLite tracks gentle-shell and syncs the upstream changes that honour these rules; what does not fit them stays out. On top of that, GSLite adds its own improvements, held to the same standard.

If you want the fuller harness, with everything gentle-shell ships, use [gentle-shell](https://redirect.github.com/Gentleman-Programming/gentle-shell) directly.

## Install

### Standalone global command (pi-rust)

Install the `gslite` command globally from a release tag. See [GitHub releases](https://github.com/zhalker/gslite/releases/latest) for the latest tag and substitute it below; this pinned example uses `v0.2.0`, the first release with the owned launcher:

```sh
pnpm add -g "github:zhalker/gslite#v0.2.0"
gslite
```

The package is not on npm yet; pin the bootstrap to a release tag or commit instead of a moving branch. The tag pins only the bootstrap command: the first run installs the latest published release into `~/.gslite` (not necessarily the tagged version). GSLite keeps its state in `~/.gslite` and provisions the pinned pi-rust runtime there on first use.

> **Note:** `v0.1.0` predates the owned launcher: it provides the basic global
> `gslite` command above but has no `gslite bundled-install`. The owned launcher and
> versioned home are introduced in `v0.2.0`, so the migration below must be run from
> `v0.2.0` (or later) or `main`.

GSLite owns its launcher and versions instead of letting a package manager rewrite a working install. With a bootstrap from a ref that provides the owned launcher, the first `gslite` session run sets it up on its own: when `~/.gslite` has no bundled install yet, it installs the owned launcher and the latest GSLite release there without a prompt (progress goes to stderr; on Windows this can take a few minutes, because Gentle AI is built from source with Go there), then starts that bundled session with the same arguments. Your agent home, sessions and pi-rust runtime in `~/.gslite` are kept. A `--link` run and the non-session commands (`--help`, `--version`, `home`, `setup`, `update`, `upgrade`, `bundled-install` and the extension subcommands) never trigger it, and a failed install exits non-zero without starting the bootstrap session.

```sh
pnpm add -g "github:zhalker/gslite#main"
gslite
```

`gslite bundled-install` stays the explicit command to re-run that install or migrate an existing setup:

```powershell
gslite bundled-install
```

Both verify the owned launcher and offer guided migration after installation in an interactive terminal: confirm adding its `bin` directory to `PATH`, then offering removal of the verified global `@zhalker/gslite` installation. Questions default to No (`[y/N]`; EOF/Ctrl+C = No). npm removal runs immediately; pnpm removal waits for the next interactive run started from the owned launcher in a new terminal. pnpm 11 `remove -g` removes a whole global install group: GSLite offers it when that group's `package.json` is safely readable and declares `@zhalker/gslite` as a direct dependency (with no other dependency fields) and the group holds nothing but its declared members and pnpm-owned metadata. A group with other direct members lists them and asks for explicit confirmation that the entire group and those members will also be removed; a sole-member group is confirmed with the ordinary question. Every pnpm 11 consent is bound to the verified group identity and member list, re-checked immediately before removal. Unreadable, malformed or unexpected groups, unknown pnpm layouts and an aliased `PNPM_HOME` are left untouched. In particular, pnpm 11's default global virtual store can place the package outside the group-local store that GSLite verifies; such installations are not automatically removed (see [docs/standalone.md](docs/standalone.md#guided-migration)). Declining removal is remembered; `gslite bundled-install` offers again. Windows prepends the user Path in `HKCU\Environment`, preserving its registry kind; POSIX adds one marked shell-profile line. The PATH receipt and migration state live in `<GSLITE_HOME>/gslite/path-entry.json` and `<GSLITE_HOME>/gslite/migration.json`. Unsafe shell quoting requires a quoting-safe owned launcher path instead of a copyable PATH line. A terminal read error is a migration failure, not a remembered No. An interrupted install with a valid selection and ownership marker but a missing dispatcher can be repaired with `gslite bundled-install`; changed or foreign dispatchers remain refused.

CI, `--mode rpc|json`, `-p/--print`, or missing stdin/stderr TTYs never prompt, change `PATH` or remove the global package. After installation they print the PATH instruction; for a verified shared pnpm group they advise inspecting the group instead of suggesting a removal command, while other verified owners receive the manual removal command. For non-interactive or declined PATH changes, use the printed instruction; this PowerShell fallback uses the default home (substitute your absolute `GSLITE_HOME` if set), then **open a new terminal**:

```powershell
[Environment]::SetEnvironmentVariable('Path', "${env:USERPROFILE}\.gslite\bin;" + [Environment]::GetEnvironmentVariable('Path', 'User'), 'User')
```

A failed install leaves the previous version selected. A failed global removal can leave that global package partially removed: the bundled launcher and its PATH entry stay, npm prints the manual command while pnpm prints none and asks you to inspect the install group first, and `bundled-install` exits 1; first run warns and still starts the verified bundled session. Like [Gentle Shell](https://redirect.github.com/Gentleman-Programming/gentle-shell), GSLite does not roll back the global package. See [the migration details](docs/standalone.md#guided-migration) for the exact questions and recovery messages.

After that, `gslite upgrade` upgrades the bundled home: the release channel reinstalls the latest published release (npm first, then the GitHub release tag; it never falls back to `main`), and `gslite upgrade --channel main` installs GSLite `main` and builds Gentle AI `main` from source (needs Go 1.25.10 or newer on `PATH`), failing closed on a missing Go, a failed build or a verification mismatch. The previously selected version stays active, but launcher files and a newly created bundled home can remain. Once a bundle is selected, the bootstrap always delegates to it, including `--link`, help, version and commands such as `upgrade`; delegation itself does not change `PATH` or remove anything. With no selected bundle, this package's `gslite upgrade` installs into the bundled home too. Only an older global release may still reinstall the global package (`pnpm add -g` / `npm install -g`); use the first run or `bundled-install` to migrate.

`gslite update [version]` installs a published pi-rust release. `gslite extensions ...` / `gslite update --extensions` manage extensions installed in the selected home. `gslite --link` (or `gslite --link --session <id>`) reuses an existing Pi home (a home that already declares and installs `npm:gentle-pi` runs that package instead of injecting GSLite), `gslite home link|isolated` persists the choice, and `gslite home import-pi` copies Pi credentials/settings into the isolated home. See [`docs/standalone.md`](docs/standalone.md) for the `.gslite` layout, home modes, update, upgrade and extension commands, RPC mode and isolation rules.

GSLite's fullscreen layout — the live-work rail beside the transcript and the Status bar below the dock — mounts on pi-rust's native slots, first shipped in pi-rust v0.12.72. The bundled runtime remains pinned to v0.12.56 (which predates the slots) until the next release, so on the default runtime the fullscreen panels do not appear; activating a newer pi-rust with `gslite update 0.12.72` turns them on through the same feature detection. See [docs/standalone.md](docs/standalone.md#fullscreen-panels-and-pi-rust-versions).

### As a Pi package

```sh
pi install npm:@zhalker/gslite
```

From a checkout, `pi install /path/to/gslite` registers the path. It does not install dependencies or run the package's postinstall, so run `pnpm install` there first if you want the native-review runtime.

Installing copies this package's extensions, skills, prompts and themes into your Pi home. The postinstall then provisions the package-local Gentle AI runtime that native review uses — on Windows it builds from source and needs Go 1.25.10 or newer — and it can set Pi's `tuiMode`. Nothing else in an existing Pi installation is touched.

## Documentation

The reference lives in [`docs/`](docs/): the command reference, the ODD protocol in long form (start at [`docs/readme-reference.md`](docs/readme-reference.md#organic-driven-development)), the Desktop RPC surface, permission modes and the review integration.

## Development

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm run typecheck
node --experimental-strip-types --test tests/<file>.test.ts
```

Tests are Node's own runner over TypeScript sources; there is no build step for the tests. A minimal end-to-end check opens Pi in RPC mode, sends a prompt and switches sessions:

```sh
node --experimental-strip-types --test --test-name-pattern="real RPC accepts a prompt and switches sessions with an offline model" tests/maintainer/desktop-rpc.maintest.ts
```

## License and attribution

MIT. This project started from [gentle-shell](https://redirect.github.com/Gentleman-Programming/gentle-shell) by Gentleman Programming (Alan Buscaglia), and keeps the copyright notice of the Pi code that project derives from, Mario Zechner; see [`LICENSE`](LICENSE). Third-party notices are collected in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) and stay with their files, for example [`skills/tui-design/NOTICE.md`](skills/tui-design/NOTICE.md).
