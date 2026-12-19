import { lstat, mkdir } from "node:fs/promises";
import { isAbsolute } from "node:path";
import {
	BundledAdapterError,
	validateCandidateSpec,
	withBundledStageOperations,
	type BundledCommandRunner,
	type BundledStageOperationsInput,
} from "./gslite-bundled-adapter.ts";
import type { BundledStageOperations } from "./gslite-bundled-install.ts";
import { installBundledLauncher, type BundledLauncherResult } from "./gslite-bundled-launcher.ts";
import { resolveBundledTarget, type BundledFallback, type BundledFetch, type BundledReleaseTarget, type BundledTarget } from "./gslite-bundled-resolve.ts";
import { BundledTransactionError, installBundledVersion, type BundledTransactionResult } from "./gslite-bundled-transaction.ts";
import type { UpgradeRunCommand } from "./gslite-upgrade.ts";

/**
 * Bundled install/upgrade composition (T5-T6): the application-level sequence
 * that installs or upgrades GSLite inside a bundled home. It is not wired into
 * the public CLI, never runs a global npm/pnpm add or remove, never writes PATH
 * or shell profiles, and never touches a legacy global GSLite package.
 *
 * Order, stopping at the first failure:
 *   1. request checks (no writes): `home` is an absolute path (existence is
 *      handled in step 4, after target validation), the channel is known, and
 *      `fetch`, `runner`, `npm` and `scratchRoot` are supplied; there are no
 *      network, npm or process defaults;
 *   2. resolveBundledTarget (read-only metadata through the injected fetch);
 *   3. target checks: any target carrying a `status` marker is refused as
 *      incomplete (the release Gentle AI pin is never substituted); the release
 *      channel's latest-main fallback (`source: "github-commit"`) is refused too,
 *      so unreleased main is never installed silently when a release was
 *      requested (choose the `main` channel explicitly). A release target must
 *      name the requested channel and come from `npm` or a GitHub release tag; a
 *      main target must come from `github-main` with 40-hex gsliteCommit and
 *      gentleAiCommit; both must pass validateCandidateSpec with their exact
 *      `expectedVersion`. The accepted spec and version are frozen once and are
 *      the only values passed on. Nothing has been written anywhere before this
 *      point;
 *   4. ensureHome: an existing `home` must already be a real directory (never a
 *      symlink); an absent `home` is created with a single non-recursive mkdir
 *      (only the leaf; ancestors are not created, but existing symlinked
 *      ancestors are followed and must be trusted). A refused,
 *      invalid or unresolvable target never reaches this step, so no home is
 *      created for it;
 *   5. installBundledLauncher writes or updates the stable launcher in
 *      `<home>/bin` (ownership-checked, rolled back and verified on failure). It
 *      runs before any version pointer can switch, so a launcher failure leaves
 *      the stage, store and pointer untouched;
 *   6. withBundledStageOperations validates the npm command, timeouts and
 *      scratch root, then creates its private scratch under `scratchRoot`
 *      (outside `home`; removed by the adapter on every path) and
 *      installBundledVersion prepares and verifies the whole candidate in that
 *      isolated stage, publishes it as a new version and activates it through
 *      the store lock. Gentle AI is verified by the adapter's verifyGentleAi,
 *      which uses the running installation's trusted resolver and its pinned
 *      release: a candidate pinned to another Gentle AI release fails closed
 *      (`gentle-ai-version-skew`); no staged verification code is imported.
 *
 * Failure after the launcher step: the active pointer and every existing version
 * are left as they were (the transaction's guarantee). The launcher is not rolled
 * back: its files are generated from `home` alone and dispatch to whatever the
 * unchanged pointer selects. The error lists every launcher file this call created
 * or replaced in `launcherRemnants`. On a first install they remain inert: with no
 * pointer, the dispatcher refuses to start ("no GSLite version is selected") and
 * exits 1. Nothing here removes files recursively; the transaction's leftovers
 * (a populated stage or an unselected version) are reported, not deleted. When
 * this call created a previously absent `home`, a later failure names it in the
 * error's `createdHome` and message: the fresh (empty or inert) home is reported
 * honestly and never recursively removed.
 *
 * After the pointer switched the call resolves: launcher and transaction cleanup
 * problems, and any rejection of the stage-operations wrapper after activation
 * (for example scratch cleanup), are returned in `cleanupIssues`, never thrown.
 *
 * Trust and limits: `dependencies` is a trusted seam (defaults: the real
 * resolver, launcher, adapter and transaction); the adapter runs the candidate's
 * own installer with the caller's filesystem authority, and no callback is
 * sandboxed. No lock spans the launcher and the transaction, so concurrent
 * installs into one home are coordinated only by the store's activation lock.
 * No step syncs directories; nothing is claimed to survive power loss. Source
 * provenance limits are those of lib/gslite-bundled-resolve.ts.
 */

export type BundledChannel = "release" | "main";

export interface BundledCommandDependencies {
	resolveTarget(input: { channel: BundledChannel; fetch: BundledFetch }): Promise<BundledTarget>;
	installLauncher(input: { home: string }): Promise<BundledLauncherResult>;
	withStageOperations<T>(input: BundledStageOperationsInput, use: (operations: BundledStageOperations) => Promise<T>): Promise<T>;
	installVersion(input: { home: string; expectedVersion: string; operations: BundledStageOperations; kind?: "release" | "main"; gsliteCommit?: string; gentleAiCommit?: string; platform?: string }): Promise<BundledTransactionResult>;
}

export interface BundledInstallInput {
	/** Absolute real directory of the bundled home (holds `bin` and `gslite`). */
	home: string;
	channel: BundledChannel;
	/** Injected metadata fetch; see lib/gslite-bundled-resolve.ts for its contract. */
	fetch: BundledFetch;
	/** Injected process runner for npm and the candidate's installer. */
	runner: BundledCommandRunner;
	npm: BundledStageOperationsInput["npm"];
	/** Absolute real directory outside `home` for the adapter's private scratch. */
	scratchRoot: string;
	env?: BundledStageOperationsInput["env"];
	timeouts?: BundledStageOperationsInput["timeouts"];
	/** Trusted seam; every omitted entry uses the real implementation. */
	dependencies?: Partial<BundledCommandDependencies>;
	/** main only: the platform to build for; default process.platform. */
	platform?: string;
	/** main only: stdout/stderr-capturing runner for the Go build (never `runner`, which discards output). */
	runCommand?: UpgradeRunCommand;
	/** main only: optional progress log. */
	log?: (message: string) => void;
}

export type BundledInstallTarget =
	| { readonly channel: "release"; readonly source: BundledReleaseTarget["source"]; readonly spec: string; readonly expectedVersion: string; readonly fallbacks: readonly BundledFallback[] }
	| { readonly channel: "main"; readonly source: "github-main"; readonly spec: string; readonly expectedVersion: string; readonly gsliteCommit: string; readonly gentleAiCommit: string };

export interface BundledInstallResult {
	target: BundledInstallTarget;
	launcher: BundledLauncherResult;
	version: BundledTransactionResult;
	/** Problems after the pointer switched; the install itself succeeded. */
	cleanupIssues: string[];
	/** True when this call created a previously absent `home`. */
	createdHome: boolean;
}

export type BundledCommandErrorCode = "invalid-request" | "resolve-failed" | "invalid-target" | "main-incomplete" | "launcher-failed" | "install-failed";

export class BundledCommandError extends Error {
	readonly code: BundledCommandErrorCode;
	/** Paths created and left in place (launcher backups, a populated stage, an unselected version); none is selected. */
	readonly leftovers: string[];
	/** The launcher outcome when the launcher step completed before the failure. */
	readonly launcher: BundledLauncherResult | undefined;
	/** Launcher files this call created or replaced and kept after the failure. */
	readonly launcherRemnants: string[];
	/** The home this call created (when it was absent); reported, never recursively removed. */
	readonly createdHome: string | undefined;
	constructor(code: BundledCommandErrorCode, message: string, options: { leftovers?: string[]; launcher?: BundledLauncherResult; launcherRemnants?: string[]; createdHome?: string; cause?: unknown } = {}) {
		super(message, options.cause === undefined ? undefined : { cause: options.cause });
		this.code = code;
		this.leftovers = options.leftovers ?? [];
		this.launcher = options.launcher;
		this.launcherRemnants = options.launcherRemnants ?? [];
		this.createdHome = options.createdHome;
		this.name = "BundledCommandError";
	}
}

const CHANNELS: ReadonlySet<string> = new Set(["release", "main"]);
const RELEASE_SOURCES: ReadonlySet<string> = new Set(["npm", "github-release"]);
const ADAPTER_CONFIGURATION: ReadonlySet<string> = new Set(["invalid-command", "invalid-configuration", "invalid-candidate-spec"]);
const UNSAFE_CHARACTERS = /[\u0000-\u001f\u007f]/;
const COMMIT = /^[0-9a-f]{40}$/;

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function fail(code: BundledCommandErrorCode, text: string, options?: ConstructorParameters<typeof BundledCommandError>[2]): never {
	throw new BundledCommandError(code, text, options);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function absolutePath(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && !UNSAFE_CHARACTERS.test(value) && isAbsolute(value);
}

function dependencies(overrides: unknown): BundledCommandDependencies {
	const defaults: BundledCommandDependencies = {
		resolveTarget: resolveBundledTarget,
		installLauncher: installBundledLauncher,
		withStageOperations: withBundledStageOperations,
		installVersion: installBundledVersion,
	};
	if (overrides === undefined) return defaults;
	if (!isRecord(overrides)) fail("invalid-request", "dependencies must be an object of functions");
	const resolved = { ...defaults };
	for (const name of Object.keys(defaults) as (keyof BundledCommandDependencies)[]) {
		const value = overrides[name];
		if (value === undefined) continue;
		if (typeof value !== "function") fail("invalid-request", `dependency ${name} must be a function`);
		(resolved as Record<string, unknown>)[name] = value;
	}
	return resolved;
}

/** Step 1: everything checkable without writing or resolving. Home existence is handled by ensureHome (step 4). */
async function checkRequest(input: BundledInstallInput): Promise<BundledCommandDependencies> {
	if (!isRecord(input)) fail("invalid-request", "runBundledInstall needs { home, channel, fetch, runner, npm, scratchRoot }");
	const { home, channel } = input;
	if (!absolutePath(home)) fail("invalid-request", `bundled home must be an absolute path, got ${JSON.stringify(home)}`);
	if (typeof channel !== "string" || !CHANNELS.has(channel)) fail("invalid-request", `unknown channel ${JSON.stringify(channel)}; expected "release" or "main"`);
	if (typeof input.fetch !== "function") fail("invalid-request", "an injected fetch function is required; there is no network default");
	if (typeof input.runner !== "function") fail("invalid-request", "an injected command runner is required; there is no process default");
	if (!isRecord(input.npm) || !absolutePath(input.npm.file)) fail("invalid-request", "an explicit npm command with an absolute file is required");
	if (!absolutePath(input.scratchRoot)) fail("invalid-request", `the scratch root must be an absolute path, got ${JSON.stringify(input.scratchRoot)}`);
	if (channel === "main" && typeof input.runCommand !== "function") fail("invalid-request", "the main channel needs a stdout-capturing runCommand; there is no process default");
	return dependencies(input.dependencies);
}

/**
 * Step 4: make `home` an owned real directory, or accept an existing one. An
 * existing entry must already be a real directory, never a symlink. An absent
 * `home` is created with a single non-recursive mkdir: only the leaf is created,
 * and the result is re-checked as a real directory (a file or link that appears
 * in its place fails closed). Existing symlinked ancestors are followed; the
 * caller must trust them, and missing parents are not created.
 * Returns whether this call created the home, so a later failure can report a
 * fresh (possibly empty or inert) home honestly without deleting it.
 */
async function ensureHome(home: string): Promise<{ created: boolean }> {
	let details;
	try {
		details = await lstat(home);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			fail("invalid-request", `bundled home is not accessible: ${home}: ${message(error)}`, { cause: error });
		}
		try {
			await mkdir(home);
		} catch (createError) {
			if ((createError as NodeJS.ErrnoException).code === "EEXIST") {
				fail("invalid-request", `the bundled home ${home} appeared while it was being created (a file, link or directory now exists there); refusing to use it`, { cause: createError });
			}
			fail("invalid-request", `the bundled home ${home} does not exist and could not be created: ${message(createError)}; create its parent directory yourself or choose an existing absolute path`, { cause: createError });
		}
		let created;
		try {
			created = await lstat(home);
		} catch (recheckError) {
			fail("invalid-request", `the bundled home ${home} was created but could not be verified: ${message(recheckError)}`, { cause: recheckError });
		}
		if (!created.isDirectory() || created.isSymbolicLink()) {
			fail("invalid-request", `the bundled home ${home} was not created as a real directory (a file or link appeared in its place)`);
		}
		return { created: true };
	}
	if (!details.isDirectory() || details.isSymbolicLink()) fail("invalid-request", `bundled home must be a real directory: ${home}`);
	return { created: false };
}

/** An exact, adapter-accepted candidate spec; anything else fails closed. */
function exactSpec(spec: unknown, expectedVersion: unknown): string {
	try {
		return validateCandidateSpec(spec, expectedVersion);
	} catch (error) {
		return fail("invalid-target", `the resolved target is not an exact pinned candidate: ${message(error)}; nothing was installed or changed`, { cause: error });
	}
}

/** Step 3: an activatable target, frozen; incomplete markers are refused. */
function checkTarget(target: unknown, channel: BundledChannel): BundledInstallTarget {
	if (!isRecord(target)) fail("invalid-target", `the resolver did not return a target object (got ${JSON.stringify(target ?? null)}); nothing was installed or changed`);
	if (target.status !== undefined || target.gentleAiBuild !== undefined) {
		fail(
			"main-incomplete",
			`a target marked ${JSON.stringify(target.status ?? target.gentleAiBuild)} (${String(target.spec)}) is incomplete: it is refused and the release Gentle AI pin is not substituted; nothing was installed or changed`,
		);
	}
	if (channel === "main") {
		if (target.channel !== "main") fail("invalid-target", `the resolver returned a ${JSON.stringify(target.channel ?? null)} target for the main channel; nothing was installed or changed`);
		if (target.source !== "github-main") fail("invalid-target", `the main target has source ${JSON.stringify(target.source ?? null)}, not github-main; nothing was installed or changed`);
		const gsliteCommit = target.gsliteCommit;
		const gentleAiCommit = target.gentleAiCommit;
		if (typeof gsliteCommit !== "string" || !COMMIT.test(gsliteCommit) || typeof gentleAiCommit !== "string" || !COMMIT.test(gentleAiCommit)) {
			fail("invalid-target", "the main target must carry 40-hex gsliteCommit and gentleAiCommit; nothing was installed or changed");
		}
		const spec = exactSpec(target.spec, target.expectedVersion);
		return Object.freeze({ channel: "main", source: "github-main", spec, expectedVersion: target.expectedVersion as string, gsliteCommit, gentleAiCommit });
	}
	if (target.channel !== channel) fail("invalid-target", `the resolver returned a ${JSON.stringify(target.channel ?? null)} target for the ${channel} channel; nothing was installed or changed`);
	if (target.source === "github-commit") {
		fail(
			"invalid-target",
			`the release channel fell back to the latest main commit (${String(target.ref ?? target.commit ?? "")}) instead of a release: unreleased main is never installed when a release was requested, so it is refused and nothing was installed or changed; choose the "main" channel explicitly to install main, or wait for a release`,
		);
	}
	if (typeof target.source !== "string" || !RELEASE_SOURCES.has(target.source)) fail("invalid-target", `the release target has an unknown source ${JSON.stringify(target.source ?? null)}; nothing was installed or changed`);
	if (!Array.isArray(target.fallbacks)) fail("invalid-target", "the release target has no fallback list; nothing was installed or changed");
	const spec = exactSpec(target.spec, target.expectedVersion);
	const fallbacks = Object.freeze(target.fallbacks.map((fallback: BundledFallback) => Object.freeze({ ...fallback })));
	return Object.freeze({ channel: "release", source: target.source as BundledReleaseTarget["source"], spec, expectedVersion: target.expectedVersion as string, fallbacks });
}

/** Launcher files this call created or replaced, in publication order, plus the marker it rewrote. */
function launcherRemnants(launcher: BundledLauncherResult | undefined): string[] {
	if (!launcher || launcher.changed.length === 0) return [];
	const paths: Record<string, string> = { "gslite-dispatch.mjs": launcher.dispatcher, gslite: launcher.posixWrapper, "gslite.cmd": launcher.windowsWrapper };
	return [...launcher.changed.map((name) => paths[name]), launcher.marker];
}

/**
 * Install or upgrade GSLite in a bundled home. See the module documentation for
 * the order, failure guarantees, trust contract and limits.
 */
export async function runBundledInstall(input: BundledInstallInput): Promise<BundledInstallResult> {
	const deps = await checkRequest(input);
	const { home, channel } = input;

	let resolved: unknown;
	try {
		resolved = await deps.resolveTarget({ channel, fetch: input.fetch });
	} catch (error) {
		fail("resolve-failed", `the ${channel} target could not be resolved: ${message(error)}; nothing was installed or changed`, { cause: error });
	}
	const target = checkTarget(resolved, channel);
	const { spec, expectedVersion } = target;
	const platform = input.platform ?? process.platform;

	// Only after a valid release target is the home created (or accepted).
	const createdHome = (await ensureHome(home)).created;

	// The stable launcher is installed before any version pointer can switch.
	let launcher: BundledLauncherResult;
	try {
		launcher = await deps.installLauncher({ home });
	} catch (error) {
		const leftovers = Array.isArray((error as { leftovers?: unknown }).leftovers) ? [...(error as { leftovers: string[] }).leftovers] : [];
		const fresh = createdHome ? `; a fresh bundled home was created at ${home} and left empty (it was not removed, so nothing placed there could be deleted)` : "";
		fail("launcher-failed", `the GSLite launcher could not be installed: ${message(error)}; no version was staged, published or selected and the active version, if any, is unchanged${fresh}`, { leftovers, createdHome: createdHome ? home : undefined, cause: error });
	}

	// Then the whole candidate is prepared and verified in the adapter's isolated
	// stage and activated through the transaction, using the same frozen spec/pin.
	let entered = false;
	let transactionError: unknown;
	let committed: BundledTransactionResult | undefined;
	let stageFailure: unknown;
	let stageFailed = false;
	try {
		await deps.withStageOperations({
			spec,
			expectedVersion,
			npm: input.npm,
			runner: input.runner,
			scratchRoot: input.scratchRoot,
			env: input.env,
			timeouts: input.timeouts,
			kind: channel,
			...(target.channel === "main" ? { home, gentleAiCommit: target.gentleAiCommit, platform, runCommand: input.runCommand, log: input.log } : {}),
		}, async (operations) => {
			entered = true;
			try {
				committed = await deps.installVersion({ home, expectedVersion, operations, kind: channel, ...(target.channel === "main" ? { gsliteCommit: target.gsliteCommit, gentleAiCommit: target.gentleAiCommit, platform } : {}) });
			} catch (error) {
				transactionError = error;
				throw error;
			}
		});
	} catch (error) {
		stageFailed = true;
		stageFailure = error;
	}

	if (committed === undefined) {
		const cause = stageFailure ?? transactionError ?? new Error("the stage operations finished without activating the candidate");
		const configuration = !entered && stageFailure instanceof BundledAdapterError && ADAPTER_CONFIGURATION.has(stageFailure.code);
		if (configuration) {
			const remnants = launcherRemnants(launcher);
			const kept = remnants.length > 0 ? `; launcher files written before this failure are kept and dispatch only to the selected version (with none selected they refuse to start): ${remnants.join(", ")}` : "";
			const fresh = createdHome ? `; a fresh bundled home was created at ${home} and left (it was not removed, so nothing placed there could be deleted)` : "";
			fail("invalid-request", `GSLite ${expectedVersion} was not installed: ${message(cause)}${kept}${fresh}; the store and pointer were not touched`, { launcher, launcherRemnants: remnants, createdHome: createdHome ? home : undefined, cause });
		}
		const remnants = launcherRemnants(launcher);
		const leftovers = transactionError instanceof BundledTransactionError ? [...transactionError.leftovers] : [];
		const kept = remnants.length > 0
			? `; launcher files written before the failure are kept and dispatch only to the selected version (with none selected they refuse to start): ${remnants.join(", ")}`
			: "";
		const left = leftovers.length > 0 ? `; left for an operator, not selected: ${leftovers.join(", ")}` : "";
		const fresh = createdHome ? `; a fresh bundled home was created at ${home} and left (it was not removed, so nothing placed there could be deleted)` : "";
		fail("install-failed", `GSLite ${expectedVersion} was not installed and the previously selected version, if any, is unchanged: ${message(transactionError ?? cause)}${left}${kept}${fresh}`, {
			leftovers,
			launcher,
			launcherRemnants: remnants,
			createdHome: createdHome ? home : undefined,
			cause,
		});
	}

	// The pointer switched: from here on problems are reported, never thrown.
	const cleanupIssues = [...launcher.cleanupIssues, ...committed.cleanupIssues];
	if (stageFailed) cleanupIssues.push(`after GSLite ${committed.version} was activated: ${message(stageFailure)}`);
	return { target, launcher, version: committed, cleanupIssues, createdHome };
}
