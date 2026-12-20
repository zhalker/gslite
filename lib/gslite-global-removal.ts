import { lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import nodePath from "node:path";
import {
	GSLITE_PACKAGE_NAME, installOwner, pnpmHomeDir, writeFileAtomic,
	type GsliteInstallOwner, type UpgradeCommandOptions, type UpgradeRunCommand,
} from "./gslite-upgrade.ts";

/** Standalone primitives only: importing/probing never prompts, writes PATH or
 * removes anything. The caller must verify its owned launcher and interactive
 * consent before removal, and use removalTiming to defer pnpm until an owned run.
 * No backup/rollback of a partially removed global package is promised.
 */
export interface GlobalRemovalFs {
	realpath(path: string): string;
	lstat(path: string): { isDirectory(): boolean; isSymbolicLink(): boolean };
	readdir?(path: string): string[];
	readlink?(path: string): string;
}
const nativeFs: GlobalRemovalFs = { realpath: realpathSync.native, lstat: lstatSync, readdir: readdirSync, readlink: readlinkSync };

export interface GlobalRemovalOptions {
	platform: string;
	env: UpgradeCommandOptions["env"];
	homeDir: string;
	/** Caller-created private temporary directory, outside the project. */
	scratch: string;
	/** Must enforce timeoutMs and report termination with code:null or rejection.
	 * Never implement this through file associations. Windows uses shell:true
	 * solely for the npm/pnpm .cmd convention; executable/argv are fixed here. */
	runCommand: UpgradeRunCommand;
	fs?: GlobalRemovalFs;
}
export interface GlobalGsliteIdentity {
	owner: GsliteInstallOwner;
	/** Canonical real package root, not a shim or symlink spelling. */
	packageRoot: string;
}
export type GlobalGsliteLocation =
	| ({ status: "found" } & GlobalGsliteIdentity)
	| { status: "absent" }
	| { status: "unverified"; reason: string };

type Located = { location: GlobalGsliteLocation; entry?: string };
const PROBE_TIMEOUT_MS = 2 * 60_000;
const REMOVAL_TIMEOUT_MS = 20 * 60_000;
const owners = ["npm", "pnpm"] as const;
const pathFor = (platform: string) => platform === "win32" ? nodePath.win32 : nodePath.posix;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const missing = (error: unknown) => typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
function samePath(a: string, b: string, platform: string): boolean {
	const path = pathFor(platform);
	return platform === "win32" ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);
}
function managerOptions(options: GlobalRemovalOptions, timeoutMs: number): UpgradeCommandOptions {
	return { cwd: options.scratch, env: options.env, timeoutMs, shell: options.platform === "win32" };
}

/** pnpm 11 ownership proof, shared by discovery and the removal-time locate.
 * G must be a real global-version directory strictly inside real PNPM_HOME.
 * I must be a direct non-link child of G, or a hash link with exactly one hop
 * to such a child. E = I/node_modules/@zhalker/gslite must itself be a link
 * into I/node_modules/.pnpm. All directories from I to E's parent, its link
 * target and its real target must be non-links: containment alone is not proof.
 * Return canonical entries so aliases of one install do not create ambiguity;
 * distinct real installs remain distinct. Any malformed shape throws closed.
 */
function pnpm11OwnedEntries(options: GlobalRemovalOptions, root: string): Map<string, string> {
	const path = pathFor(options.platform), fs = options.fs ?? nativeFs;
	if (!fs.readdir || !fs.readlink) throw new Error("pnpm 11 global links cannot be inspected");
	const fail = (): never => { throw new Error("pnpm 11 global install does not satisfy the owned directory/link layout"); };
	const inside = (parent: string, child: string): boolean => {
		const relative = path.relative(parent, child);
		return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
	};
	const directory = (file: string): void => {
		const stat = fs.lstat(file);
		if (!stat.isDirectory() || stat.isSymbolicLink()) fail();
	};
	const home = fs.realpath(pnpmHomeDir(options.env, options.homeDir, options.platform));
	directory(home);
	directory(root);
	if (!inside(home, root)) fail();
	const entries = new Map<string, string>();
	for (const name of fs.readdir(root)) {
		if (name === "." || name === ".." || /[/\\\0]/.test(name)) fail();
		const isolated = path.join(root, name), stat = fs.lstat(isolated);
		if (!stat.isDirectory() && !stat.isSymbolicLink()) continue;
		let install = isolated;
		if (stat.isSymbolicLink()) {
			if (!/^[a-f0-9]{64}$/i.test(name)) fail();
			// readlink, not realpath alone: an alias -> alias -> dir chain
			// otherwise loses the forbidden intermediate hop.
			install = path.resolve(root, fs.readlink(isolated));
			if (!samePath(path.dirname(install), root, options.platform)) fail();
			directory(install);
		}
		const realInstall = fs.realpath(isolated);
		if (!samePath(install, realInstall, options.platform) || !samePath(path.dirname(realInstall), root, options.platform)) fail();
		directory(realInstall);
		const entry = path.join(realInstall, "node_modules", ...GSLITE_PACKAGE_NAME.split("/"));
		let entryStat: ReturnType<GlobalRemovalFs["lstat"]>;
		try { entryStat = fs.lstat(entry); } catch (error) {
			if (missing(error)) continue;
			throw error;
		}
		if (!entryStat.isSymbolicLink()) fail();
		const store = path.join(realInstall, "node_modules", ".pnpm");
		const target = path.resolve(path.dirname(entry), fs.readlink(entry));
		const packageRoot = fs.realpath(entry);
		if (!inside(store, target) || !inside(store, packageRoot)) fail();
		const realDirectoriesTo = (end: string): void => {
			if (!inside(realInstall, end)) fail();
			let current = realInstall;
			for (const part of path.relative(realInstall, end).split(path.sep)) {
				current = path.join(current, part);
				directory(current);
			}
		};
		realDirectoriesTo(path.dirname(entry));
		realDirectoriesTo(target);
		realDirectoriesTo(packageRoot);
		if (!samePath(target, packageRoot, options.platform)) fail();
		entries.set(entry, packageRoot);
	}
	return entries;
}

async function locate(options: GlobalRemovalOptions): Promise<Located> {
	const path = pathFor(options.platform), fs = options.fs ?? nativeFs;
	const unverified = (reason: string): Located => ({ location: { status: "unverified", reason } });
	if (!path.isAbsolute(options.scratch)) return unverified("global owner probes require an absolute private scratch directory");
	try {
		// A failed manager supplies no candidate, but cannot prove absence.
		// The other manager may still supply a uniquely verified installation.
		const probes = await Promise.all(owners.map(async owner => {
			try {
				const result = await options.runCommand(owner, ["root", "-g"], managerOptions(options, PROBE_TIMEOUT_MS));
				if (result.code !== 0) throw new Error(`${result.code === null ? "terminated" : `exit ${result.code}`}: ${result.stderr.trim() || result.stdout.trim() || "no output"}`);
				const root = result.stdout.trim();
				if (!root || /[\r\n\0]/.test(root) || !path.isAbsolute(root)) throw new Error("expected one absolute global root");
				return { owner, root };
			} catch (error) {
				return { owner, error: `${owner} root -g could not be verified: ${message(error)}` };
			}
		}));
		const failures = probes.flatMap(probe => "error" in probe ? [probe.error!] : []);
		if (failures.length === probes.length) return unverified(failures.join("; "));
		const candidates: { owner: GsliteInstallOwner; entry: string; packageRoot: string; root: string }[] = [];
		let npmRoot: string | undefined;
		for (const probe of probes) {
			if (!("root" in probe) || !probe.root) continue;
			let root: string;
			try { root = fs.realpath(probe.root); } catch (error) {
				if (missing(error)) continue;
				throw error;
			}
			if (probe.owner === "npm") npmRoot = root;
			const entries = new Set([path.join(root, ...GSLITE_PACKAGE_NAME.split("/"))]);
			// Windows paths are case-insensitive: GLOBAL\V11 is the same directory and
			// must not skip the pnpm 11 ownership proof.
			const named = (value: string, name: string) => options.platform === "win32" ? value.toLowerCase() === name : value === name;
			const pnpm11 = probe.owner === "pnpm" && [probe.root, root].some(value => named(path.basename(value), "v11") && named(path.basename(path.dirname(value)), "global"));
			const ownedEntries = pnpm11 ? pnpm11OwnedEntries(options, root) : undefined;
			for (const entry of ownedEntries?.keys() ?? []) entries.add(entry);
			for (const entry of entries) {
				let stat: ReturnType<GlobalRemovalFs["lstat"]>;
				try { stat = fs.lstat(entry); } catch (error) {
					if (missing(error)) continue;
					throw error;
				}
				const packageRoot = fs.realpath(entry); // Broken links fail closed.
				if (!fs.lstat(packageRoot).isDirectory()) return unverified(`${probe.owner} global package is not a directory`);
				if (ownedEntries) {
					const ownedRoot = ownedEntries.get(entry);
					if (!ownedRoot || !samePath(ownedRoot, packageRoot, options.platform)) return unverified("pnpm 11 global entry is not in a verified isolated install");
				} else if (probe.owner === "pnpm") {
					// PNPM_HOME also contains unrelated checkouts and other global
					// installs. A linked entry must resolve into THIS install's store,
					// not a sibling hash/version (nor an externally linked .pnpm).
					const store = path.join(path.dirname(path.dirname(entry)), ".pnpm");
					const relative = path.relative(store, packageRoot);
					const inStore = relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
					const direct = !stat.isSymbolicLink() && stat.isDirectory() && samePath(packageRoot, entry, options.platform);
					if (!direct && !inStore) return unverified("pnpm global @zhalker/gslite resolves outside this global install's virtual store");
				}
				candidates.push({ owner: probe.owner, root, entry, packageRoot });
			}
		}
		if (candidates.length === 0) {
			return failures.length ? unverified(failures.join("; ")) : { location: { status: "absent" } };
		}
		if (candidates.length !== 1) return unverified("both npm and pnpm claim a global @zhalker/gslite");
		const candidate = candidates[0];
		let pnpmHome: string | undefined;
		try { pnpmHome = fs.realpath(pnpmHomeDir(options.env, options.homeDir, options.platform)); } catch (error) {
			if (!missing(error)) throw error;
		}
		const base = { platform: options.platform, homeDir: options.homeDir, packageRoot: candidate.packageRoot, env: { ...options.env, PNPM_HOME: pnpmHome } };
		// Ask the existing owner logic for each proof independently: npm takes
		// precedence there, but overlapping proofs are ambiguous for removal.
		const pnpmProof = pnpmHome ? installOwner(base) : undefined;
		const npmProof = npmRoot ? installOwner({ ...base, npmGlobalRoot: npmRoot }) === "npm" : false;
		if (npmProof && pnpmProof === "pnpm") return unverified("both npm and pnpm ownership proofs match @zhalker/gslite");
		const owner = installOwner({ ...base, npmGlobalRoot: npmRoot });
		if (owner !== candidate.owner || (owner === "pnpm" && !pnpmHome) || (owner === "npm" && !samePath(candidate.packageRoot, candidate.entry, options.platform))) {
			return unverified(`${candidate.owner} global @zhalker/gslite is linked or its install owner does not match`);
		}
		return { location: { status: "found", owner, packageRoot: candidate.packageRoot }, entry: candidate.entry };
	} catch (error) {
		return unverified(`could not verify global @zhalker/gslite: ${message(error)}`);
	}
}

/** Bundled-side discovery; no running bootstrap package root is needed. */
export async function locateGlobalGslite(options: GlobalRemovalOptions): Promise<GlobalGsliteLocation> {
	return (await locate(options)).location;
}

/** Bootstrap-side proof: its real root must equal the uniquely located global. */
export async function ownerOfPackageRoot(options: GlobalRemovalOptions & { packageRoot: string }): Promise<GlobalGsliteLocation> {
	const location = await locateGlobalGslite(options);
	if (location.status === "unverified") return location;
	try {
		const real = (options.fs ?? nativeFs).realpath(options.packageRoot);
		if (location.status === "found" && samePath(location.packageRoot, real, options.platform)) return location;
		return { status: "unverified", reason: "running package root is not the verified global @zhalker/gslite" };
	} catch (error) {
		return { status: "unverified", reason: `could not resolve running package root: ${message(error)}` };
	}
}

export function globalRemovalCommand(owner: GsliteInstallOwner): { command: string; args: string[]; display: string } {
	// Never interpolate persisted/untrusted owner text into an executable.
	if (owner !== "npm" && owner !== "pnpm") throw new Error("unknown global package manager");
	const args = [owner === "pnpm" ? "remove" : "uninstall", "-g", GSLITE_PACKAGE_NAME];
	return { command: owner, args, display: [owner, ...args].join(" ") };
}
export function globalRemovalQuestion(owner: GsliteInstallOwner): string {
	return `Remove the old global @zhalker/gslite with ${owner} (${globalRemovalCommand(owner).display})? [y/N]`;
}
export function globalRemovalFailureMessage(owner: GsliteInstallOwner): string {
	return `could not remove the global @zhalker/gslite with ${owner}; it may be partially removed. The bundled GSLite launcher stays installed. Remove it manually with: ${globalRemovalCommand(owner).display}`;
}
export function parseYesNo(answer: string | undefined): boolean {
	return /^(y|yes)$/i.test(answer?.trim() ?? "");
}
/** pnpm must never remove its own still-running global shim (including .cmd). */
export function removalTiming(owner: GsliteInstallOwner): "now" | "next-owned-run" {
	return owner === "pnpm" ? "next-owned-run" : "now";
}

export type GlobalRemovalResult =
	| { status: "removed" }
	| { status: "refused"; reason: string }
	| { status: "failed"; command: string; detail: string };
/** Explicit destructive boundary. Caller supplies prior consent/launcher proof.
 * Re-probes immediately; does not trust a saved pendingRemoval as owner proof.
 * Package-manager invocation cannot eliminate an external concurrent OS race.
 */
export async function removeGlobalGslite(options: GlobalRemovalOptions & { expected: GlobalGsliteIdentity }): Promise<GlobalRemovalResult> {
	const { location, entry } = await locate(options);
	if (location.status !== "found") return { status: "refused", reason: location.status === "unverified" ? location.reason : "global @zhalker/gslite is no longer present" };
	if (location.owner !== options.expected.owner || !pathFor(options.platform).isAbsolute(options.expected.packageRoot) || !samePath(location.packageRoot, options.expected.packageRoot, options.platform)) {
		return { status: "refused", reason: "global @zhalker/gslite owner or real package root changed; nothing was removed" };
	}
	const command = globalRemovalCommand(location.owner);
	const failed = (detail: string): GlobalRemovalResult => ({ status: "failed", command: command.display, detail: `${globalRemovalFailureMessage(location.owner)}\n${detail}` });
	try {
		const result = await options.runCommand(command.command, command.args, managerOptions(options, REMOVAL_TIMEOUT_MS));
		if (result.code !== 0) return failed(`${result.code === null ? "terminated" : `exit ${result.code}`}: ${result.stderr.trim() || result.stdout.trim() || "no output"}`);
		try { (options.fs ?? nativeFs).lstat(entry!); } catch (error) {
			if (missing(error)) return { status: "removed" };
			throw error;
		}
		return failed("global @zhalker/gslite entry is still present after the manager reported success");
	} catch (error) {
		return failed(message(error));
	}
}

export const MIGRATION_SCHEMA = "gslite.migration/v1";
export interface MigrationState {
	removalDeclined?: true;
	pendingRemoval?: GlobalGsliteIdentity;
}
export interface MigrationStateFs {
	readFile(path: string): string;
	/** Atomic temp-file + rename, private permissions; never an in-place write. */
	writeFileAtomic(path: string, text: string): void;
}
const stateFs: MigrationStateFs = { readFile: path => readFileSync(path, "utf8"), writeFileAtomic };
/** home is the user home, NOT the GSLite state directory. */
export function migrationStatePath(home: string): string {
	return nodePath.join(home, "gslite", "migration.json");
}
function parseState(value: unknown): MigrationState | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return;
	const record = value as Record<string, unknown>;
	if (record.schema !== MIGRATION_SCHEMA || Object.keys(record).some(key => !["schema", "removalDeclined", "pendingRemoval"].includes(key))) return;
	if ("removalDeclined" in record && record.removalDeclined !== true) return;
	if ("pendingRemoval" in record) {
		const pending = record.pendingRemoval;
		if (record.removalDeclined || typeof pending !== "object" || pending === null || Array.isArray(pending)) return;
		const identity = pending as Record<string, unknown>;
		if (Object.keys(identity).sort().join(",") !== "owner,packageRoot" || (identity.owner !== "npm" && identity.owner !== "pnpm") || typeof identity.packageRoot !== "string" || identity.packageRoot.includes("\0") || !(nodePath.posix.isAbsolute(identity.packageRoot) || nodePath.win32.isAbsolute(identity.packageRoot))) return;
		return { pendingRemoval: { owner: identity.owner, packageRoot: identity.packageRoot } };
	}
	return record.removalDeclined ? { removalDeclined: true } : {};
}
export type MigrationStateRead = { status: "found"; state: MigrationState; reason?: never } | { status: "absent"; reason?: string };
/** Malformed/unreadable state is absent data with a diagnostic for the caller
 * to report; neither it nor a missing file can throw into session startup. */
export function readMigrationState(home: string, fs: MigrationStateFs = stateFs): MigrationStateRead {
	const file = migrationStatePath(home);
	try {
		const state = parseState(JSON.parse(fs.readFile(file)));
		if (!state) return { status: "absent", reason: `${file}: invalid migration state; ignored` };
		return { status: "found", state };
	} catch (error) {
		return missing(error) ? { status: "absent" } : { status: "absent", reason: `${file}: ${message(error)}; ignored` };
	}
}
/** Write {} to clear a decline/pending entry. Reuses upgrade's atomic writer. */
export function writeMigrationState(home: string, state: MigrationState, fs: MigrationStateFs = stateFs): { status: "written" } | { status: "failed"; reason: string } {
	try {
		const value = { schema: MIGRATION_SCHEMA, ...state };
		if (!parseState(value)) return { status: "failed", reason: "invalid migration state" };
		fs.writeFileAtomic(migrationStatePath(home), `${JSON.stringify(value)}\n`);
		return { status: "written" };
	} catch (error) {
		return { status: "failed", reason: message(error) };
	}
}
