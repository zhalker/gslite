import path from "node:path";
import { globalRemovalCommand, globalRemovalFailureMessage, globalRemovalGroupQuestion, globalRemovalQuestion, parseYesNo, PNPM_NO_REMOVAL_COMMAND, removalTiming } from "./gslite-global-removal.ts";
import { PATH_ENTRY_MANUAL_MESSAGE } from "./gslite-path-entry.ts";
import type * as removal from "./gslite-global-removal.ts";
import type * as pathEntry from "./gslite-path-entry.ts";

export interface MigrationFlowDeps extends removal.GlobalRemovalOptions {
	packageRoot: string;
	/** GSLite state root (<GSLITE_HOME>): migration state and the PATH receipt live here, never in homeDir. */
	stateHome: string;
	stdinIsTTY: boolean;
	stderrIsTTY: boolean;
	stderr: { write(text: string): unknown };
	prompt(question: string): Promise<string | undefined>;
	planPathEntry: typeof pathEntry.planPathEntry;
	applyPathEntry: typeof pathEntry.applyPathEntry;
	predictShadow: typeof pathEntry.predictShadow;
	/** Fresh, trusted Windows machine PATH; never infer it from process PATH. */
	machinePath?: string;
	readMachinePath?(): Promise<string>;
	ownerOfPackageRoot: typeof removal.ownerOfPackageRoot;
	locateGlobalGslite: typeof removal.locateGlobalGslite;
	removeGlobalGslite: typeof removal.removeGlobalGslite;
	readMigrationState: typeof removal.readMigrationState;
	writeMigrationState: typeof removal.writeMigrationState;
}
export interface MigrationFlowInput {
	kind: "bundled-install" | "first-run" | "owned-run";
	argv: readonly string[];
	binDir: string;
	ownedLauncher?: boolean;
	verifyLauncher(): Promise<unknown>;
}
/** A located global identity plus its verified pnpm 11 group binding, when one exists. */
type RemovalIdentity = removal.GlobalGsliteIdentity & { group?: removal.GlobalGsliteGroup };
// Legacy marker is always scrubbed, never accepted as evidence.
export const OWNED_LAUNCHER_ENV = "GSLITE_OWNED_LAUNCHER";
export const OWNED_LAUNCHER_ARG = "--gslite-owned-launcher-v1";
export const OWNED_LAUNCHER_SYMBOL = "gslite.owned-launcher/v1";

/** The dispatcher consumes the first-argument wrapper sentinel, then its trusted
 * Node --eval prelude supplies a process-local symbol to the selected entry.
 * Nothing is inherited by children, even when the selected version is old.
 * This is prompt provenance, not authentication against same-user code. */
export function consumeOwnedLauncherEvidence(context: object, home: string): boolean {
	const key = Symbol.for(OWNED_LAUNCHER_SYMBOL);
	const evidence: unknown = Reflect.get(context, key);
	Reflect.deleteProperty(context, key);
	return evidence === home;
}

export function migrationIsInteractive(argv: readonly string[], deps: Pick<MigrationFlowDeps, "stdinIsTTY" | "stderrIsTTY" | "env">): boolean {
	if (!deps.stdinIsTTY || !deps.stderrIsTTY || Object.keys(deps.env).some(key => key.toUpperCase() === "CI" && deps.env[key] !== undefined)) return false;
	// Conservative: even a print-like argument in a message cannot cause a prompt.
	return !argv.some((arg, index) => arg === "-p" || arg === "--print" || arg.startsWith("--print=")
		|| /^--mode=(rpc|json)$/.test(arg) || (arg === "--mode" && ["rpc", "json"].includes(argv[index + 1] ?? "")));
}

function manualPath(plan: pathEntry.PathEntryPlan, input: MigrationFlowInput, deps: MigrationFlowDeps): string {
	if (plan.kind === "manual" && !plan.line) return plan.reason;
	if (plan.kind === "profile" || plan.kind === "manual") {
		return PATH_ENTRY_MANUAL_MESSAGE.replace("<file>", plan.path ?? "your user PATH configuration").replace("<line>", plan.line);
	}
	if (deps.platform === "win32") {
		const bin = input.binDir.replaceAll("'", "''");
		return `Add the owned launcher to your user PATH, then open a new terminal (PowerShell): [Environment]::SetEnvironmentVariable('Path', '${bin};' + [Environment]::GetEnvironmentVariable('Path', 'User'), 'User')`;
	}
	const bin = input.binDir.replace(/[\\"$`]/g, "\\$&");
	return `Add the owned launcher to your PATH, then open a new terminal: export PATH="${bin}:$PATH"`;
}

function binOnPath(input: MigrationFlowInput, deps: MigrationFlowDeps): boolean {
	const windows = deps.platform === "win32";
	const key = windows ? Object.keys(deps.env).find(key => key.toLowerCase() === "path") : "PATH";
	const normalize = (entry: string) => windows ? path.win32.normalize(entry).replace(/\\+$/, "").toLowerCase() : entry;
	return (key ? deps.env[key] ?? "" : "").split(windows ? ";" : ":").some(entry => normalize(entry) === normalize(input.binDir));
}

/** A refused pnpm removal never suggests `pnpm remove -g`: pnpm 11 removes the
 * whole install group, and a refusal (whatever its reason text) means the group
 * was not proven to contain only @zhalker/gslite right before the runner. */
export const PNPM_REMOVAL_REFUSED_MESSAGE = `The old global @zhalker/gslite was not removed; the bundled launcher stays installed. ${PNPM_NO_REMOVAL_COMMAND}`;
/** A failed manager run or an unexpected exception after consent leaves the
 * group membership unknown (and the global possibly partial), so pnpm gets no
 * removal command either: this is globalRemovalFailureMessage("pnpm"). */
export const PNPM_REMOVAL_EXCEPTION_MESSAGE = globalRemovalFailureMessage("pnpm");

/** Same path identity as gslite-global-removal's samePath (resolved; case-insensitive only on win32). */
function samePath(a: string, b: string, platform: string): boolean {
	const flavor = platform === "win32" ? path.win32 : path.posix;
	return platform === "win32" ? flavor.resolve(a).toLowerCase() === flavor.resolve(b).toLowerCase() : flavor.resolve(a) === flavor.resolve(b);
}

/** The installer/verifier and all OS boundaries are injected. No import-time work.
 * false is a migration failure, not a session failure: first-run callers still
 * hand off; explicit bundled-install reports exit 1. applyPathEntry owns receipt
 * rollback; a failed removal must KEEP the bundled launcher and its PATH entry. */
export async function runMigrationFlow(input: MigrationFlowInput, deps: MigrationFlowDeps): Promise<boolean> {
	const say = (text: string) => { for (const line of text.split("\n")) deps.stderr.write(`gslite: ${line}\n`); };
	const manualRemoval = (identity: removal.GlobalGsliteIdentity & { group?: removal.GlobalGsliteGroup }) => {
		if (identity.owner === "pnpm" && identity.group && identity.group.otherMembers.length > 0) {
			say(PNPM_NO_REMOVAL_COMMAND);
			return;
		}
		say(`Remove the old global @zhalker/gslite manually with: ${globalRemovalCommand(identity.owner).display}`);
	};
	const save = (state: removal.MigrationState): boolean => {
		const result = deps.writeMigrationState(deps.stateHome, state);
		if (result.status === "failed") { say(`could not save migration state: ${result.reason}`); return false; }
		return true;
	};
	let removalOwner: removal.GlobalGsliteIdentity["owner"] | undefined;
	const askRemoval = async (identity: RemovalIdentity): Promise<boolean> => {
		const shared = identity.owner === "pnpm" && identity.group !== undefined && identity.group.otherMembers.length > 0;
		const question = shared ? globalRemovalGroupQuestion(identity.owner, identity.group!.otherMembers) : globalRemovalQuestion(identity.owner);
		if (!parseYesNo(await deps.prompt(question))) return save({ removalDeclined: true });
		// The primitive re-verifies ownership and group membership immediately before its destructive call.
		removalOwner = identity.owner;
		const result = await deps.removeGlobalGslite({ ...deps, expected: identity });
		if (result.status === "removed") {
			say(`Removed the old global @zhalker/gslite with ${identity.owner}; the bundled launcher stays installed`);
			return save({});
		}
		if (result.status === "failed") {
			const failure = globalRemovalFailureMessage(identity.owner);
			say(failure);
			if (result.detail !== failure) say(result.detail.startsWith(failure + "\n") ? result.detail.slice(failure.length + 1) : result.detail);
		} else {
			say(result.reason);
			if (identity.owner === "pnpm") say(PNPM_REMOVAL_REFUSED_MESSAGE);
			else manualRemoval(identity);
		}
		return false;
	};
	const interactive = migrationIsInteractive(input.argv, deps);
	try {
		if (input.kind === "owned-run") {
			if (!interactive || !input.ownedLauncher) return true;
			const stored = deps.readMigrationState(deps.stateHome);
			if (stored.reason) say(stored.reason);
			const pending = stored.status === "found" && !stored.state.removalDeclined ? stored.state.pendingRemoval : undefined;
			if (pending?.owner !== "pnpm") return true;
			await input.verifyLauncher();
			const found = await deps.locateGlobalGslite(deps);
			if (found.status !== "found" || found.owner !== "pnpm" || !samePath(found.packageRoot, pending.packageRoot, deps.platform)) return true;
			return await askRemoval({ owner: found.owner, packageRoot: found.packageRoot, group: found.group });
		}
		await input.verifyLauncher();
		const pathInput = { platform: deps.platform, env: deps.env, homeDir: deps.homeDir, binDir: input.binDir };
		const plan = deps.planPathEntry(pathInput);
		if (!interactive) {
			say(manualPath(plan, input, deps));
			const owner = await deps.ownerOfPackageRoot({ ...deps, packageRoot: deps.packageRoot });
			if (owner.status === "found") manualRemoval(owner);
			return true;
		}
		say("Complete the migration to the verified bundled GSLite launcher");
		let pathReady = binOnPath(input, deps);
		let pathApplied = false;
		if (plan.kind === "manual") say(manualPath(plan, input, deps));
		else if (plan.kind === "registry" || plan.kind === "profile") {
			const target = plan.kind === "registry" ? `HKCU\\${plan.key}\\${plan.name}` : plan.path;
			if (parseYesNo(await deps.prompt(`Add ${input.binDir} to your PATH (${target})? [y/N]`))) {
				const result = deps.applyPathEntry(plan, { home: deps.stateHome });
				if (result.status !== "unchanged") say(result.message);
				pathReady = result.status !== "manual";
				pathApplied = pathReady;
			} else say(manualPath(plan, input, deps));
		}
		try {
			const effectivePlan: pathEntry.PathEntryPlan = pathApplied ? plan : { kind: "none", reason: "path-not-modified" };
			const machinePath = effectivePlan.kind === "registry" && deps.readMachinePath ? await deps.readMachinePath() : deps.machinePath;
			const shadow = deps.predictShadow({ ...pathInput, plan: effectivePlan, machinePath });
			if (shadow) say(`warning: ${shadow} may shadow the owned gslite launcher on PATH`);
		} catch (error) { say(`warning: could not predict PATH shadowing: ${error instanceof Error ? error.message : String(error)}`); }
		let owner = await deps.ownerOfPackageRoot({ ...deps, packageRoot: deps.packageRoot });
		// An explicit re-run from the positively identified owned wrapper is the
		// next owned run too. Its package root is bundled, not the old global.
		if (owner.status !== "found" && input.kind === "bundled-install" && input.ownedLauncher) {
			owner = await deps.locateGlobalGslite(deps);
			if (owner.status === "found" && owner.owner === "pnpm") return await askRemoval({ owner: owner.owner, packageRoot: owner.packageRoot, group: owner.group });
		}
		if (owner.status !== "found") return true;
		const identity: RemovalIdentity = { owner: owner.owner, packageRoot: owner.packageRoot, group: owner.group };
		if (input.kind !== "bundled-install") {
			const stored = deps.readMigrationState(deps.stateHome);
			if (stored.reason) say(stored.reason);
			if (stored.status === "found" && stored.state.removalDeclined) return true;
		}
		if (removalTiming(owner.owner) === "now") return await askRemoval(identity);
		if (!pathReady) { manualRemoval(identity); return true; }
		if (!save({ pendingRemoval: { owner: identity.owner, packageRoot: identity.packageRoot } })) return false;
		say("Global pnpm removal will be offered on the next interactive run from the owned launcher in a new terminal");
		return true;
	} catch (error) {
		if (removalOwner) {
			say(globalRemovalFailureMessage(removalOwner));
			say(error instanceof Error ? error.message : String(error));
		} else say(`Migration was not completed: ${error instanceof Error ? error.message : String(error)}; the bundled launcher stays installed. The old global installation was not removed`);
		return false;
	}
}
