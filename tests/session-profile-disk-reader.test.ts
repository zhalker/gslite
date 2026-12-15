import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
	type DiskProfileIndeterminateReason,
	type DiskProfileLocationSeam,
	type DiskProfileOptions,
	readSessionProfileDisk,
} from "../lib/session-profile-disk-reader.ts";
import {
	type SessionProfileLocation,
	writeSessionProfileLocation,
} from "../lib/session-profile-location-index.ts";
import { profileDefinitionDigest } from "../lib/agent-profiles.ts";
import {
	SESSION_PROFILE_CUSTOM_TYPE as customType,
	createSessionProfileSnapshotBind,
} from "../lib/session-profile-persistence.ts";

const header = { type: "session", id: "session", version: 3 };
function entry(id = "selected", data: unknown = { kind: "clear" }) {
	return {
		type: "custom",
		id,
		parentId: null,
		timestamp: "2026-10-05T00:00:00Z",
		customType,
		data,
	};
}
function fixture(
	t: TestContext,
	branch: unknown[] = [],
	rows: unknown[] = [header, ...branch],
) {
	const root = mkdtempSync(join(tmpdir(), "profile-reader-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const path = join(root, "session.jsonl");
	writeFileSync(
		path,
		rows
			.map((row) => (typeof row === "string" ? row : JSON.stringify(row)))
			.join("\n") + "\n",
	);
	const source = {
		getSessionId: () => "session",
		getSessionFile: (): string | undefined => path,
		getBranch: () => branch,
	};
	return { path, source, read: () => readSessionProfileDisk(source) };
}

test("header only establishes absence", (t) => {
	assert.deepEqual(fixture(t).read(), { status: "absent" });
});

test("ordinary branch without family remains absent despite disk sibling", (t) => {
	const message = {
		type: "message",
		id: "message",
		parentId: null,
		timestamp: "fixture",
	};
	assert.deepEqual(
		fixture(t, [message], [header, message, entry("sibling")]).read(),
		{ status: "absent" },
	);
});

test("omitted data is terminal invalid or unsupported, never older resurrection", (t) => {
	for (const identifier of [customType, "gentle-pi.session-profile/v9"]) {
		const selected = { ...entry(), customType: identifier, data: undefined };
		const result = fixture(t, [entry("older"), selected]).read();
		assert.equal(
			result.status,
			identifier === customType ? "invalid" : "unsupported",
		);
	}
});

for (const [label, data, status] of [
	["clear", { kind: "clear" }, "cleared"],
	[
		"empty",
		{ kind: "bind", origin: "user", name: "chosen", modelProfiles: {} },
		"bound",
	],
	["invalid", { kind: "broken" }, "invalid"],
] as const) {
	test(`corroborated ${label} retains semantic state and original positions`, (t) => {
		const selected = entry("selected", data);
		const message = {
			type: "message",
			id: "message",
			parentId: null,
			timestamp: "fixture",
		};
		const f = fixture(t, [message, selected], [header, "", message, selected]);
		const result = f.read();
		assert.equal(result.status, status);
		assert.equal(result.entryIndex, 1);
		assert.equal(result.lineNumber, 4);
	});
}

test("future newest is terminal; sibling records never win", (t) => {
	const older = entry("older");
	const future = {
		...entry("future"),
		customType: "gentle-pi.session-profile/v2",
	};
	const f = fixture(
		t,
		[older, future],
		[header, older, future, entry("sibling")],
	);
	assert.equal(f.read().status, "unsupported");
});

test("unknown unwritten newest never falls back; trusted failed evidence excludes only its ID", (t) => {
	const older = entry("older");
	const ghost = entry("ghost");
	const f = fixture(t, [older, ghost], [header, older]);
	assert.equal(f.read().status, "indeterminate");
	const options = { knownFailedEntryIds: new Set(["ghost"]) };
	assert.equal(readSessionProfileDisk(f.source, options).status, "cleared");
	writeFileSync(
		f.path,
		[header, older, ghost].map((row) => JSON.stringify(row)).join("\n"),
	);
	assert.equal(readSessionProfileDisk(f.source, options).entryIndex, 0);
	assert.equal(
		readSessionProfileDisk(f.source, {
			knownFailedEntryIds: new Set(["unrelated"]),
		}).entryIndex,
		1,
	);
});

for (const [label, rows] of [
	["wrong session", [{ ...header, id: "other" }, entry()]],
	["wrong header", [{ ...header, type: "message" }, entry()]],
	["duplicate ID", [header, entry(), entry()]],
	["malformed", [header, "{secret"]],
	["truncated", [header, '{"type":']],
	["data mismatch", [header, entry("selected", { kind: "broken" })]],
	["parent mismatch", [header, { ...entry(), parentId: "other" }]],
	["metadata mismatch", [header, { ...entry(), timestamp: "other" }]],
	["custom type mismatch", [header, { ...entry(), customType: "other" }]],
	["extra metadata mismatch", [header, { ...entry(), extra: "changed" }]],
	["nonobject record", [header, "null"]],
	["empty file", []],
	[
		"missing metadata",
		[
			header,
			{ type: "custom", id: "selected", customType, data: { kind: "clear" } },
		],
	],
] as const) {
	test(`${label} is explicitly indeterminate`, (t) => {
		const result = fixture(t, [entry()], [...rows]).read();
		assert.equal(result.status, "indeterminate");
		assert.ok(!JSON.stringify(result).includes("secret"));
	});
}

test("malformed lines are skipped like Pi's session parser, keeping physical line numbers", (t) => {
	const selected = entry();
	for (const rows of [
		[header, "{bad private contents", selected],
		["{bad private contents", header, selected],
		[header, selected, '{"type":"custom","id":"torn'],
	]) {
		const result = fixture(t, [selected], rows).read();
		assert.equal(result.status, "cleared");
		assert.equal(result.lineNumber, rows.indexOf(selected) + 1);
	}
});

test("malformed selected record is missing, never admitted", (t) => {
	const result = fixture(t, [entry()], [header, "{secret"]).read();
	assert.deepEqual(result, {
		status: "indeterminate",
		reason: "selected-record-missing",
	});
});

test("file with only blank or malformed lines has no header", (t) => {
	for (const rows of [[], ["", "{bad"]]) {
		assert.deepEqual(fixture(t, [entry()], rows).read(), {
			status: "indeterminate",
			reason: "missing-header",
		});
	}
});

test("non-string customType is ordinary, non-string kind and empty agent name are invalid", (t) => {
	const ordinary = { ...entry(), customType: 7 };
	assert.deepEqual(fixture(t, [ordinary]).read(), { status: "absent" });
	for (const data of [
		{ kind: 1 },
		{ kind: ["clear"] },
		{
			kind: "bind",
			origin: "user",
			name: "chosen",
			modelProfiles: { "": "provider/model" },
		},
	]) {
		const selected = entry("selected", data);
		assert.equal(fixture(t, [selected]).read().status, "invalid");
	}
});

test("every indeterminate reason is a named literal", () => {
	const reasons = {
		"missing-source": true,
		"invalid-candidate-metadata": true,
		"unreadable-file": true,
		"source-changed": true,
		"invalid-record": true,
		"session-header-mismatch": true,
		"duplicate-id": true,
		"missing-header": true,
		"selected-record-missing": true,
		"selected-record-mismatch": true,
		"unserializable-source": true,
	} satisfies Record<DiskProfileIndeterminateReason, true>;
	assert.equal(Object.keys(reasons).length, 11);
});

test("missing, undefined and unreadable paths are conservative", (t) => {
	const f = fixture(t);
	rmSync(f.path);
	assert.equal(f.read().status, "indeterminate");
	f.source.getSessionFile = () => undefined;
	assert.equal(f.read().status, "indeterminate");
	f.source.getSessionFile = () => f.path;
	assert.equal(
		readSessionProfileDisk(f.source, {
			readFile: () => {
				throw new Error("private");
			},
		}).status,
		"indeterminate",
	);
});

for (const change of ["id", "path", "branch"] as const) {
	test(`source ${change} change during read invalidates authority`, (t) => {
		const f = fixture(t, [entry()]);
		const result = readSessionProfileDisk(f.source, {
			readFile: (path) => {
				const text = readFileSync(path, "utf8");
				if (change === "id") f.source.getSessionId = () => "changed";
				if (change === "path") f.source.getSessionFile = () => "changed";
				if (change === "branch") f.source.getBranch().push(entry("changed"));
				return text;
			},
		});
		assert.equal(result.status, "indeterminate");
	});
}

test("JSON key order and omitted undefined follow serialization; orphan parent is allowed", (t) => {
	const selected = { ...entry(), parentId: "missing-failed", extra: undefined };
	const reversed = Object.fromEntries(Object.entries(selected).reverse());
	assert.equal(
		fixture(t, [selected], [header, reversed]).read().status,
		"cleared",
	);
});

test("unserializable memory and malformed own candidate metadata fail closed", (t) => {
	const circular: any = entry();
	circular.extra = circular;
	assert.equal(
		fixture(t, [circular], [header, entry()]).read().status,
		"indeterminate",
	);
	for (const field of ["id", "parentId", "timestamp"]) {
		const candidate: any = entry();
		delete candidate[field];
		assert.equal(
			fixture(t, [candidate], [header, candidate]).read().status,
			"indeterminate",
		);
	}
});

// B1 (gentle-shell#3840, section 4): a persisted snapshot replays from disk as
// the edited copy with its marker and source digest; no store lookup.
test("a persisted snapshot record reads back bound with its marker, digest and edited copy", (t) => {
	const edited = { worker: { model: "ollama/llama", thinking: "low" as const } };
	const sourceDigest = profileDefinitionDigest({ worker: { model: "ollama/qwen" } });
	const data = createSessionProfileSnapshotBind("local", edited, sourceDigest);
	const result = fixture(t, [entry("selected", data)]).read();
	assert.equal(result.status, "bound");
	if (result.status !== "bound") throw new Error("expected binding");
	assert.deepEqual(result.binding, data);
	assert.equal(result.binding.snapshot, true);
	assert.equal(result.binding.sourceDigest, sourceDigest);
	assert.deepEqual(result.binding.modelProfiles, edited);
});

test("all origins, legacy routes and orchestrator are detached and preserved", (t) => {
	for (const origin of ["user", "local", "repo", "global"]) {
		const selected = entry("selected", {
			kind: "bind",
			origin,
			name: "chosen",
			modelProfiles: {
				worker: "provider/model",
				orchestrator: { effort: "high" },
			},
		});
		const f = fixture(t, [selected]);
		const result = f.read();
		assert.equal(result.status, "bound");
		if (result.status !== "bound") throw new Error("expected binding");
		assert.equal(result.binding.origin, origin);
		assert.deepEqual(result.binding.modelProfiles.orchestrator, {
			thinking: "high",
		});
		result.binding.modelProfiles.worker = { model: "changed" };
		const next = f.read();
		assert.equal(next.status, "bound");
		if (next.status === "bound")
			assert.deepEqual(next.binding.modelProfiles.worker, {
				model: "provider/model",
			});
	}
});

// Derived location index (odd/tasks/session-profile-location-index.md, T1).
function indexed(t: TestContext, branch: unknown[], rows: unknown[] = [header, ...branch]) {
	const f = fixture(t, branch, rows);
	let fullReads = 0;
	const verified: SessionProfileLocation[] = [];
	const counters = { onRead: 0 };
	const seam: DiskProfileLocationSeam = {
		onRead: () => {
			counters.onRead++;
		},
		onVerified: (location) => {
			verified.push(location);
		},
	};
	const options = (extra: Partial<DiskProfileOptions> = {}): DiskProfileOptions => ({
		readFile: (path) => {
			fullReads++;
			return readFileSync(path, "utf8");
		},
		location: seam,
		...extra,
	});
	return {
		...f,
		seam,
		verified,
		counters,
		get fullReads() {
			return fullReads;
		},
		read: (extra?: Partial<DiskProfileOptions>) => readSessionProfileDisk(f.source, options(extra)),
		stateless: (extra: DiskProfileOptions = {}) => readSessionProfileDisk(f.source, extra),
		cache() {
			assert.equal(verified.length > 0, true, "no verified location");
			writeSessionProfileLocation(verified.at(-1)!);
		},
	};
}
const unicodeMessage = { type: "message", id: "message", parentId: null, timestamp: "fixture", text: "ñ € 😀" };

for (const eol of ["\n", "\r\n"]) {
	test(`a full read reports the selected byte offset and the next read hits the cache (${JSON.stringify(eol)})`, (t) => {
		const selected = entry();
		const branch = [unicodeMessage, selected];
		const f = indexed(t, branch);
		const text = [JSON.stringify(header), "", "{malformed", JSON.stringify(unicodeMessage), JSON.stringify(selected)].join(eol) + eol;
		writeFileSync(f.path, text);
		const first = f.read();
		assert.deepEqual(first, { status: "cleared", entryIndex: 1, lineNumber: 5 });
		assert.equal(f.fullReads, 1);
		const lines = text.split("\n");
		assert.deepEqual(f.verified, [{
			version: 1,
			sessionFile: f.path,
			sessionId: "session",
			entryId: "selected",
			byteOffset: Buffer.byteLength(lines.slice(0, 4).join("\n") + "\n"),
			lineNumber: 5,
		}]);
		f.cache();
		assert.deepEqual(f.read(), first);
		assert.equal(f.fullReads, 1, "a cache hit never runs the full reader");
		assert.equal(f.counters.onRead, 1);
		assert.equal(f.verified.length, 1, "a cache hit reports no new location");
	});
}

for (const [label, line, reason] of [
	["duplicate", JSON.stringify(entry("older")), "duplicate-id"],
	["invalid", "null", "invalid-record"],
] as const) {
	test(`a later unrelated ${label} line does not block a hit, but the full reader still reports it on a miss`, (t) => {
		const older = entry("older");
		const selected = entry();
		const f = indexed(t, [older, selected]);
		f.read();
		f.cache();
		writeFileSync(f.path, `${readFileSync(f.path, "utf8")}${line}\n`);
		assert.deepEqual(f.read(), { status: "cleared", entryIndex: 1, lineNumber: 3 });
		assert.equal(f.fullReads, 1);
		rmSync(`${f.path}.gentle-profile-index`);
		assert.deepEqual(f.read(), { status: "indeterminate", reason, lineNumber: 4 });
		assert.deepEqual(f.stateless(), { status: "indeterminate", reason, lineNumber: 4 });
	});
}

test("cache misses and mismatches fall back to the exact full-reader result", async (t) => {
	const older = entry("older");
	const selected = entry();
	const cases: Record<string, (f: ReturnType<typeof indexed>) => DiskProfileOptions | void> = {
		"missing cache": (f) => rmSync(`${f.path}.gentle-profile-index`),
		"corrupt cache": (f) => writeFileSync(`${f.path}.gentle-profile-index`, "{"),
		"foreign cache": (f) =>
			writeFileSync(`${f.path}.gentle-profile-index`, JSON.stringify({ ...f.verified[0], sessionFile: `${f.path}.other` })),
		"other session cache": (f) =>
			writeFileSync(`${f.path}.gentle-profile-index`, JSON.stringify({ ...f.verified[0], sessionId: "other" })),
		"offset inside a line": (f) => writeSessionProfileLocation({ ...f.verified[0], byteOffset: f.verified[0].byteOffset + 1 }),
		"offset past the end": (f) => writeSessionProfileLocation({ ...f.verified[0], byteOffset: 1_000_000 }),
		"offset of another line": (f) => writeSessionProfileLocation({ ...f.verified[0], byteOffset: Buffer.byteLength(`${JSON.stringify(header)}\n`) }),
		"changed target bytes": (f) =>
			writeFileSync(f.path, [header, older, entry("selected", { kind: "broken" })].map((row) => JSON.stringify(row)).join("\n") + "\n"),
		"wrong header SID": (f) =>
			writeFileSync(f.path, [{ ...header, id: "other" }, older, selected].map((row) => JSON.stringify(row)).join("\n") + "\n"),
		"header not a session": (f) =>
			writeFileSync(f.path, [{ ...header, type: "message" }, older, selected].map((row) => JSON.stringify(row)).join("\n") + "\n"),
		"non-record header": (f) =>
			writeFileSync(f.path, ["[]", older, selected].map((row) => (typeof row === "string" ? row : JSON.stringify(row))).join("\n") + "\n"),
		"cached entry excluded as failed": () => ({ knownFailedEntryIds: new Set(["selected"]) }),
		"missing session file": (f) => rmSync(f.path),
	};
	for (const [label, arrange] of Object.entries(cases)) {
		await t.test(label, (t) => {
			const f = indexed(t, [older, selected]);
			f.read();
			f.cache();
			const extra = (arrange(f) ?? {}) as DiskProfileOptions;
			const expected = f.stateless(extra);
			const reads = f.fullReads;
			const verified = f.verified.length;
			assert.deepEqual(f.read(extra), expected);
			assert.equal(f.fullReads, reads + 1, "the full reader ran");
			assert.equal(f.counters.onRead, 0, "no cache hit was reported");
			assert.equal(f.verified.length, verified + (expected.status === "indeterminate" ? 0 : 1));
		});
	}
});

test("a branch-selection change misses the cache and reports the new verified location", (t) => {
	const selected = entry();
	const newer = entry("newer", { kind: "bind", origin: "user", name: "next", modelProfiles: {} });
	const branch: unknown[] = [selected];
	const f = indexed(t, branch, [header, selected, newer]);
	f.read();
	f.cache();
	branch.push(newer);
	const result = f.read();
	assert.equal(result.status, "bound");
	assert.equal(result.entryIndex, 1);
	assert.equal(f.fullReads, 2);
	assert.equal(f.verified.at(-1)?.entryId, "newer");
	assert.equal(f.verified.at(-1)?.lineNumber, 3);
});

test("a source change after a cache hit is source-changed without a full read", (t) => {
	const branch: unknown[] = [entry()];
	const f = indexed(t, branch);
	f.read();
	f.cache();
	f.seam.onRead = () => {
		branch.push(entry("changed"));
	};
	assert.deepEqual(f.read(), { status: "indeterminate", reason: "source-changed" });
	assert.equal(f.fullReads, 1);
});

test("absent selection is never cached and never takes the fast path", (t) => {
	const f = indexed(t, [unicodeMessage], [header, unicodeMessage]);
	assert.deepEqual(f.read(), { status: "absent" });
	assert.deepEqual(f.read(), { status: "absent" });
	assert.equal(f.fullReads, 2);
	assert.deepEqual(f.verified, []);
});

test("a failing verified hook never changes the reader result", (t) => {
	const f = indexed(t, [entry()]);
	f.seam.onVerified = () => {
		throw new Error("cache write failed");
	};
	assert.deepEqual(f.read(), f.stateless());
	assert.deepEqual(f.read(), { status: "cleared", entryIndex: 0, lineNumber: 2 });
});

test("the direct reader without the seam neither reads nor writes the index", (t) => {
	const older = entry("older");
	const f = indexed(t, [older, entry()]);
	f.read();
	f.cache();
	const sidecar = `${f.path}.gentle-profile-index`;
	const before = readFileSync(sidecar, "utf8");
	writeFileSync(f.path, `${readFileSync(f.path, "utf8")}${JSON.stringify(older)}\n`);
	assert.deepEqual(f.read({ location: undefined }), { status: "indeterminate", reason: "duplicate-id", lineNumber: 4 });
	assert.equal(f.fullReads, 2);
	assert.equal(readFileSync(sidecar, "utf8"), before);
});
