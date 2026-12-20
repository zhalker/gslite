import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import * as removal from "../lib/gslite-global-removal.ts";
import type { UpgradeCommandOptions, UpgradeCommandResult } from "../lib/gslite-upgrade.ts";

// No spawned processes, inherited environment, real home, PATH, or global managers.
function fixture(t: { after(fn: () => void): void }) {
	const temp = mkdtempSync(path.join(tmpdir(), "gslite-removal-"));
	t.after(() => rmSync(temp, { recursive: true, force: true }));
	const dir = (...parts: string[]) => { const p = path.join(temp, ...parts); mkdirSync(p, { recursive: true }); return realpathSync.native(p); };
	const homeDir = dir("home"), scratch = dir("scratch"), npmRoot = dir("npm"), pnpmRoot = dir("pnpm", "global", "node_modules"), pnpmHome = dir("pnpm");
	const env = { HOME: homeDir, USERPROFILE: homeDir, APPDATA: dir("appdata"), LOCALAPPDATA: dir("localappdata"), TEMP: dir("temp"), TMP: dir("temp"), PATH: "", PNPM_HOME: pnpmHome };
	const calls: { command: string; args: readonly string[]; options: UpgradeCommandOptions }[] = [];
	let handler: ((command: string, args: readonly string[]) => Partial<UpgradeCommandResult> | undefined) | undefined;
	const options = { platform: process.platform, env, homeDir, scratch, runCommand: async (command: string, args: readonly string[], options: UpgradeCommandOptions) => {
		calls.push({ command, args: [...args], options });
		const answer = handler?.(command, args);
		return { code: 0, stdout: args[0] === "root" ? `${command === "npm" ? npmRoot : pnpmRoot}\n` : "", stderr: "", ...answer };
	} };
	const packageAt = (owner: "npm" | "pnpm") => dir(owner === "npm" ? "npm" : "pnpm", ...(owner === "npm" ? [] : ["global", "node_modules"]), "@zhalker", "gslite");
	return { temp, dir, options, npmRoot, pnpmRoot, pnpmHome, packageAt, calls, setHandler(fn: typeof handler) { handler = fn; } };
}

// Upstream pnpm v11 global add writes each install group's root package.json
// with the group's direct dependencies; scanGlobalPackages treats that
// `dependencies` object as the group membership that `pnpm remove -g` removes.
const SOLE_GSLITE = { "@zhalker/gslite": "github:zhalker/gslite#fixture" };
const SHARED_WITH_TYPESCRIPT = { ...SOLE_GSLITE, typescript: "^5.9.0" };
const groupManifestText = (dependencies: Record<string, string>) => `${JSON.stringify({ dependencies }, null, 2)}\n`;
function groupManifest(install: string, dependencies: Record<string, string> = SOLE_GSLITE): string {
	const file = path.join(install, "package.json");
	writeFileSync(file, groupManifestText(dependencies));
	return file;
}
/** Layout-rule tests carry a valid sole-member manifest, so their refusal must
 * come from the layout proof and never from the group manifest check. */
function layoutRefused(location: removal.GlobalGsliteLocation) {
	assert.equal(location.status, "unverified");
	assert.ok(location.status === "unverified" && !/group manifest/.test(location.reason), location.status === "unverified" ? location.reason : "");
}
/** A sole-member pnpm 11 group always carries its verified group identity now
 * (device/inode + empty member list), so "found" assertions must check that
 * binding too; returns it for removal expectations. */
function foundSoleGroup(location: removal.GlobalGsliteLocation, install: string, packageRoot: string): removal.GlobalGsliteGroup {
	assert.equal(location.status, "found");
	assert.ok(location.status === "found");
	if (location.status !== "found") throw new Error("not found");
	assert.equal(location.owner, "pnpm");
	assert.equal(location.packageRoot, packageRoot);
	assert.ok(location.group, "sole pnpm 11 group must carry its group identity");
	assert.equal(location.group.group, install);
	assert.equal(typeof location.group.identity, "string");
	assert.deepEqual(location.group.otherMembers, []);
	return location.group;
}
const nodeFs = {
	realpath: realpathSync.native, lstat: lstatSync, readdir: readdirSync, readlink: readlinkSync,
	identity(file: string): string {
		const stat = lstatSync(file, { bigint: true });
		return `${stat.dev}:${stat.ino}`;
	},
	readFileNoFollow(file: string, maxBytes: number): string {
		const stat = lstatSync(file);
		if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes) throw new Error("fixture manifest is not a small regular file");
		return readFileSync(file, "utf8");
	},
};

function pnpm11Install(f: ReturnType<typeof fixture>, label: "first" | "second" = "first", linkEntry = true, dependencies: Record<string, string> | null = SOLE_GSLITE) {
	const parts = ["pnpm", "global", "v11", label === "first" ? "1234-0123456789abcdef-0" : "5678-fedcba9876543210-0"];
	const root = f.dir("pnpm", "global", "v11");
	const install = f.dir(...parts);
	const manifest = path.join(install, "package.json");
	if (dependencies) groupManifest(install, dependencies);
	const parent = f.dir(...parts, "node_modules", "@zhalker");
	const store = f.dir(...parts, "node_modules", ".pnpm");
	const packageRoot = f.dir(...parts, "node_modules", ".pnpm", "@zhalker+gslite@github+fixture", "node_modules", "@zhalker", "gslite");
	const entry = path.join(parent, "gslite");
	const alias = path.join(root, (label === "first" ? "a" : "b").repeat(64));
	const linkType: "junction" | "dir" = process.platform === "win32" ? "junction" : "dir";
	symlinkSync(install, alias, linkType);
	if (linkEntry) symlinkSync(packageRoot, entry, linkType);
	f.setHandler(command => command === "pnpm" ? { stdout: root + "\n" } : undefined);
	return { root, install, store, packageRoot, entry, alias, linkType, manifest };
}

for (const owner of ["npm", "pnpm"] as const) test(`${owner}: locate and bootstrap owner proofs; probes are bounded and isolated`, async (t) => {
	const f = fixture(t), packageRoot = f.packageAt(owner);
	const expected = { status: "found", owner, packageRoot };
	assert.deepEqual(await removal.locateGlobalGslite(f.options), expected);
	assert.deepEqual(await removal.ownerOfPackageRoot({ ...f.options, packageRoot }), expected);
	assert.deepEqual(f.calls.map(c => [c.command, c.args]), [["npm", ["root", "-g"]], ["pnpm", ["root", "-g"]], ["npm", ["root", "-g"]], ["pnpm", ["root", "-g"]]]);
	for (const c of f.calls) {
		assert.equal(c.options.cwd, f.options.scratch);
		assert.equal(c.options.env, f.options.env);
		assert.equal(c.options.shell, process.platform === "win32");
		assert.ok(c.options.timeoutMs > 0 && c.options.timeoutMs <= 120_000);
	}
});

test("absent is read-only; a checkout is not a running global bootstrap", async (t) => {
	const f = fixture(t);
	assert.deepEqual(await removal.locateGlobalGslite(f.options), { status: "absent" });
	assert.equal((await removal.ownerOfPackageRoot({ ...f.options, packageRoot: f.dir("checkout") })).status, "unverified");
	assert.equal(f.calls.every(c => c.args[0] === "root"), true);
});

test("both managers claiming an installation is ambiguous, including overlapping PNPM_HOME", async (t) => {
	const f = fixture(t); f.packageAt("npm"); f.packageAt("pnpm");
	assert.equal((await removal.locateGlobalGslite(f.options)).status, "unverified");
	const g = fixture(t); g.packageAt("npm");
	assert.equal((await removal.locateGlobalGslite({ ...g.options, env: { ...g.options.env, PNPM_HOME: g.npmRoot } })).status, "unverified");
});

test("npm links to checkouts are refused; pnpm must reside in real PNPM_HOME", async (t) => {
	const f = fixture(t), checkout = f.dir("checkout");
	mkdirSync(path.join(f.npmRoot, "@zhalker"));
	symlinkSync(checkout, path.join(f.npmRoot, "@zhalker", "gslite"), process.platform === "win32" ? "junction" : "dir");
	assert.equal((await removal.locateGlobalGslite(f.options)).status, "unverified");
	assert.equal((await removal.ownerOfPackageRoot({ ...f.options, packageRoot: checkout })).status, "unverified");
	const g = fixture(t); g.packageAt("pnpm");
	assert.equal((await removal.locateGlobalGslite({ ...g.options, env: { ...g.options.env, PNPM_HOME: g.dir("other-home") } })).status, "unverified");
});

test("realpath(PNPM_HOME) is used, not its symlink spelling", async (t) => {
	const f = fixture(t), packageRoot = f.packageAt("pnpm"), alias = path.join(f.temp, "pnpm-alias");
	symlinkSync(f.pnpmHome, alias, process.platform === "win32" ? "junction" : "dir");
	assert.deepEqual(await removal.locateGlobalGslite({ ...f.options, env: { ...f.options.env, PNPM_HOME: alias } }), { status: "found", owner: "pnpm", packageRoot });
});

for (const mode of ["enoent", "nonzero", "terminated", "timeout", "relative", "multiline"] as const) test(`npm-only: competing pnpm probe ${mode} does not invalidate npm ownership`, async (t) => {
	const f = fixture(t), packageRoot = f.packageAt("npm");
	f.setHandler((command) => {
		if (command !== "pnpm") return;
		if (mode === "enoent") throw Object.assign(new Error("spawn pnpm ENOENT"), { code: "ENOENT" });
		if (mode === "timeout") throw new Error("probe timed out");
		return mode === "nonzero" ? { code: 1, stderr: "'pnpm' is not recognized" } : mode === "terminated" ? { code: null } : { stdout: mode === "relative" ? "relative/root" : `warning\n${f.pnpmRoot}\n` };
	});
	assert.deepEqual(await removal.locateGlobalGslite(f.options), { status: "found", owner: "npm", packageRoot });
	assert.deepEqual(await removal.ownerOfPackageRoot({ ...f.options, packageRoot }), { status: "found", owner: "npm", packageRoot });
	assert.equal(f.calls.every(c => c.args[0] === "root"), true);
	assert.ok(lstatSync(packageRoot).isDirectory());
});

for (const mode of ["enoent", "nonzero"] as const) test(`pnpm-only: npm probe ${mode} does not invalidate PNPM_HOME ownership`, async (t) => {
	const f = fixture(t), packageRoot = f.packageAt("pnpm");
	f.setHandler(command => {
		if (command !== "npm") return;
		if (mode === "enoent") throw Object.assign(new Error("spawn npm ENOENT"), { code: "ENOENT" });
		return { code: 1, stderr: "'npm' is not recognized" };
	});
	assert.deepEqual(await removal.locateGlobalGslite(f.options), { status: "found", owner: "pnpm", packageRoot });
	assert.deepEqual(await removal.ownerOfPackageRoot({ ...f.options, packageRoot }), { status: "found", owner: "pnpm", packageRoot });
	assert.equal(f.calls.every(c => c.args[0] === "root"), true);
	assert.ok(lstatSync(packageRoot).isDirectory());
});

test("both failed probes are unverified and retain both reasons", async (t) => {
	const f = fixture(t);
	f.setHandler(command => {
		if (command === "npm") throw new Error("npm unavailable");
		return { code: 1, stderr: "pnpm unavailable" };
	});
	const result = await removal.locateGlobalGslite(f.options);
	assert.equal(result.status, "unverified");
	assert.ok("reason" in result && result.reason.includes("npm unavailable") && result.reason.includes("pnpm unavailable"));
	assert.equal(f.calls.length, 2);
	assert.ok(f.calls.every(c => c.args[0] === "root"));
});

for (const failedOwner of ["npm", "pnpm"] as const) test(`no candidate and failed ${failedOwner} probe is not absence`, async (t) => {
	const f = fixture(t);
	f.setHandler(command => command === failedOwner ? { code: 1, stderr: `${failedOwner} unavailable` } : undefined);
	const result = await removal.locateGlobalGslite(f.options);
	assert.equal(result.status, "unverified");
	assert.ok("reason" in result && result.reason.includes(`${failedOwner} unavailable`));
	assert.equal(f.calls.length, 2);
	assert.ok(f.calls.every(c => c.args[0] === "root"));
});

test("failed competing probe does not relax either candidate's ownership proof", async (t) => {
	const f = fixture(t), npmPackage = f.packageAt("npm");
	f.setHandler(command => command === "pnpm" ? { code: 1 } : undefined);
	const npmOptions = { ...f.options, env: { ...f.options.env, PNPM_HOME: f.npmRoot } };
	assert.equal((await removal.locateGlobalGslite(npmOptions)).status, "unverified");
	assert.ok(lstatSync(npmPackage).isDirectory());
	const g = fixture(t), pnpmPackage = g.packageAt("pnpm");
	g.setHandler(command => command === "npm" ? { code: 1 } : undefined);
	assert.equal((await removal.locateGlobalGslite({ ...g.options, env: { ...g.options.env, PNPM_HOME: g.dir("other-home") } })).status, "unverified");
	assert.ok(lstatSync(pnpmPackage).isDirectory());
	assert.ok([...f.calls, ...g.calls].every(c => c.args[0] === "root"));
});

test("ownerOfPackageRoot rejects a different running root", async (t) => {
	const f = fixture(t); f.packageAt("npm");
	assert.equal((await removal.ownerOfPackageRoot({ ...f.options, packageRoot: f.dir("checkout") })).status, "unverified");
});

for (const owner of ["npm", "pnpm"] as const) test(`${owner}: exact command, question, failure message and removal timing`, () => {
	const action = owner === "npm" ? "uninstall" : "remove";
	const display = `${owner} ${action} -g @zhalker/gslite`;
	assert.deepEqual(removal.globalRemovalCommand(owner), { command: owner, args: [action, "-g", "@zhalker/gslite"], display });
	assert.equal(removal.globalRemovalQuestion(owner), `Remove the old global @zhalker/gslite with ${owner} (${display})? [y/N]`);
	// pnpm 11 removes a whole install group, so its failure never recommends the command.
	assert.equal(removal.globalRemovalFailureMessage(owner), `could not remove the global @zhalker/gslite with ${owner}; it may be partially removed. The bundled GSLite launcher stays installed. ${owner === "npm" ? `Remove it manually with: ${display}` : "No pnpm removal command is suggested: pnpm 11 removes a whole global install group, so check which packages share that group before removing anything manually"}`);
	assert.equal(removal.removalTiming(owner), owner === "npm" ? "now" : "next-owned-run");
});

test("only trimmed case-insensitive y/yes approves; EOF/empty/Ctrl+C/anything else is No", () => {
	for (const answer of ["y", "Y", " yes ", "YES"]) assert.equal(removal.parseYesNo(answer), true);
	for (const answer of [undefined, "", "  ", "n", "no", "true", "yes please", "\u0003"]) assert.equal(removal.parseYesNo(answer), false);
});

for (const mismatch of ["owner", "root", "absent", "probe"] as const) test(`re-verification ${mismatch}: no removal is run`, async (t) => {
	const f = fixture(t), packageRoot = mismatch === "absent" ? f.dir("old") : f.packageAt("npm");
	if (mismatch === "probe") f.setHandler(() => ({ code: 1 }));
	const expected = { owner: mismatch === "owner" ? "pnpm" as const : "npm" as const, packageRoot: mismatch === "root" ? f.dir("old") : packageRoot };
	const result = await removal.removeGlobalGslite({ ...f.options, expected });
	assert.equal(result.status, "refused");
	assert.ok("reason" in result && result.reason.length > 0);
	assert.equal(f.calls.every(c => c.args[0] === "root"), true);
	assert.equal(lstatSync(packageRoot).isDirectory(), true);
});

for (const owner of ["npm", "pnpm"] as const) test(`${owner}: removal uses fixed argv and scratch; only missing global entry proves success`, async (t) => {
	const f = fixture(t), packageRoot = f.packageAt(owner);
	f.setHandler((_command, args) => { if (args[0] !== "root") renameSync(packageRoot, path.join(f.temp, "removed")); return undefined; });
	assert.deepEqual(await removal.removeGlobalGslite({ ...f.options, expected: { owner, packageRoot } }), { status: "removed" });
	assert.equal(f.calls.length, 3);
	const call = f.calls[2];
	assert.equal(call.command, owner);
	assert.deepEqual(call.args, [owner === "npm" ? "uninstall" : "remove", "-g", "@zhalker/gslite"]);
	assert.deepEqual(call.options, { cwd: f.options.scratch, env: f.options.env, timeoutMs: 1_200_000, shell: process.platform === "win32" });
});

for (const mode of ["nonzero", "terminated", "timeout", "still-present", "partial"] as const) test(`removal ${mode} reports failure, never preservation`, async (t) => {
	const f = fixture(t), packageRoot = f.packageAt("npm");
	f.setHandler((_command, args) => {
		if (args[0] === "root") return;
		if (mode === "timeout") throw new Error("timed out");
		if (mode === "partial") renameSync(packageRoot, path.join(f.temp, "partially-removed"));
		return { code: mode === "terminated" ? null : mode === "still-present" ? 0 : 1, stderr: "manager detail" };
	});
	const result = await removal.removeGlobalGslite({ ...f.options, expected: { owner: "npm", packageRoot } });
	assert.equal(result.status, "failed");
	if (result.status !== "failed") return;
	assert.equal(result.command, "npm uninstall -g @zhalker/gslite");
	assert.ok(result.detail.startsWith(removal.globalRemovalFailureMessage("npm")));
	assert.match(result.detail, mode === "timeout" ? /timed out/ : mode === "terminated" ? /terminated/ : mode === "still-present" ? /still present/ : /exit 1.*manager detail/s);
});

test("migration state: absent, atomic declined/pending round trip and clear", (t) => {
	const f = fixture(t), home = f.options.homeDir;
	assert.deepEqual(removal.readMigrationState(home), { status: "absent" });
	for (const state of [{ removalDeclined: true as const }, { pendingRemoval: { owner: "pnpm" as const, packageRoot: f.packageAt("pnpm") } }, {}]) {
		assert.deepEqual(removal.writeMigrationState(home, state), { status: "written" });
		assert.deepEqual(removal.readMigrationState(home), { status: "found", state });
		assert.deepEqual(JSON.parse(readFileSync(path.join(home, "gslite", "migration.json"), "utf8")), { schema: "gslite.migration/v1", ...state });
	}
});

test("malformed/unreadable migration state is reported as absent data without throwing", (t) => {
	const f = fixture(t), home = f.options.homeDir, stateDir = f.dir("home", "gslite"), file = path.join(stateDir, "migration.json");
	for (const text of ["{", "null", '{}', '{"schema":"wrong"}', '{"schema":"gslite.migration/v1","removalDeclined":false}', '{"schema":"gslite.migration/v1","pendingRemoval":{"owner":"other","packageRoot":"/x"}}', '{"schema":"gslite.migration/v1","pendingRemoval":{"owner":"pnpm","packageRoot":"relative"}}']) {
		writeFileSync(file, text);
		const result = removal.readMigrationState(home);
		assert.equal(result.status, "absent");
		assert.ok("reason" in result && result.reason.includes("migration.json"));
	}
	const denied = { readFile: () => { throw new Error("denied"); }, writeFileAtomic: () => { throw new Error("denied"); } };
	assert.match(removal.readMigrationState(home, denied).reason ?? "", /denied/);
	assert.deepEqual(removal.writeMigrationState(home, {}, denied), { status: "failed", reason: "denied" });
});

for (const platform of ["win32", "linux"] as const) test(`${platform}: injected filesystem proves pnpm symlink ownership and manager shell convention`, async () => {
	const p = platform === "win32" ? path.win32 : path.posix;
	const base = platform === "win32" ? "C:\\isolated" : "/isolated";
	const npmRoot = p.join(base, "npm"), pnpmHome = p.join(base, "pnpm-home"), realHome = p.join(base, "real-home");
	const pnpmRoot = p.join(realHome, "global", "node_modules"), packageRoot = p.join(pnpmRoot, ".pnpm", "gslite", "node_modules", "@zhalker", "gslite");
	const entry = p.join(pnpmRoot, "@zhalker", "gslite");
	const enoent = () => Object.assign(new Error("missing fixture path"), { code: "ENOENT" });
	let present = true;
	const calls: { command: string; args: readonly string[]; options: UpgradeCommandOptions }[] = [];
	const fs = {
		realpath(file: string) {
			if (file === pnpmHome) return realHome;
			if (file === entry && present) return packageRoot;
			if ([npmRoot, pnpmRoot].includes(file)) return file;
			throw enoent();
		},
		lstat(file: string) {
			if ((file === entry && present) || file === packageRoot) return { isDirectory: () => file === packageRoot, isSymbolicLink: () => file === entry };
			throw enoent();
		},
	};
	const options = { platform, homeDir: p.join(base, "home"), scratch: p.join(base, "scratch"), env: { PATH: "", HOME: p.join(base, "home"), PNPM_HOME: pnpmHome }, fs,
		runCommand: async (command: string, args: readonly string[], options: UpgradeCommandOptions) => {
			calls.push({ command, args, options });
			if (args[0] !== "root") present = false;
			return { code: 0, stdout: args[0] === "root" ? command === "npm" ? npmRoot : pnpmRoot : "", stderr: "" };
		},
	};
	assert.deepEqual(await removal.locateGlobalGslite(options), { status: "found", owner: "pnpm", packageRoot });
	assert.deepEqual(await removal.removeGlobalGslite({ ...options, expected: { owner: "pnpm", packageRoot } }), { status: "removed" });
	assert.equal(calls.length, 5);
	assert.ok(calls.every(call => call.options.shell === (platform === "win32") && call.options.cwd === options.scratch && call.options.env === options.env));
	assert.equal(calls[4].options.timeoutMs, 1_200_000);
});

test("saved canonical identity is refused after pnpm entry retargets", async (t) => {
	const f = fixture(t), first = f.dir("pnpm", "global", "node_modules", ".pnpm", "first"), second = f.dir("pnpm", "global", "node_modules", ".pnpm", "second");
	const entry = path.join(f.pnpmRoot, "@zhalker", "gslite");
	let target = first;
	const fs = {
		realpath: (file: string) => file === entry ? target : realpathSync.native(file),
		lstat: (file: string) => file === entry ? lstatSync(target) : lstatSync(file),
	};
	const options = { ...f.options, fs };
	const before = await removal.locateGlobalGslite(options);
	assert.deepEqual(before, { status: "found", owner: "pnpm", packageRoot: first });
	target = second;
	const result = await removal.removeGlobalGslite({ ...options, expected: { owner: "pnpm", packageRoot: first } });
	assert.equal(result.status, "refused");
	assert.equal(f.calls.length, 4);
	assert.ok(f.calls.every(call => call.args[0] === "root"));
	assert.ok(lstatSync(first).isDirectory() && lstatSync(second).isDirectory());
});

test("broken global entries and filesystem permission errors cannot be mistaken for absence", async (t) => {
	const f = fixture(t), entry = path.join(f.npmRoot, "@zhalker", "gslite");
	for (const operation of ["realpath", "lstat"] as const) {
		const fs = {
			realpath: (file: string) => {
				if (file === entry && operation === "realpath") throw Object.assign(new Error("broken link"), { code: "ENOENT" });
				return realpathSync.native(file);
			},
			lstat: (file: string) => {
				if (file === entry) {
					if (operation === "lstat") throw Object.assign(new Error("denied"), { code: "EACCES" });
					return { isDirectory: () => false, isSymbolicLink: () => true };
				}
				return lstatSync(file);
			},
		};
		assert.equal((await removal.locateGlobalGslite({ ...f.options, fs })).status, "unverified");
	}
	assert.ok(f.calls.every(call => call.args[0] === "root"));
});

for (const mode of ["remove", "retarget-entry", "retarget-install", "ambiguous"] as const) test(`pnpm 11 real two-link layout and removal recheck: ${mode}`, async t => {
	const f = fixture(t), first = pnpm11Install(f);
	assert.ok(lstatSync(first.alias).isSymbolicLink());
	assert.equal(realpathSync.native(first.alias), first.install);
	assert.ok(lstatSync(first.install).isDirectory() && !lstatSync(first.install).isSymbolicLink());
	assert.ok(lstatSync(first.entry).isSymbolicLink());
	assert.equal(realpathSync.native(path.join(first.alias, "node_modules", "@zhalker", "gslite")), first.packageRoot);
	const group = foundSoleGroup(await removal.locateGlobalGslite(f.options), first.install, first.packageRoot);
	foundSoleGroup(await removal.ownerOfPackageRoot({ ...f.options, packageRoot: first.packageRoot }), first.install, first.packageRoot);
	if (mode !== "remove") {
		const second = pnpm11Install(f, "second");
		if (mode === "retarget-entry") {
			renameSync(first.entry, path.join(f.temp, "old-entry"));
			symlinkSync(second.packageRoot, first.entry, first.linkType);
		} else if (mode === "retarget-install") {
			renameSync(first.alias, path.join(f.temp, "old-alias"));
			symlinkSync(second.install, first.alias, first.linkType);
		}
	}
	f.setHandler((command, args) => {
		if (command !== "pnpm") return;
		if (args[0] === "root") return { stdout: first.root + "\n" };
		renameSync(first.entry, path.join(f.temp, "removed"));
	});
	const result = await removal.removeGlobalGslite({ ...f.options, expected: { owner: "pnpm" as const, packageRoot: first.packageRoot, group } });
	assert.equal(result.status, mode === "remove" ? "removed" : "refused");
	assert.equal(f.calls.filter(call => call.args[0] !== "root").length, mode === "remove" ? 1 : 0);
	assert.ok(lstatSync(first.packageRoot).isDirectory());
});

for (const mode of ["direct", "sibling-store", "linked-store", "nested-escape"] as const) test(`pnpm 11 real layout refuses ${mode} before the removal runner`, async t => {
	const f = fixture(t), first = pnpm11Install(f, "first", false);
	let packageRoot = first.packageRoot;
	if (mode === "direct") mkdirSync(first.entry);
	else {
		if (mode === "sibling-store") packageRoot = pnpm11Install(f, "second", false).packageRoot;
		else if (mode === "linked-store") {
			const foreign = f.dir("pnpm", "foreign-store");
			renameSync(first.store, path.join(f.temp, "old-store"));
			symlinkSync(foreign, first.store, first.linkType);
			packageRoot = f.dir("pnpm", "foreign-store", "gslite", "node_modules", "@zhalker", "gslite");
		} else if (mode === "nested-escape") {
			packageRoot = f.dir("pnpm", "foreign-tree", "node_modules", "@zhalker", "gslite");
			symlinkSync(path.dirname(path.dirname(path.dirname(packageRoot))), path.join(first.store, "escape"), first.linkType);
			packageRoot = path.join(first.store, "escape", "node_modules", "@zhalker", "gslite");
		}
		symlinkSync(packageRoot, first.entry, first.linkType);
	}
	const resolved = realpathSync.native(first.entry);
	layoutRefused(await removal.locateGlobalGslite(f.options));
	assert.equal((await removal.ownerOfPackageRoot({ ...f.options, packageRoot: resolved })).status, "unverified");
	assert.equal((await removal.removeGlobalGslite({ ...f.options, expected: { owner: "pnpm", packageRoot: resolved } })).status, "refused");
	assert.ok(f.calls.every(call => call.args[0] === "root"));
	assert.ok(lstatSync(resolved).isDirectory());
});

test("pnpm 11 refuses a global junction to a foreign checkout inside PNPM_HOME", async t => {
	const f = fixture(t);
	const root = f.dir("pnpm", "global", "v11");
	const parent = f.dir("pnpm", "global", "v11", "hash", "node_modules", "@zhalker");
	const checkout = f.dir("pnpm", "my-checkout");
	groupManifest(f.dir("pnpm", "global", "v11", "hash"));
	symlinkSync(checkout, path.join(parent, "gslite"), process.platform === "win32" ? "junction" : "dir");
	f.setHandler(command => command === "pnpm" ? { stdout: root } : undefined);
	layoutRefused(await removal.locateGlobalGslite(f.options));
	const result = await removal.removeGlobalGslite({ ...f.options, expected: { owner: "pnpm", packageRoot: checkout } });
	assert.equal(result.status, "refused");
	assert.ok(f.calls.every(call => call.args[0] === "root"));
});

for (const target of ["sibling-hash", "other-version"] as const) test(`pnpm 11 refuses a junction into ${target}'s store`, async t => {
	const f = fixture(t), root = f.dir("pnpm", "global", "v11");
	const parent = f.dir("pnpm", "global", "v11", "hash", "node_modules", "@zhalker");
	const packageRoot = target === "sibling-hash"
		? f.dir("pnpm", "global", "v11", "other-hash", "node_modules", ".pnpm", "gslite", "node_modules", "@zhalker", "gslite")
		: f.dir("pnpm", "global", "v10", "node_modules", ".pnpm", "gslite", "node_modules", "@zhalker", "gslite");
	groupManifest(f.dir("pnpm", "global", "v11", "hash"));
	symlinkSync(packageRoot, path.join(parent, "gslite"), process.platform === "win32" ? "junction" : "dir");
	f.setHandler(command => command === "pnpm" ? { stdout: root } : undefined);
	layoutRefused(await removal.locateGlobalGslite(f.options));
	assert.equal((await removal.ownerOfPackageRoot({ ...f.options, packageRoot })).status, "unverified");
	assert.equal((await removal.removeGlobalGslite({ ...f.options, expected: { owner: "pnpm", packageRoot } })).status, "refused");
	assert.ok(f.calls.every(call => call.args[0] === "root"));
	assert.ok(lstatSync(packageRoot).isDirectory());
});

for (const layout of ["v9", "v10"] as const) test(`pnpm ${layout}: junction into the same global install's virtual store stays found`, async t => {
	const f = fixture(t);
	const rootParts = ["pnpm", "global", layout];
	const root = f.dir(...rootParts);
	const modules = [...rootParts, "node_modules"];
	const parent = f.dir(...modules, "@zhalker");
	const packageRoot = f.dir(...modules, ".pnpm", "@zhalker+gslite@1.0.0", "node_modules", "@zhalker", "gslite");
	symlinkSync(packageRoot, path.join(parent, "gslite"), process.platform === "win32" ? "junction" : "dir");
	f.setHandler(command => command === "pnpm" ? { stdout: path.join(root, "node_modules") } : undefined);
	const expected = { status: "found", owner: "pnpm", packageRoot };
	assert.deepEqual(await removal.locateGlobalGslite(f.options), expected);
	assert.deepEqual(await removal.ownerOfPackageRoot({ ...f.options, packageRoot }), expected);
	assert.ok(f.calls.every(call => call.args[0] === "root"));
});

test("pnpm 11 discovery still rejects an isolated link outside PNPM_HOME", async t => {
	const f = fixture(t), root = f.dir("pnpm", "global", "v11");
	const parent = f.dir("pnpm", "global", "v11", "hash-one", "node_modules", "@zhalker");
	const checkout = f.dir("checkout");
	groupManifest(f.dir("pnpm", "global", "v11", "hash-one"));
	symlinkSync(checkout, path.join(parent, "gslite"), process.platform === "win32" ? "junction" : "dir");
	f.setHandler(command => command === "pnpm" ? { stdout: root } : undefined);
	layoutRefused(await removal.locateGlobalGslite(f.options));
	assert.equal((await removal.removeGlobalGslite({ ...f.options, expected: { owner: "pnpm", packageRoot: checkout } })).status, "refused");
	assert.ok(f.calls.every(call => call.args[0] === "root"));
});

test("pnpm 11 refuses a hash junction to a foreign install", async t => {
	const f = fixture(t);
	const root = f.dir("pnpm", "global", "v11");
	const checkout = f.dir("pnpm", "checkout");
	const scope = f.dir("pnpm", "checkout", "node_modules", "@zhalker");
	const pkg = f.dir("pnpm", "checkout", "node_modules", ".pnpm", "item", "node_modules", "@zhalker", "gslite");
	const kind = process.platform === "win32" ? "junction" : "dir";
	groupManifest(checkout);
	symlinkSync(pkg, path.join(scope, "gslite"), kind);
	symlinkSync(checkout, path.join(root, "a".repeat(64)), kind);
	f.setHandler(command => command === "pnpm" ? { stdout: root } : undefined);
	layoutRefused(await removal.locateGlobalGslite(f.options));
	const result = await removal.removeGlobalGslite({ ...f.options, expected: { owner: "pnpm", packageRoot: pkg } });
	assert.equal(result.status, "refused");
	assert.ok(f.calls.every(call => call.args[0] === "root"));
});

for (const mode of ["outside-home", "grandchild", "alias-chain"] as const) test(`pnpm 11 refuses install alias ${mode}`, async t => {
	const f = fixture(t), root = f.dir("pnpm", "global", "v11");
	const parts = mode === "outside-home" ? ["checkout"] : ["pnpm", "global", "v11", "container", "nested-install"];
	const install = f.dir(...parts);
	const scope = f.dir(...parts, "node_modules", "@zhalker");
	const packageRoot = f.dir(...parts, "node_modules", ".pnpm", "item", "node_modules", "@zhalker", "gslite");
	const kind = process.platform === "win32" ? "junction" : "dir";
	groupManifest(install);
	symlinkSync(packageRoot, path.join(scope, "gslite"), kind);
	let target = install;
	if (mode === "alias-chain") {
		// Use a valid direct install as the ultimate target, so only the extra
		// link hop makes this invalid (not grandchild/outside containment).
		const direct = pnpm11Install(f);
		target = direct.alias;
	}
	symlinkSync(target, path.join(root, "c".repeat(64)), kind);
	f.setHandler(command => command === "pnpm" ? { stdout: root } : undefined);
	layoutRefused(await removal.locateGlobalGslite(f.options));
	const expectedRoot = mode === "alias-chain" ? realpathSync.native(path.join(target, "node_modules", "@zhalker", "gslite")) : packageRoot;
	assert.equal((await removal.removeGlobalGslite({ ...f.options, expected: { owner: "pnpm", packageRoot: expectedRoot } })).status, "refused");
	assert.ok(f.calls.every(call => call.args[0] === "root"));
	assert.ok(lstatSync(packageRoot).isDirectory());
});

for (const mode of ["node_modules", "store-intermediate", "entry-scope"] as const) test(`pnpm 11 refuses linked ${mode}, including on the removal recheck`, async t => {
	const f = fixture(t), first = pnpm11Install(f);
	foundSoleGroup(await removal.locateGlobalGslite(f.options), first.install, first.packageRoot);
	let linked: string, target: string;
	if (mode === "node_modules") {
		linked = path.join(first.install, "node_modules");
		target = path.join(first.install, "modules");
	} else if (mode === "store-intermediate") {
		linked = path.join(first.store, "@zhalker+gslite@github+fixture");
		target = path.join(first.store, "real-item");
	} else {
		linked = path.dirname(first.entry);
		target = path.join(first.install, "node_modules", "real-scope");
	}
	renameSync(linked, target);
	symlinkSync(target, linked, first.linkType);
	const resolved = realpathSync.native(first.entry);
	layoutRefused(await removal.locateGlobalGslite(f.options));
	assert.equal((await removal.removeGlobalGslite({ ...f.options, expected: { owner: "pnpm", packageRoot: resolved } })).status, "refused");
	assert.ok(f.calls.every(call => call.args[0] === "root"));
	assert.ok(lstatSync(resolved).isDirectory());
});

test("pnpm 11 direct non-link install without a hash alias stays found", async t => {
	const f = fixture(t), first = pnpm11Install(f);
	renameSync(first.alias, path.join(f.temp, "unused-alias"));
	foundSoleGroup(await removal.locateGlobalGslite(f.options), first.install, first.packageRoot);
	assert.ok(f.calls.every(call => call.args[0] === "root"));
});

test("pnpm 11 version root must resolve inside PNPM_HOME", async t => {
	const f = fixture(t), first = pnpm11Install(f);
	const foreignHome = f.dir("foreign-home");
	const options = { ...f.options, env: { ...f.options.env, PNPM_HOME: foreignHome } };
	assert.equal((await removal.locateGlobalGslite(options)).status, "unverified");
	assert.equal((await removal.removeGlobalGslite({ ...options, expected: { owner: "pnpm", packageRoot: first.packageRoot } })).status, "refused");
	assert.ok(f.calls.every(call => call.args[0] === "root"));
	assert.ok(lstatSync(first.packageRoot).isDirectory());
});

test("atomic state publication uses one complete schema-bearing write", (t) => {
	const f = fixture(t), writes: [string, string][] = [];
	const fs = { readFile: () => "", writeFileAtomic: (file: string, text: string) => { writes.push([file, text]); } };
	assert.deepEqual(removal.writeMigrationState(f.options.homeDir, { removalDeclined: true }, fs), { status: "written" });
	assert.deepEqual(writes, [[path.join(f.options.homeDir, "gslite", "migration.json"), '{"schema":"gslite.migration/v1","removalDeclined":true}\n']]);
});

test("Windows v11 root casing cannot bypass the pnpm 11 ownership proof", { skip: process.platform !== "win32" && "case-insensitive spelling only applies to Windows" }, async t => {
	const f = fixture(t);
	const root = f.dir("pnpm", "GLOBAL", "V11");
	const entry = f.dir("pnpm", "GLOBAL", "V11", "@zhalker", "gslite");
	f.setHandler(command => command === "pnpm" ? { stdout: root } : undefined);
	assert.notEqual((await removal.locateGlobalGslite(f.options)).status, "found");
	const result = await removal.removeGlobalGslite({ ...f.options, expected: { owner: "pnpm", packageRoot: entry } });
	assert.equal(result.status, "refused");
	assert.ok(f.calls.every(call => call.args[0] === "root"));
});

test("Windows: a valid pnpm 11 layout under GLOBAL\\V11 is still found", { skip: process.platform !== "win32" && "case-insensitive spelling only applies to Windows" }, async t => {
	const f = fixture(t);
	const parts = ["pnpm", "GLOBAL", "V11", "1234-0123456789abcdef-0"];
	const root = f.dir("pnpm", "GLOBAL", "V11");
	const install = f.dir(...parts);
	const parent = f.dir(...parts, "node_modules", "@zhalker");
	const packageRoot = f.dir(...parts, "node_modules", ".pnpm", "@zhalker+gslite@github+fixture", "node_modules", "@zhalker", "gslite");
	groupManifest(install);
	symlinkSync(install, path.join(root, "a".repeat(64)), "junction");
	symlinkSync(packageRoot, path.join(parent, "gslite"), "junction");
	f.setHandler(command => command === "pnpm" ? { stdout: root + "\n" } : undefined);
	const location = await removal.locateGlobalGslite(f.options);
	assert.equal(location.status, "found");
	assert.ok(location.status === "found" && location.owner === "pnpm" && location.packageRoot.toLowerCase() === packageRoot.toLowerCase());
});

// pnpm 11 `remove -g` removes the whole install group (upstream globalRemove),
// and scanGlobalPackages takes membership from the group root package.json
// `dependencies`. Only a group proven to contain exactly @zhalker/gslite is eligible.
async function assertGroupRefused(f: ReturnType<typeof fixture>, options: typeof f.options & { fs?: removal.GlobalRemovalFs }, first: ReturnType<typeof pnpm11Install>, detail = /group manifest/) {
	const location = await removal.locateGlobalGslite(options);
	assert.equal(location.status, "unverified");
	assert.match(location.status === "unverified" ? location.reason : "", /group manifest/);
	assert.match(location.status === "unverified" ? location.reason : "", detail);
	assert.equal((await removal.ownerOfPackageRoot({ ...options, packageRoot: first.packageRoot })).status, "unverified");
	const result = await removal.removeGlobalGslite({ ...options, expected: { owner: "pnpm", packageRoot: first.packageRoot } });
	assert.equal(result.status, "refused");
	assert.match(result.status === "refused" ? result.reason : "", /group manifest/);
	assert.deepEqual(f.calls.map(call => [call.command, call.args]), Array.from({ length: 3 }, () => [["npm", ["root", "-g"]], ["pnpm", ["root", "-g"]]]).flat());
	assert.ok(lstatSync(first.packageRoot).isDirectory() && lstatSync(first.entry).isSymbolicLink());
}

test("pnpm 11 shared install group is found with its other members listed, and removal needs explicit consent", async t => {
	const f = fixture(t), first = pnpm11Install(f, "first", true, SHARED_WITH_TYPESCRIPT);
	const typescript = path.join(first.store, "typescript@5.9.0", "node_modules", "typescript");
	mkdirSync(typescript, { recursive: true });
	symlinkSync(typescript, path.join(first.install, "node_modules", "typescript"), first.linkType);
	const before = readFileSync(first.manifest);
	const location = await removal.locateGlobalGslite(f.options);
	assert.equal(location.status, "found");
	assert.ok(location.status === "found");
	if (location.status !== "found") return;
	assert.equal(location.owner, "pnpm");
	assert.equal(location.packageRoot, first.packageRoot);
	assert.deepEqual(location.group?.otherMembers, ["typescript"]);
	assert.equal(location.group?.group, first.install);
	assert.equal(typeof location.group?.identity, "string");
	assert.deepEqual(readFileSync(first.manifest), before);
	assert.ok(lstatSync(typescript).isDirectory());
	// No explicit consent -> refused, no runner, nothing changed.
	assert.equal((await removal.removeGlobalGslite({ ...f.options, expected: { owner: "pnpm", packageRoot: first.packageRoot } })).status, "refused");
	assert.deepEqual(runnerCalls(f), []);
	assert.deepEqual(readFileSync(first.manifest), before);
	// Explicit consent bound to the exact group -> removed.
	f.setHandler((command, args) => {
		if (command !== "pnpm") return;
		if (args[0] === "root") return { stdout: first.root + "\n" };
		renameSync(first.entry, path.join(f.temp, "removed"));
		return undefined;
	});
	assert.deepEqual(await removal.removeGlobalGslite({ ...f.options, expected: { owner: "pnpm", packageRoot: first.packageRoot, group: location.group } }), { status: "removed" });
	assert.deepEqual(runnerCalls(f), [["pnpm", ["remove", "-g", "@zhalker/gslite"]]]);
});

test("globalRemovalGroupQuestion lists every member untruncated", () => {
	assert.equal(removal.globalRemovalGroupQuestion("pnpm", ["typescript", "@other/tool"]),
		"Remove the old global @zhalker/gslite with pnpm (pnpm remove -g @zhalker/gslite)?\n" +
		"pnpm 11 remove -g removes the entire install group, which also contains:\n  typescript\n  @other/tool\n" +
		"Those packages will be removed too. Remove the whole group and all the packages above? [y/N]");
});

for (const mode of ["add-eslint", "remove-typescript"] as const) test(`pnpm 11 shared group ${mode} after consent: refused before the runner`, async t => {
	const f = fixture(t), first = pnpm11Install(f, "first", true, SHARED_WITH_TYPESCRIPT);
	const storeTypescript = path.join(first.store, "typescript@5.9.0", "node_modules", "typescript");
	const typescript = path.join(first.install, "node_modules", "typescript");
	mkdirSync(storeTypescript, { recursive: true });
	symlinkSync(storeTypescript, typescript, first.linkType);
	const location = await removal.locateGlobalGslite(f.options);
	assert.equal(location.status, "found");
	assert.ok(location.status === "found");
	if (location.status !== "found") return;
	assert.deepEqual(location.group?.otherMembers, ["typescript"]);
	if (mode === "add-eslint") groupManifest(first.install, { ...SHARED_WITH_TYPESCRIPT, eslint: "^9.0.0" });
	else { groupManifest(first.install, SOLE_GSLITE); renameSync(typescript, path.join(f.temp, "removed-typescript-link")); }
	const result = await removal.removeGlobalGslite({ ...f.options, expected: { owner: "pnpm", packageRoot: first.packageRoot, group: location.group } });
	assert.equal(result.status, "refused");
	assert.match(reasonOf(result), /identity or membership changed/);
	assert.deepEqual(runnerCalls(f), []);
	assert.ok(lstatSync(first.entry).isSymbolicLink() && lstatSync(first.packageRoot).isDirectory());
});

// A sole-member pnpm 11 group must also carry its verified group identity so a
// directory swapped at the same path while the prompt is open is refused.
test("sole pnpm 11 group replaced at the same path after consent is refused before the runner", async t => {
	const f = fixture(t), first = pnpm11Install(f);
	const location = await removal.locateGlobalGslite(f.options);
	assert.equal(location.status, "found");
	assert.ok(location.status === "found");
	if (location.status !== "found") return;
	assert.deepEqual(location.group?.otherMembers, []);
	const expected = { owner: "pnpm" as const, packageRoot: first.packageRoot, group: location.group };
	// Replace the install directory at the same path (new device/inode identity),
	// rebuilding an identical sole-member layout so the path and membership match.
	renameSync(first.install, path.join(f.temp, "original-install"));
	const parts = ["pnpm", "global", "v11", "1234-0123456789abcdef-0"];
	groupManifest(f.dir(...parts));
	const parent = f.dir(...parts, "node_modules", "@zhalker");
	f.dir(...parts, "node_modules", ".pnpm");
	const packageRoot = f.dir(...parts, "node_modules", ".pnpm", "@zhalker+gslite@github+fixture", "node_modules", "@zhalker", "gslite");
	symlinkSync(packageRoot, path.join(parent, "gslite"), first.linkType);
	const result = await removal.removeGlobalGslite({ ...f.options, expected });
	assert.equal(result.status, "refused");
	assert.match(reasonOf(result), /identity or membership changed/);
	assert.deepEqual(runnerCalls(f), []);
});

test("unchanged sole pnpm 11 group with bound consent is removed", async t => {
	const f = fixture(t), first = pnpm11Install(f);
	const location = await removal.locateGlobalGslite(f.options);
	assert.equal(location.status, "found");
	assert.ok(location.status === "found");
	if (location.status !== "found") return;
	assert.deepEqual(location.group?.otherMembers, []);
	assert.equal(typeof location.group?.identity, "string");
	f.setHandler((command, args) => {
		if (command !== "pnpm") return;
		if (args[0] === "root") return { stdout: first.root + "\n" };
		renameSync(first.entry, path.join(f.temp, "removed"));
		return undefined;
	});
	assert.deepEqual(await removal.removeGlobalGslite({ ...f.options, expected: { owner: "pnpm", packageRoot: first.packageRoot, group: location.group } }), { status: "removed" });
	assert.deepEqual(runnerCalls(f), [["pnpm", ["remove", "-g", "@zhalker/gslite"]]]);
});

test("sole pnpm 11 group that becomes shared after consent is refused before the runner", async t => {
	const f = fixture(t), first = pnpm11Install(f);
	const location = await removal.locateGlobalGslite(f.options);
	assert.equal(location.status, "found");
	assert.ok(location.status === "found");
	if (location.status !== "found") return;
	assert.deepEqual(location.group?.otherMembers, []);
	groupManifest(first.install, SHARED_WITH_TYPESCRIPT);
	const typescript = path.join(first.store, "typescript@5.9.0", "node_modules", "typescript");
	mkdirSync(typescript, { recursive: true });
	symlinkSync(typescript, path.join(first.install, "node_modules", "typescript"), first.linkType);
	const result = await removal.removeGlobalGslite({ ...f.options, expected: { owner: "pnpm", packageRoot: first.packageRoot, group: location.group } });
	assert.equal(result.status, "refused");
	assert.match(reasonOf(result), /identity or membership changed/);
	assert.deepEqual(runnerCalls(f), []);
});

test("pnpm 11 group manifest with a control-character member name refuses without echoing the raw name", async t => {
	const f = fixture(t), first = pnpm11Install(f, "first", true, null);
	writeFileSync(first.manifest, '{"dependencies":{"@zhalker/gslite":"1","evil\\u001b[2m":"1"}}');
	const location = await removal.locateGlobalGslite(f.options);
	assert.equal(location.status, "unverified");
	const reason = reasonOf(location);
	assert.match(reason, /invalid or unsafe package name/);
	assert.ok(!reason.includes("\u001b"), "must not echo the raw control character");
	assert.ok(!reason.includes("evil"), "must not echo the raw untrusted name");
	assert.deepEqual(runnerCalls(f), []);
});

test("pnpm 11 fixture models the upstream sole-member manifest; discovery and removal-time proof never alter it", async t => {
	const f = fixture(t), first = pnpm11Install(f);
	assert.equal(readFileSync(first.manifest, "utf8"), '{\n  "dependencies": {\n    "@zhalker/gslite": "github:zhalker/gslite#fixture"\n  }\n}\n');
	const before = readFileSync(first.manifest);
	const group = foundSoleGroup(await removal.locateGlobalGslite(f.options), first.install, first.packageRoot);
	foundSoleGroup(await removal.ownerOfPackageRoot({ ...f.options, packageRoot: first.packageRoot }), first.install, first.packageRoot);
	assert.deepEqual(readFileSync(first.manifest), before);
	f.setHandler((command, args) => {
		if (command !== "pnpm") return;
		if (args[0] === "root") return { stdout: first.root + "\n" };
		assert.deepEqual(readFileSync(first.manifest), before);
		renameSync(first.entry, path.join(f.temp, "removed"));
	});
	assert.deepEqual(await removal.removeGlobalGslite({ ...f.options, expected: { owner: "pnpm" as const, packageRoot: first.packageRoot, group } }), { status: "removed" });
	assert.deepEqual(f.calls.filter(call => call.args[0] !== "root").map(call => [call.command, call.args]), [["pnpm", ["remove", "-g", "@zhalker/gslite"]]]);
});

const manifestCases: Record<string, [RegExp, string | Buffer | ((file: string, f: ReturnType<typeof fixture>) => void)]> = {
	missing: [/is missing/, () => undefined],
	malformed: [/is not valid JSON/, "{"],
	bom: [/is not valid JSON/, `\uFEFF${groupManifestText(SOLE_GSLITE)}`],
	"top-level array": [/is not a JSON object/, "[]"],
	"top-level null": [/is not a JSON object/, "null"],
	"no dependencies": [/has no dependencies object/, '{"name":"group"}'],
	"dependencies array": [/has no dependencies object/, '{"dependencies":["@zhalker/gslite"]}'],
	"dependencies null": [/has no dependencies object/, '{"dependencies":null}'],
	"dependency number": [/invalid or empty version spec/, '{"dependencies":{"@zhalker/gslite":1}}'],
	"dependency empty spec": [/invalid or empty version spec/, '{"dependencies":{"@zhalker/gslite":""}}'],
	"empty dependencies": [/does not declare @zhalker\/gslite as a direct dependency/, '{"dependencies":{}}'],
	"other package only": [/does not declare @zhalker\/gslite as a direct dependency/, '{"dependencies":{"typescript":"^5.9.0"}}'],
	"different case name": [/does not declare @zhalker\/gslite as a direct dependency/, '{"dependencies":{"@ZHALKER/GSLITE":"1.0.0"}}'],
	"proto trap member": [/invalid or unsafe package name/, '{"dependencies":{"__proto__":{"typescript":"1"},"@zhalker/gslite":"1"}}'],
	"control-character member name": [/invalid or unsafe package name/, '{"dependencies":{"@zhalker/gslite":"1","evil\\u001b[2m":"1"}}'],
	"proto trap top level": [/has no dependencies object/, '{"__proto__":{"dependencies":{"@zhalker/gslite":"1"}}}'],
	"duplicate dependencies key": [/has duplicate keys/, '{"dependencies":{"typescript":"1"},"dependencies":{"@zhalker/gslite":"1"}}'],
	"escaped duplicate key": [/has duplicate keys/, '{"dependencies":{"typescript":"1"},"dependenc\\u0069es":{"@zhalker/gslite":"1"}}'],
	"duplicate member": [/has duplicate keys/, '{"dependencies":{"@zhalker/gslite":"1","@zhalker/gslite":"2"}}'],
	"optional dependency": [/declares optionalDependencies/, '{"dependencies":{"@zhalker/gslite":"1"},"optionalDependencies":{"typescript":"1"}}'],
	"dev dependency": [/declares devDependencies/, '{"dependencies":{"@zhalker/gslite":"1"},"devDependencies":{"typescript":"1"}}'],
	"invalid utf-8": [/cannot be read safely/, Buffer.from([0x7b, 0x22, 0x64, 0xff, 0x22, 0x3a, 0x31, 0x7d])],
	oversize: [/larger than 65536 bytes/, `${groupManifestText(SOLE_GSLITE)}${" ".repeat(64 * 1024)}`],
	directory: [/is not a regular file/, file => mkdirSync(file)],
	"linked manifest": [/is not a regular file/, (file, f) => {
		const elsewhere = path.join(f.dir("elsewhere"), "package.json");
		writeFileSync(elsewhere, groupManifestText(SOLE_GSLITE));
		symlinkSync(elsewhere, file, "file");
	}],
};
for (const [name, [detail, content]] of Object.entries(manifestCases)) test(`pnpm 11 group manifest ${name}: refused before the removal runner`, async t => {
	const f = fixture(t), first = pnpm11Install(f, "first", true, null);
	if (typeof content === "function") content(first.manifest, f);
	else writeFileSync(first.manifest, content);
	const snapshot = () => { try { const stat = lstatSync(first.manifest); return [stat.isFile(), stat.isDirectory(), stat.isSymbolicLink(), stat.isFile() ? readFileSync(first.manifest).toString("base64") : ""]; } catch { return "missing"; } };
	const before = snapshot();
	await assertGroupRefused(f, f.options, first, detail);
	assert.deepEqual(snapshot(), before);
});

for (const mode of ["unreadable", "no-reader"] as const) test(`pnpm 11 group manifest ${mode} filesystem: refused before the removal runner`, async t => {
	const f = fixture(t), first = pnpm11Install(f);
	const { readFileNoFollow: _reader, ...legacy } = nodeFs;
	const fs = mode === "no-reader" ? legacy : { ...nodeFs, readFileNoFollow: () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); } };
	const before = readFileSync(first.manifest);
	await assertGroupRefused(f, { ...f.options, fs }, first, mode === "no-reader" ? /cannot be read safely$|cannot be read safely;/ : /cannot be read safely: denied/);
	assert.deepEqual(readFileSync(first.manifest), before);
});

for (const when of ["after-discovery", "during-removal-probe", "final-recheck"] as const) test(`pnpm 11 group membership changed ${when}: refused before the removal runner`, async t => {
	const f = fixture(t), first = pnpm11Install(f);
	let reads = 0;
	const fs = { ...nodeFs, readFileNoFollow(file: string, maxBytes: number) {
		if (samePathCase(file, first.manifest)) reads++;
		return when === "final-recheck" && reads >= 3 ? groupManifestText(SHARED_WITH_TYPESCRIPT) : nodeFs.readFileNoFollow(file, maxBytes);
	} };
	const options = { ...f.options, fs };
	const group = foundSoleGroup(await removal.locateGlobalGslite(options), first.install, first.packageRoot);
	if (when === "after-discovery") writeFileSync(first.manifest, groupManifestText(SHARED_WITH_TYPESCRIPT));
	f.setHandler((command, args) => {
		if (command !== "pnpm") return;
		if (args[0] !== "root") { renameSync(first.entry, path.join(f.temp, "removed")); return; }
		if (when === "during-removal-probe" && f.calls.length > 2) writeFileSync(first.manifest, groupManifestText(SHARED_WITH_TYPESCRIPT));
		return { stdout: first.root + "\n" };
	});
	const result = await removal.removeGlobalGslite({ ...options, expected: { owner: "pnpm" as const, packageRoot: first.packageRoot, group } });
	assert.equal(result.status, "refused");
	assert.match(result.status === "refused" ? result.reason : "", /identity or membership changed/);
	assert.deepEqual(f.calls.map(call => call.args[0]), ["root", "root", "root", "root"]);
	assert.ok(lstatSync(first.entry).isSymbolicLink() && lstatSync(first.packageRoot).isDirectory());
	assert.equal(readFileSync(first.manifest, "utf8"), groupManifestText(when === "final-recheck" ? SOLE_GSLITE : SHARED_WITH_TYPESCRIPT));
	if (when === "final-recheck") assert.equal(reads, 6);
});

function samePathCase(a: string, b: string) {
	return process.platform === "win32" ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);
}

/** Byte-level snapshot (types, link targets, file bytes) of a fixture tree. */
function tree(root: string): string[] {
	const out: string[] = [];
	const walk = (dir: string) => {
		for (const name of readdirSync(dir).sort()) {
			const file = path.join(dir, name), stat = lstatSync(file), rel = path.relative(root, file);
			if (stat.isSymbolicLink()) out.push(`${rel} -> ${readlinkSync(file)}`);
			else if (stat.isDirectory()) { out.push(`${rel}${path.sep}`); walk(file); }
			else out.push(`${rel} ${readFileSync(file).toString("base64")}`);
		}
	};
	walk(root);
	return out;
}
const runnerCalls = (f: ReturnType<typeof fixture>) => f.calls.filter(call => call.args[0] !== "root").map(call => [call.command, call.args]);
const reasonOf = (value: { status: string; reason?: string }) => value.status === "unverified" || value.status === "refused" ? value.reason ?? "" : "";

// Finding 1: pnpm removes the whole group directory, so a sole-member manifest
// is not enough: any direct entry that is not pnpm-owned metadata of a group
// holding only @zhalker/gslite makes the group unverified.
const unlistedContent: Record<string, (first: ReturnType<typeof pnpm11Install>, f: ReturnType<typeof fixture>) => void> = {
	"unlisted node_modules/typescript": first => {
		const typescript = path.join(first.store, "typescript@5.9.0", "node_modules", "typescript");
		mkdirSync(typescript, { recursive: true });
		writeFileSync(path.join(typescript, "package.json"), '{"name":"typescript"}\n');
		symlinkSync(typescript, path.join(first.install, "node_modules", "typescript"), first.linkType);
	},
	"second @scope package": first => {
		const tool = path.join(first.install, "node_modules", "@other", "tool");
		mkdirSync(tool, { recursive: true });
		writeFileSync(path.join(tool, "package.json"), '{"name":"@other/tool"}\n');
	},
	"sibling package in the @zhalker scope": first => { mkdirSync(path.join(first.install, "node_modules", "@zhalker", "other")); },
	"group-root user file": first => { writeFileSync(path.join(first.install, "notes.txt"), "user notes\n"); },
	"group-root user directory": first => {
		mkdirSync(path.join(first.install, "my-work"));
		writeFileSync(path.join(first.install, "my-work", "draft.md"), "draft\n");
	},
	"node_modules/.ignored foreign packages": first => { mkdirSync(path.join(first.install, "node_modules", ".ignored", "left-pad"), { recursive: true }); },
	"linked pnpm-lock.yaml": (first, f) => {
		const elsewhere = path.join(f.dir("elsewhere"), "pnpm-lock.yaml");
		writeFileSync(elsewhere, "lockfileVersion: '9.0'\n");
		symlinkSync(elsewhere, path.join(first.install, "pnpm-lock.yaml"), "file");
	},
};
for (const [name, add] of Object.entries(unlistedContent)) test(`pnpm 11 sole-member manifest with ${name}: unverified, no runner, no bytes changed`, async t => {
	const f = fixture(t), first = pnpm11Install(f);
	add(first, f);
	const before = tree(f.temp);
	const location = await removal.locateGlobalGslite(f.options);
	assert.equal(location.status, "unverified");
	assert.match(reasonOf(location), /pnpm 11 global install group .+ contains unexpected /);
	assert.equal((await removal.ownerOfPackageRoot({ ...f.options, packageRoot: first.packageRoot })).status, "unverified");
	const result = await removal.removeGlobalGslite({ ...f.options, expected: { owner: "pnpm", packageRoot: first.packageRoot } });
	assert.equal(result.status, "refused");
	assert.match(reasonOf(result), /contains unexpected /);
	assert.deepEqual(runnerCalls(f), []);
	assert.deepEqual(tree(f.temp), before);
});

test("pnpm 11 group with only pnpm-owned metadata stays found and removable", async t => {
	const f = fixture(t), first = pnpm11Install(f);
	writeFileSync(path.join(first.install, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
	writeFileSync(path.join(first.install, "pnpm-workspace.yaml"), "allowBuilds:\n  '@zhalker/gslite': true\n");
	writeFileSync(path.join(first.install, "node_modules", ".modules.yaml"), "layoutVersion: 5\n");
	writeFileSync(path.join(first.install, "node_modules", ".pnpm-workspace-state-v1.json"), "{}\n");
	mkdirSync(path.join(first.install, "node_modules", ".bin"));
	writeFileSync(path.join(first.install, "node_modules", ".bin", "gslite"), "#!/bin/sh\n");
	writeFileSync(path.join(first.store, "lock.yaml"), "lockfileVersion: '9.0'\n");
	const group = foundSoleGroup(await removal.locateGlobalGslite(f.options), first.install, first.packageRoot);
	f.setHandler((command, args) => {
		if (command !== "pnpm") return;
		if (args[0] === "root") return { stdout: first.root + "\n" };
		renameSync(first.entry, path.join(f.temp, "removed"));
	});
	assert.deepEqual(await removal.removeGlobalGslite({ ...f.options, expected: { owner: "pnpm" as const, packageRoot: first.packageRoot, group } }), { status: "removed" });
	assert.deepEqual(runnerCalls(f), [["pnpm", ["remove", "-g", "@zhalker/gslite"]]]);
});

// Finding 2: the group directory identity and the complete topology are
// re-proven around the manifest read and right before the runner.
for (const mode of ["install-swap", "entry-retarget", "store-retarget"] as const) for (const point of ["first", "last"] as const) test(`pnpm 11 ${mode} during the ${point} manifest read of removal: refused before the runner`, async t => {
	const f = fixture(t), first = pnpm11Install(f);
	// The second group only supplies a package root for entry-retarget; its
	// manifest must NOT declare gslite, or the missing-entry proof would (correctly)
	// fail closed before the mutation this test is exercising can run.
	const second = pnpm11Install(f, "second", false, { typescript: "^5.9.0" });
	let reads = 0, at = 0, after: string[] | undefined;
	const mutate = () => {
		if (mode === "install-swap") {
			renameSync(first.install, path.join(f.temp, "original-install"));
			mkdirSync(first.install);
			groupManifest(first.install);
			mkdirSync(first.packageRoot, { recursive: true });
			mkdirSync(path.dirname(first.entry), { recursive: true });
			symlinkSync(first.packageRoot, first.entry, first.linkType);
		} else if (mode === "entry-retarget") {
			renameSync(first.entry, path.join(f.temp, "old-entry"));
			symlinkSync(second.packageRoot, first.entry, first.linkType);
		} else {
			renameSync(first.store, path.join(f.temp, "old-store"));
			const foreign = path.join(f.dir("foreign"), ".pnpm");
			mkdirSync(path.join(foreign, path.relative(first.store, first.packageRoot)), { recursive: true });
			symlinkSync(foreign, first.store, first.linkType);
		}
		after = tree(f.temp);
	};
	const fs = { ...nodeFs, readFileNoFollow(file: string, maxBytes: number) {
		if (samePathCase(file, first.manifest) && ++reads === at) mutate();
		return nodeFs.readFileNoFollow(file, maxBytes);
	} };
	const group = foundSoleGroup(await removal.locateGlobalGslite(f.options), first.install, first.packageRoot);
	const expected = { owner: "pnpm" as const, packageRoot: first.packageRoot, group };
	// Dry run without mutation counts the manifest reads up to the runner (whose
	// fixture deletes nothing), so "last" is the final pre-runner recheck.
	assert.equal((await removal.removeGlobalGslite({ ...f.options, fs, expected })).status, "failed");
	assert.deepEqual(runnerCalls(f), [["pnpm", ["remove", "-g", "@zhalker/gslite"]]]);
	at = point === "first" ? 1 : reads;
	reads = 0;
	f.calls.length = 0;
	const result = await removal.removeGlobalGslite({ ...f.options, fs, expected });
	assert.equal(result.status, "refused", JSON.stringify(result));
	assert.ok(after !== undefined && reads >= at, "the mutation was injected at the intended read");
	assert.deepEqual(runnerCalls(f), []);
	assert.deepEqual(tree(f.temp), after);
});

// Finding 3: a PNPM_HOME alias is resolved by pnpm when it runs, not when
// GSLite verified it, so pnpm 11 groups are never removed through an alias.
for (const mode of ["alias", "alias-retargeted-before-runner"] as const) test(`pnpm 11 PNPM_HOME ${mode}: unverified, no runner, no bytes changed`, async t => {
	const f = fixture(t), first = pnpm11Install(f);
	const alias = path.join(f.temp, "pnpm-home-alias");
	symlinkSync(f.pnpmHome, alias, first.linkType);
	const otherParts = ["other-pnpm", "global", "v11", "1234-0123456789abcdef-0"];
	const other = f.dir(...otherParts);
	groupManifest(other, SHARED_WITH_TYPESCRIPT);
	const otherPackage = f.dir(...otherParts, "node_modules", ".pnpm", "@zhalker+gslite@github+fixture", "node_modules", "@zhalker", "gslite");
	symlinkSync(otherPackage, path.join(f.dir(...otherParts, "node_modules", "@zhalker"), "gslite"), first.linkType);
	let reads = 0, at = 0, after = tree(f.temp);
	const fs = { ...nodeFs, readFileNoFollow(file: string, maxBytes: number) {
		if (samePathCase(file, first.manifest) && ++reads === at) {
			renameSync(alias, path.join(f.temp, "old-alias"));
			symlinkSync(f.dir("other-pnpm"), alias, first.linkType);
			after = tree(f.temp);
		}
		return nodeFs.readFileNoFollow(file, maxBytes);
	} };
	const options = { ...f.options, fs, env: { ...f.options.env, PNPM_HOME: alias } };
	if (mode === "alias-retargeted-before-runner") {
		// Dry run (its runner fixture deletes nothing) counts the manifest reads
		// before the runner; the alias is then retargeted at the last one.
		await removal.removeGlobalGslite({ ...options, expected: { owner: "pnpm", packageRoot: first.packageRoot } });
		at = reads;
		reads = 0;
		f.calls.length = 0;
	}
	if (mode === "alias") {
		const location = await removal.locateGlobalGslite(options);
		assert.equal(location.status, "unverified");
		assert.match(reasonOf(location), /PNPM_HOME .+ is a link/);
	}
	const result = await removal.removeGlobalGslite({ ...options, expected: { owner: "pnpm", packageRoot: first.packageRoot } });
	assert.equal(result.status, "refused", JSON.stringify(result));
	assert.match(reasonOf(result), /PNPM_HOME .+ is a link/);
	assert.deepEqual(runnerCalls(f), []);
	assert.deepEqual(tree(f.temp), after);
});

test("pre-v11 flat pnpm layout keeps PNPM_HOME alias removal with the unchanged manager env", async t => {
	const f = fixture(t), packageRoot = f.packageAt("pnpm"), alias = path.join(f.temp, "pnpm-alias");
	symlinkSync(f.pnpmHome, alias, process.platform === "win32" ? "junction" : "dir");
	const options = { ...f.options, env: { ...f.options.env, PNPM_HOME: alias } };
	f.setHandler((_command, args) => { if (args[0] !== "root") renameSync(packageRoot, path.join(f.temp, "removed")); return undefined; });
	assert.deepEqual(await removal.removeGlobalGslite({ ...options, expected: { owner: "pnpm", packageRoot } }), { status: "removed" });
	assert.deepEqual(runnerCalls(f), [["pnpm", ["remove", "-g", "@zhalker/gslite"]]]);
	assert.equal(f.calls[2].options.env, options.env);
});

// Finding 4: grouped semantics are not inferred only from the `global/v11`
// spelling: any v11 root gets the group proof, and other roots whose layout is
// not a pre-v11 `node_modules` root (v12+, or below a v11 directory) are refused.
function sharedGroup(f: ReturnType<typeof fixture>, parts: string[]) {
	const install = f.dir(...parts);
	groupManifest(install, SHARED_WITH_TYPESCRIPT);
	const packageRoot = f.dir(...parts, "node_modules", ".pnpm", "@zhalker+gslite@github+fixture", "node_modules", "@zhalker", "gslite");
	const typescript = f.dir(...parts, "node_modules", ".pnpm", "typescript@5.9.0", "node_modules", "typescript");
	const kind = process.platform === "win32" ? "junction" : "dir";
	symlinkSync(packageRoot, path.join(f.dir(...parts, "node_modules", "@zhalker"), "gslite"), kind);
	symlinkSync(typescript, path.join(install, "node_modules", "typescript"), kind);
	return { install, packageRoot };
}
for (const mode of ["custom-v11-stray-direct", "future-v12-direct", "group-modules-root"] as const) test(`pnpm layout ${mode} cannot fall through to flat semantics`, async t => {
	const f = fixture(t);
	let root: string, packageRoot: string;
	if (mode === "custom-v11-stray-direct") {
		root = f.dir("pnpm", "custom-global", "v11");
		sharedGroup(f, ["pnpm", "custom-global", "v11", "1234-0123456789abcdef-0"]);
		packageRoot = f.dir("pnpm", "custom-global", "v11", "@zhalker", "gslite");
	} else if (mode === "future-v12-direct") {
		root = f.dir("pnpm", "global", "v12");
		packageRoot = f.dir("pnpm", "global", "v12", "@zhalker", "gslite");
	} else {
		const group = sharedGroup(f, ["pnpm", "global", "v11", "1234-0123456789abcdef-0"]);
		root = path.join(group.install, "node_modules");
		packageRoot = group.packageRoot;
	}
	writeFileSync(path.join(packageRoot, "package.json"), '{"name":"@zhalker/gslite"}\n');
	f.setHandler(command => command === "pnpm" ? { stdout: root + "\n" } : undefined);
	const before = tree(f.temp);
	assert.equal((await removal.locateGlobalGslite(f.options)).status, "unverified");
	assert.equal((await removal.ownerOfPackageRoot({ ...f.options, packageRoot })).status, "unverified");
	assert.equal((await removal.removeGlobalGslite({ ...f.options, expected: { owner: "pnpm", packageRoot } })).status, "refused");
	assert.deepEqual(runnerCalls(f), []);
	assert.deepEqual(tree(f.temp), before);
});

test("a sole-member pnpm 11 group under a custom global directory gets the same group proof", async t => {
	const f = fixture(t);
	const root = f.dir("pnpm", "custom-global", "v11"), parts = ["pnpm", "custom-global", "v11", "1234-0123456789abcdef-0"];
	groupManifest(f.dir(...parts));
	const packageRoot = f.dir(...parts, "node_modules", ".pnpm", "@zhalker+gslite@github+fixture", "node_modules", "@zhalker", "gslite");
	symlinkSync(packageRoot, path.join(f.dir(...parts, "node_modules", "@zhalker"), "gslite"), process.platform === "win32" ? "junction" : "dir");
	f.setHandler(command => command === "pnpm" ? { stdout: root + "\n" } : undefined);
	foundSoleGroup(await removal.locateGlobalGslite(f.options), f.dir(...parts), packageRoot);
	assert.deepEqual(runnerCalls(f), []);
});

test("an unknown pnpm layout without a candidate does not block a verified npm installation", async t => {
	const f = fixture(t), packageRoot = f.packageAt("npm"), root = f.dir("pnpm", "global", "v12");
	f.setHandler(command => command === "pnpm" ? { stdout: root + "\n" } : undefined);
	assert.deepEqual(await removal.locateGlobalGslite(f.options), { status: "found", owner: "npm", packageRoot });
});

// Finding 5: a failed pnpm removal warns of a possibly partial removal and keeps
// the bundled launcher, but never recommends the whole-group pnpm command.
const PNPM_FAILURE = "could not remove the global @zhalker/gslite with pnpm; it may be partially removed. The bundled GSLite launcher stays installed. No pnpm removal command is suggested: pnpm 11 removes a whole global install group, so check which packages share that group before removing anything manually";
test("pnpm 11 failed removal detail warns of partial removal without the pnpm remove -g command", async t => {
	const f = fixture(t), first = pnpm11Install(f);
	const group = foundSoleGroup(await removal.locateGlobalGslite(f.options), first.install, first.packageRoot);
	f.setHandler((command, args) => {
		if (command !== "pnpm") return;
		return args[0] === "root" ? { stdout: first.root + "\n" } : { code: 1, stderr: "manager detail" };
	});
	const result = await removal.removeGlobalGslite({ ...f.options, expected: { owner: "pnpm", packageRoot: first.packageRoot, group } });
	assert.equal(result.status, "failed");
	assert.equal(result.status === "failed" ? result.detail : "", `${PNPM_FAILURE}\nexit 1: manager detail`);
	assert.ok(!(result.status === "failed" ? result.detail : "").includes("pnpm remove -g @zhalker/gslite"));
});

// T6 S2/S3/S6/S7: pnpm 11 `remove -g` selects install groups by the group root
// package.json `dependencies`, not by the presence of the node_modules link. A
// second hash-linked group whose manifest declares @zhalker/gslite but whose
// link is missing would still be removed (with its other members), so discovery
// and the pre-runner recheck must never skip it.
function pnpm11OtherMember(second: ReturnType<typeof pnpm11Install>) {
	const typescript = path.join(second.store, "typescript@5.9.0", "node_modules", "typescript");
	mkdirSync(typescript, { recursive: true });
	symlinkSync(typescript, path.join(second.install, "node_modules", "typescript"), second.linkType);
}

test("pnpm 11 second group declaring gslite with a missing entry refuses discovery and removal without mutation", async t => {
	const f = fixture(t), first = pnpm11Install(f);
	// A DISTINCT hash-linked group whose root manifest declares gslite + typescript
	// but whose node_modules/@zhalker/gslite entry is missing.
	const second = pnpm11Install(f, "second", false, SHARED_WITH_TYPESCRIPT);
	pnpm11OtherMember(second);
	const before = tree(f.temp);
	const location = await removal.locateGlobalGslite(f.options);
	assert.equal(location.status, "unverified");
	assert.match(reasonOf(location), /declares @zhalker\/gslite but its node_modules entry is missing/);
	assert.equal((await removal.ownerOfPackageRoot({ ...f.options, packageRoot: first.packageRoot })).status, "unverified");
	const result = await removal.removeGlobalGslite({ ...f.options, expected: { owner: "pnpm", packageRoot: first.packageRoot } });
	assert.equal(result.status, "refused");
	assert.match(reasonOf(result), /declares @zhalker\/gslite but its node_modules entry is missing/);
	assert.deepEqual(runnerCalls(f), []);
	assert.deepEqual(tree(f.temp), before);
});

test("pnpm 11 unrelated group (manifest without gslite) is skipped without blocking the valid group", async t => {
	const f = fixture(t), first = pnpm11Install(f);
	// A valid second group whose manifest does not declare gslite and whose gslite
	// entry is missing: provably unrelated, so it must be skipped, not refused.
	const second = pnpm11Install(f, "second", false, { typescript: "^5.9.0" });
	pnpm11OtherMember(second);
	const before = readFileSync(first.manifest);
	const group = foundSoleGroup(await removal.locateGlobalGslite(f.options), first.install, first.packageRoot);
	assert.deepEqual(readFileSync(first.manifest), before);
	f.setHandler((command, args) => {
		if (command !== "pnpm") return;
		if (args[0] === "root") return { stdout: first.root + "\n" };
		renameSync(first.entry, path.join(f.temp, "removed"));
	});
	assert.deepEqual(await removal.removeGlobalGslite({ ...f.options, expected: { owner: "pnpm", packageRoot: first.packageRoot, group } }), { status: "removed" });
	assert.deepEqual(runnerCalls(f), [["pnpm", ["remove", "-g", "@zhalker/gslite"]]]);
});

test("pnpm 11 group with a missing manifest (gslite entry missing) fails closed instead of being skipped", async t => {
	const f = fixture(t), first = pnpm11Install(f);
	const second = pnpm11Install(f, "second", false, null); // no manifest written
	const before = tree(f.temp);
	const location = await removal.locateGlobalGslite(f.options);
	assert.equal(location.status, "unverified");
	assert.match(reasonOf(location), /group manifest .+ is missing/);
	const result = await removal.removeGlobalGslite({ ...f.options, expected: { owner: "pnpm", packageRoot: first.packageRoot } });
	assert.equal(result.status, "refused");
	assert.deepEqual(runnerCalls(f), []);
	assert.deepEqual(tree(f.temp), before);
});

test("pnpm 11 second group declaring gslite appearing before removal recheck refuses before the runner", async t => {
	const f = fixture(t), first = pnpm11Install(f);
	const group = foundSoleGroup(await removal.locateGlobalGslite(f.options), first.install, first.packageRoot);
	// A second gslite-declaring group appears after discovery but before removal.
	const second = pnpm11Install(f, "second", false, SHARED_WITH_TYPESCRIPT);
	pnpm11OtherMember(second);
	const before = tree(f.temp);
	f.setHandler((command, args) => {
		if (command !== "pnpm") return;
		if (args[0] === "root") return { stdout: first.root + "\n" };
		renameSync(first.entry, path.join(f.temp, "removed"));
	});
	const result = await removal.removeGlobalGslite({ ...f.options, expected: { owner: "pnpm", packageRoot: first.packageRoot, group } });
	assert.equal(result.status, "refused");
	assert.match(reasonOf(result), /declares @zhalker\/gslite but its node_modules entry is missing/);
	assert.deepEqual(runnerCalls(f), []);
	assert.deepEqual(tree(f.temp), before);
});
