import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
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
	/** Reads a regular file of at most maxBytes as strict UTF-8 without
	 * following a link at the final path component; throws otherwise. */
	readFileNoFollow?(path: string, maxBytes: number): string;
	/** Device + inode/file-index identity of the path itself, without following
	 * a link at the final component; throws when it cannot be verified. */
	identity?(path: string): string;
}
/** The final component is lstat'ed, opened with O_NOFOLLOW where the platform
 * has it (not Windows), and the open handle must be the same regular file
 * (device + inode/file index) as before and after the open, so a link or a file
 * swapped in at that path is refused. Parent directories are verified by the
 * caller, but a same-user concurrent swap of a parent directory between that
 * check and this open cannot be excluded by these filesystem primitives. */
function readFileNoFollow(file: string, maxBytes: number): string {
	const identity = (stat: { dev: bigint; ino: bigint }) => `${stat.dev}:${stat.ino}`;
	const before = lstatSync(file, { bigint: true });
	if (before.isSymbolicLink() || !before.isFile()) throw new Error("is not a regular file");
	if (before.ino === 0n) throw new Error("file identity cannot be verified");
	if (before.size > BigInt(maxBytes)) throw new Error(`is larger than ${maxBytes} bytes`);
	const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	try {
		const opened = fstatSync(fd, { bigint: true });
		if (!opened.isFile() || identity(opened) !== identity(before)) throw new Error("changed while it was opened");
		const buffer = Buffer.alloc(maxBytes + 1);
		let length = 0;
		for (let read = -1; read !== 0 && length < buffer.length; length += read) read = readSync(fd, buffer, length, buffer.length - length, null);
		if (length > maxBytes) throw new Error(`is larger than ${maxBytes} bytes`);
		const after = lstatSync(file, { bigint: true });
		if (after.isSymbolicLink() || !after.isFile() || identity(after) !== identity(before)) throw new Error("changed while it was read");
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, length));
	} finally {
		closeSync(fd);
	}
}
function identity(file: string): string {
	const stat = lstatSync(file, { bigint: true });
	if (stat.ino === 0n) throw new Error(`${file} identity cannot be verified`);
	return `${stat.dev}:${stat.ino}`;
}
const nativeFs: GlobalRemovalFs = { realpath: realpathSync.native, lstat: lstatSync, readdir: readdirSync, readlink: readlinkSync, readFileNoFollow, identity };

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
/** Verified pnpm 11 install-group binding: the exact group directory (by device +
 * inode/file-index identity) and its complete, name-validated member list that
 * removal consent covers. Present for every pnpm 11 group (a sole-member group
 * carries an empty otherMembers list); npm and pre-v11 flat pnpm have none. */
export interface GlobalGsliteGroup {
	/** Canonical real install group directory, not a shim or symlink spelling. */
	group: string;
	/** Device + inode/file-index identity of the group directory at verification. */
	identity: string;
	/** Every other direct dependency (excluding @zhalker/gslite), sorted. */
	otherMembers: string[];
}
export type GlobalGsliteLocation =
	| ({ status: "found" } & GlobalGsliteIdentity & { group?: GlobalGsliteGroup })
	| { status: "absent" }
	| { status: "unverified"; reason: string };

type Pnpm11Proof = { root: string; probeRoot: string; group: string; identity: string; otherMembers: string[] };
type Located = { location: GlobalGsliteLocation; entry?: string; pnpm11?: Pnpm11Proof };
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
/** Both lists are already sorted at verification, so order is significant. */
function sameMembers(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && left.every((name, index) => name === right[index]);
}
function managerOptions(options: GlobalRemovalOptions, timeoutMs: number): UpgradeCommandOptions {
	return { cwd: options.scratch, env: options.env, timeoutMs, shell: options.platform === "win32" };
}

const GROUP_MANIFEST_MAX_BYTES = 64 * 1024;
const OTHER_DEPENDENCY_FIELDS = ["devDependencies", "optionalDependencies", "peerDependencies", "bundleDependencies", "bundledDependencies"];
/** JSON.parse keeps the last duplicate key; pnpm's own reader may not agree, so
 * any duplicate key (after unescaping) makes the manifest ambiguous. Input is
 * already valid JSON, so strings and structure can be scanned directly. */
function hasDuplicateKeys(text: string): boolean {
	const stack: (Set<string> | undefined)[] = [];
	let expectKey = false;
	for (let index = 0; index < text.length; index++) {
		const char = text[index];
		if (char === '"') {
			let end = index + 1;
			while (text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
			const keys = stack[stack.length - 1];
			if (keys && expectKey) {
				const key = JSON.parse(text.slice(index, end + 1)) as string;
				if (keys.has(key)) return true;
				keys.add(key);
			}
			expectKey = false;
			index = end;
		} else if (char === "{") { stack.push(new Set()); expectKey = true; }
		else if (char === "[") { stack.push(undefined); expectKey = false; }
		else if (char === "}" || char === "]") { stack.pop(); expectKey = false; }
		else if (char === ",") expectKey = stack[stack.length - 1] !== undefined;
	}
	return false;
}
const plainObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
/** npm package names are untrusted manifest input and are only ever displayed
 * after this check: no C0 controls or DEL, a well-formed lowercase `name` or
 * `@scope/name`, no empty or `.`/`_`-leading segments. */
const PACKAGE_PART = /^[a-z0-9][a-z0-9._-]*$/;
function isSafePackageName(name: string): boolean {
	if (name === "" || name.length > 214 || /[\u0000-\u001f\u007f]/.test(name)) return false;
	if (name.startsWith("@")) {
		const slash = name.indexOf("/");
		return slash > 1 && slash < name.length - 1 && PACKAGE_PART.test(name.slice(1, slash)) && PACKAGE_PART.test(name.slice(slash + 1));
	}
	return !name.includes("/") && PACKAGE_PART.test(name);
}
/** Direct entries pnpm itself writes in an install group: the root project files
 * and node_modules metadata. `.pnpm` (virtual store) and `.bin` (shims of the
 * group's direct dependencies) are pnpm-owned internals. Anything else, at any
 * spelling, is unexpected and refuses the whole group. */
const GROUP_ROOT_FILES = new Set(["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]);
const GROUP_MODULES_FILES = /^(?:\.modules\.yaml|\.pnpm-workspace-state(?:-v\d+)?\.json)$/;
/** pnpm removes the whole group directory, so the manifest alone cannot prove
 * that nothing else is lost: list the group root, its node_modules and every
 * declared scope, and accept only the declared direct members plus pnpm-owned
 * metadata. The member entries must be links (pnpm's own layout), never user
 * directories or files; an undeclared entry is refused. */
function assertOwnedGroupContents(options: GlobalRemovalOptions, install: string, members: ReadonlySet<string>): void {
	const path = pathFor(options.platform), fs = options.fs ?? nativeFs;
	const scopes = new Set<string>();
	for (const member of members) {
		const slash = member.indexOf("/");
		if (member.startsWith("@") && slash > 1 && slash < member.length - 1) scopes.add(member.slice(0, slash));
	}
	const unexpected = (file: string): never => {
		throw new Error(`pnpm 11 global install group ${install} contains unexpected ${path.relative(install, file)} (only the declared direct dependencies and pnpm-owned metadata are allowed); pnpm remove -g removes the whole group directory, so it is not removed automatically`);
	};
	if (!fs.readdir) throw new Error(`pnpm 11 global install group ${install} cannot be listed; it is not removed automatically`);
	const kind = (file: string) => { const stat = fs.lstat(file); return stat.isSymbolicLink() ? "link" : stat.isDirectory() ? "directory" : "file"; };
	const each = (directory: string, allowed: (name: string, type: string) => boolean) => {
		for (const name of fs.readdir!(directory)) {
			const file = path.join(directory, name);
			if (/[/\\\0]/.test(name) || !allowed(name, kind(file))) unexpected(file);
		}
	};
	each(install, (name, type) => name === "node_modules" ? type === "directory" : GROUP_ROOT_FILES.has(name) && type === "file");
	const modules = path.join(install, "node_modules");
	each(modules, (name, type) => {
		if (name === ".pnpm" || name === ".bin") return type === "directory";
		if (GROUP_MODULES_FILES.test(name)) return type === "file";
		if (name.startsWith("@")) return scopes.has(name) && type === "directory";
		return members.has(name) && type === "link";
	});
	for (const name of fs.readdir!(modules)) {
		if (!name.startsWith("@") || !scopes.has(name)) continue;
		const scopeDir = path.join(modules, name);
		each(scopeDir, (child, type) => members.has(`${name}/${child}`) && type === "link");
	}
}
/** Read the pnpm 11 install group's root manifest as a safely-read plain JSON
 * object. Shared by the full membership proof and the "missing entry" check:
 * pnpm 11 remove -g selects groups by the group root package.json dependencies,
 * not by the presence of its node_modules link, so a group whose link is absent
 * must still be proven (from its manifest) not to declare @zhalker/gslite, or
 * pnpm could remove it without consent. Throws (fails closed) on a missing,
 * unreadable, malformed, symlinked or ambiguous manifest, because absence of
 * the declaration cannot then be proven. */
function readGroupManifest(options: GlobalRemovalOptions, install: string): Record<string, unknown> {
	const path = pathFor(options.platform), fs = options.fs ?? nativeFs;
	const manifest = path.join(install, "package.json");
	const refuse = (detail: string): never => {
		throw new Error(`pnpm 11 global install group manifest ${manifest} ${detail}; pnpm remove -g removes the whole group, so it is not removed automatically`);
	};
	if (!fs.readFileNoFollow) refuse("cannot be read safely");
	let text: string;
	try { text = fs.readFileNoFollow!(manifest, GROUP_MANIFEST_MAX_BYTES); } catch (error) {
		return refuse(missing(error) ? "is missing" : `cannot be read safely: ${message(error)}`);
	}
	let value: unknown;
	try { value = JSON.parse(text); } catch { return refuse("is not valid JSON"); }
	if (hasDuplicateKeys(text)) refuse("has duplicate keys");
	if (!plainObject(value)) return refuse("is not a JSON object");
	for (const field of OTHER_DEPENDENCY_FIELDS) if (Object.hasOwn(value, field)) refuse(`declares ${field}`);
	return value;
}
/** pnpm 11 `remove -g @zhalker/gslite` selects install groups by the group root
 * package.json `dependencies` naming @zhalker/gslite. Returns true when the
 * safely-read manifest declares it and false when it provably does not; a
 * present-but-malformed dependencies value (not a plain object) fails closed
 * because absence cannot be proven. */
function groupDeclaresGslite(options: GlobalRemovalOptions, install: string): boolean {
	const value = readGroupManifest(options, install);
	const dependencies = Object.getOwnPropertyDescriptor(value, "dependencies")?.value;
	if (dependencies === undefined) return false;
	if (!plainObject(dependencies)) {
		const manifest = pathFor(options.platform).join(install, "package.json");
		throw new Error(`pnpm 11 global install group manifest ${manifest} has a malformed dependencies value; pnpm remove -g removes the whole group, so it is not removed automatically`);
	}
	return Object.keys(dependencies).includes(GSLITE_PACKAGE_NAME);
}
/** pnpm 11 `remove -g` removes a whole install group, and pnpm takes the group's
 * membership from <install>/package.json `dependencies`. Prove that manifest is
 * a safely read regular file whose direct dependencies include @zhalker/gslite
 * (and that no other dependency field lists anything), that every declared
 * member name is a safe package name with a non-empty string spec, and that the
 * group directory holds nothing but those members and pnpm-owned metadata
 * (assertOwnedGroupContents). Returns the other direct members, sorted, so a
 * shared group can be listed and explicitly confirmed. Shared by discovery and
 * the pre-runner recheck. */
function verifyGroupMembership(options: GlobalRemovalOptions, install: string): string[] {
	const path = pathFor(options.platform), fs = options.fs ?? nativeFs;
	const manifest = path.join(install, "package.json");
	const refuse = (detail: string): never => {
		throw new Error(`pnpm 11 global install group manifest ${manifest} ${detail}; pnpm remove -g removes the whole group, so it is not removed automatically`);
	};
	const value = readGroupManifest(options, install);
	const own = (record: Record<string, unknown>, key: string) => Object.getOwnPropertyDescriptor(record, key)?.value;
	const dependencies = own(value, "dependencies");
	if (!plainObject(dependencies)) return refuse("has no dependencies object");
	const names = Object.keys(dependencies);
	if (!names.includes(GSLITE_PACKAGE_NAME)) refuse(`does not declare ${GSLITE_PACKAGE_NAME} as a direct dependency`);
	for (const name of names) {
		// Names are untrusted manifest input: validate before any display so a
		// control character or terminal escape cannot forge a confirmation, and
		// never interpolate the raw name into an error message either.
		if (!isSafePackageName(name)) refuse("declares a dependency with an invalid or unsafe package name");
		if (typeof own(dependencies, name) !== "string" || (own(dependencies, name) as string).trim() === "") refuse("declares a dependency with an invalid or empty version spec");
	}
	const otherMembers = names.filter(name => name !== GSLITE_PACKAGE_NAME).sort();
	assertOwnedGroupContents(options, install, new Set(names));
	// The manifest path is only meaningful while the install is still the same
	// real, non-link directory that the layout proof accepted.
	const stat = fs.lstat(install);
	if (!stat.isDirectory() || stat.isSymbolicLink() || !samePath(fs.realpath(install), install, options.platform)) refuse("parent install directory changed");
	return otherMembers;
}

/** pnpm 11 ownership proof, shared by discovery and the removal-time locate.
 * G must be a real global-version directory strictly inside real PNPM_HOME.
 * I must be a direct non-link child of G, or a hash link with exactly one hop
 * to such a child. E = I/node_modules/@zhalker/gslite must itself be a link
 * into I/node_modules/.pnpm. All directories from I to E's parent, its link
 * target and its real target must be non-links: containment alone is not proof.
 * Return canonical entries so aliases of one install do not create ambiguity;
 * distinct real installs remain distinct. Any malformed shape throws closed.
 * The install I must also pass verifyGroupMembership (pnpm 11 group removal),
 * and the whole topology is proven again after that, while I keeps the same
 * device/inode identity: a swapped install, entry or store between the checks
 * refuses. PNPM_HOME must be spelled as its real path, because the manager
 * resolves an alias again when it runs.
 */
function pnpm11OwnedEntries(options: GlobalRemovalOptions, root: string): Map<string, { packageRoot: string; group: string; identity: string; otherMembers: string[] }> {
	const path = pathFor(options.platform), fs = options.fs ?? nativeFs;
	if (!fs.readdir || !fs.readlink) throw new Error("pnpm 11 global links cannot be inspected");
	if (!fs.identity) throw new Error("pnpm 11 global install identity cannot be verified");
	const identityOf = (file: string) => fs.identity!(file);
	const fail = (): never => { throw new Error("pnpm 11 global install does not satisfy the owned directory/link layout"); };
	const changed = (): never => { throw new Error("pnpm 11 global install changed while it was verified; it is not removed automatically"); };
	const inside = (parent: string, child: string): boolean => {
		const relative = path.relative(parent, child);
		return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
	};
	const directory = (file: string): void => {
		const stat = fs.lstat(file);
		if (!stat.isDirectory() || stat.isSymbolicLink()) fail();
	};
	const spelled = pnpmHomeDir(options.env, options.homeDir, options.platform);
	const home = fs.realpath(spelled);
	if (!samePath(home, spelled, options.platform)) {
		throw new Error(`PNPM_HOME ${spelled} is a link or alias of ${home}; pnpm resolves it again when it runs, so a pnpm 11 install group is not removed through it automatically`);
	}
	directory(home);
	directory(root);
	if (!inside(home, root)) fail();
	const entries = new Map<string, { packageRoot: string; group: string; identity: string; otherMembers: string[] }>();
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
		try { fs.lstat(entry); } catch (error) {
			if (missing(error)) {
				// pnpm 11 remove -g selects groups by the group root manifest
				// dependencies, not by the link: a group declaring @zhalker/gslite
				// with a missing entry would still be removed (with its other
				// members), so it must never be silently skipped. A manifest that
				// provably does not declare it is an unrelated install and is
				// skipped; an unreadable/ambiguous manifest fails closed.
				if (groupDeclaresGslite(options, realInstall)) {
					throw new Error(`pnpm 11 global install group ${realInstall} declares ${GSLITE_PACKAGE_NAME} but its node_modules entry is missing or unverifiable; pnpm remove -g removes the whole group, so it is not removed automatically`);
				}
				continue;
			}
			throw error;
		}
		const opened = identityOf(realInstall);
		const realDirectoriesTo = (end: string): void => {
			if (!inside(realInstall, end)) fail();
			let current = realInstall;
			for (const part of path.relative(realInstall, end).split(path.sep)) {
				current = path.join(current, part);
				directory(current);
			}
		};
		const topology = (): string => {
			if (!fs.lstat(entry).isSymbolicLink()) fail();
			const store = path.join(realInstall, "node_modules", ".pnpm");
			const target = path.resolve(path.dirname(entry), fs.readlink!(entry));
			const packageRoot = fs.realpath(entry);
			if (!inside(store, target) || !inside(store, packageRoot)) fail();
			realDirectoriesTo(path.dirname(entry));
			realDirectoriesTo(target);
			realDirectoriesTo(packageRoot);
			if (!samePath(target, packageRoot, options.platform)) fail();
			return packageRoot;
		};
		const packageRoot = topology();
		const otherMembers = verifyGroupMembership(options, realInstall);
		// Re-prove after the manifest/listing reads: same directory identity, same
		// alias resolution and the same entry -> store topology.
		if (!samePath(topology(), packageRoot, options.platform) || identityOf(realInstall) !== opened || !samePath(fs.realpath(isolated), realInstall, options.platform)) changed();
		entries.set(entry, { packageRoot, group: realInstall, identity: opened, otherMembers });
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
		const candidates: { owner: GsliteInstallOwner; entry: string; packageRoot: string; root: string; pnpm11?: Pnpm11Proof }[] = [];
		let npmRoot: string | undefined;
		let pnpmHomeResolved = false, pnpmHome: string | undefined;
		const realPnpmHome = (): string | undefined => {
			if (!pnpmHomeResolved) {
				try { pnpmHome = fs.realpath(pnpmHomeDir(options.env, options.homeDir, options.platform)); } catch (error) {
					if (!missing(error)) throw error;
				}
				pnpmHomeResolved = true;
			}
			return pnpmHome;
		};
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
			// must not skip the pnpm 11 ownership proof. Any v11 root (also under a
			// customized global directory) has install-group semantics.
			const named = (value: string, name: string) => options.platform === "win32" ? value.toLowerCase() === name : value === name;
			const pnpm11 = probe.owner === "pnpm" && [probe.root, root].some(value => named(path.basename(value), "v11"));
			// Pre-v11 pnpm prints a flat global `node_modules`. Any other pnpm root
			// (v12+, or one below a v11+ directory such as a group's node_modules)
			// has semantics that cannot be proven, so a candidate there is refused.
			const unknownPnpmLayout = (): boolean => {
				if (!named(path.basename(root), "node_modules")) return true;
				const home = realPnpmHome();
				const relative = home ? path.relative(home, root) : "";
				const parts = relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative) ? relative.split(path.sep) : [];
				return parts.some(part => { const version = /^v(\d+)$/i.exec(part); return version !== null && Number(version[1]) >= 11; });
			};
			const ownedEntries = pnpm11 ? pnpm11OwnedEntries(options, root) : undefined;
			for (const entry of ownedEntries?.keys() ?? []) entries.add(entry);
			for (const entry of entries) {
				let stat: ReturnType<GlobalRemovalFs["lstat"]>;
				try { stat = fs.lstat(entry); } catch (error) {
					if (missing(error)) continue;
					throw error;
				}
				if (probe.owner === "pnpm" && !ownedEntries && unknownPnpmLayout()) {
					return unverified(`pnpm global root ${root} is neither a pre-v11 node_modules root nor a v11 install-group root; its removal semantics cannot be proven, so it is not removed automatically`);
				}
				const packageRoot = fs.realpath(entry); // Broken links fail closed.
				if (!fs.lstat(packageRoot).isDirectory()) return unverified(`${probe.owner} global package is not a directory`);
				const owned = ownedEntries?.get(entry);
				if (ownedEntries) {
					if (!owned || !samePath(owned.packageRoot, packageRoot, options.platform)) return unverified("pnpm 11 global entry is not in a verified isolated install");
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
				candidates.push({ owner: probe.owner, root, entry, packageRoot, pnpm11: owned && { root, probeRoot: probe.root, group: owned.group, identity: owned.identity, otherMembers: owned.otherMembers } });
			}
		}
		if (candidates.length === 0) {
			return failures.length ? unverified(failures.join("; ")) : { location: { status: "absent" } };
		}
		if (candidates.length !== 1) return unverified("both npm and pnpm claim a global @zhalker/gslite");
		const candidate = candidates[0];
		realPnpmHome();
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
		const group = candidate.pnpm11
			? { group: candidate.pnpm11.group, identity: candidate.pnpm11.identity, otherMembers: candidate.pnpm11.otherMembers }
			: undefined;
		return { location: { status: "found", owner, packageRoot: candidate.packageRoot, ...(group ? { group } : {}) }, entry: candidate.entry, pnpm11: candidate.pnpm11 };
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
/** pnpm 11 shared-group removal question. otherMembers are the validated, sorted
 * other direct dependencies (never manifest-raw); the question lists all of them
 * untruncated, because pnpm remove -g removes the whole group. */
export function globalRemovalGroupQuestion(owner: GsliteInstallOwner, otherMembers: readonly string[]): string {
	const members = otherMembers.map(name => `  ${name}`).join("\n");
	return `Remove the old global @zhalker/gslite with ${owner} (${globalRemovalCommand(owner).display})?\n` +
		`pnpm 11 remove -g removes the entire install group, which also contains:\n${members}\n` +
		`Those packages will be removed too. Remove the whole group and all the packages above? [y/N]`;
}
/** pnpm 11 removes a whole install group whose membership may have changed
 * (or been partially removed), so no pnpm removal command is ever suggested. */
export const PNPM_NO_REMOVAL_COMMAND = "No pnpm removal command is suggested: pnpm 11 removes a whole global install group, so check which packages share that group before removing anything manually";
export function globalRemovalFailureMessage(owner: GsliteInstallOwner): string {
	const recovery = owner === "pnpm" ? PNPM_NO_REMOVAL_COMMAND : `Remove it manually with: ${globalRemovalCommand(owner).display}`;
	return `could not remove the global @zhalker/gslite with ${owner}; it may be partially removed. The bundled GSLite launcher stays installed. ${recovery}`;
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
 * A pnpm 11 install group is re-proven right before the runner: the complete
 * layout, the same group directory identity, the verified member list and only
 * pnpm-owned group contents, bound to the consent's expected.group (required for
 * every pnpm 11 group, sole or shared). A same-user change after that last check
 * (while the manager starts or runs) cannot be excluded, and a failing manager
 * may leave a partial removal.
 */
export async function removeGlobalGslite(options: GlobalRemovalOptions & { expected: GlobalGsliteIdentity & { group?: GlobalGsliteGroup } }): Promise<GlobalRemovalResult> {
	const { location, entry, pnpm11 } = await locate(options);
	if (location.status !== "found") return { status: "refused", reason: location.status === "unverified" ? location.reason : "global @zhalker/gslite is no longer present" };
	if (location.owner !== options.expected.owner || !pathFor(options.platform).isAbsolute(options.expected.packageRoot) || !samePath(location.packageRoot, options.expected.packageRoot, options.platform)) {
		return { status: "refused", reason: "global @zhalker/gslite owner or real package root changed; nothing was removed" };
	}
	if (pnpm11 !== undefined) {
		try {
			const again = pnpm11OwnedEntries(options, pnpm11.root);
			const owned = again.get(entry!);
			if (again.size !== 1 || !owned || !samePath(owned.group, pnpm11.group, options.platform) || owned.identity !== pnpm11.identity
				|| !samePath(owned.packageRoot, location.packageRoot, options.platform) || !samePath((options.fs ?? nativeFs).realpath(pnpm11.probeRoot), pnpm11.root, options.platform)) {
				throw new Error("pnpm 11 global install group changed after it was verified");
			}
			// Approval is bound to the exact verified group identity and complete
			// member list captured at the prompt, re-proven here immediately before
			// the runner. Missing binding (any pnpm 11 group) or a changed identity
			// or membership fails closed.
			const consented = options.expected.group;
			if (!consented) {
				throw new Error("pnpm 11 global install group approval is not bound to a verified group identity");
			}
			if (consented.identity !== owned.identity || !samePath(consented.group, owned.group, options.platform) || !sameMembers(consented.otherMembers, owned.otherMembers)) {
				throw new Error("pnpm 11 global install group identity or membership changed after it was verified");
			}
		} catch (error) {
			return { status: "refused", reason: `${message(error)}; nothing was removed` };
		}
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
