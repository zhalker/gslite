# Session profile record format

`lib/session-profile-persistence.ts` defines the optional session profile v1
codec and pure replay contract. The record shapes and how each version reads
them are specified in gentle-shell#2742.

## Payloads

A custom entry uses `customType: "gentle-pi.session-profile/v1"` and one payload:

```json
{"kind":"bind","origin":"user","name":"work","modelProfiles":{"worker":{"model":"provider/model"},"orchestrator":{"thinking":"high"}}}
{"kind":"bind","origin":"user","name":"work","modelProfiles":{"worker":{"model":"provider/model"}},"startup":"none"}
{"kind":"bind","origin":"user","name":"work","modelProfiles":{"worker":{"model":"provider/edited"}},"snapshot":true,"sourceDigest":"<sha256 hex>"}
{"kind":"bind","origin":"local","name":"team","modelProfiles":{"worker":{"model":"provider/model"},"orchestrator":{"model":"provider/model"}}}
{"kind":"clear"}
{"kind":"clear","startup":"none"}
```

| Payload | Meaning |
| --- | --- |
| `bind`, origin `user` | An explicit choice (Use in this session). An optional `startup` field holds the session's startup state: `{"origin","name","modelProfiles"}` with origin `local`, `repo` or `global`, or `"none"`. |
| `bind`, origin `user`, with `snapshot: true` | A private snapshot (gentle-shell#3840): an edited copy bound to this session only. `name` is the saved profile it was edited from — provenance, never a routing lookup. Optional `sourceDigest` is the digest of the saved definition at snapshot time, notice evidence only. |
| `bind`, origin `local`, `repo` or `global` | A startup record: the profile the session started with and the layer it came from. `modelProfiles` is the full normalized definition, `orchestrator` included; launch routing uses its role entries only. |
| `clear` | A legacy clear: no session profile, startup state unknown. |
| `clear` with `startup: "none"` | The session started with no profile in any layer. |

The decoder accepts the closed origin set `user`, `local`, `repo`, and `global`.
A malformed `startup` field is dropped, so the record keeps the routing a v1
reader gives it, and a `startup` on a clear other than `"none"` reads as a
legacy clear. A v1 reader ignores `startup`, reads a startup record as an
explicit choice and a clear with `startup: "none"` as a clear. Launch routing
is the same except in the documented divergences:

| Case | Current version | A v1 reader |
| --- | --- | --- |
| No profile at start, a default appeared since (gentle-shell#2742 section 2) | Keeps no session profile | Routes the default that appeared |
| `follow` mode on a recorded startup bind (gentle-shell#1064 A3) | Ignores the startup bind and resolves the current defaults; an explicit choice still wins | Routes the recorded bind |
| A session recorded at its own start, resumed (gentle-shell#1064 A3) | Resumes on the recorded startup state, origin and full definition included | Reads the same record as an explicit choice and routes it |

A bound empty snapshot is not a clear. Snapshots are detached, known invalid
fields reject the whole binding, and unknown extra fields carry no routing
meaning. Existing route normalization supports legacy model strings and
`effort`; valid `thinking` takes precedence.

## Startup record

A session records its startup state at its own start, at the same moment it
freezes it in memory: the startup bind with its origin and full normalized
definition, orchestrator included, or the `clear` marked `startup: "none"` when
no profile resolves in any layer. Nothing else is a session's start, so a
resume, fork, reload or child session writes no record. A session from before
this record was introduced writes nothing and keeps its previous behavior: it
freezes on resume, and clear appends a legacy clear. A session with no session
file has nothing to append, so only the in-memory freeze carries its state.

A `follow` session never writes a startup record and, when reading, ignores a
startup bind and resolves the current defaults; an explicit choice still wins.
The Fast tier follows the same rule, so a `follow` session reads the default
tier of its own start rather than a recorded startup orchestrator.

On resume the record supplies the startup state reviewers and the Fast tier
read, orchestrator included. The live model is not switched again: Pi restores
the session's model from its own `model_change` entries.

## Private snapshot (B1)

Use in this session with unsaved routing edits binds the edited copy as a
private snapshot and writes nothing to `profiles.json`; without edits it binds
the saved profile exactly as before. The copy is the authority: launches,
reviewers and resume route it whether or not the saved profile still exists or
still matches. The snapshot is not a saved profile — it has no store entry,
cannot be made default, and is not listed as a store profile. Saving it on
purpose is B3 (gentle-shell#2716).

The marker is v1-additive: a v1 reader decodes the record as an ordinary
explicit choice and routes the same copy. Only the label differs — the current
version shows `name (snapshot)`, a v1 version shows `name (session)` — and a v1
version raises its definition-drift notice when the copy differs from the
store, which is factually true. The current version suppresses that notice for
snapshots: divergence from the store is their purpose. Instead, when
`sourceDigest` is present and the saved definition's digest
(`profileDefinitionDigest` in `lib/agent-profiles.ts`) differs, one
informational notice per distinct source change says the saved profile changed
since the snapshot and the session keeps its edited copy. A deleted source
stays silent. Clear, fork, branch switch, follow mode and child sessions
follow the same rules as any explicit choice.

## Replay

`replaySessionProfileBranch` requires entries already corroborated on disk,
ordered oldest to newest on the active branch. Supplying `getBranch()` alone
does not establish persistence. The newest profile-family entry is terminal:

| Result | Meaning |
| --- | --- |
| `absent` | No profile-family entry on the supplied branch. |
| `bound` | A detached, validated binding, including an empty snapshot. |
| `cleared` | An explicit clear; fallback is a later consumer's decision. |
| `invalid` | Invalid v1 data; never resurrect an earlier binding. |
| `unsupported` | Unknown profile-family identifier, regardless of payload. |

Replay neither appends nor publishes bindings and never applies a model or
thinking level. A subsequent disk-reader slice supplies corroboration; this
codec alone cannot establish it.

## Disk corroboration

`readSessionProfileDisk(source)` in `lib/session-profile-disk-reader.ts` is the
stateless synchronous check that supplies the corroboration replay requires.
It reads the session's public active branch and its JSONL file, selects the
newest profile-family entry on the branch (excluding caller-supplied known
failed append IDs), and admits it only when the record on disk is identical.
It performs no writes, fallback policy, caching, ancestry repair or fsync, and
a missing file is conservative: it never restores a profile found only in
memory. The append controller's location index (below) is the only caching
layer, and it is opt-in through an internal seam.

The result is the decoder result plus `entryIndex` and `lineNumber`, or
`indeterminate` with one reason: `missing-source`, `invalid-candidate-metadata`,
`unreadable-file`, `source-changed`, `invalid-record`,
`session-header-mismatch`, `duplicate-id`, `missing-header`,
`selected-record-missing`, `selected-record-mismatch`, or
`unserializable-source` (exported as `DiskProfileIndeterminateReason`).
Reasons never carry record contents.

The append controller's `refresh` may avoid reserializing the second branch
observation when its length and leaf ID, and the session file's size and mtime,
match its first observation. This optimization is used only with the default disk
reader; a custom reader or unavailable file metadata uses a full second capture.
An equal witness does **not** prove content equality: it can miss in-place deep
branch changes or a same-size file rewrite with an unchanged or restored mtime.
The direct `readSessionProfileDisk` API still takes full snapshots. Neither path
promises protection against external writers or time-of-check/time-of-use races.

Malformed JSON lines are skipped, matching Pi's session parser, so a file Pi
opens never becomes permanently indeterminate here; `lineNumber` still counts
physical lines. A malformed selected record is therefore
`selected-record-missing`. `missing-header` means no line parsed at all (an
empty, all-blank or all-malformed file). Pi writes no byte order mark, so a
BOM-prefixed header line is skipped as malformed like any other.

## Location index

`lib/session-profile-location-index.ts` keeps a derived byte-offset cache of
the selected profile-family record so a refresh need not scan the whole
session file. It is a location hint, never profile authority: active-branch
selection and the records the controller appends are unchanged. Reported
outcomes are unchanged whenever a miss or mismatch falls back to the full
reader; on a hit the accepted limits below apply (unrelated later lines are
not inspected and `lineNumber` is the cached value). The sidecar sits next to the session file as
`<session file>.gentle-profile-index` and holds one strict, versioned JSON
object with exactly these fields:

```json
{"version":1,"sessionFile":"/path/session.jsonl","sessionId":"<session id>","entryId":"<record id>","byteOffset":412,"lineNumber":5}
```

`byteOffset` is the UTF-8 byte offset where the record's physical line starts
(CRLF, blank and malformed lines count as bytes and lines like the full reader
counts them) and `lineNumber` is its 1-based physical line. Malformed JSON,
missing or extra fields, another version, or another session file or session
ID read as a cache miss; reading the sidecar never throws.

Only the append controller uses the index, and only with the default disk
reader; a custom `readFile` keeps full reads and never reads or writes the
sidecar. Direct `readSessionProfileDisk` calls stay stateless and full-scan:
the index is consulted only through the reader's internal `location` seam.
When the branch selects a profile-family record (after known failed IDs are
excluded), a cache hit requires the cached `entryId` to be the selected
record's ID, the offset to be a line start inside the file, the first
parseable line before it to be the `session` header with the session ID, and
the line at the offset to parse as exactly the selected branch record. The
usual source-change check follows the read. On a hit, the returned
`lineNumber` is the cached sidecar value and is not recomputed: the fast path
does not count earlier physical lines, so an edit before the offset that
preserves the header, byte offset and selected record can leave `lineNumber`
stale even though the selected record itself is validated. Any miss or
mismatch, including a missing or corrupt sidecar, falls back to the full
reader, so every `indeterminate` reason above is reported exactly as before;
the index adds no reason of its own. An absent selection is never cached.

After a full read verifies the selected record, the controller writes its
location through a same-directory temp file and a rename, and only when the
refresh or append outcome is `persisted`; a failed append verification writes
nothing. A write failure is ignored: it never changes a profile outcome and
only costs the next read a full scan. There is no automatic retry: after a
failed persistence the user chooses the profile again. A hit does not scan
the rest of the file, so an unrelated later invalid or duplicate line is not
seen until a cache miss forces a full read (accepted limit). The index offers
no durability or external-writer guarantee beyond the full reader's.
