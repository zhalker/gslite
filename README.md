# GSLite

A minimal, independently maintained derivative of [gentle-shell](https://redirect.github.com/Gentleman-Programming/gentle-shell), released under the MIT license. It starts from the gentle-shell codebase and keeps only what a small, focused Pi harness needs: sessions, jobs, profiles, usage, permissions and the ODD workflow with subagents and native review.

> **Status: 0.2.0 — second GitHub release.** GSLite is distributed as `@zhalker/gslite` from [GitHub releases](https://github.com/zhalker/gslite/releases/tag/v0.2.0). It keeps the parts of gentle-shell a small, focused Pi harness needs and drops the rest; the current surface is what this README documents.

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

The latest release is [`v0.2.0`](https://github.com/zhalker/gslite/releases/tag/v0.2.0). Install the `gslite` command globally from that tag:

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

Both print the owned launcher path and a `PATH` instruction. Neither writes `PATH` itself or removes the old global install; a failed install leaves the previous version selected. To make the owned launcher win over the package-manager shim, put its `bin` directory before pnpm on `PATH` (PowerShell, current user), then open a new terminal:

```powershell
[Environment]::SetEnvironmentVariable('Path', "${env:USERPROFILE}\.gslite\bin;" + [Environment]::GetEnvironmentVariable('Path', 'User'), 'User')
```

After that, `gslite upgrade` upgrades the bundled home: the release channel reinstalls the latest published release (npm first, then the GitHub release tag; it never falls back to `main`), and `gslite upgrade --channel main` installs GSLite `main` and builds Gentle AI `main` from source (needs Go 1.25.10 or newer on `PATH`), failing closed on a missing Go, a failed build or a verification mismatch. The previously selected version stays active, but launcher files and a newly created bundled home can remain. Until the owned launcher is installed (by the first run or `bundled-install`) and first on `PATH`, the already-installed global `gslite upgrade` is still the old, unsafe path.

`gslite update [version]` installs a published pi-rust release. `gslite extensions ...` / `gslite update --extensions` manage extensions installed in the selected home. `gslite --link` (or `gslite --link --session <id>`) reuses an existing Pi home (a home that already declares and installs `npm:gentle-pi` runs that package instead of injecting GSLite), `gslite home link|isolated` persists the choice, and `gslite home import-pi` copies Pi credentials/settings into the isolated home. See [`docs/standalone.md`](docs/standalone.md) for the `.gslite` layout, home modes, update, upgrade and extension commands, RPC mode and isolation rules.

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
