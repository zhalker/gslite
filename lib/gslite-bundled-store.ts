import { randomBytes } from "node:crypto";
import { lstat, open, readFile, rename, rm, unlink } from "node:fs/promises";
import { join } from "node:path";

const POINTER_SCHEMA = "gslite.bundled-current/v1";
const LOCK_SCHEMA = "gslite.bundled-activation-lock/v1";
const VERSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function versionId(value: unknown): string {
	if (typeof value !== "string" || !VERSION_ID.test(value)) throw new Error("invalid bundled version identifier");
	return value;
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
	if (!value || typeof value !== "object" || Array.isArray(value) || (value as Record<string, unknown>).schema !== POINTER_SCHEMA) {
		throw new Error("invalid bundled current pointer");
	}
	return validateVersionPath(home, versionId((value as Record<string, unknown>).version));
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

async function writePointer(paths: ReturnType<typeof storePaths>, id: string): Promise<void> {
	const temporary = join(paths.store, `.current-${process.pid}-${randomBytes(8).toString("hex")}.tmp`);
	try {
		const file = await open(temporary, "wx", 0o600);
		try {
			await file.writeFile(`${JSON.stringify({ schema: POINTER_SCHEMA, version: id })}\n`, "utf8");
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
 * rename has succeeded the activation resolves; cleanup problems after that point are returned in
 * `cleanupIssues` instead of being reported as a failed activation.
 */
export async function activateBundledVersion(
	home: string,
	id: string,
	verify: (directory: string) => Promise<void>,
): Promise<BundledActivationResult> {
	const paths = storePaths(home, id);
	await requireDirectory(paths.store);
	const lockContent = await acquireActivationLock(paths.lock);
	try {
		await validateVersionPath(home, id);
		await verify(paths.version);
		await validateVersionPath(home, id);
		await writePointer(paths, id);
	} catch (error) {
		// The rename was not reached or did not succeed: the previous pointer is still selected.
		const issue = await releaseActivationLock(paths.lock, lockContent);
		if (issue) throw new Error(`${(error as Error).message}; additionally ${issue}`, { cause: error });
		throw error;
	}
	// The pointer is switched; from here on problems are reported, never thrown.
	const issue = await releaseActivationLock(paths.lock, lockContent);
	return { directory: paths.version, cleanupIssues: issue ? [issue] : [] };
}
