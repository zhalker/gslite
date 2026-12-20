import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

function pnpm11Install(f: ReturnType<typeof fixture>, label: "first" | "second" = "first", linkEntry = true) {
	const parts = ["pnpm", "global", "v11", label === "first" ? "1234-0123456789abcdef-0" : "5678-fedcba9876543210-0"];
	const root = f.dir("pnpm", "global", "v11");
	const install = f.dir(...parts);
	const parent = f.dir(...parts, "node_modules", "@zhalker");
	const store = f.dir(...parts, "node_modules", ".pnpm");
	const packageRoot = f.dir(...parts, "node_modules", ".pnpm", "@zhalker+gslite@github+fixture", "node_modules", "@zhalker", "gslite");
	const entry = path.join(parent, "gslite");
	const alias = path.join(root, (label === "first" ? "a" : "b").repeat(64));
	const linkType: "junction" | "dir" = process.platform === "win32" ? "junction" : "dir";
	symlinkSync(install, alias, linkType);
	if (linkEntry) symlinkSync(packageRoot, entry, linkType);
	f.setHandler(command => command === "pnpm" ? { stdout: root + "\n" } : undefined);
	return { root, install, store, packageRoot, entry, alias, linkType };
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
	assert.equal(removal.globalRemovalFailureMessage(owner), `could not remove the global @zhalker/gslite with ${owner}; it may be partially removed. The bundled GSLite launcher stays installed. Remove it manually with: ${display}`);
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
	const expected = { owner: "pnpm" as const, packageRoot: first.packageRoot };
	assert.ok(lstatSync(first.alias).isSymbolicLink());
	assert.equal(realpathSync.native(first.alias), first.install);
	assert.ok(lstatSync(first.install).isDirectory() && !lstatSync(first.install).isSymbolicLink());
	assert.ok(lstatSync(first.entry).isSymbolicLink());
	assert.equal(realpathSync.native(path.join(first.alias, "node_modules", "@zhalker", "gslite")), first.packageRoot);
	assert.deepEqual(await removal.locateGlobalGslite(f.options), { status: "found", ...expected });
	assert.deepEqual(await removal.ownerOfPackageRoot({ ...f.options, packageRoot: first.packageRoot }), { status: "found", ...expected });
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
	const result = await removal.removeGlobalGslite({ ...f.options, expected });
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
	assert.equal((await removal.locateGlobalGslite(f.options)).status, "unverified");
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
	symlinkSync(checkout, path.join(parent, "gslite"), process.platform === "win32" ? "junction" : "dir");
	f.setHandler(command => command === "pnpm" ? { stdout: root } : undefined);
	assert.notEqual((await removal.locateGlobalGslite(f.options)).status, "found");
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
	symlinkSync(packageRoot, path.join(parent, "gslite"), process.platform === "win32" ? "junction" : "dir");
	f.setHandler(command => command === "pnpm" ? { stdout: root } : undefined);
	assert.equal((await removal.locateGlobalGslite(f.options)).status, "unverified");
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
	symlinkSync(checkout, path.join(parent, "gslite"), process.platform === "win32" ? "junction" : "dir");
	f.setHandler(command => command === "pnpm" ? { stdout: root } : undefined);
	assert.equal((await removal.locateGlobalGslite(f.options)).status, "unverified");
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
	symlinkSync(pkg, path.join(scope, "gslite"), kind);
	symlinkSync(checkout, path.join(root, "a".repeat(64)), kind);
	f.setHandler(command => command === "pnpm" ? { stdout: root } : undefined);
	assert.notEqual((await removal.locateGlobalGslite(f.options)).status, "found");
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
	assert.equal((await removal.locateGlobalGslite(f.options)).status, "unverified");
	const expectedRoot = mode === "alias-chain" ? realpathSync.native(path.join(target, "node_modules", "@zhalker", "gslite")) : packageRoot;
	assert.equal((await removal.removeGlobalGslite({ ...f.options, expected: { owner: "pnpm", packageRoot: expectedRoot } })).status, "refused");
	assert.ok(f.calls.every(call => call.args[0] === "root"));
	assert.ok(lstatSync(packageRoot).isDirectory());
});

for (const mode of ["node_modules", "store-intermediate", "entry-scope"] as const) test(`pnpm 11 refuses linked ${mode}, including on the removal recheck`, async t => {
	const f = fixture(t), first = pnpm11Install(f);
	const expected = { owner: "pnpm" as const, packageRoot: first.packageRoot };
	assert.deepEqual(await removal.locateGlobalGslite(f.options), { status: "found", ...expected });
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
	assert.equal((await removal.locateGlobalGslite(f.options)).status, "unverified");
	assert.equal((await removal.removeGlobalGslite({ ...f.options, expected: { owner: "pnpm", packageRoot: resolved } })).status, "refused");
	assert.ok(f.calls.every(call => call.args[0] === "root"));
	assert.ok(lstatSync(resolved).isDirectory());
});

test("pnpm 11 direct non-link install without a hash alias stays found", async t => {
	const f = fixture(t), first = pnpm11Install(f);
	renameSync(first.alias, path.join(f.temp, "unused-alias"));
	assert.deepEqual(await removal.locateGlobalGslite(f.options), { status: "found", owner: "pnpm", packageRoot: first.packageRoot });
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
	symlinkSync(install, path.join(root, "a".repeat(64)), "junction");
	symlinkSync(packageRoot, path.join(parent, "gslite"), "junction");
	f.setHandler(command => command === "pnpm" ? { stdout: root + "\n" } : undefined);
	const location = await removal.locateGlobalGslite(f.options);
	assert.equal(location.status, "found");
	assert.ok(location.status === "found" && location.owner === "pnpm" && location.packageRoot.toLowerCase() === packageRoot.toLowerCase());
});
