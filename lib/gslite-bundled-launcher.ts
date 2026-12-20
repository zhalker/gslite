import { createHash, randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, open, readdir, readFile, realpath, rename, rmdir, unlink } from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { resolveBundledVersion } from "./gslite-bundled-store.ts";
import type { GsliteBundledDispatcher } from "./gslite-launcher.ts";
import { OWNED_LAUNCHER_ARG } from "./gslite-migration-flow.ts";

/**
 * Bundled launcher generator (T5-T6): writes the stable entry points of a bundled
 * GSLite home into `<home>/bin`. It is not a CLI command, does not install or
 * select a GSLite version (see lib/gslite-bundled-transaction.ts and
 * lib/gslite-bundled-store.ts) and never changes PATH, shell profiles, the real
 * user home, global package-manager directories or any file outside `<home>/bin`
 * except the transient install lock described under Concurrency below.
 *
 * Files (the "owned set"), all generated from `home` alone, so routine version
 * switches through the store pointer never rewrite them:
 *   - `gslite-dispatch.mjs`: a standalone ES module importing Node built-ins only.
 *     It reads `<home>/gslite/current.json` strictly (regular non-link file of at
 *     most 4 KiB holding a v1 `{schema:"gslite.bundled-current/v1", version}`
 *     (implicit release) or a v2 `{schema:"gslite.bundled-current/v2", version,
 *     channel, ...}` with the store's version identifier rule and, for main,
 *     40-hex `gsliteCommit`/`gentleAiCommit`), requires every segment of
 *     `<home>/gslite/versions/<id>/payload/node_modules/@zhalker/gslite/bin/gslite.mjs`
 *     to be a real directory or regular file reached without links or junctions
 *     (so a package-manager layout that links the package directory, as pnpm does,
 *     fails closed), checks that the real path equals that expected path, and runs
 *     it as a separate process with its own Node (`process.execPath`), forwarding
 *     arguments, environment, stdio and the exit code; a signal that ends the child
 *     is re-raised. For a `main` pointer it derives the expected dev-binary
 *     registration (`<home>/gentle-ai/dev-binary.json`) and repairs it atomically
 *     under the activation lock (fail closed if the lock is held or a foreign
 *     registration exists); a missing or invalid main binary refuses to start with
 *     no silent release fallback. SIGTERM and SIGHUP are forwarded to the child;
 *     SIGINT/SIGBREAK are forwarded only when the dispatcher has no terminal (a
 *     terminal Ctrl+C already reaches the child through the foreground process
 *     group, so forwarding there would deliver it twice). Any refusal exits 1 with
 *     `gslite launcher: <reason>`.
 *   - `gslite`: a POSIX `sh` wrapper, using `exec node` and forwarding `"$@"`.
 *   - `gslite.cmd`: a Windows wrapper, using `node` and forwarding `%*`.
 *   Both pass the private `--gslite-owned-launcher-v1` first dispatcher argument;
 *   it is consumed, never a selected-entry option or inheritable env marker.
 *   Old wrappers without it keep working but opt out of deferred removal offers.
 *   Both run `node` found on PATH explicitly (the npm/pnpm shim convention) and
 *   never depend on a `.mjs` file association.
 *
 * Ownership: `<home>` must be an absolute real directory. `<home>/bin` is created
 * (non-recursively) when absent; when present it must be a real directory resolving
 * to `<realHome>/bin` and hold a valid `.gslite-launcher.json` marker, otherwise the
 * install fails with `foreign-directory` before any write. Every existing owned file
 * must be a regular non-link file whose SHA-256 the marker lists, otherwise the
 * install fails with `foreign-file` before any write. Other entries in `bin` are
 * never touched.
 *
 * Publication (only for files whose bytes change; identical files are skipped, so a
 * running `gslite.cmd` is not replaced on a routine reinstall):
 *   1. write each new file and a backup of each file it replaces, plus a backup of
 *      the marker, as exclusive temporary files in `bin` (same directory, so renames
 *      stay on one filesystem), synced before close;
 *   2. publish a transitional marker that accepts both the current and the new
 *      digest of each changed file;
 *   3. rename each new file over its target, the dispatcher first;
 *   4. publish the final marker listing only the new digests.
 * A failure in any step rolls back: replaced files are renamed back from their
 * backups, newly created files are removed, the marker is restored, temporaries are
 * removed and a `bin` created by this call is removed, then every owned path and the
 * marker are re-read and compared with the original bytes. Only when that check
 * passes does the call fail with `publish-failed` ("rolled back"). If any rollback
 * step or the comparison fails, it fails with `rollback-failed`, keeps the
 * transitional marker (so the mixed set is still recognized as owned) and lists the
 * backups it kept in `leftovers`. Multi-file publication is therefore not atomic:
 * the guarantee is rollback verified by reading back, not a single atomic switch.
 *
 * Concurrency: an exclusive install lock (`<home>/.gslite-launcher.lock`) mirrors
 * the store's activation lock: it is opened with "wx" holding a schema/pid/token
 * content, removed only by its owner while it still matches, and a held or stale
 * lock fails closed with operator guidance (never removed by anyone but its owner;
 * PID liveness is deliberately not used, as in lib/gslite-bundled-store.ts). The
 * lock is acquired before any ownership check or publication write and released in
 * a finally after success or rollback, so two overlapping installs cannot interleave
 * or let a rollback restore an older marker over another install's newer marker.
 *
 * Limits: a process with the same authority can change files between the checks and
 * the renames (TOCTOU, same-process or same-user tampering is out of scope); nothing
 * syncs directories, so no step is claimed to survive power loss; the selected
 * entry is trusted code from the store and no provenance or digest is verified here.
 * The `hooks` option is a trusted test seam for failure injection.
 */

export const BUNDLED_LAUNCHER_MARKER_SCHEMA = "gslite.bundled-launcher/v1";

const MARKER = ".gslite-launcher.json";
/** Exclusive install lock, in `<home>` (not `<home>/bin`), so it never changes `bin` ownership. */
const INSTALL_LOCK = ".gslite-launcher.lock";
const INSTALL_LOCK_SCHEMA = "gslite.bundled-launcher-lock/v1";
const DISPATCHER = "gslite-dispatch.mjs";
const POSIX_WRAPPER = "gslite";
const WINDOWS_WRAPPER = "gslite.cmd";
/** Publication order: the dispatcher exists before any wrapper that runs it. */
const OWNED = [DISPATCHER, POSIX_WRAPPER, WINDOWS_WRAPPER] as const;
type OwnedName = (typeof OWNED)[number];
const MODES: Record<OwnedName, number> = { [DISPATCHER]: 0o755, [POSIX_WRAPPER]: 0o755, [WINDOWS_WRAPPER]: 0o644 };
const MAX_MARKER_BYTES = 64 * 1024;
const MAX_OWNED_BYTES = 1024 * 1024;
const MAX_DIGESTS = 4;
const DIGEST = /^[0-9a-f]{64}$/;
// Control characters cannot be embedded safely in the wrappers or diagnostics.
const CONTROL = /[\u0000-\u001f\u007f]/;

export type BundledLauncherErrorCode = "invalid-request" | "foreign-directory" | "foreign-file" | "missing-dispatcher" | "invalid-marker" | "install-lock-held" | "publish-failed" | "rollback-failed";

export class BundledLauncherError extends Error {
	readonly code: BundledLauncherErrorCode;
	/** Paths this call created and could not remove (for `rollback-failed`, the kept backups). */
	readonly leftovers: string[];
	constructor(code: BundledLauncherErrorCode, message: string, leftovers: string[] = [], cause?: unknown) {
		super(message, cause === undefined ? undefined : { cause });
		this.code = code;
		this.leftovers = leftovers;
		this.name = "BundledLauncherError";
	}
}

export type BundledLauncherStep = `write:${string}` | "marker:transitional" | `publish:${string}` | "marker:final" | `rollback:${string}`;

/** Trusted test seam: called before each publication or rollback step; a throw fails that step. */
export interface BundledLauncherHooks {
	beforeStep?(step: BundledLauncherStep): void | Promise<void>;
}

export interface BundledLauncherResult {
	binDir: string;
	dispatcher: string;
	posixWrapper: string;
	windowsWrapper: string;
	marker: string;
	/** Owned files whose bytes this call replaced or created, in publication order. */
	changed: OwnedName[];
	/** Temporary backups that could not be removed after a successful install. */
	cleanupIssues: string[];
}

function fail(code: BundledLauncherErrorCode, message: string, leftovers: string[] = [], cause?: unknown): never {
	throw new BundledLauncherError(code, message, leftovers, cause);
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function sha256(bytes: string | Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function missing(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException)?.code;
	return code === "ENOENT" || code === "ENOTDIR";
}

/** The standalone dispatcher for `home`; it embeds `home` and imports Node built-ins only. */
export function bundledDispatcherSource(home: string): string {
	return `// GSLite bundled launcher dispatcher (generated, ${BUNDLED_LAUNCHER_MARKER_SCHEMA}).
// Standalone: imports Node built-ins only and runs the version selected by the
// store pointer as a separate Node process. Do not edit; reinstall the launcher.
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";

const HOME = ${JSON.stringify(home)};
// Only new owned wrappers supply this first-argument sentinel. Consume it before
// forwarding argv; an inherited environment can NEVER establish provenance.
// This is prompt provenance, not authentication against same-user code that can
// invoke the dispatcher directly with the sentinel (or edit trusted files).
const wrapperEvidence = process.argv[2] === ${JSON.stringify(OWNED_LAUNCHER_ARG)};
if (wrapperEvidence) process.argv.splice(2, 1);
delete process.env.GSLITE_OWNED_LAUNCHER;
const POINTER_SCHEMA_V1 = "gslite.bundled-current/v1";
const POINTER_SCHEMA_V2 = "gslite.bundled-current/v2";
const DEV_BINARY_SCHEMA = "gentle-pi.dev-binary/v1";
const LOCK_SCHEMA = "gslite.bundled-activation-lock/v1";
const VERSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const MAX_POINTER_BYTES = 4096;
const ENTRY = ["payload", "node_modules", "@zhalker", "gslite", "bin", "gslite.mjs"];

class Refusal extends Error {}

function missing(error) {
	return Boolean(error) && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

function realDirectory(details) {
	return details.isDirectory() && !details.isSymbolicLink();
}

function selectedVersion() {
	const store = join(HOME, "gslite");
	const pointer = join(store, "current.json");
	let text;
	try {
		if (!realDirectory(lstatSync(HOME))) throw new Refusal("GSLite home is not a real directory: " + HOME);
		if (!realDirectory(lstatSync(store))) throw new Refusal("invalid current pointer: the store is not a real directory: " + store);
		const details = lstatSync(pointer);
		if (!details.isFile() || details.isSymbolicLink() || details.size > MAX_POINTER_BYTES) throw new Refusal("invalid current pointer: " + pointer);
		const bytes = readFileSync(pointer);
		if (bytes.length > MAX_POINTER_BYTES) throw new Refusal("invalid current pointer: " + pointer);
		text = bytes.toString("utf8");
	} catch (error) {
		if (error instanceof Refusal) throw error;
		if (missing(error)) throw new Refusal("no GSLite version is selected (" + pointer + " not found)");
		throw new Refusal("invalid current pointer: " + pointer + ": " + error.message);
	}
	let value;
	try {
		value = JSON.parse(text);
	} catch {
		throw new Refusal("invalid current pointer: " + pointer);
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Refusal("invalid current pointer: " + pointer);
	if (typeof value.version !== "string" || !VERSION_ID.test(value.version)) throw new Refusal("invalid version selected in " + pointer);
	if (value.schema === POINTER_SCHEMA_V1) {
		if (Object.keys(value).sort().join(",") !== "schema,version") throw new Refusal("invalid current pointer: " + pointer);
		return { version: value.version, channel: "release" };
	}
	if (value.schema === POINTER_SCHEMA_V2) {
		if (value.channel === "release" && Object.keys(value).sort().join(",") === "channel,schema,version") {
			return { version: value.version, channel: "release" };
		}
		if (value.channel === "main" && Object.keys(value).sort().join(",") === "channel,gentleAiCommit,gsliteCommit,schema,version"
			&& typeof value.gsliteCommit === "string" && COMMIT.test(value.gsliteCommit)
			&& typeof value.gentleAiCommit === "string" && COMMIT.test(value.gentleAiCommit)) {
			return { version: value.version, channel: "main", gsliteCommit: value.gsliteCommit, gentleAiCommit: value.gentleAiCommit };
		}
	}
	throw new Refusal("invalid current pointer: " + pointer);
}

function isInsideMain(path) {
	const root = join(HOME, "main", "gentle-ai");
	const rel = relative(root, path);
	return rel !== "" && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

function writeAtomic(path, text) {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const temp = path + "." + process.pid + "." + randomBytes(8).toString("hex") + ".tmp";
	let fd;
	try {
		fd = openSync(temp, "wx", 0o600);
		writeFileSync(fd, text);
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		renameSync(temp, path);
	} catch (error) {
		if (fd !== undefined) { try { closeSync(fd); } catch {} }
		try { unlinkSync(temp); } catch {}
		throw error;
	}
}

function withActivationLock(fn) {
	const lock = join(HOME, "gslite", "activation.lock");
	const content = JSON.stringify({ schema: LOCK_SCHEMA, pid: process.pid, token: randomBytes(16).toString("hex") }) + "\\n";
	let fd;
	try {
		fd = openSync(lock, "wx", 0o600);
	} catch (error) {
		if (error.code === "EEXIST") throw new Refusal("the GSLite activation lock is held: " + lock + ". Another activation may be running; remove it manually only after confirming no gslite activation is running.");
		throw new Refusal("could not acquire the GSLite activation lock: " + lock + ": " + error.message);
	}
	try {
		writeFileSync(fd, content);
	} catch (error) {
		try { closeSync(fd); } catch {}
		try { unlinkSync(lock); } catch {}
		throw new Refusal("could not write the GSLite activation lock: " + lock + ": " + error.message);
	}
	const release = () => {
		try { closeSync(fd); } catch {}
		try {
			const details = lstatSync(lock);
			if (details.isFile() && !details.isSymbolicLink() && readFileSync(lock, "utf8") === content) unlinkSync(lock);
		} catch {}
	};
	try {
		return fn();
	} finally {
		release();
	}
}

function reconcileMain(selected) {
	const expected = join(HOME, "main", "gentle-ai", selected.gentleAiCommit, process.platform === "win32" ? "gentle-ai.exe" : "gentle-ai");
	const segments = relative(HOME, expected).split(sep);
	let current = HOME;
	for (let index = 0; index < segments.length; index += 1) {
		current = join(current, segments[index]);
		let details;
		try {
			details = lstatSync(current);
		} catch {
			throw new Refusal("the main Gentle AI binary is missing or invalid: " + expected);
		}
		const last = index === segments.length - 1;
		if (details.isSymbolicLink() || (last ? !details.isFile() : !details.isDirectory())) {
			throw new Refusal("the main Gentle AI binary is missing or invalid: " + expected);
		}
	}
	if (process.platform !== "win32" && (lstatSync(expected).mode & 0o111) === 0) {
		throw new Refusal("the main Gentle AI binary is not executable: " + expected);
	}
	const registration = join(HOME, "gentle-ai", "dev-binary.json");
	const expectedText = JSON.stringify({ schema: DEV_BINARY_SCHEMA, path: expected }) + "\\n";
	withActivationLock(() => {
		// Re-read the pointer under the lock: a release (or different-main) activation
		// that committed in the gap must win, so the main registration is written only
		// while the pointer still selects this main version and commit.
		const current = selectedVersion();
		if (current.channel !== "main" || current.version !== selected.version || current.gentleAiCommit !== selected.gentleAiCommit) {
			throw new Refusal("the selected version changed during activation (the pointer no longer selects main " + selected.gentleAiCommit + "); refusing to start a stale selection");
		}
		let text;
		let exists = false;
		try {
			text = readFileSync(registration, "utf8");
			exists = true;
		} catch (error) {
			if (!missing(error)) throw new Refusal("could not read the dev-binary registration: " + registration + ": " + error.message);
		}
		if (exists) {
			let parsed;
			try { parsed = JSON.parse(text); } catch { parsed = undefined; }
			let currentPath;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				const keys = Object.keys(parsed).sort();
				if (keys.length === 2 && keys[0] === "path" && keys[1] === "schema" && parsed.schema === DEV_BINARY_SCHEMA && typeof parsed.path === "string" && parsed.path.length > 0) {
					currentPath = parsed.path;
				}
			}
			if (currentPath === undefined) {
				throw new Refusal("the dev-binary registration at " + registration + " exists but is not a valid main-channel registration; refusing to overwrite it");
			}
			if (currentPath === expected) return;
			if (!isInsideMain(currentPath)) {
				throw new Refusal("a dev-binary registration at " + registration + " is not owned by the main channel (points to " + JSON.stringify(currentPath) + "); refusing to overwrite it");
			}
		}
		writeAtomic(registration, expectedText);
	});
}

function selectedEntry(id) {
	const segments = ["gslite", "versions", id, ...ENTRY];
	const entry = join(HOME, ...segments);
	const refuse = (reason) => new Refusal("selected GSLite entry is not confined to a real file in the store: " + entry + (reason ? " (" + reason + ")" : ""));
	let current = HOME;
	try {
		for (const [index, segment] of segments.entries()) {
			current = join(current, segment);
			const details = lstatSync(current);
			const last = index === segments.length - 1;
			if (details.isSymbolicLink()) throw refuse("link at " + current);
			if (last ? !details.isFile() : !details.isDirectory()) throw refuse("unexpected entry at " + current);
		}
		if (realpathSync.native(entry) !== join(realpathSync.native(HOME), ...segments)) throw refuse("real path differs");
	} catch (error) {
		if (error instanceof Refusal) throw error;
		throw refuse(missing(error) ? "missing " + current : error.message);
	}
	return entry;
}

function run(entry, args) {
	const env = { ...process.env };
	// Use our own prelude, not stored code. Preserve argv exactly; -- prevents Node
	// from interpreting pi flags. The symbol cannot propagate through a bootstrap
	// hand-off, or leak to children of older entries that do not consume it.
	// Older selected entries keep their direct-script semantics and opt out.
	const ownedEntry = wrapperEvidence && readFileSync(entry, "utf8").includes("// GSLite owned-launcher evidence consumer v1.");
	const prelude = 'globalThis[Symbol.for("gslite.owned-launcher/v1")] = ' + JSON.stringify(HOME)
		+ '; process.argv = [process.execPath, ' + JSON.stringify(entry) + ', ...process.argv.slice(1)]; process.execArgv = []; await import('
		+ JSON.stringify(pathToFileURL(entry).href) + ');';
	const childArgs = ownedEntry ? ["--input-type=module", "--eval", prelude, "--", ...args] : [entry, ...args];
	const child = spawn(process.execPath, childArgs, { env, stdio: "inherit" });
	const handlers = [];
	const listen = (signal, handler) => {
		try {
			process.on(signal, handler);
			handlers.push([signal, handler]);
		} catch {}
	};
	const forward = (signal) => () => {
		try {
			if (child.exitCode === null && (child.signalCode === undefined || child.signalCode === null)) child.kill(signal);
		} catch {}
	};
	for (const signal of ["SIGTERM", "SIGHUP"]) listen(signal, forward(signal));
	// On a terminal Ctrl+C already reaches the child through the foreground process
	// group, so forwarding would deliver it twice; the dispatcher stays alive only to
	// report the child's own outcome. A SIGINT/SIGBREAK sent to the launcher itself
	// without a terminal (for example an RPC host or a supervisor) is forwarded
	// instead of being silently discarded.
	const interrupt = (signal) => (process.stdin && process.stdin.isTTY ? () => {} : forward(signal));
	for (const signal of ["SIGINT", "SIGBREAK"]) listen(signal, interrupt(signal));
	const release = () => { for (const [signal, handler] of handlers) process.off(signal, handler); };
	child.on("error", (error) => {
		release();
		process.stderr.write("gslite launcher: could not start the selected GSLite: " + error.message + "\\n");
		process.exitCode = 1;
	});
	child.on("exit", (code, signal) => {
		release();
		if (signal) {
			process.exitCode = 128 + (constants.signals[signal] ?? 0);
			process.kill(process.pid, signal);
			return;
		}
		process.exitCode = code ?? 1;
	});
}

try {
	const selected = selectedVersion();
	if (selected.channel === "main") reconcileMain(selected);
	run(selectedEntry(selected.version), process.argv.slice(2));
} catch (error) {
	const reason = error instanceof Refusal ? error.message : "unexpected error: " + (error && error.message);
	process.stderr.write("gslite launcher: " + reason + "\\n");
	process.exitCode = 1;
}
`;
}

/** POSIX `sh` wrapper running the dispatcher with `node` from PATH. */
export function posixWrapperSource(dispatcher: string): string {
	const quoted = dispatcher.replaceAll("'", "'\\''");
	return `#!/bin/sh\nexec node '${quoted}' ${OWNED_LAUNCHER_ARG} "$@"\n`;
}

/** Windows batch wrapper running the dispatcher next to it with `node` from PATH. */
export function windowsWrapperSource(): string {
	// `EXIT /B` with no argument returns the child's exit code without expanding
	// `%ERRORLEVEL%`, so an inherited ERRORLEVEL environment variable cannot shadow
	// the dynamic value node just set.
	return ["@ECHO OFF", "SETLOCAL DisableDelayedExpansion", `node "%~dp0${DISPATCHER}" ${OWNED_LAUNCHER_ARG} %*`, "EXIT /B", ""].join("\r\n");
}

interface Marker {
	files: Partial<Record<OwnedName, string[]>>;
}

function markerText(files: Partial<Record<OwnedName, string[]>>): string {
	const ordered: Partial<Record<OwnedName, string[]>> = {};
	for (const name of OWNED) if (files[name]) ordered[name] = files[name];
	return `${JSON.stringify({ schema: BUNDLED_LAUNCHER_MARKER_SCHEMA, files: ordered })}\n`;
}

function parseMarker(path: string, text: string): Marker {
	const invalid: () => never = () => fail("invalid-marker", `launcher marker is not valid: ${path}`);
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		invalid();
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
	const record = value as Record<string, unknown>;
	if (Object.keys(record).sort().join(",") !== "files,schema" || record.schema !== BUNDLED_LAUNCHER_MARKER_SCHEMA) invalid();
	const files = record.files;
	if (!files || typeof files !== "object" || Array.isArray(files)) invalid();
	const result: Partial<Record<OwnedName, string[]>> = {};
	for (const [name, digests] of Object.entries(files as Record<string, unknown>)) {
		if (!(OWNED as readonly string[]).includes(name)) invalid();
		if (!Array.isArray(digests) || digests.length === 0 || digests.length > MAX_DIGESTS || !digests.every((digest) => typeof digest === "string" && DIGEST.test(digest))) invalid();
		result[name as OwnedName] = digests as string[];
	}
	return { files: result };
}

interface Existing {
	bytes: Buffer;
	mode: number;
}

/** An owned path: absent, or a regular non-link file of bounded size. */
async function readOwned(path: string, code: "foreign-file" | "invalid-marker", limit: number): Promise<Existing | undefined> {
	let details;
	try {
		details = await lstat(path);
	} catch (error) {
		if (missing(error)) return undefined;
		fail(code, `launcher path is not accessible: ${path}: ${message(error)}`, [], error);
	}
	if (!details.isFile() || details.isSymbolicLink() || details.size > limit) {
		fail(code, `launcher path is not a regular file owned by the GSLite launcher: ${path}`);
	}
	return { bytes: await readFile(path), mode: details.mode & 0o777 };
}

/**
 * Read-only bootstrap verification: require a real owned launcher, a valid marker,
 * its recorded dispatcher digest and the generated-format header. The header and
 * digest establish the installation format/integrity, not executable-code trust.
 * Run stored bytes only when they equal this bootstrap's known dispatcher source.
 * For other owned generations, run our own generated routing via Node --eval;
 * NEVER import/evaluate their stored bytes, even if someone forges their marker.
 * This keeps recovery commands usable without repairing files during preflight.
 * Same-user changes between verification and spawn remain outside the boundary.
 */
export async function verifyBundledDispatcher(home: string): Promise<GsliteBundledDispatcher> {
	const homeDetails = await lstat(home);
	if (!homeDetails.isDirectory() || homeDetails.isSymbolicLink()) fail("foreign-directory", `launcher home must be a real directory: ${home}`);
	const bin = join(home, "bin");
	const binDetails = await lstatOrUndefined(bin);
	if (!binDetails?.isDirectory() || binDetails.isSymbolicLink() || await realpath(bin) !== join(await realpath(home), "bin")) {
		fail("foreign-directory", `launcher directory must be a real directory owned by the GSLite launcher: ${bin}`);
	}
	const markerPath = join(bin, MARKER);
	const markerFile = await readOwned(markerPath, "invalid-marker", MAX_MARKER_BYTES);
	if (!markerFile) fail("invalid-marker", `launcher marker is not valid: ${markerPath}`);
	const marker = parseMarker(markerPath, markerFile.bytes.toString("utf8"));
	const dispatcher = join(bin, DISPATCHER);
	const file = await readOwned(dispatcher, "foreign-file", MAX_OWNED_BYTES);
	const knownSource = bundledDispatcherSource(home);
	const header = Buffer.from(knownSource.slice(0, knownSource.indexOf("\n") + 1));
	// Only this verified-directory/marker absence can reach explicit repair.
	// Foreign files, links and invalid selections retain the fail-closed path.
	if (!file && marker.files[DISPATCHER]?.length) fail("missing-dispatcher", `launcher dispatcher is not verified: ${dispatcher}`);
	if (!file || !marker.files[DISPATCHER]?.includes(sha256(file.bytes)) || !file.bytes.subarray(0, header.length).equals(header)) {
		fail("foreign-file", `launcher dispatcher is not verified: ${dispatcher}`);
	}
	if (file.bytes.equals(Buffer.from(knownSource))) return dispatcher;
	// --eval leaves argv[1] as the first user argument. Supply the script slot
	// expected by the same trusted standalone source; stdin stays the RPC stream.
	// This routing is a bootstrap, never a wrapper. Strip the private sentinel even
	// when this verified target is used without runBundledDispatcher.
	return { path: dispatcher, nodeArgs: ["--input-type=module", "--eval", `const userArgs = process.argv.slice(1); while (userArgs[0] === ${JSON.stringify(OWNED_LAUNCHER_ARG)}) userArgs.shift(); process.argv = [process.argv[0], ${JSON.stringify(dispatcher)}, ...userArgs];\n${knownSource}`, "--"] };
}

/**
 * Resolve a bootstrap hand-off without running any code from the home. A missing
 * pointer keeps the old local behavior; an invalid selection fails closed. The
 * selected entry itself stays local, identified by canonical file identity (not
 * by a user-controlled environment flag or the name/version of its package).
 * Store payloads retain the existing trusted-installed-code boundary; every path
 * segment down to the selected entry must still be a real directory/file.
 */
export async function resolveBundledHandoff(home: string, invokedEntry: string): Promise<GsliteBundledDispatcher | undefined> {
	// Bound the pointer before using the store's authoritative pointer parser.
	const pointer = join(home, "gslite", "current.json");
	const pointerDetails = await lstatOrUndefined(pointer);
	if (pointerDetails && (!pointerDetails.isFile() || pointerDetails.isSymbolicLink() || pointerDetails.size > 4096)) {
		throw new Error("invalid bundled current pointer");
	}
	const version = await resolveBundledVersion(home);
	if (version === undefined) return undefined;
	const segments = ["payload", "node_modules", "@zhalker", "gslite", "bin", "gslite.mjs"];
	const entry = join(version, ...segments);
	const refuse = () => new Error(`selected GSLite entry is not confined to a real file in the store: ${entry}`);
	const homeDetails = await lstat(home);
	if (!homeDetails.isDirectory() || homeDetails.isSymbolicLink()) throw refuse();
	let current = version;
	for (const [index, segment] of segments.entries()) {
		current = join(current, segment);
		const details = await lstatOrUndefined(current);
		if (!details || details.isSymbolicLink() || (index === segments.length - 1 ? !details.isFile() : !details.isDirectory())) throw refuse();
	}
	const realHome = await realpath(home);
	const canonicalEntry = await realpath(entry);
	if (canonicalEntry !== join(realHome, "gslite", "versions", basename(version), ...segments)) throw refuse();
	const canonicalInvoked = await realpath(invokedEntry);
	if (relative(canonicalEntry, canonicalInvoked) === "") return undefined;
	// A dispatcher may select v1, then an activation selects v2 before v1 starts.
	// An actual stored bundled entry must not delegate again: alternating valid
	// selections would otherwise grow an unbounded chain of Node processes.
	// Recognize its canonical file identity, not an inherited environment flag.
	const versions = join(realHome, "gslite", "versions");
	const invokedVersion = relative(versions, canonicalInvoked).split(sep)[0];
	if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(invokedVersion)
		&& relative(join(versions, invokedVersion, ...segments), canonicalInvoked) === "") {
		throw new Error("the bundled GSLite selection changed before startup; retry gslite");
	}
	return verifyBundledDispatcher(home);
}

async function writeExclusive(path: string, bytes: string | Buffer, mode: number): Promise<void> {
	const file = await open(path, "wx", mode);
	try {
		await file.writeFile(bytes);
		await file.chmod(mode);
		await file.sync();
	} finally {
		await file.close();
	}
}

async function lstatOrUndefined(path: string) {
	try {
		return await lstat(path);
	} catch (error) {
		if (missing(error)) return undefined;
		throw error;
	}
}

function installLockHeldError(lock: string, cause: unknown): Error {
	return new Error(
		`bundled launcher install lock is held: ${lock}. Another launcher install may be running, or an earlier one exited without releasing it. ` +
			"Remove that file manually only after confirming no gslite launcher install is running.",
		{ cause },
	);
}

/** Create the install lock exclusively; any existing entry (file, directory or link) fails closed. */
async function acquireInstallLock(lock: string): Promise<string> {
	const token = randomBytes(16).toString("hex");
	const content = `${JSON.stringify({ schema: INSTALL_LOCK_SCHEMA, pid: process.pid, token })}\n`;
	let file;
	try {
		file = await open(lock, "wx", 0o600);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") throw installLockHeldError(lock, error);
		throw error;
	}
	try {
		await file.writeFile(content, "utf8");
		await file.close();
	} catch (error) {
		await file.close().catch(() => undefined);
		// This install created the file exclusively above, so the owner may remove it.
		const leftover = await unlink(lock).then(
			() => undefined,
			(unlinkError: Error) => `; additionally the incomplete launcher install lock was not removed: ${lock}: ${unlinkError.message}`,
		);
		if (leftover) throw new Error(`${(error as Error).message}${leftover}`, { cause: error });
		throw error;
	}
	return content;
}

/** Remove the lock only while it is still the regular file this install wrote; never delete an unknown lock. */
async function releaseInstallLock(lock: string, content: string): Promise<string | undefined> {
	try {
		const details = await lstat(lock);
		if (!details.isFile() || details.isSymbolicLink() || (await readFile(lock, "utf8")) !== content) {
			return `launcher install lock was not released because it no longer matches this install: ${lock}`;
		}
		await unlink(lock);
		return undefined;
	} catch (error) {
		return `launcher install lock was not released: ${lock}: ${(error as Error).message}`;
	}
}

/**
 * Generate or update the launcher in `<home>/bin`. See the module documentation for
 * ownership, publication, rollback and limits.
 */
export async function installBundledLauncher(input: { home: string; hooks?: BundledLauncherHooks }): Promise<BundledLauncherResult> {
	const home = input?.home;
	const hooks = input?.hooks;
	if (typeof home !== "string" || !isAbsolute(home)) fail("invalid-request", "launcher home must be an absolute path");
	if (CONTROL.test(home)) fail("invalid-request", "launcher home must not contain control characters");
	let homeDetails;
	try {
		homeDetails = await lstat(home);
	} catch (error) {
		fail("invalid-request", `launcher home is not accessible: ${home}: ${message(error)}`, [], error);
	}
	if (!homeDetails.isDirectory() || homeDetails.isSymbolicLink()) fail("invalid-request", `launcher home must be a real directory: ${home}`);
	const realHome = await realpath(home);

	const bin = join(home, "bin");
	const markerPath = join(bin, MARKER);
	const paths: Record<OwnedName, string> = { [DISPATCHER]: join(bin, DISPATCHER), [POSIX_WRAPPER]: join(bin, POSIX_WRAPPER), [WINDOWS_WRAPPER]: join(bin, WINDOWS_WRAPPER) };
	const result = (changed: OwnedName[], cleanupIssues: string[]): BundledLauncherResult => ({
		binDir: bin,
		dispatcher: paths[DISPATCHER],
		posixWrapper: paths[POSIX_WRAPPER],
		windowsWrapper: paths[WINDOWS_WRAPPER],
		marker: markerPath,
		changed,
		cleanupIssues,
	});

	// The install lock is acquired before any ownership check or write so overlapping
	// installs cannot interleave or let a rollback restore an older marker over a
	// newer one; it is released in a finally after success or rollback.
	const lockPath = join(home, INSTALL_LOCK);
	let lockContent: string;
	try {
		lockContent = await acquireInstallLock(lockPath);
	} catch (error) {
		fail("install-lock-held", message(error), [], error);
	}

	const installLocked = async (): Promise<BundledLauncherResult> => {
		// Inspect ownership; nothing is written until every check has passed.
		const binDetails = await lstatOrUndefined(bin).catch((error) => fail("foreign-directory", `launcher directory is not accessible: ${bin}: ${message(error)}`, [], error));
		const notReal = `launcher directory must be a real directory owned by the GSLite launcher: ${bin}`;
		if (binDetails && (!binDetails.isDirectory() || binDetails.isSymbolicLink())) fail("foreign-directory", notReal);
		if (binDetails && await realpath(bin) !== join(realHome, "bin")) fail("foreign-directory", notReal);
		let marker: Marker = { files: {} };
		let markerBefore: Existing | undefined;
		const existing: Partial<Record<OwnedName, Existing>> = {};
		if (binDetails) {
			markerBefore = await readOwned(markerPath, "invalid-marker", MAX_MARKER_BYTES);
			if (!markerBefore) {
				// A first install that stopped after creating an empty `<home>/bin` but
				// before publishing the marker left a safe, recoverable state: an empty
				// real directory with no owned files. Only that exact state is adopted;
				// any other entry makes the directory foreign.
				if ((await readdir(bin)).length > 0) fail("foreign-directory", `launcher directory is not owned by the GSLite launcher (no ${MARKER}): ${bin}`);
			} else {
				marker = parseMarker(markerPath, markerBefore.bytes.toString("utf8"));
				for (const name of OWNED) {
					const current = await readOwned(paths[name], "foreign-file", MAX_OWNED_BYTES);
					if (current && !marker.files[name]?.includes(sha256(current.bytes))) {
						fail("foreign-file", `launcher file was not written by the GSLite launcher or was changed since: ${paths[name]}`);
					}
					if (current) existing[name] = current;
				}
			}
		}

		const contents: Record<OwnedName, Buffer> = {
			[DISPATCHER]: Buffer.from(bundledDispatcherSource(home), "utf8"),
			[POSIX_WRAPPER]: Buffer.from(posixWrapperSource(paths[DISPATCHER]), "utf8"),
			[WINDOWS_WRAPPER]: Buffer.from(windowsWrapperSource(), "utf8"),
		};
		const changed = OWNED.filter((name) => !existing[name]?.bytes.equals(contents[name]));
		// The POSIX wrapper is executed directly, so an unchanged wrapper whose execute
		// bit was lost (for example by a copy or a package manager) is repaired rather
		// than silently accepted. The dispatcher runs under `node`, so only the wrapper
		// is checked; Windows reports no execute bits, so this is POSIX-only.
		const modeOnly = process.platform === "win32" ? [] : OWNED.filter((name) => {
			const current = existing[name];
			return name === POSIX_WRAPPER && current !== undefined && current.bytes.equals(contents[name]) && current.mode !== MODES[name];
		});
		for (const name of modeOnly) {
			try {
				await chmod(paths[name], MODES[name]);
			} catch (error) {
				fail("publish-failed", `launcher install failed while repairing the mode of ${paths[name]}: ${message(error)}`, [], error);
			}
		}
		const finalFiles: Partial<Record<OwnedName, string[]>> = {};
		const transitionalFiles: Partial<Record<OwnedName, string[]>> = {};
		for (const name of OWNED) {
			const next = sha256(contents[name]);
			const before = existing[name];
			finalFiles[name] = [next];
			transitionalFiles[name] = before && !before.bytes.equals(contents[name]) ? [next, sha256(before.bytes)] : [next];
		}
		const finalMarker = markerText(finalFiles);
		if (changed.length === 0 && markerBefore?.bytes.toString("utf8") === finalMarker) return result([], []);

		let createdBin = false;
		if (!binDetails) {
			try {
				await mkdir(bin);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "EEXIST") fail("foreign-directory", `launcher directory appeared during install: ${bin}`, [], error);
				fail("publish-failed", `launcher directory could not be created: ${bin}: ${message(error)}`, [], error);
			}
			createdBin = true;
		}

		const temporary = () => join(bin, `.gslite-launcher-${process.pid}-${randomBytes(8).toString("hex")}.tmp`);
		const step = async (name: BundledLauncherStep) => { await hooks?.beforeStep?.(name); };
		const temps = new Set<string>();
		const fresh: Partial<Record<OwnedName, string>> = {};
		const backups: Partial<Record<OwnedName, string>> = {};
		let markerBackup: string | undefined;
		const published: OwnedName[] = [];
		let markerReplaced = false;

		const writeTemp = async (bytes: string | Buffer, mode: number): Promise<string> => {
			const path = temporary();
			temps.add(path);
			await writeExclusive(path, bytes, mode);
			return path;
		};
		const publishMarker = async (text: string) => {
			const path = await writeTemp(text, 0o644);
			await rename(path, markerPath);
			temps.delete(path);
			markerReplaced = true;
		};

		try {
			for (const name of changed) {
				await step(`write:${name}`);
				fresh[name] = await writeTemp(contents[name], MODES[name]);
				const before = existing[name];
				if (before) backups[name] = await writeTemp(before.bytes, before.mode);
			}
			if (markerBefore) markerBackup = await writeTemp(markerBefore.bytes, markerBefore.mode);
			await step("marker:transitional");
			await publishMarker(markerText(transitionalFiles));
			for (const name of changed) {
				await step(`publish:${name}`);
				await rename(fresh[name] as string, paths[name]);
				temps.delete(fresh[name] as string);
				published.push(name);
			}
			await step("marker:final");
			await publishMarker(finalMarker);
		} catch (error) {
			// Roll back in reverse order, then prove the original bytes are back.
			const issues: string[] = [];
			const kept = new Set<string>();
			for (const name of [...published].reverse()) {
				try {
					await step(`rollback:${name}`);
					const backup = backups[name];
					if (backup) {
						await rename(backup, paths[name]);
						temps.delete(backup);
					} else {
						const current = await readOwned(paths[name], "foreign-file", MAX_OWNED_BYTES);
						if (current && !current.bytes.equals(contents[name])) throw new Error(`changed during install: ${paths[name]}`);
						if (current) await unlink(paths[name]);
					}
				} catch (rollbackError) {
					issues.push(`${paths[name]} was not restored: ${message(rollbackError)}`);
					if (backups[name]) kept.add(backups[name] as string);
				}
			}
			if (markerReplaced && issues.length === 0) {
				try {
					await step("rollback:marker");
					if (markerBackup) {
						await rename(markerBackup, markerPath);
						temps.delete(markerBackup);
					} else await unlink(markerPath);
				} catch (rollbackError) {
					issues.push(`${markerPath} was not restored: ${message(rollbackError)}`);
					if (markerBackup) kept.add(markerBackup);
				}
			} else if (markerReplaced && markerBackup) kept.add(markerBackup);
			const leftovers: string[] = [];
			for (const path of temps) {
				if (kept.has(path)) {
					leftovers.push(path);
					continue;
				}
				await unlink(path).catch((unlinkError: unknown) => {
					if (!missing(unlinkError)) leftovers.push(path);
				});
			}
			if (createdBin && issues.length === 0 && leftovers.length === 0) {
				await rmdir(bin).catch((rmdirError: unknown) => issues.push(`${bin} was not removed: ${message(rmdirError)}`));
			}
			if (issues.length === 0) {
				try {
					if (createdBin) {
						if (await lstatOrUndefined(bin)) throw new Error(`${bin} still exists`);
					} else {
						for (const name of OWNED) {
							const now = await readOwned(paths[name], "foreign-file", MAX_OWNED_BYTES);
							const before = existing[name];
							if (before ? !now?.bytes.equals(before.bytes) : now) throw new Error(`${paths[name]} differs from before the install`);
						}
						const markerNow = await readOwned(markerPath, "invalid-marker", MAX_MARKER_BYTES);
						if (!markerNow || !markerBefore || !markerNow.bytes.equals(markerBefore.bytes)) throw new Error(`${markerPath} differs from before the install`);
					}
				} catch (verifyError) {
					issues.push(`rollback verification failed: ${message(verifyError)}`);
				}
			}
			if (issues.length > 0) {
				fail("rollback-failed", `launcher install failed: ${message(error)}; rollback did not complete: ${issues.join("; ")}`, leftovers, error);
			}
			const note = leftovers.length > 0 ? `; temporary files were not removed: ${leftovers.join(", ")}` : "";
			fail("publish-failed", `launcher install failed: ${message(error)}; every change was rolled back and verified${note}`, leftovers, error);
		}

		// Installed; only backups remain to be removed.
		const cleanupIssues: string[] = [];
		for (const path of temps) {
			await unlink(path).catch((error: unknown) => {
				if (!missing(error)) cleanupIssues.push(`temporary launcher file was not removed: ${path}: ${message(error)}`);
			});
		}
		return result(changed, cleanupIssues);
	};

	try {
		const outcome = await installLocked();
		const lockIssue = await releaseInstallLock(lockPath, lockContent);
		if (lockIssue) outcome.cleanupIssues.push(lockIssue);
		return outcome;
	} catch (error) {
		const lockIssue = await releaseInstallLock(lockPath, lockContent);
		if (lockIssue) throw new Error(`${message(error)}; additionally ${lockIssue}`, { cause: error });
		throw error;
	}
}
