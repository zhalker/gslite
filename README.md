# GSLite

A minimal, independently maintained derivative of [gentle-shell](https://github.com/Gentleman-Programming/gentle-shell), released under the MIT license. It starts from the gentle-shell codebase and keeps only what a small, focused Pi harness needs: sessions, jobs, profiles, usage, permissions and the ODD workflow with subagents and native review.

> **Status: 0.1.0.** GSLite is published as `@zhalker/gslite`. It keeps the parts of gentle-shell a small, focused Pi harness needs and drops the rest; the current surface is what this README documents.

## What it is

GSLite is a [Pi](https://github.com/badlogic/pi-mono) package. It turns a Pi session into an ODD (Organic Driven Development) harness:

- a persona and workflow prompt for the orchestrator;
- bounded subagents (explorer, writer, verifier) run as isolated `pi` children;
- task tracking with a feature document and a visible todo list;
- native review for high-risk candidates;
- the retained Desktop RPC bridge that a desktop client uses over Pi's RPC mode.

## Install

```sh
pi install npm:@zhalker/gslite
```

Or install from a checkout with `pi install /path/to/gslite`. Installing pulls the package's extensions and skills into your Pi home; it does not modify an existing Pi installation.

## Run

Start Pi as usual; the extensions load with the package.

- `/gentle:guide` walks through the interface.
- `/gentle:agents` manages subagents, `/gentle:jobs` the background ones.
- `/gentle:profiles` configures models and routing, `/gentle:usage` shows subscription usage.
- `/gentle:customize` changes appearance and settings, `/gentle:yolo` the session permissions.
- `/gentle:review-mode` toggles receipt-driven review, `/gentle:persona` switches persona.

Desktop clients talk to Pi in RPC mode through the `gentle-desktop-rpc` extension; the protocol is documented in [`docs/desktop-rpc.md`](docs/desktop-rpc.md).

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
