import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { GENTLE_AI_VERSION, gentleAiBinaryPath, resolveGentleAiBinary } from "./gentle-ai-binary.ts";
import { GSLITE_PACKAGE_NAME, type BundledStageContext, type BundledStageOperations } from "./gslite-bundled-install.ts";

/**
 * Production operations for prepareBundledCandidate (lib/gslite-bundled-install.ts):
 * install one explicitly named GSLite candidate into the caller's isolated stage
 * with npm in local-prefix mode, provision its package-local Gentle AI explicitly,
 * and verify the binary with the running installation's own resolver.
 *
 * Scope: this module only builds the three operations. It is not wired into the
 * launcher, `gslite upgrade`, PATH or a transaction, never installs globally and
 * does not by itself deliver the bundled feature. It starts no process itself:
 * every command goes through the injected `runner` (createExecFileRunner below
 * wraps an injected execFile with `shell: false`).
 *
 * Scratch: withBundledStageOperations creates one private directory with a unique
 * name (mkdtemp) under the caller-supplied absolute `scratchRoot`, outside the
 * stage. It holds the npm user and global config (two distinct empty files
 * created before npm starts), the npm cache, a home, AppData and TEMP. The stage
 * only ever receives what npm and the installer put there: the package and its
 * dependencies. The scratch is removed right after provisioning, before
 * verification, so before any publication or activation; a removal failure
 * fails provisioning with `scratch-cleanup-failed`, so the candidate is never
 * verified or activated. A `finally` removes it on every other path. Removal
 * only touches the directory this invocation created, and only while it is
 * still a real directory with the same real path directly under the root.
 *
 * installPackage runs
 *   <npm.file> ...npm.args install --prefix <stage> --userconfig <user>
 *   --globalconfig <global> --cache <cache> --ignore-scripts --no-audit --no-fund
 *   --no-update-notifier <spec>
 * with `cwd` the stage. No global flag is ever passed and npm_config_* variables
 * are never forwarded, so npm cannot be switched to a global prefix. npm's own
 * builtin config (`<npm install dir>/npmrc`) cannot be disabled and is still read.
 * Windows restriction: commands always run with `shell: false`, so `npm.cmd`,
 * `npx.cmd` and other shims are rejected; the caller must pass
 * `{ file: process.execPath, args: [<absolute npm-cli.js>] }`.
 *
 * Runner contract: the returned promise must settle only after the child process
 * has exited (execFile does; on timeout it kills the child and settles on close).
 * Per-command files are removed when it settles, so a grandchild that outlives a
 * killed child may find them gone.
 *
 * provisionGentleAi runs `<process.execPath> <packageRoot>/scripts/install-gentle-ai.mjs`
 * (explicit node, never a shell-launched .mjs or a .cmd shim) with `cwd` the
 * package root, after checking the script is a regular in-package file reached
 * without links. This executes the candidate's own code with the user's
 * filesystem authority; nothing here sandboxes it.
 *
 * verifyGentleAi uses the running installation's resolveGentleAiBinary, never a
 * resolver loaded from the staged candidate, with an empty dev-binary
 * environment and a fresh, never-created home, so no override (environment or
 * registration planted by the candidate) can be honored; the result must be the
 * pinned package-local path. It needs no scratch, so a transaction may call it
 * again after publication.
 *
 * Version skew: the running resolver verifies only its own pinned Gentle AI
 * release (`v${GENTLE_AI_VERSION}`, integrity manifest and digest). A candidate
 * pinned to another release cannot be verified by this installation and fails
 * closed with `gentle-ai-version-skew`; integrity is never bypassed for it and no
 * staged resolver is imported. Such a candidate needs a running GSLite that pins
 * the same Gentle AI release.
 *
 * Environment: commands get a fresh environment, never process.env itself. Only
 * the OS variables in INHERITED_VARIABLES are copied from `env` (PATH so npm finds
 * git and the Windows installer finds `go.exe`, plus system roots and locale).
 * HOME, USERPROFILE, APPDATA, LOCALAPPDATA, XDG_* and TEMP/TMP/TMPDIR point into
 * the scratch; PI_CODING_AGENT_DIR and GENTLE_PI_AGENT_HOME point at a scratch
 * path that is never created, so the installer finds no Pi settings to change.
 * Git is sealed per command: GIT_CONFIG_NOSYSTEM=1 and GIT_ATTR_NOSYSTEM=1,
 * GIT_CONFIG_GLOBAL and GIT_CONFIG_SYSTEM name two distinct empty files in a
 * `git-*` directory created for that command only (see withSealedGit),
 * GIT_TERMINAL_PROMPT=0 and GCM_INTERACTIVE=never, so no system, global or XDG
 * Git config (URL rewrites, credential helpers, private settings) is read and no
 * credential prompt appears. No inherited GIT_* variable is ever copied
 * (GIT_CONFIG_COUNT/KEY/VALUE, GIT_CONFIG_PARAMETERS, GIT_DIR, GIT_EXEC_PATH,
 * GIT_ASKPASS, GIT_SSH_COMMAND, ...), nor SSH_AUTH_SOCK. Real Git config is never
 * copied. Everything else is dropped, including GENTLE_PI_SKIP_GENTLE_AI_INSTALL,
 * npm_config_*, tokens and other credentials, NODE_OPTIONS, proxy variables and
 * extra CA variables (NODE_EXTRA_CA_CERTS, SSL_CERT_FILE). Compatibility limit:
 * installs that need a proxy or a private CA are unsupported, because those
 * variables may carry secrets and are never copied. Keep `scratchRoot` short on
 * Windows: the Gentle AI source build runs under TEMP and fails past MAX_PATH.
 *
 * Source trust: validateCandidateSpec only accepts `@zhalker/gslite@<expectedVersion>`
 * or `github:zhalker/gslite#<40-hex lowercase commit>`. Resolving a tag to a
 * commit is the caller's job. Neither form is cryptographic source verification:
 * registry bytes are whatever the registry serves, and a commit spec only pins
 * the git object name npm fetches. The staged version is pinned separately by
 * prepareBundledCandidate.
 */

export type BundledAdapterErrorCode =
	| "invalid-candidate-spec"
	| "invalid-command"
	| "invalid-configuration"
	| "scratch-setup-failed"
	| "scratch-cleanup-failed"
	| "package-manager-failed"
	| "installer-missing"
	| "installer-failed"
	| "gentle-ai-version-skew"
	| "gentle-ai-unverified";

export class BundledAdapterError extends Error {
	readonly code: BundledAdapterErrorCode;
	constructor(code: BundledAdapterErrorCode, message: string, cause?: unknown) {
		super(message, cause === undefined ? undefined : { cause });
		this.code = code;
		this.name = "BundledAdapterError";
	}
}

export interface BundledCommand {
	file: string;
	args: readonly string[];
	cwd: string;
	env: Record<string, string>;
	timeoutMs: number;
}

/** Runs one command without a shell; rejects when it fails, keeping the failure as the error. */
export type BundledCommandRunner = (command: BundledCommand) => Promise<void>;

export type ExecFileLike = (file: string, args: readonly string[], options: { cwd: string; env: Record<string, string>; shell: false; windowsHide: true; timeout: number; maxBuffer: number }) => Promise<unknown>;

const MAX_BUFFER = 16 * 1024 * 1024;

/** A runner over an injected promisified execFile, e.g. `promisify(execFile)` from node:child_process. */
export function createExecFileRunner(execFile: ExecFileLike): BundledCommandRunner {
	return async ({ file, args, cwd, env, timeoutMs }) => {
		await execFile(file, [...args], { cwd, env, shell: false, windowsHide: true, timeout: timeoutMs, maxBuffer: MAX_BUFFER });
	};
}

export interface BundledStageOperationsInput {
	/** Explicit candidate spec; see validateCandidateSpec. */
	spec: string;
	/** The exact version also passed to prepareBundledCandidate. */
	expectedVersion: string;
	/** npm as an absolute executable plus absolute leading arguments, e.g. `{ file: process.execPath, args: [<npm-cli.js>] }`. */
	npm: { file: string; args?: readonly string[] };
	runner: BundledCommandRunner;
	/** Absolute real directory, outside the stage, under which the private scratch is created. */
	scratchRoot: string;
	/** Source of the inherited OS variables only; default process.env. Read once, never modified. */
	env?: Record<string, string | undefined>;
	timeouts?: { installMs?: number; provisionMs?: number };
}

export const BUNDLED_SCRATCH_PREFIX = "gslite-adapter-";
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const GITHUB_COMMIT_SPEC = /^github:zhalker\/gslite#[0-9a-f]{40}$/;
// Case-insensitive, anchored; a single regex (not a Set of literals) so the build
// script's `.ts` -> `.mjs` rewrite cannot drop the `.ts` entry in generated runtime.
const SCRIPT_EXTENSION = /\.(?:cmd|bat|ps1|vbs|wsf|sh|js|mjs|cjs|ts|mts|cts)$/i;
const UNSAFE_CHARACTERS = /[\0\r\n]/;
const DEFAULT_INSTALL_TIMEOUT_MS = 10 * 60_000;
// The Windows installer may build Gentle AI from source (its go install alone may take 15 minutes).
const DEFAULT_PROVISION_TIMEOUT_MS = 30 * 60_000;

/** Upper-cased names of the only variables copied from the caller's environment. */
export const INHERITED_VARIABLES: ReadonlySet<string> = new Set([
	"PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "SYSTEMDRIVE", "OS",
	"PROCESSOR_ARCHITECTURE", "PROCESSOR_ARCHITEW6432", "PROCESSOR_IDENTIFIER", "PROCESSOR_LEVEL", "PROCESSOR_REVISION", "NUMBER_OF_PROCESSORS",
	"PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "COMMONPROGRAMFILES", "COMMONPROGRAMFILES(X86)", "COMMONPROGRAMW6432",
	"LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "LC_MESSAGES", "TZ", "TERM",
]);

function fail(code: BundledAdapterErrorCode, message: string, cause?: unknown): never {
	throw new BundledAdapterError(code, message, cause);
}

/** The spec unchanged when it is an explicit, option-free GSLite candidate; throws invalid-candidate-spec otherwise. */
export function validateCandidateSpec(spec: unknown, expectedVersion: unknown): string {
	if (typeof expectedVersion !== "string" || !VERSION.test(expectedVersion)) fail("invalid-candidate-spec", `an exact expected GSLite version is required, got ${JSON.stringify(expectedVersion)}`);
	if (typeof spec === "string" && (spec === `${GSLITE_PACKAGE_NAME}@${expectedVersion}` || GITHUB_COMMIT_SPEC.test(spec))) return spec;
	return fail("invalid-candidate-spec", `the candidate spec must be exactly ${GSLITE_PACKAGE_NAME}@${expectedVersion} or github:zhalker/gslite#<40-hex lowercase commit>, got ${JSON.stringify(spec)}`);
}

function safeAbsolute(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && !UNSAFE_CHARACTERS.test(value) && isAbsolute(value);
}

function validateNpm(npm: BundledStageOperationsInput["npm"]): { file: string; args: string[] } {
	const file = npm?.file;
	if (!safeAbsolute(file)) fail("invalid-command", `the package manager must be an absolute executable path, got ${JSON.stringify(file)}`);
	if (SCRIPT_EXTENSION.test(file)) fail("invalid-command", `the package manager must be an executable, not a shim or script that needs a shell or interpreter: ${file}`);
	const args = npm.args ?? [];
	if (!Array.isArray(args) || !args.every((value) => safeAbsolute(value) && !value.startsWith("-"))) fail("invalid-command", "package-manager leading arguments must be absolute paths (for example npm-cli.js), never options");
	return { file, args: [...args] };
}

function positive(value: unknown, fallback: number): number {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) fail("invalid-configuration", `timeouts must be positive integers, got ${JSON.stringify(value)}`);
	return value;
}

function inheritedEnvironment(env: Record<string, string | undefined>): Record<string, string> {
	const result: Record<string, string> = {};
	const seen = new Set<string>();
	for (const [name, value] of Object.entries(env)) {
		const key = name.toUpperCase();
		// GIT_* is never inherited, whatever the allowlist says: it could point Git at real config.
		if (typeof value !== "string" || key.startsWith("GIT_") || !INHERITED_VARIABLES.has(key) || seen.has(key)) continue;
		seen.add(key);
		result[name] = value;
	}
	return result;
}

interface ScratchPaths {
	root: string;
	home: string;
	appData: string;
	localAppData: string;
	temp: string;
	cache: string;
	userConfig: string;
	globalConfig: string;
	piAgent: string;
	/** dev+ino of the scratch root captured right after mkdtemp, so cleanup refuses a substituted directory. */
	identity: DirectoryIdentity;
}

/** A directory's device and inode as bigint, stable across renames and replacements. */
interface DirectoryIdentity {
	dev: bigint;
	ino: bigint;
}

async function directoryIdentity(path: string): Promise<DirectoryIdentity> {
	const details = await lstat(path, { bigint: true });
	return { dev: details.dev, ino: details.ino };
}

function scratchPaths(root: string): Omit<ScratchPaths, "identity"> {
	return {
		root,
		home: join(root, "home"),
		appData: join(root, "appdata", "Roaming"),
		localAppData: join(root, "appdata", "Local"),
		temp: join(root, "tmp"),
		cache: join(root, "npm-cache"),
		userConfig: join(root, "npm-userconfig"),
		globalConfig: join(root, "npm-globalconfig"),
		piAgent: join(root, "pi-agent"),
	};
}

async function realDirectory(path: string): Promise<boolean> {
	const details = await lstat(path);
	return details.isDirectory() && !details.isSymbolicLink();
}

async function regularFile(path: string): Promise<boolean> {
	const details = await lstat(path);
	return details.isFile() && !details.isSymbolicLink();
}

async function canonicalScratchRoot(value: unknown): Promise<string> {
	if (!safeAbsolute(value)) fail("invalid-configuration", `the scratch root must be an absolute path, got ${JSON.stringify(value)}`);
	try {
		if (!await realDirectory(value)) fail("invalid-configuration", `the scratch root must be a real directory: ${value}`);
		return await realpath(value);
	} catch (error) {
		if (error instanceof BundledAdapterError) throw error;
		return fail("invalid-configuration", `the scratch root is not an existing directory: ${value}`, error);
	}
}

/** A unique private scratch under the root with its subdirectories and two distinct empty npm configs. */
async function createScratch(root: string): Promise<ScratchPaths> {
	let created: string;
	let identity: DirectoryIdentity;
	try {
		created = await mkdtemp(join(root, BUNDLED_SCRATCH_PREFIX));
		identity = await directoryIdentity(created);
	} catch (error) {
		return fail("scratch-setup-failed", `could not create a private scratch under ${root}`, error);
	}
	const paths: ScratchPaths = { ...scratchPaths(created), identity };
	try {
		for (const directory of [paths.home, join(paths.root, "appdata"), paths.appData, paths.localAppData, paths.temp, paths.cache]) await mkdir(directory, { mode: 0o700 });
		for (const file of [paths.userConfig, paths.globalConfig]) await writeFile(file, "", { flag: "wx", mode: 0o600 });
		const [user, global] = await Promise.all([lstat(paths.userConfig), lstat(paths.globalConfig)]);
		if (!user.isFile() || !global.isFile() || user.isSymbolicLink() || global.isSymbolicLink() || user.size !== 0 || global.size !== 0 || (user.dev === global.dev && user.ino === global.ino)) {
			fail("scratch-setup-failed", "npm user and global config must be distinct empty regular files");
		}
	} catch (error) {
		const setup = error instanceof BundledAdapterError ? error : new BundledAdapterError("scratch-setup-failed", `could not prepare the private scratch ${paths.root}`, error);
		await removeScratch(root, paths.root, paths.identity).catch((cleanup: unknown) => { throw cleanupFailure(paths.root, cleanup, setup); });
		throw setup;
	}
	return paths;
}

/** Removes only a directory this invocation created, while it is still that real directory (same dev+ino) directly under its parent. */
async function removeOwnedDirectory(parent: string, directory: string, prefix: string, identity: DirectoryIdentity): Promise<void> {
	if (dirname(directory) !== parent || !basename(directory).startsWith(prefix)) throw new Error(`refusing to remove ${directory}: not a ${prefix}* directory directly under ${parent}`);
	if (!await realDirectory(directory) || await realpath(directory) !== directory) throw new Error(`refusing to remove ${directory}: it is no longer the real directory this invocation created`);
	const current = await directoryIdentity(directory);
	if (current.dev !== identity.dev || current.ino !== identity.ino) throw new Error(`refusing to remove ${directory}: it is no longer the directory this invocation created`);
	await rm(directory, { recursive: true, maxRetries: 3 });
}

function removeScratch(root: string, scratch: string, identity: DirectoryIdentity): Promise<void> {
	return removeOwnedDirectory(root, scratch, BUNDLED_SCRATCH_PREFIX, identity);
}

const GIT_DIRECTORY_PREFIX = "git-";

interface SealedGit {
	global: string;
	system: string;
}

/**
 * Runs one command with its own Git config: a fresh `git-*` directory in the
 * scratch holding two distinct empty files for GIT_CONFIG_GLOBAL and
 * GIT_CONFIG_SYSTEM. They exist before the command starts and are removed only
 * after the runner settles, which for execFile is after the child has exited
 * (on timeout it is killed first). A removal failure fails the command with
 * `scratch-cleanup-failed`, before any verification or activation.
 */
async function withSealedGit(scratch: string, run: (git: SealedGit) => Promise<void>): Promise<void> {
	let directory: string;
	let identity: DirectoryIdentity;
	try {
		directory = await mkdtemp(join(scratch, GIT_DIRECTORY_PREFIX));
		identity = await directoryIdentity(directory);
	} catch (error) {
		return fail("scratch-setup-failed", `could not create a private Git config directory in ${scratch}`, error);
	}
	const git = { global: join(directory, "global.gitconfig"), system: join(directory, "system.gitconfig") };
	let failed = false;
	let failure: unknown;
	try {
		try {
			for (const file of [git.global, git.system]) await writeFile(file, "", { flag: "wx", mode: 0o600 });
			const [global, system] = await Promise.all([lstat(git.global), lstat(git.system)]);
			if (!global.isFile() || !system.isFile() || global.isSymbolicLink() || system.isSymbolicLink() || global.size !== 0 || system.size !== 0 || (global.dev === system.dev && global.ino === system.ino)) {
				fail("scratch-setup-failed", "Git global and system config must be distinct empty regular files");
			}
		} catch (error) {
			if (error instanceof BundledAdapterError) throw error;
			fail("scratch-setup-failed", `could not create the private Git config files in ${directory}`, error);
		}
		await run(git);
	} catch (error) {
		failed = true;
		failure = error;
		throw error;
	} finally {
		try {
			await removeOwnedDirectory(scratch, directory, GIT_DIRECTORY_PREFIX, identity);
		} catch (cleanup) {
			// Deliberately replaces success with an explicit, safe outcome.
			throw cleanupFailure(directory, cleanup, failed ? failure : undefined);
		}
	}
}

function cleanupFailure(scratch: string, cleanup: unknown, earlier?: unknown): BundledAdapterError {
	const outcome = "the candidate was not verified, published or activated; remove it manually";
	if (earlier === undefined) return new BundledAdapterError("scratch-cleanup-failed", `could not remove the private scratch ${scratch}; ${outcome}`, cleanup);
	const message = earlier instanceof Error ? earlier.message : String(earlier);
	return new BundledAdapterError("scratch-cleanup-failed", `could not remove the private scratch ${scratch} after an earlier failure (${message}); ${outcome}`, new AggregateError([earlier, cleanup], "earlier failure and scratch cleanup failure"));
}

function commandEnvironment(inherited: Record<string, string>, paths: ScratchPaths, git: SealedGit): Record<string, string> {
	return {
		...inherited,
		HOME: paths.home,
		USERPROFILE: paths.home,
		APPDATA: paths.appData,
		LOCALAPPDATA: paths.localAppData,
		XDG_CONFIG_HOME: join(paths.home, ".config"),
		XDG_CACHE_HOME: join(paths.home, ".cache"),
		XDG_DATA_HOME: join(paths.home, ".local", "share"),
		XDG_STATE_HOME: join(paths.home, ".local", "state"),
		PI_CODING_AGENT_DIR: paths.piAgent,
		GENTLE_PI_AGENT_HOME: paths.piAgent,
		TEMP: paths.temp,
		TMP: paths.temp,
		TMPDIR: paths.temp,
		// Git (npm's github: fetch) reads only these empty files: no system, ProgramData,
		// global or XDG config, so no URL rewrites, credential helpers or private settings.
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_SYSTEM: git.system,
		GIT_CONFIG_GLOBAL: git.global,
		GIT_ATTR_NOSYSTEM: "1",
		GIT_TERMINAL_PROMPT: "0",
		GCM_INTERACTIVE: "never",
	};
}

async function installerScript(packageRoot: string): Promise<string> {
	const script = join(packageRoot, "scripts", "install-gentle-ai.mjs");
	try {
		if (!await regularFile(script) || await realpath(script) !== script) fail("installer-missing", `the candidate's Gentle AI installer is not a regular file inside the package: ${script}`);
	} catch (error) {
		if (error instanceof BundledAdapterError) throw error;
		fail("installer-missing", `the candidate has no Gentle AI installer at ${script}`, error);
	}
	return script;
}

/** Release directories the candidate provisioned under .gentle-ai, for the version-skew diagnosis only (never trusted). */
async function provisionedReleases(packageRoot: string): Promise<string[]> {
	try {
		return (await readdir(join(packageRoot, ".gentle-ai"), { withFileTypes: true }))
			.filter((entry) => entry.isDirectory() && /^v\d+\.\d+\.\d+/.test(entry.name))
			.map((entry) => entry.name)
			.sort();
	} catch {
		return [];
	}
}

async function verifyWithRunningResolver(scratchRoot: string, packageRoot: string): Promise<string> {
	const expected = gentleAiBinaryPath(packageRoot, process.platform);
	// A random home nobody creates: no dev-binary registration can exist there.
	const home = join(scratchRoot, `${BUNDLED_SCRATCH_PREFIX}verify-${randomUUID()}`);
	let resolved: string;
	try {
		resolved = resolveGentleAiBinary(packageRoot, process.platform, readFileSync, { env: {}, home });
	} catch (error) {
		const running = `v${GENTLE_AI_VERSION}`;
		const releases = await provisionedReleases(packageRoot);
		if (releases.length > 0 && !releases.includes(running)) {
			fail("gentle-ai-version-skew", `version skew: the candidate provisioned Gentle AI ${releases.join(", ")} in ${join(packageRoot, ".gentle-ai")}, but the running GSLite's trusted resolver only verifies its own pinned Gentle AI ${running} (integrity manifest and digest). The candidate is rejected; integrity is not bypassed and the staged resolver is not used. Install it from a GSLite that pins Gentle AI ${releases.join(", ")}.`, error);
		}
		fail("gentle-ai-unverified", `the candidate's Gentle AI ${running} did not pass the running installation's integrity check at ${expected}`, error);
	}
	if (resolved !== expected) fail("gentle-ai-unverified", `the running resolver returned ${resolved} instead of the package-local ${expected}`);
	return resolved;
}

/**
 * Validates the input, creates the private scratch, and runs `use` with the
 * operations for prepareBundledCandidate (or a transaction that calls it). The
 * scratch is removed after provisioning and, at the latest, before this resolves.
 */
export async function withBundledStageOperations<T>(input: BundledStageOperationsInput, use: (operations: BundledStageOperations) => Promise<T>): Promise<T> {
	const spec = validateCandidateSpec(input.spec, input.expectedVersion);
	const npm = validateNpm(input.npm);
	const runner = input.runner;
	if (typeof runner !== "function") fail("invalid-configuration", "a command runner is required");
	const installMs = positive(input.timeouts?.installMs, DEFAULT_INSTALL_TIMEOUT_MS);
	const provisionMs = positive(input.timeouts?.provisionMs, DEFAULT_PROVISION_TIMEOUT_MS);
	const inherited = inheritedEnvironment(input.env ?? process.env);
	const root = await canonicalScratchRoot(input.scratchRoot);
	const paths = await createScratch(root);
	let released = false;
	const release = async (earlier?: unknown): Promise<void> => {
		if (released) return;
		released = true;
		try {
			await removeScratch(root, paths.root, paths.identity);
		} catch (cleanup) {
			throw cleanupFailure(paths.root, cleanup, earlier);
		}
	};
	const assertLive = (): void => {
		if (released) fail("scratch-setup-failed", "the private scratch was already released; use a new withBundledStageOperations call");
	};

	const operations: BundledStageOperations = {
		async installPackage({ stage }: BundledStageContext) {
			const args = [
				...npm.args, "install",
				"--prefix", stage,
				"--userconfig", paths.userConfig,
				"--globalconfig", paths.globalConfig,
				"--cache", paths.cache,
				"--ignore-scripts", "--no-audit", "--no-fund", "--no-update-notifier",
				spec,
			];
			assertLive();
			await withSealedGit(paths.root, async (git) => {
				try {
					await runner({ file: npm.file, args, cwd: stage, env: commandEnvironment(inherited, paths, git), timeoutMs: installMs });
				} catch (error) {
					fail("package-manager-failed", `npm could not install ${spec} into ${stage}`, error);
				}
			});
		},
		async provisionGentleAi({ packageRoot }) {
			let failure: unknown;
			try {
				assertLive();
				const script = await installerScript(packageRoot);
				await withSealedGit(paths.root, async (git) => {
					try {
						await runner({ file: process.execPath, args: [script], cwd: packageRoot, env: commandEnvironment(inherited, paths, git), timeoutMs: provisionMs });
					} catch (error) {
						fail("installer-failed", `the candidate's Gentle AI installer failed: ${process.execPath} ${script}`, error);
					}
				});
			} catch (error) {
				failure = error;
				throw error;
			} finally {
				// Before verification, so before any publication or activation.
				await release(failure);
			}
		},
		async verifyGentleAi({ packageRoot }) {
			return verifyWithRunningResolver(root, packageRoot);
		},
	};

	let failure: unknown;
	let failed = false;
	try {
		return await use(operations);
	} catch (error) {
		failed = true;
		failure = error;
		throw error;
	} finally {
		await release(failed ? failure : undefined);
	}
}
