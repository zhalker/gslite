# GSLite Agent Instructions

## Cross-repository references

- Every reference to another GitHub repository (upstream `gentle-shell`, the `pi-tui` repository, or any third party) uses a redirect link: `https://redirect.github.com/<owner>/<repo>/<path>`.
  - Issue: `[Related issue](https://redirect.github.com/Gentleman-Programming/gentle-shell/issues/100)`
  - Pull request: `[Upstream PR](https://redirect.github.com/Gentleman-Programming/gentle-shell/pull/100)`
  - File: `[Source](https://redirect.github.com/badlogic/pi-mono/blob/main/packages/tui/src/index.ts)`
- Links to this repository keep the normal form: `https://github.com/zhalker/gslite/...`.
- Applies to Markdown documents, PR titles and bodies, review and issue comments, and commit message bodies.

## Review before the pull request

Before a pull request exists, decide whether receipt-driven development applies to the change. When it does, the review happens first and the pull request is its consequence, never its follow-up:

1. Finish the change and run its checks.
2. Run the native review: `assess` the candidate, then the review when it is due.
3. Apply the corrections it asks for.
4. Fix the warnings and suggestions that add value, and say why each one that does not was left.
5. Re-run the affected checks.
6. Open the pull request with the reviewed commits in it.

Never open the pull request first and review afterwards. When the review does not apply to a change, say so in one line instead of skipping the question. A commit added after the review reopens the cycle on the new candidate.
