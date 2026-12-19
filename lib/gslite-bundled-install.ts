import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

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

export type BundledStageErrorCode = "invalid-expected-version" | "invalid-stage" | "install-failed" | "invalid-package" | "invalid-dependency" | "gentle-ai-provision-failed" | "gentle-ai-invalid";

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

export interface BundledStageOperations {
	/** Install the candidate under `<stage>/node_modules/@zhalker/gslite`, isolated from any global prefix and user config. */
	installPackage(context: BundledStageContext): Promise<void>;
	/** Explicitly provision the candidate's package-local Gentle AI; lifecycle scripts the package manager may have skipped are not relied on. */
	provisionGentleAi(context: BundledStageContext & { packageRoot: string }): Promise<void>;
	/** Trusted verification of the provisioned binary; returns its path. See the integrity limit above. */
	verifyGentleAi(context: BundledStageContext & { packageRoot: string }): Promise<string>;
}

export interface PreparedBundledCandidate {
	stage: string;
	packageRoot: string;
	version: string;
	gentleAiBinary: string;
}

type Manifest = Record<string, unknown>;

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const RELEASE = /^(\d+)\.(\d+)\.(\d+)$/;
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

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

/**
 * Install, check and provision one GSLite candidate inside `stage`. Steps run in
 * order and stop at the first failure: version pin check, stage check, install,
 * package identity, dependencies, Gentle AI provisioning, identity re-check,
 * dependency re-check (against the post-provision manifest), Gentle AI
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
	await checked("gentle-ai-provision-failed", "package-local Gentle AI provisioning failed", () => operations.provisionGentleAi({ stage, packageRoot }));
	if (await candidateRoot(stage) !== packageRoot) fail("invalid-package", "GSLite candidate moved during provisioning");
	const manifestAfter = await verifyIdentity(packageRoot, expectedVersion);
	// Provisioning could have dropped or replaced a dependency, so the full set is
	// re-verified against the manifest read after provisioning before the candidate
	// is trusted or its version is reused for the result.
	await verifyDependencies(stage, packageRoot, manifestAfter);
	const reported = await checked("gentle-ai-invalid", "package-local Gentle AI verification failed", () => operations.verifyGentleAi({ stage, packageRoot }));
	const gentleAiBinary = await verifiedBinary(packageRoot, reported);
	return { stage, packageRoot, version: manifestAfter.version, gentleAiBinary };
}
