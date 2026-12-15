import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
	parseSessionProfileLocation,
	readSessionProfileLocatedLines,
	readSessionProfileLocation,
	sessionProfileLineByteOffset,
	sessionProfileLocationPath,
	writeSessionProfileLocation,
	type SessionProfileLocation,
} from "../lib/session-profile-location-index.ts";

function directory(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "profile-location-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}
function location(sessionFile: string): SessionProfileLocation {
	return {
		version: 1,
		sessionFile,
		sessionId: "session",
		entryId: "selected",
		byteOffset: 30,
		lineNumber: 2,
	};
}

test("the sidecar path is derived next to the session file", () => {
	assert.equal(
		sessionProfileLocationPath(join("dir", "session.jsonl")),
		join("dir", "session.jsonl") + ".gentle-profile-index",
	);
});

test("a written location reads back exactly and leaves no temp file", (t) => {
	const root = directory(t);
	const file = join(root, "session.jsonl");
	const value = location(file);
	writeSessionProfileLocation(value);
	assert.deepEqual(readSessionProfileLocation(file, "session"), value);
	assert.deepEqual(JSON.parse(readFileSync(sessionProfileLocationPath(file), "utf8")), value);
	assert.deepEqual(readdirSync(root), ["session.jsonl.gentle-profile-index"]);
	writeSessionProfileLocation({ ...value, entryId: "next", byteOffset: 64, lineNumber: 3 });
	assert.equal(readSessionProfileLocation(file, "session")?.entryId, "next");
	assert.deepEqual(readdirSync(root), ["session.jsonl.gentle-profile-index"]);
});

test("strict validation rejects malformed, foreign and mismatched locations", (t) => {
	const file = join(directory(t), "session.jsonl");
	const valid = location(file);
	const { version: _version, ...withoutVersion } = valid;
	const rejected: unknown[] = [
		"{",
		"null",
		"[]",
		'"text"',
		withoutVersion,
		{ ...valid, version: 2 },
		{ ...valid, extra: true },
		{ ...valid, sessionFile: `${file}.other` },
		{ ...valid, sessionId: "other" },
		{ ...valid, entryId: "" },
		{ ...valid, entryId: 7 },
		{ ...valid, byteOffset: -1 },
		{ ...valid, byteOffset: 0 },
		{ ...valid, byteOffset: 1.5 },
		{ ...valid, byteOffset: "30" },
		{ ...valid, lineNumber: 1 },
		{ ...valid, lineNumber: 2.5 },
	];
	for (const value of rejected) {
		const text = typeof value === "string" ? value : JSON.stringify(value);
		assert.equal(parseSessionProfileLocation(text, file, "session"), undefined, text);
	}
	assert.deepEqual(parseSessionProfileLocation(JSON.stringify(valid), file, "session"), valid);
});

test("missing or unreadable sidecars are a miss, never an exception", (t) => {
	const root = directory(t);
	const file = join(root, "session.jsonl");
	assert.equal(readSessionProfileLocation(file, "session"), undefined);
	mkdirSync(sessionProfileLocationPath(file));
	assert.equal(readSessionProfileLocation(file, "session"), undefined);
	writeFileSync(join(root, "other.jsonl.gentle-profile-index"), JSON.stringify(location(file)));
	assert.equal(readSessionProfileLocation(join(root, "other.jsonl"), "session"), undefined);
});

test("writing an invalid location or onto a directory throws for the caller to ignore", (t) => {
	const root = directory(t);
	const file = join(root, "session.jsonl");
	assert.throws(() => writeSessionProfileLocation({ ...location(file), byteOffset: -1 }));
	mkdirSync(sessionProfileLocationPath(file));
	assert.throws(() => writeSessionProfileLocation(location(file)));
	assert.deepEqual(readdirSync(root), ["session.jsonl.gentle-profile-index"]);
});

const physical = [
	JSON.stringify({ type: "session", id: "sesión" }),
	"",
	"{malformed ñ",
	JSON.stringify({ id: "unicode", text: "ñ € 😀" }) + "\r",
	"   ",
	JSON.stringify({ id: "crlf" }) + "\r",
	JSON.stringify({ id: "last" }),
];

test("physical line byte offsets count UTF-8 bytes, CRLF, blank and malformed lines", (t) => {
	const text = physical.join("\n");
	const file = join(directory(t), "session.jsonl");
	writeFileSync(file, text);
	for (let index = 1; index < physical.length; index++) {
		const offset = sessionProfileLineByteOffset(text, index + 1);
		assert.equal(offset, Buffer.byteLength(physical.slice(0, index).join("\n") + "\n"));
		const lines = readSessionProfileLocatedLines(file, offset!);
		assert.deepEqual(lines, { header: { type: "session", id: "sesión" }, target: physical[index] });
	}
	assert.equal(sessionProfileLineByteOffset(text, 1), 0);
	for (const line of [0, -1, 1.5, physical.length + 1])
		assert.equal(sessionProfileLineByteOffset(text, line), undefined);
	assert.equal(sessionProfileLineByteOffset(`${text}\n`, physical.length + 1), undefined);
	assert.equal(sessionProfileLineByteOffset("a\n\uFFFD\nb", 3), undefined, "a decoded replacement character cannot map back to disk bytes");
});

test("a located read requires a line start inside the file after a parseable first record", (t) => {
	const root = directory(t);
	const file = join(root, "session.jsonl");
	const text = physical.join("\n");
	writeFileSync(file, text);
	const last = sessionProfileLineByteOffset(text, physical.length)!;
	for (const offset of [0, -1, 1.5, Number.NaN, last + 1, Buffer.byteLength(text), Buffer.byteLength(text) + 10])
		assert.equal(readSessionProfileLocatedLines(file, offset), undefined, String(offset));
	assert.equal(readSessionProfileLocatedLines(join(root, "missing.jsonl"), last), undefined);
	assert.equal(readSessionProfileLocatedLines(root, last), undefined);
	writeFileSync(file, ["", "{bad", "[1]", '{"id":"x"}'].join("\n"));
	assert.deepEqual(readSessionProfileLocatedLines(file, Buffer.byteLength("\n{bad\n[1]\n")), {
		header: [1],
		target: '{"id":"x"}',
	});
	writeFileSync(file, ["", "{bad", '{"id":"x"}'].join("\n"));
	assert.equal(readSessionProfileLocatedLines(file, Buffer.byteLength("\n{bad\n")), undefined);
});

test("a located read returns a long target line without its newline", (t) => {
	const file = join(directory(t), "session.jsonl");
	const long = JSON.stringify({ id: "long", text: "é".repeat(200_000) });
	writeFileSync(file, `{"type":"session","id":"s"}\n${long}\n{"id":"after"}\n`);
	const lines = readSessionProfileLocatedLines(file, Buffer.byteLength('{"type":"session","id":"s"}\n'));
	assert.equal(lines?.target, long);
});
