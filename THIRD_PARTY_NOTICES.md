# Third-party notices

gslite is released under the MIT license (see [`LICENSE`](LICENSE)). It also contains material that comes from somewhere else. This file records what that material is and which notice applies, so a redistribution keeps every attribution it is supposed to keep.

## Upstream project

Most of this repository started as [gentle-shell](https://github.com/Gentleman-Programming/gentle-shell), MIT, by Gentleman Programming (Alan Buscaglia). The `LICENSE` file carries two notices, both preserved verbatim: `Copyright (c) 2025 Mario Zechner`, which comes from the Pi code gentle-shell derives from, and `Copyright (c) 2026 zhalker`, for the changes made here. Zechner did not create gentle-shell.

## Vendored code

- `lib/pi-tui-keys.ts` contains the `modifyOtherKeys` decoding copied verbatim from `@earendil-works/pi-tui` (`dist/keys.js`), MIT. The package is declared as an optional Pi peer dependency; only this one decoding function is copied, because the packed runtime cannot import that deep path. Keeping pi-tui's MIT notice with its copyright satisfies the attribution the copy requires.

## Skills

The `skills/` directory carries the upstream skill set. Their frontmatter declares the license per skill — Apache-2.0 for most of them, MIT for `skill-registry` — and `skills/tui-design/NOTICE.md` attributes the *impeccable* inspiration (Apache-2.0, Paul Bakaus) without redistributing any of its files. The frontmatter is the license declaration that ships with each skill; keep it with the skill.

## Mirrored contracts

`contracts/review-integration`, `contracts/review-provider-contract-mirror` and `contracts/telemetry` mirror the wire contracts published by gentle-ai so that this package and its tests agree with the provider byte for byte. They are data, not code; `contracts/review-provider-contract-mirror` is pinned to a released provider version by its own lock file.

## Assets

`docs/assets/diagrams/` holds diagrams drawn for this project. The upstream brand images (logos, banners, sponsor banner, screenshots) were removed before publication.

## Before publishing

Two items still need a provenance check by their owners, because this repository alone cannot prove them:

1. Whether every skill under `skills/` is original to the upstream project or copied from another source, so an Apache-2.0 license text can be shipped where the frontmatter says so.
2. Whether `contracts/review-provider-contract-mirror` may be redistributed verbatim under the terms of the project it mirrors.

## Test-only credentials

`tests/fixtures/proxy-tls/proxy.crt` and `proxy.key` are a locally generated self-signed pair (`CN=localhost`, valid 10 years) used only by `tests/gentle-ai-proxy.test.ts` to exercise the proxy TLS path. They are not a real credential, are never used outside the test, and can be regenerated at any time with:

```sh
openssl req -x509 -newkey rsa:2048 -nodes -keyout proxy.key -out proxy.crt -days 3650 \
  -subj "/CN=localhost" -addext "subjectAltName=DNS:localhost,IP:127.0.0.1"
```
