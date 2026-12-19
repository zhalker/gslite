import { randomBytes } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, rename, rmdir } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { GSLITE_PACKAGE_NAME, prepareBundledCandidate, type BundledStageOperations, type PreparedBundledCandidate } from "./gslite-bundled-install.ts";
import { activateBundledVersion, type BundledActivationResult } from "./gslite-bundled-store.ts";

/**
 * Bundled upgrade transaction (T6): an internal primitive that composes the stage
 * preparation (lib/gslite-bundled-install.ts) with the version store
 * (lib/gslite-bundled-store.ts). It is not a launcher, a CLI command or a
 * package-manager/global integration, and by itself does not deliver the
 * end-to-end bundled feature.
 *
 * Order, stopping at the first failure:
 *   1. request and store checks: `home` is an absolute real directory and
 *      `<home>/gslite`, `versions` and `staging` are real directories (created one
 *      level at a time when absent, never through a link);
 *   2. a unique `<home>/gslite/staging/<id>` is created exclusively, so it lives
 *      on the same filesystem as `versions` and is owned by this invocation;
 *   3. prepareBundledCandidate installs, checks and provisions the candidate in
 *      that stage with the mandatory exact `expectedVersion`;
 *   4. publication: `<home>/gslite/versions/<id>` is reserved by an exclusive,
 *      non-recursive mkdir, and the whole stage (including the ancestor
 *      node_modules holding hoisted dependencies) is renamed to
 *      `versions/<id>/payload` inside that private directory, so no existing
 *      version can be replaced, even on platforms where rename replaces an
 *      empty directory;
 *   5. activateBundledVersion selects `<id>` under the store's activation lock.
 *      Its verify callback re-runs the final verification at the published path
 *      while holding the lock: the package root is recomputed from its path
 *      relative to the stage and must be what `payload/node_modules/@zhalker/gslite`
 *      resolves to; package.json, the gslite bin and the Gentle AI binary must be
 *      regular files reached without links; name and version must match the pin;
 *      every link inside the payload must still resolve inside it (absolute links
 *      or junctions into the old stage break on relocation and fail closed); and
 *      the trusted `verifyGentleAi` must report the same binary as in the stage.
 *      Before and again after that callback, the stable launcher's entry policy is
 *      applied to the fixed path it runs (`payload/node_modules/@zhalker/gslite/bin/gslite.mjs`):
 *      no link at any segment from `home`, real directories and a regular file,
 *      and a matching native real path; see assertLauncherEntry. The manifest
 *      `bin.gslite` must normalize to that same `bin/gslite.mjs`, so the launcher
 *      never runs a different program than the package declares.
 *
 * Failure: any failure before the pointer rename leaves the active pointer, every
 * existing version and unrelated home data untouched. Cleanup is limited to a
 * non-recursive rmdir of a directory this invocation created and that is still
 * empty; anything else it created (a populated stage, or a published but
 * unselected version) is left in place and listed in `leftovers` for an operator.
 * Once the pointer is switched the transaction resolves; lock release problems are
 * returned in `cleanupIssues`, never thrown as a failed update.
 *
 * Concurrency: overlapping activations are rejected by the store's activation
 * lock; this transaction does not hold that lock while preparing, so two
 * transactions may prepare and publish concurrently into distinct unique
 * directories, and the later successful activation wins.
 *
 * Trust contract: `operations` are trusted application callbacks that run in this
 * process with the same filesystem authority. Nothing here is a sandbox for
 * malicious code: a callback can change the stage, the store, the pointer or the
 * lock, and the checks above only re-validate paths after it returns (TOCTOU
 * against such callbacks is out of scope). Installing untrusted or arbitrary
 * global packages is not supported.
 *
 * Limits: dependency names and versions are verified in the stage by
 * prepareBundledCandidate and are not re-verified at the published path (only the
 * link confinement above is). Package-manager source provenance and binary digests
 * are the callers' responsibility (see lib/gslite-bundled-install.ts). No step
 * syncs directories, so neither publication nor the switch is claimed to survive
 * power loss.
 */

export type BundledTransactionErrorCode = "invalid-request" | "invalid-store" | "prepare-failed" | "inconsistent-candidate" | "publish-failed" | "verify-failed" | "activation-failed";

export class BundledTransactionError extends Error {
	readonly code: BundledTransactionErrorCode;
	/** Paths this invocation created and left in place; none of them is selected. */
	readonly leftovers: string[];
	constructor(code: BundledTransactionErrorCode, message: string, leftovers: string[] = [], cause?: unknown) {
		super(message, cause === undefined ? undefined : { cause });
		this.code = code;
		this.leftovers = leftovers;
		this.name = "BundledTransactionError";
	}
}

export interface BundledTransactionResult {
	/** Unique version identifier the pointer now selects. */
	id: string;
	version: string;
	/** `<home>/gslite/versions/<id>`, as returned by the store. */
	directory: string;
	/** Real path of the relocated stage, `<directory>/payload`. */
	payload: string;
	/** Real path of the package at its published location. */
	packageRoot: string;
	gentleAiBinary: string;
	/** Problems after the pointer switched; the activation itself succeeded. */
	cleanupIssues: string[];
}

/** Mirrors the store's version identifier rule so an unusable id fails before any write. */
const VERSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CANDIDATE_ENTRY = ["node_modules", "@zhalker", "gslite"];
/**
 * The path the stable launcher (lib/gslite-bundled-launcher.ts, `ENTRY`) runs inside
 * `<home>/gslite/versions/<id>`. Keep in sync with that launcher: it is a fixed path,
 * independent of the manifest `bin` field.
 */
const LAUNCHER_BIN = ["bin", "gslite.mjs"];
const LAUNCHER_ENTRY = ["payload", ...CANDIDATE_ENTRY, ...LAUNCHER_BIN];

function fail(code: BundledTransactionErrorCode, message: string, leftovers: string[] = [], cause?: unknown): never {
	throw new BundledTransactionError(code, message, leftovers, cause);
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function within(path: string, root: string): boolean {
	const value = relative(root, path);
	return value !== "" && value !== ".." && !value.startsWith(`..${sep}`) && !isAbsolute(value);
}

async function isRealDirectory(path: string): Promise<boolean> {
	const details = await lstat(path);
	return details.isDirectory() && !details.isSymbolicLink();
}

/** Create one directory level when absent; an existing entry must be a real directory, never a link. */
async function ensureStoreDirectory(path: string): Promise<void> {
	try {
		await mkdir(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") fail("invalid-store", `bundled store directory could not be created: ${path}: ${message(error)}`, [], error);
	}
	if (!await isRealDirectory(path)) fail("invalid-store", `bundled store path must be a real directory: ${path}`);
}

/** Remove a directory this invocation created only while it is still empty; otherwise report it. */
async function releaseOwnedDirectory(path: string): Promise<string[]> {
	try {
		if (!await isRealDirectory(path) || (await readdir(path)).length > 0) return [path];
		await rmdir(path);
		return [];
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : [path];
	}
}

/** A regular file reached from `root` through real directories only. */
async function confinedRegularFile(root: string, relativePath: string): Promise<string> {
	const path = join(root, relativePath);
	if (!within(path, root)) throw new Error(`path escapes ${root}: ${relativePath}`);
	let current = root;
	const segments = relative(root, path).split(sep);
	for (const [index, segment] of segments.entries()) {
		current = join(current, segment);
		const details = await lstat(current);
		const last = index === segments.length - 1;
		if (details.isSymbolicLink() || (last ? !details.isFile() : !details.isDirectory())) throw new Error(`not a confined regular file: ${path}`);
	}
	return path;
}

/** Every link inside the published payload must still resolve inside it. */
async function assertLinksConfined(payload: string): Promise<void> {
	const pending = [payload];
	for (let directory = pending.pop(); directory !== undefined; directory = pending.pop()) {
		for (const name of await readdir(directory)) {
			const path = join(directory, name);
			const details = await lstat(path);
			if (details.isSymbolicLink()) {
				let target: string;
				try {
					target = await realpath(path);
				} catch (error) {
					throw new Error(`link is broken after relocation: ${path}: ${message(error)}`);
				}
				if (!within(target, payload)) throw new Error(`link resolves outside the published version: ${path}`);
			} else if (details.isDirectory()) pending.push(path);
		}
	}
}

/**
 * Apply the stable launcher's entry policy (`selectedEntry` in lib/gslite-bundled-launcher.ts)
 * to `<id>` before it is selected: from `home`, every segment of
 * `gslite/versions/<id>/payload/node_modules/@zhalker/gslite/bin/gslite.mjs` must be a real
 * directory (the last a regular file) with no link at any segment, and the native real path of
 * the entry must equal the native real path of `home` joined with those segments. A version that
 * fails here would be refused by the launcher, so it is never activated.
 */
function assertLauncherEntry(home: string, id: string): void {
	const segments = ["gslite", "versions", id, ...LAUNCHER_ENTRY];
	const entry = join(home, ...segments);
	const refuse = (reason: string) => new Error(`selected GSLite entry is not confined to a real file in the store: ${entry} (${reason})`);
	let current = home;
	try {
		for (const [index, segment] of segments.entries()) {
			current = join(current, segment);
			const details = lstatSync(current);
			const last = index === segments.length - 1;
			if (details.isSymbolicLink()) throw refuse(`link at ${current}`);
			if (last ? !details.isFile() : !details.isDirectory()) throw refuse(`unexpected entry at ${current}`);
		}
		if (realpathSync.native(entry) !== join(realpathSync.native(home), ...segments)) throw refuse("real path differs");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") throw refuse(`missing ${current}`);
		throw error;
	}
}

function consistentCandidate(prepared: PreparedBundledCandidate, realStage: string, expectedVersion: string): { packagePath: string; binaryPath: string } {
	const packagePath = relative(realStage, prepared.packageRoot);
	const binaryPath = relative(prepared.packageRoot, prepared.gentleAiBinary);
	if (prepared.stage !== realStage || prepared.version !== expectedVersion || !within(prepared.packageRoot, realStage) || !within(prepared.gentleAiBinary, prepared.packageRoot)) {
		throw new Error("prepared candidate paths or version are inconsistent with this stage");
	}
	return { packagePath, binaryPath };
}

/**
 * Prepare, publish, verify and activate one GSLite bundled version. See the module
 * documentation for the order, failure guarantees, trust contract and limits.
 */
export async function installBundledVersion(input: { home: string; expectedVersion: string; operations: BundledStageOperations }): Promise<BundledTransactionResult> {
	const { home, expectedVersion, operations } = input;
	if (typeof home !== "string" || !isAbsolute(home)) fail("invalid-request", "bundled home must be an absolute path");
	if (typeof expectedVersion !== "string" || expectedVersion === "") fail("invalid-request", "an exact expected GSLite version is required");
	const id = `${expectedVersion.replaceAll("+", "_")}-${randomBytes(8).toString("hex")}`;
	if (!VERSION_ID.test(id)) fail("invalid-request", `expected version cannot name a bundled version: ${JSON.stringify(expectedVersion)}`);
	try {
		if (!await isRealDirectory(home)) fail("invalid-request", `bundled home must be a real directory: ${home}`);
	} catch (error) {
		if (error instanceof BundledTransactionError) throw error;
		fail("invalid-request", `bundled home is not accessible: ${home}: ${message(error)}`, [], error);
	}

	const store = join(home, "gslite");
	const versions = join(store, "versions");
	const staging = join(store, "staging");
	for (const directory of [store, versions, staging]) await ensureStoreDirectory(directory);
	const realHome = await realpath(home);
	const realVersions = await realpath(versions);
	const realStaging = await realpath(staging);
	if (realVersions !== join(realHome, "gslite", "versions") || realStaging !== join(realHome, "gslite", "staging")) {
		fail("invalid-store", `bundled store does not resolve inside ${home}`);
	}

	const stage = join(staging, id);
	try {
		await mkdir(stage);
	} catch (error) {
		fail("invalid-store", `staging directory could not be created exclusively: ${stage}: ${message(error)}`, [], error);
	}
	const realStage = join(realStaging, id);

	let prepared: PreparedBundledCandidate;
	try {
		prepared = await prepareBundledCandidate({ stage, expectedVersion, operations });
	} catch (error) {
		fail("prepare-failed", `GSLite candidate preparation failed: ${message(error)}`, await releaseOwnedDirectory(stage), error);
	}
	let relativePaths: { packagePath: string; binaryPath: string };
	try {
		relativePaths = consistentCandidate(prepared, realStage, expectedVersion);
		if (!await isRealDirectory(stage) || await realpath(stage) !== realStage) throw new Error(`staging directory changed: ${stage}`);
	} catch (error) {
		fail("inconsistent-candidate", message(error), [stage], error);
	}

	const directory = join(versions, id);
	const payload = join(directory, "payload");
	try {
		await mkdir(directory);
	} catch (error) {
		fail("publish-failed", `version directory could not be reserved exclusively: ${directory}: ${message(error)}`, [stage], error);
	}
	try {
		await rename(stage, payload);
	} catch (error) {
		fail("publish-failed", `stage could not be published to ${payload}: ${message(error)}`, [stage, ...await releaseOwnedDirectory(directory)], error);
	}

	const realPayload = join(realVersions, id, "payload");
	const packageRoot = join(realPayload, relativePaths.packagePath);
	const gentleAiBinary = join(packageRoot, relativePaths.binaryPath);
	let verified = false;
	const verifyPublished = async (selected: string): Promise<void> => {
		if (selected !== directory) throw new Error(`activation selected an unexpected directory: ${selected}`);
		assertLauncherEntry(home, id);
		if (!await isRealDirectory(directory) || !await isRealDirectory(payload) || await realpath(payload) !== realPayload) {
			throw new Error(`published version is not a real directory inside the store: ${directory}`);
		}
		let entry: string;
		try {
			entry = await realpath(join(realPayload, ...CANDIDATE_ENTRY));
		} catch (error) {
			throw new Error(`GSLite candidate does not resolve at the published path: ${message(error)}`);
		}
		if (entry !== packageRoot || !await isRealDirectory(packageRoot)) throw new Error(`GSLite candidate resolves to ${entry}, expected ${packageRoot}`);
		await assertLinksConfined(realPayload);
		const manifest: unknown = JSON.parse(await readFile(await confinedRegularFile(packageRoot, "package.json"), "utf8"));
		const fields = (manifest && typeof manifest === "object" ? manifest : {}) as Record<string, unknown>;
		if (fields.name !== GSLITE_PACKAGE_NAME || fields.version !== expectedVersion) throw new Error("published GSLite identity does not match the pinned version");
		const bin = (fields.bin as Record<string, unknown> | undefined)?.gslite;
		if (typeof bin !== "string") throw new Error("published GSLite has no gslite bin entry");
		// The launcher runs a fixed path, so the declared program must be exactly that path (after path normalization).
		if (join(packageRoot, bin) !== join(packageRoot, ...LAUNCHER_BIN)) {
			throw new Error(`declared gslite bin ${JSON.stringify(bin)} is not the launcher entry ${LAUNCHER_BIN.join("/")}`);
		}
		await confinedRegularFile(packageRoot, bin);
		const reported = await operations.verifyGentleAi({ stage: realPayload, packageRoot });
		// Again after the trusted callback, the last step before the store switches the pointer.
		assertLauncherEntry(home, id);
		if (typeof reported !== "string" || !isAbsolute(reported) || await realpath(reported) !== gentleAiBinary) {
			throw new Error(`Gentle AI verification at the published path did not report ${gentleAiBinary}`);
		}
		await confinedRegularFile(packageRoot, relativePaths.binaryPath);
		verified = true;
	};

	let activation: BundledActivationResult;
	let verifying = false;
	try {
		activation = await activateBundledVersion(home, id, async (selected) => {
			verifying = true;
			await verifyPublished(selected);
		});
	} catch (error) {
		const code = verifying && !verified ? "verify-failed" : "activation-failed";
		fail(code, `GSLite version ${id} was published but not selected: ${message(error)}`, [directory], error);
	}
	return { id, version: prepared.version, directory: activation.directory, payload: realPayload, packageRoot, gentleAiBinary, cleanupIssues: activation.cleanupIssues };
}
