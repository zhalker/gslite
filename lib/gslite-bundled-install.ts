import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { GENTLE_AI_DEV_BINARY_ENV, resolveGentleAiBinary } from "./gentle-ai-binary.ts";

/**
 * Stage preparation for a GSLite bundled candidate (T5). It installs and checks
 * one candidate inside an empty caller-owned staging directory and never touches
 * a global prefix, PATH, user config, an active pointer, a channel or an existing
 * version. Selecting the prepared candidate is the caller's job (for example
 * lib/gslite-bundled-store.ts); this module alone gives no atomic upgrade.
 *
 * Every effectful step is injected. Package-manager success is never trusted:
 * the package identity, its dependencies and the package-local Gentle AI are
 * checked afterwards, and any failure rejects with a BundledStageError.
 *
 * Integrity limit: this module only confines the path `verifyGentleAi` returns
 * to `<packageRoot>/.gentle-ai` as a regular file. It performs no digest or
 * provenance check itself. The caller must implement `verifyGentleAi` with the
 * established trusted resolver of the running installation (resolveGentleAiBinary
 * in lib/gentle-ai-binary.ts, with an empty dev-binary environment), never with
 * a resolver loaded from the staged, untrusted candidate. That integration is
 * outstanding.
 *
 * Version pin: `expectedVersion` is mandatory and must be an exact version; the
 * staged package.json version must equal it. This only pins the declared
 * version, not where the bytes came from. A version can repeat across commits
 * (for example on `main`), so a caller installing anything other than a known
 * release must separately authenticate the commit or source it installs; this
 * module establishes no source provenance.
 */

export const GSLITE_PACKAGE_NAME = "@zhalker/gslite";

export type BundledStageErrorCode = "invalid-expected-version" | "invalid-stage" | "install-failed" | "invalid-package" | "invalid-dependency" | "gentle-ai-provision-failed" | "gentle-ai-build-failed" | "gentle-ai-invalid";

export class BundledStageError extends Error {
	readonly code: BundledStageErrorCode;
	constructor(code: BundledStageErrorCode, message: string, cause?: unknown) {
		super(message, cause === undefined ? undefined : { cause });
		this.code = code;
		this.name = "BundledStageError";
	}
}

export interface BundledStageContext {
	/** Canonical (real) path of the staging directory. */
	stage: string;
}

/** "release" provisions the package-local Gentle AI; "main" builds Gentle AI main from source. */
export type BundledKind = "release" | "main";

export interface BundledStageOperations {
	readonly kind?: BundledKind;
	/** main only: the resolved immutable Gentle AI commit the build pins. */
	readonly gentleAiCommit?: string;
	/** main only: the bundled home (build output root `<home>/main/gentle-ai`). */
	readonly home?: string;
	/** main only: the platform to build for ("win32", "linux", ...). */
	readonly platform?: string;
	/** Install the candidate under `<stage>/node_modules/@zhalker/gslite`, isolated from any global prefix and user config. */
	installPackage(context: BundledStageContext): Promise<void>;
	/** Explicitly provision the candidate's package-local Gentle AI; lifecycle scripts the package manager may have skipped are not relied on. Release only. */
	provisionGentleAi(context: BundledStageContext & { packageRoot: string }): Promise<void>;
	/** main only: build Gentle AI main at `gentleAiCommit` and return the built binary's absolute path. */
	buildGentleAiMain?(context: BundledStageContext & { packageRoot: string }): Promise<string>;
	/** Trusted verification of the provisioned or built binary; returns its path. See the integrity limit above. */
	verifyGentleAi(context: BundledStageContext & { packageRoot: string }): Promise<string>;
}

export interface PreparedBundledCandidate {
	stage: string;
	packageRoot: string;
	version: string;
	gentleAiBinary: string;
	/** "package-local": the release pin inside `.gentle-ai`; "main-build": the built binary under `<home>/main/gentle-ai`. */
	gentleAiKind: "package-local" | "main-build";
	/** main only: the immutable Gentle AI commit the built binary pins. */
	gentleAiCommit?: string;
	/** sha256 of the verified binary, captured at build/provision time. */
	gentleAiBinarySha256: string;
}

type Manifest = Record<string, unknown>;

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const RELEASE = /^(\d+)\.(\d+)\.(\d+)$/;
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const COMMIT = /^[0-9a-f]{40}$/;

function fail(code: BundledStageErrorCode, message: string, cause?: unknown): never {
	throw new BundledStageError(code, message, cause);
}

async function checked<T>(code: BundledStageErrorCode, message: string, run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (error) {
		if (error instanceof BundledStageError) throw error;
		return fail(code, message, error);
	}
}

function within(path: string, root: string): boolean {
	const value = relative(root, path);
	return value !== "" && value !== ".." && !value.startsWith(`..${sep}`) && !isAbsolute(value);
}

async function realDirectory(path: string): Promise<boolean> {
	const details = await lstat(path);
	return details.isDirectory() && !details.isSymbolicLink();
}

async function regularFile(path: string): Promise<boolean> {
	const details = await lstat(path);
	return details.isFile() && !details.isSymbolicLink();
}

async function canonicalStage(stage: unknown): Promise<string> {
	return checked("invalid-stage", `invalid staging directory: ${String(stage)}`, async () => {
		if (typeof stage !== "string" || !isAbsolute(stage)) fail("invalid-stage", "staging directory must be an absolute path");
		if (!await realDirectory(stage)) fail("invalid-stage", `staging directory must be a real directory: ${stage}`);
		if ((await readdir(stage)).length > 0) fail("invalid-stage", `staging directory must be empty: ${stage}`);
		return realpath(stage);
	});
}

/** Real path of an installed package inside the stage; undefined when absent. */
async function stagedPackage(code: BundledStageErrorCode, stage: string, path: string): Promise<string | undefined> {
	let real: string;
	try {
		real = await realpath(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	if (!within(real, stage)) fail(code, `package resolves outside the staging directory: ${path}`);
	if (!await realDirectory(real)) fail(code, `package is not a directory: ${path}`);
	return real;
}

async function readManifest(code: BundledStageErrorCode, directory: string): Promise<Manifest> {
	const path = join(directory, "package.json");
	if (!await regularFile(path)) fail(code, `package manifest is not a regular file: ${path}`);
	const value: unknown = JSON.parse(await readFile(path, "utf8"));
	if (!value || typeof value !== "object" || Array.isArray(value)) fail(code, `invalid package manifest: ${path}`);
	return value as Manifest;
}

async function candidateRoot(stage: string): Promise<string> {
	return checked("invalid-package", "GSLite candidate could not be located in the stage", async () => {
		const root = await stagedPackage("invalid-package", stage, join(stage, "node_modules", "@zhalker", "gslite"));
		if (root === undefined) fail("invalid-package", `GSLite candidate is not installed in ${stage}`);
		return root;
	});
}

function versionPin(value: unknown): string {
	if (typeof value !== "string" || !VERSION.test(value)) fail("invalid-expected-version", `an exact expected GSLite version is required, got ${JSON.stringify(value)}`);
	return value;
}

async function verifyIdentity(packageRoot: string, expectedVersion: string): Promise<Manifest & { version: string }> {
	return checked("invalid-package", `invalid GSLite candidate at ${packageRoot}`, async () => {
		const manifest = await readManifest("invalid-package", packageRoot);
		if (manifest.name !== GSLITE_PACKAGE_NAME) fail("invalid-package", `staged package is ${JSON.stringify(manifest.name)}, not ${GSLITE_PACKAGE_NAME}`);
		const version = manifest.version;
		if (typeof version !== "string" || !VERSION.test(version)) fail("invalid-package", "staged GSLite has an invalid version");
		if (version !== expectedVersion) fail("invalid-package", `staged GSLite is ${version}, expected ${expectedVersion}`);
		const bin = (manifest.bin as Record<string, unknown> | undefined)?.gslite;
		const binPath = typeof bin === "string" ? join(packageRoot, bin) : "";
		// lstat follows intermediate links, so the real path must stay in the package as well.
		if (!within(binPath, packageRoot) || !await regularFile(binPath)) fail("invalid-package", "staged GSLite has no regular gslite bin entry");
		const realBin = await realpath(binPath);
		if (!within(realBin, packageRoot) || !await regularFile(realBin)) fail("invalid-package", "staged GSLite bin entry resolves outside the package");
		return { ...manifest, version };
	});
}

/** Exact versions, `*`, and `>=X.Y.Z` only; any other range fails closed. */
function satisfies(version: string, spec: string): boolean {
	if (spec === "*") return true;
	if (VERSION.test(spec)) return version === spec;
	const minimum = /^>=\s*(\d+\.\d+\.\d+)$/.exec(spec)?.[1];
	const actual = RELEASE.exec(version);
	if (minimum === undefined || actual === null) return false;
	const floor = RELEASE.exec(minimum)!;
	for (let index = 1; index <= 3; index += 1) {
		const difference = Number(actual[index]) - Number(floor[index]);
		if (difference !== 0) return difference > 0;
	}
	return true;
}

function requiredDependencies(manifest: Manifest): Array<[string, unknown]> {
	const optional = (manifest.peerDependenciesMeta ?? {}) as Record<string, { optional?: unknown } | undefined>;
	const peers = Object.entries((manifest.peerDependencies ?? {}) as Record<string, unknown>).filter(([name]) => optional[name]?.optional !== true);
	return [...Object.entries((manifest.dependencies ?? {}) as Record<string, unknown>), ...peers];
}

/** Node-style lookup that walks node_modules from the candidate up to the stage and never above it. */
async function verifyDependencies(stage: string, packageRoot: string, manifest: Manifest): Promise<void> {
	await checked("invalid-dependency", "GSLite candidate dependencies could not be verified", async () => {
		for (const [name, spec] of requiredDependencies(manifest)) {
			if (!PACKAGE_NAME.test(name) || typeof spec !== "string") fail("invalid-dependency", `invalid dependency declaration: ${name}`);
			let found: string | undefined;
			for (let directory = packageRoot; found === undefined; directory = dirname(directory)) {
				found = await stagedPackage("invalid-dependency", stage, join(directory, "node_modules", ...name.split("/")));
				if (directory === stage) break;
			}
			if (found === undefined) fail("invalid-dependency", `dependency ${name} is not installed in the stage`);
			const dependency = await readManifest("invalid-dependency", found);
			if (dependency.name !== name) fail("invalid-dependency", `dependency ${name} resolves to ${JSON.stringify(dependency.name)}`);
			if (typeof dependency.version !== "string" || !satisfies(dependency.version, spec)) {
				fail("invalid-dependency", `dependency ${name}@${String(dependency.version)} does not satisfy ${spec}`);
			}
		}
	});
}

async function verifiedBinary(packageRoot: string, reported: unknown): Promise<string> {
	return checked("gentle-ai-invalid", "package-local Gentle AI could not be verified", async () => {
		if (typeof reported !== "string" || !isAbsolute(reported)) fail("gentle-ai-invalid", "Gentle AI verification must return an absolute path");
		const runtime = join(packageRoot, ".gentle-ai");
		if (!await realDirectory(runtime)) fail("gentle-ai-invalid", `Gentle AI runtime directory is not a real directory: ${runtime}`);
		const binary = await realpath(reported);
		if (!within(binary, runtime) || !await regularFile(binary)) fail("gentle-ai-invalid", `Gentle AI binary is not a regular file inside ${runtime}`);
		return binary;
	});
}

/** The built Gentle AI main binary for a commit: `<home>/main/gentle-ai/<commit>/<gentle-ai|gentle-ai.exe>`. */
export function mainGentleAiBinaryPath(home: string, commit: string, platform: string): string {
	return join(home, "main", "gentle-ai", commit, platform === "win32" ? "gentle-ai.exe" : "gentle-ai");
}

export function mainGentleAiSha256Path(home: string, commit: string, platform: string): string {
	return mainGentleAiBinaryPath(home, commit, platform) + ".sha256";
}

/** Every segment from `home` to the binary must be a real directory (the last a regular file) with no link at any segment. */
async function assertMainBinaryConfined(home: string, path: string): Promise<void> {
	if (!within(path, home)) throw new Error(`main Gentle AI binary escapes the home: ${path}`);
	const segments = relative(home, path).split(sep);
	let current = home;
	for (const [index, segment] of segments.entries()) {
		current = join(current, segment);
		const details = await lstat(current);
		const last = index === segments.length - 1;
		if (details.isSymbolicLink() || (last ? !details.isFile() : !details.isDirectory())) {
			throw new Error(`main Gentle AI binary is not a confined regular file: ${path}`);
		}
	}
}

function sha256File(path: string): Promise<string> {
	return readFile(path).then((bytes) => createHash("sha256").update(bytes).digest("hex"));
}

/**
 * The trusted validation of a built Gentle AI main binary, independent of the running
 * pin: real non-link directories, a regular non-symlink file, POSIX executable, and
 * the running installation's `resolveGentleAiBinary` with a dev-binary override at the
 * expected path plus a random nonexistent home (so no registration can be honored).
 * Returns the path and the binary's sha256.
 */
export async function verifyMainGentleAiBinary(input: { home: string; commit: string; platform: string; packageRoot?: string }): Promise<{ path: string; sha256: string }> {
	const { home, commit, platform } = input;
	if (!COMMIT.test(commit)) throw new Error(`invalid Gentle AI commit ${JSON.stringify(commit)}`);
	const path = mainGentleAiBinaryPath(home, commit, platform);
	await assertMainBinaryConfined(home, path);
	const details = await lstat(path);
	if (platform !== "win32" && (details.mode & 0o111) === 0) throw new Error(`main Gentle AI binary is not a POSIX executable: ${path}`);
	const randomHome = join(home, `.gentle-ai-main-verify-${randomUUID()}`);
	const resolved = resolveGentleAiBinary(input.packageRoot ?? home, platform as NodeJS.Platform, readFileSync, { env: { [GENTLE_AI_DEV_BINARY_ENV]: path }, home: randomHome });
	if (resolved !== path) throw new Error(`Gentle AI main binary resolved to ${resolved}, expected ${path}`);
	return { path, sha256: await sha256File(path) };
}

/**
 * Content-bound reuse: a binary already at the commit's path is reused only when a
 * recorded sha256 sidecar matches its bytes; any missing, malformed or mismatched
 * sidecar forces a rebuild instead of reusing an unverified file.
 */
export async function reuseMainGentleAiBinary(home: string, commit: string, platform: string): Promise<string> {
	const path = mainGentleAiBinaryPath(home, commit, platform);
	const sidecar = mainGentleAiSha256Path(home, commit, platform);
	let recorded: string;
	try {
		recorded = (await readFile(sidecar, "utf8")).trim();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("no recorded sha256 for the main Gentle AI binary");
		throw error;
	}
	if (!/^[0-9a-f]{64}$/.test(recorded)) throw new Error("the main Gentle AI sha256 sidecar is invalid");
	await assertMainBinaryConfined(home, path);
	if (platform !== "win32" && ((await lstat(path)).mode & 0o111) === 0) throw new Error("the main Gentle AI binary is not a POSIX executable");
	if (await sha256File(path) !== recorded) throw new Error("the main Gentle AI binary does not match its recorded sha256");
	return path;
}

/** Records the built binary's sha256 so a later reuse is bound to the commit's content. */
export async function writeMainGentleAiSha256(home: string, commit: string, platform: string): Promise<void> {
	const sidecar = mainGentleAiSha256Path(home, commit, platform);
	const digest = await sha256File(mainGentleAiBinaryPath(home, commit, platform));
	await mkdir(dirname(sidecar), { recursive: true, mode: 0o700 });
	const temporary = `${sidecar}.${process.pid}-${randomUUID()}.tmp`;
	const file = await open(temporary, "wx", 0o600);
	try {
		await file.writeFile(`${digest}\n`, "utf8");
		await file.sync();
	} finally {
		await file.close();
	}
	try {
		await rename(temporary, sidecar);
	} catch (error) {
		await rm(temporary, { force: true }).catch(() => undefined);
		throw error;
	}
}

/**
 * Install, check and provision (or build) one GSLite candidate inside `stage`.
 * Steps run in order and stop at the first failure: version pin check, stage
 * check, install, package identity, dependencies, then for release Gentle AI
 * provisioning and for main the Gentle AI main build, then identity re-check,
 * dependency re-check (against the post-provision/build manifest), and Gentle AI
 * verification.
 */
export async function prepareBundledCandidate(input: { stage: string; expectedVersion: string; operations: BundledStageOperations }): Promise<PreparedBundledCandidate> {
	const { operations } = input;
	const expectedVersion = versionPin(input.expectedVersion);
	const stage = await canonicalStage(input.stage);
	await checked("install-failed", "GSLite candidate installation failed", () => operations.installPackage({ stage }));
	const packageRoot = await candidateRoot(stage);
	const manifest = await verifyIdentity(packageRoot, expectedVersion);
	await verifyDependencies(stage, packageRoot, manifest);
	const kind = operations.kind ?? "release";
	if (kind === "release") {
		await checked("gentle-ai-provision-failed", "package-local Gentle AI provisioning failed", () => operations.provisionGentleAi({ stage, packageRoot }));
		if (await candidateRoot(stage) !== packageRoot) fail("invalid-package", "GSLite candidate moved during provisioning");
		const manifestAfter = await verifyIdentity(packageRoot, expectedVersion);
		// Provisioning could have dropped or replaced a dependency, so the full set is
		// re-verified against the manifest read after provisioning before the candidate
		// is trusted or its version is reused for the result.
		await verifyDependencies(stage, packageRoot, manifestAfter);
		const reported = await checked("gentle-ai-invalid", "package-local Gentle AI verification failed", () => operations.verifyGentleAi({ stage, packageRoot }));
		const gentleAiBinary = await verifiedBinary(packageRoot, reported);
		return { stage, packageRoot, version: manifestAfter.version, gentleAiBinary, gentleAiKind: "package-local", gentleAiBinarySha256: await sha256File(gentleAiBinary) };
	}
	if (kind !== "main") fail("invalid-stage", `unknown stage kind ${JSON.stringify(kind)}`);
	const { home, gentleAiCommit, platform } = operations;
	if (typeof home !== "string" || typeof gentleAiCommit !== "string" || typeof platform !== "string") {
		fail("gentle-ai-build-failed", "the main channel operations must carry home, gentleAiCommit and platform");
	}
	if (typeof operations.buildGentleAiMain !== "function") fail("gentle-ai-build-failed", "the main channel operations must provide buildGentleAiMain");
	const built = await checked("gentle-ai-build-failed", "Gentle AI main build failed", () => operations.buildGentleAiMain!({ stage, packageRoot }));
	const expectedBinary = mainGentleAiBinaryPath(home, gentleAiCommit, platform);
	if (built !== expectedBinary) fail("gentle-ai-build-failed", `Gentle AI main build reported ${built}, expected ${expectedBinary}`);
	if (await candidateRoot(stage) !== packageRoot) fail("invalid-package", "GSLite candidate moved during the Gentle AI main build");
	const manifestAfter = await verifyIdentity(packageRoot, expectedVersion);
	// The build runs the candidate's own toolchain but must not have dropped or
	// replaced a dependency, so the full set is re-verified afterwards.
	await verifyDependencies(stage, packageRoot, manifestAfter);
	const reported = await checked("gentle-ai-invalid", "Gentle AI main verification failed", () => operations.verifyGentleAi({ stage, packageRoot }));
	if (reported !== expectedBinary) fail("gentle-ai-invalid", `Gentle AI main verification reported ${reported}, expected ${expectedBinary}`);
	return { stage, packageRoot, version: manifestAfter.version, gentleAiBinary: expectedBinary, gentleAiKind: "main-build", gentleAiCommit, gentleAiBinarySha256: await sha256File(expectedBinary) };
}
