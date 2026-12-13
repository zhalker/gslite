# GSLite

A minimal, independently maintained derivative of [gentle-shell](https://redirect.github.com/Gentleman-Programming/gentle-shell), released under the MIT license. It starts from the gentle-shell codebase and keeps only what a small, focused Pi harness needs: sessions, jobs, profiles, usage, permissions and the ODD workflow with subagents and native review.

> **Status: 0.1.0.** GSLite is published as `@zhalker/gslite`. It keeps the parts of gentle-shell a small, focused Pi harness needs and drops the rest; the current surface is what this README documents.

## What it is

GSLite is a [Pi](https://github.com/badlogic/pi-mono) package. It turns a Pi session into an ODD (Organic Driven Development) harness:

- a persona and workflow prompt for the orchestrator;
- bounded subagents (explorer, writer, verifier) run as isolated `pi` children;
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

```sh
pi install npm:@zhalker/gslite
```

Or install from a checkout with `pi install /path/to/gslite`. Installing pulls the package's extensions and skills into your Pi home; it does not modify an existing Pi installation.

## Documentation

- [`docs/gentle-shell.md`](docs/gentle-shell.md) — the technical reference.
- [`docs/readme-reference.md#organic-driven-development`](docs/readme-reference.md#organic-driven-development) — the long-form reference, starting with the ODD protocol.
- [`docs/desktop-rpc.md`](docs/desktop-rpc.md) — the Desktop RPC surface.
- [`docs/permission-modes.md`](docs/permission-modes.md) — normal, auto and YOLO permissions.
- [`docs/review-integration.md`](docs/review-integration.md) — native review.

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

MIT. This project started from [gentle-shell](https://github.com/Gentleman-Programming/gentle-shell) by Gentleman Programming (Alan Buscaglia), and keeps the copyright notice of the Pi code that project derives from, Mario Zechner; see [`LICENSE`](LICENSE). Third-party notices are collected in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) and stay with their files, for example [`skills/tui-design/NOTICE.md`](skills/tui-design/NOTICE.md).
