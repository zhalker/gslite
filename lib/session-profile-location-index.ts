// Derived byte-offset cache for the selected session-profile record. It is a
// location hint only, never profile authority: every hit is re-validated
// against the session header and the exact active-branch record, and any miss
// falls back to the full disk reader.
import { closeSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { writeJsonFileAtomicallySync } from "./agent-profiles.ts";

export const SESSION_PROFILE_LOCATION_VERSION = 1;
const SUFFIX = ".gentle-profile-index";
const KEYS = ["version", "sessionFile", "sessionId", "entryId", "byteOffset", "lineNumber"];
const CHUNK = 64 * 1024;
const NEWLINE = 0x0a;

/** Where `entryId` starts in `sessionFile`; line 1 is always the session header. */
export interface SessionProfileLocation {
	version: typeof SESSION_PROFILE_LOCATION_VERSION;
	sessionFile: string;
	sessionId: string;
	entryId: string;
	/** UTF-8 byte offset of the first byte of the record's physical line. */
	byteOffset: number;
	/** 1-based physical line number, counted like the full reader. */
	lineNumber: number;
}

export function sessionProfileLocationPath(sessionFile: string): string {
	return `${sessionFile}${SUFFIX}`;
}

function nonEmpty(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}
function valid(value: unknown, sessionFile: string, sessionId: string): value is SessionProfileLocation {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const record = value as Record<string, unknown>;
	const keys = Object.keys(record);
	return (
		keys.length === KEYS.length &&
		KEYS.every((key) => Object.hasOwn(record, key)) &&
		record.version === SESSION_PROFILE_LOCATION_VERSION &&
		record.sessionFile === sessionFile &&
		record.sessionId === sessionId &&
		nonEmpty(sessionFile) &&
		nonEmpty(sessionId) &&
		nonEmpty(record.entryId) &&
		Number.isSafeInteger(record.byteOffset) &&
		(record.byteOffset as number) > 0 &&
		Number.isSafeInteger(record.lineNumber) &&
		(record.lineNumber as number) > 1
	);
}

/** Strict decode; anything malformed, foreign or mismatched is a miss. */
export function parseSessionProfileLocation(
	text: string,
	sessionFile: string,
	sessionId: string,
): SessionProfileLocation | undefined {
	try {
		const value: unknown = JSON.parse(text);
		return valid(value, sessionFile, sessionId) ? value : undefined;
	} catch {
		return undefined;
	}
}

/** Never throws: a missing or unreadable sidecar is a cache miss. */
export function readSessionProfileLocation(
	sessionFile: string,
	sessionId: string,
): SessionProfileLocation | undefined {
	try {
		return parseSessionProfileLocation(
			readFileSync(sessionProfileLocationPath(sessionFile), "utf8"),
			sessionFile,
			sessionId,
		);
	} catch {
		return undefined;
	}
}

/**
 * Same-directory temp file plus rename. Throws on any failure; callers treat
 * the cache as best-effort and must never let a failure change a profile result.
 */
export function writeSessionProfileLocation(location: SessionProfileLocation): void {
	if (!valid(location, location?.sessionFile, location?.sessionId))
		throw new TypeError("Invalid session profile location");
	const text = `${JSON.stringify(Object.fromEntries(KEYS.map((key) => [key, location[key as keyof SessionProfileLocation]])))}\n`;
	writeJsonFileAtomicallySync(sessionProfileLocationPath(location.sessionFile), text);
}

/**
 * UTF-8 byte offset of physical line `lineNumber` (1-based, split on "\n" like
 * the full reader) in decoded text. Undefined when the line does not exist or
 * when a replacement character before it means the decoded text may no longer
 * map byte for byte onto the file.
 */
export function sessionProfileLineByteOffset(text: string, lineNumber: number): number | undefined {
	if (!Number.isSafeInteger(lineNumber) || lineNumber < 1) return undefined;
	let index = 0;
	for (let line = 1; line < lineNumber; line++) {
		const next = text.indexOf("\n", index);
		if (next < 0) return undefined;
		index = next + 1;
	}
	if (index >= text.length) return undefined;
	const prefix = text.slice(0, index);
	if (prefix.includes("\uFFFD")) return undefined;
	return Buffer.byteLength(prefix, "utf8");
}

/** Reads one physical line from `start`, never past `limit`; no newline returned. */
function readLine(fd: number, start: number, limit: number): { text: string; next: number } {
	const parts: Buffer[] = [];
	let position = start;
	while (position < limit) {
		const length = Math.min(CHUNK, limit - position);
		const chunk = Buffer.allocUnsafe(length);
		const read = readSync(fd, chunk, 0, length, position);
		if (read <= 0) break;
		const newline = chunk.subarray(0, read).indexOf(NEWLINE);
		if (newline >= 0) {
			parts.push(chunk.subarray(0, newline));
			return { text: Buffer.concat(parts).toString("utf8"), next: position + newline + 1 };
		}
		parts.push(chunk.subarray(0, read));
		position += read;
	}
	return { text: Buffer.concat(parts).toString("utf8"), next: position };
}

/**
 * Without reading the whole JSONL: the first parseable record before
 * `byteOffset` (blank and malformed lines skipped like the full reader) and
 * the physical line starting exactly at `byteOffset`. Undefined when the offset
 * is not a line start inside the file, no record precedes it, or any read fails.
 * The caller validates both values.
 */
export function readSessionProfileLocatedLines(
	file: string,
	byteOffset: number,
): { header: unknown; target: string } | undefined {
	if (!Number.isSafeInteger(byteOffset) || byteOffset <= 0) return undefined;
	let fd: number | undefined;
	try {
		fd = openSync(file, "r");
		const size = fstatSync(fd).size;
		if (byteOffset >= size) return undefined;
		const previous = Buffer.alloc(1);
		if (readSync(fd, previous, 0, 1, byteOffset - 1) !== 1 || previous[0] !== NEWLINE) return undefined;
		let position = 0;
		let header: unknown;
		let found = false;
		while (!found && position < byteOffset) {
			const line = readLine(fd, position, byteOffset);
			if (line.next <= position) return undefined;
			position = line.next;
			if (!line.text.trim()) continue;
			try {
				header = JSON.parse(line.text);
				found = true;
			} catch {
				// Malformed lines are skipped, matching Pi's session parser.
			}
		}
		if (!found) return undefined;
		return { header, target: readLine(fd, byteOffset, size).text };
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				/* Closing a read-only descriptor cannot change the result. */
			}
		}
	}
}
