import { randomBytes } from "node:crypto";
import { lstat, open, readFile, rename, rm, unlink } from "node:fs/promises";
import { join } from "node:path";

const POINTER_SCHEMA_V1 = "gslite.bundled-current/v1";
const POINTER_SCHEMA_V2 = "gslite.bundled-current/v2";
const LOCK_SCHEMA = "gslite.bundled-activation-lock/v1";
const VERSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const COMMIT = /^[0-9a-f]{40}$/;

function versionId(value: unknown): string {
	if (typeof value !== "string" || !VERSION_ID.test(value)) throw new Error("invalid bundled version identifier");
	return value;
}

/** The pointer a version store selects: v2 records the channel (and the immutable main commits), v1 is implicit release. */
export type BundledPointerChannel = "release" | "main";

export interface BundledPointer {
	readonly channel: BundledPointerChannel;
	readonly version: string;
	readonly gsliteCommit?: string;
	readonly gentleAiCommit?: string;
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The exact pointer JSON record, validated: main requires both commits to be 40-hex. */
function pointerRecord(pointer: BundledPointer): Record<string, string> {
	if (pointer.channel === "release") {
		return { schema: POINTER_SCHEMA_V2, version: pointer.version, channel: "release" };
	}
	if (typeof pointer.gsliteCommit !== "string" || !COMMIT.test(pointer.gsliteCommit) || typeof pointer.gentleAiCommit !== "string" || !COMMIT.test(pointer.gentleAiCommit)) {
		throw new Error("a main bundled pointer must record 40-hex gsliteCommit and gentleAiCommit");
	}
	return { schema: POINTER_SCHEMA_V2, version: pointer.version, channel: "main", gsliteCommit: pointer.gsliteCommit, gentleAiCommit: pointer.gentleAiCommit };
}

/** Accepts v1 (implicit release) and v2 (explicit channel); anything else fails closed. */
function parsePointer(value: unknown, origin: string): BundledPointer {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid bundled current pointer");
	const record = value as Record<string, unknown>;
	const schema = record.schema;
	const version = record.version;
	if (typeof version !== "string") throw new Error(`invalid bundled current pointer: ${origin}`);
	if (schema === POINTER_SCHEMA_V1) {
		if (Object.keys(record).sort().join(",") !== "schema,version") throw new Error(`invalid bundled current pointer: ${origin}`);
		return { channel: "release", version };
	}
	if (schema === POINTER_SCHEMA_V2) {
		if (record.channel === "release" && Object.keys(record).sort().join(",") === "channel,schema,version") {
			return { channel: "release", version };
		}
		if (
			record.channel === "main"
			&& Object.keys(record).sort().join(",") === "channel,gentleAiCommit,gsliteCommit,schema,version"
			&& typeof record.gsliteCommit === "string" && COMMIT.test(record.gsliteCommit)
			&& typeof record.gentleAiCommit === "string" && COMMIT.test(record.gentleAiCommit)
		) {
			return { channel: "main", version, gsliteCommit: record.gsliteCommit, gentleAiCommit: record.gentleAiCommit };
		}
	}
	throw new Error(`invalid bundled current pointer: ${origin}`);
}

function storePaths(home: string, id: string) {
	const store = join(home, "gslite");
	const versions = join(store, "versions");
	return {
		store,
		versions,
		version: join(versions, versionId(id)),
		pointer: join(store, "current.json"),
		lock: join(store, "activation.lock"),
	};
}

async function requireDirectory(path: string): Promise<void> {
	const entry = await lstat(path);
	if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error(`invalid bundled directory: ${path}`);
}

async function validateVersionPath(home: string, id: string): Promise<string> {
	const paths = storePaths(home, id);
	await requireDirectory(paths.store);
	await requireDirectory(paths.versions);
	await requireDirectory(paths.version);
	return paths.version;
}

/** Resolve the selected version without following links inside the store. */
export async function resolveBundledVersion(home: string): Promise<string | undefined> {
	const pointer = join(home, "gslite", "current.json");
	let text: string;
	try {
		await requireDirectory(join(home, "gslite"));
		const details = await lstat(pointer);
		if (!details.isFile() || details.isSymbolicLink()) throw new Error("invalid bundled current pointer");
		text = await readFile(pointer, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new Error("invalid bundled current pointer");
	}
	const parsed = parsePointer(value, pointer);
	return validateVersionPath(home, versionId(parsed.version));
}

export interface BundledActivationResult {
	/** The version directory the pointer now selects. */
	directory: string;
	/**
	 * Problems found after the pointer was switched (the activation itself succeeded).
	 * A non-empty list can mean the activation lock is still on disk; later activations
	 * then fail closed until an operator removes it (see {@link activateBundledVersion}).
	 */
	cleanupIssues: string[];
}

function lockHeldError(lock: string, cause: unknown): Error {
	return new Error(
		`bundled activation lock is held: ${lock}. Another activation may be running, or an earlier one exited without releasing it. ` +
			"Remove that file manually only after confirming no gslite activation is running.",
		{ cause },
	);
}

/** Create the lock exclusively; any existing entry at the path (file, directory or link) fails closed. */
async function acquireActivationLock(lock: string): Promise<string> {
	const token = randomBytes(16).toString("hex");
	const content = `${JSON.stringify({ schema: LOCK_SCHEMA, pid: process.pid, token })}\n`;
	let file;
	try {
		file = await open(lock, "wx", 0o600);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") throw lockHeldError(lock, error);
		throw error;
	}
	try {
		await file.writeFile(content, "utf8");
		await file.close();
	} catch (error) {
		await file.close().catch(() => undefined);
		// This activation created the file exclusively above, so the owner may remove it.
		const leftover = await unlink(lock).then(
			() => undefined,
			(unlinkError: Error) => `; additionally the incomplete activation lock was not removed: ${lock}: ${unlinkError.message}`,
		);
		if (leftover) throw new Error(`${(error as Error).message}${leftover}`, { cause: error });
		throw error;
	}
	return content;
}

async function removeTemporary(temporary: string): Promise<string | undefined> {
	try {
		await rm(temporary, { force: true });
		return undefined;
	} catch (error) {
		return `temporary pointer file was not removed: ${temporary}: ${(error as Error).message}`;
	}
}

async function writePointer(paths: ReturnType<typeof storePaths>, pointer: BundledPointer): Promise<void> {
	const temporary = join(paths.store, `.current-${process.pid}-${randomBytes(8).toString("hex")}.tmp`);
	const record = pointerRecord(pointer);
	try {
		const file = await open(temporary, "wx", 0o600);
		try {
			await file.writeFile(`${JSON.stringify(record)}\n`, "utf8");
			await file.sync();
		} finally {
			await file.close();
		}
	} catch (error) {
		const leftover = await removeTemporary(temporary);
		if (leftover) throw new Error(`${(error as Error).message}; additionally ${leftover}`, { cause: error });
		throw error;
	}
	try {
		await rename(temporary, paths.pointer);
	} catch (error) {
		const leftover = await removeTemporary(temporary);
		if (leftover) throw new Error(`${(error as Error).message}; additionally ${leftover}`, { cause: error });
		throw error;
	}
}

/**
 * Remove the lock only when it is still the regular file this activation wrote.
 * Returns a description of the problem instead of removing anything it cannot prove is ours.
 */
async function releaseActivationLock(lock: string, content: string): Promise<string | undefined> {
	try {
		const details = await lstat(lock);
		if (!details.isFile() || details.isSymbolicLink() || (await readFile(lock, "utf8")) !== content) {
			return `activation lock was not released because it no longer matches this activation: ${lock}`;
		}
		await unlink(lock);
		return undefined;
	} catch (error) {
		return `activation lock was not released: ${lock}: ${(error as Error).message}`;
	}
}

/**
 * Verify a complete version before selecting it by an atomic rename of the pointer file.
 *
 * Concurrency: an exclusive lock file (`<home>/gslite/activation.lock`) is created before
 * verification and removed by its owner afterwards, so a second overlapping activation through
 * this store (in this or another process) is rejected and leaves the active pointer unchanged.
 * An existing lock is never removed or reclaimed automatically, including a stale one: if a
 * process dies while holding it (crash, kill, power loss), every later activation fails with
 * "bundled activation lock is held" until an operator confirms no activation is running and
 * deletes that file by hand. PID liveness is deliberately not used, because PIDs are reused.
 * The lock only coordinates callers of this function; it does not stop other writers.
 *
 * Trust contract: `verify` is trusted application code that runs in this process with the same
 * filesystem authority. It is not sandboxed, and nothing here protects against a malicious or
 * buggy callback that changes the version directory, the pointer or the lock; the version path is
 * only re-validated (real directory, no link) after it returns.
 *
 * Durability: the pointer file is synced before the rename, but this does not establish that the
 * switch survives power loss (the directory entry is not synced and platforms differ).
 *
 * Errors: any failure before the rename rejects and leaves the previous pointer selected. Once the
 * rename has succeeded the activation resolves; the optional `reconcile` callback and the lock
 * release run still under the lock, and any problem after the rename is returned in
 * `cleanupIssues` instead of being reported as a failed activation (pointer-first commit).
 */
export interface BundledActivationOptions {
	channel?: BundledPointerChannel;
	gsliteCommit?: string;
	gentleAiCommit?: string;
	/** Runs before the pointer rename, still under the activation lock; a throw aborts the switch and leaves the previous pointer selected. */
	preflight?: () => Promise<void>;
	/** Runs after the pointer rename, still under the activation lock; failures are reported, never thrown. */
	reconcile?: () => Promise<string[] | void>;
}

export async function activateBundledVersion(
	home: string,
	id: string,
	verify: (directory: string) => Promise<void>,
	options?: BundledActivationOptions,
): Promise<BundledActivationResult> {
	const paths = storePaths(home, id);
	await requireDirectory(paths.store);
	const channel = options?.channel ?? "release";
	const pointer: BundledPointer = channel === "main"
		? { channel: "main", version: id, gsliteCommit: options?.gsliteCommit, gentleAiCommit: options?.gentleAiCommit }
		: { channel: "release", version: id };
	// Validate the pointer record before the lock is taken, so a malformed main pointer never leaves a lock behind.
	pointerRecord(pointer);
	const lockContent = await acquireActivationLock(paths.lock);
	try {
		await validateVersionPath(home, id);
		await verify(paths.version);
		await validateVersionPath(home, id);
		await options?.preflight?.();
		await writePointer(paths, pointer);
	} catch (error) {
		// The rename was not reached or did not succeed: the previous pointer is still selected.
		const issue = await releaseActivationLock(paths.lock, lockContent);
		if (issue) throw new Error(`${(error as Error).message}; additionally ${issue}`, { cause: error });
		throw error;
	}
	// The pointer is switched; from here on problems are reported, never thrown.
	const cleanupIssues: string[] = [];
	if (options?.reconcile) {
		try {
			const issues = await options.reconcile();
			if (issues) cleanupIssues.push(...issues);
		} catch (error) {
			cleanupIssues.push(`dev-binary reconcile failed after activation: ${message(error)}`);
		}
	}
	const issue = await releaseActivationLock(paths.lock, lockContent);
	if (issue) cleanupIssues.push(issue);
	return { directory: paths.version, cleanupIssues };
}
