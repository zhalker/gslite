import assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import {
	planPathEntry, applyPathEntry, revertPathEntry, predictShadow,
	PATH_ENTRY_SCHEMA, PATH_ENTRY_CHANGED_MESSAGE, PATH_ENTRY_MANUAL_MESSAGE, PATH_ENTRY_POWERSHELL_SCRIPT,
	type PathEntryFs, type PathEntryInput, type PathEntryResult, type PowerShellRunner,
} from "../lib/gslite-path-entry.ts";

function fixture(t: TestContext) {
	const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "gslite-path-test-"));
	t.after(() => fs.rmSync(home, { recursive: true, force: true }));
	// POSIX launcher strings are virtual when this suite runs on Windows.
	const binDir = "/owned/bin";
	fs.mkdirSync(path.join(home, "bin"));
	const env = { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TEMP: home, TMP: home, PATH: "", SHELL: "/bin/bash" };
	const input = { platform: "linux", env, homeDir: home, binDir };
	return { home, binDir, env, input, receiptPath: path.join(home, "gslite", "path-entry.json") };
}
function profilePlan(input: PathEntryInput) {
	const plan = planPathEntry(input);
	assert.ok(plan.kind === "profile");
	return plan;
}
function changed(result: PathEntryResult) {
	assert.ok(result.status === "changed");
	return result;
}
function registryPlan() {
	const plan = planPathEntry({ platform: "win32", homeDir: "C:\\fixture", binDir: "C:\\fixture\\bin", env: { SystemRoot: "C:\\Windows", Path: "C:\\pnpm" } });
	assert.ok(plan.kind === "registry");
	return plan;
}
function runner(status = "added") {
	const calls: Parameters<PowerShellRunner>[] = [];
	const runPowerShell: PowerShellRunner = (...args) => { calls.push(args); return { status: 0, stdout: JSON.stringify({ status }), stderr: "" }; };
	return { calls, runPowerShell };
}

test("exact messages and passive/no-op plans never change files or invoke a child", (t) => {
	const f = fixture(t);
	assert.equal(PATH_ENTRY_CHANGED_MESSAGE, "Open a new terminal so it finds the owned `gslite` launcher.");
	assert.equal(PATH_ENTRY_MANUAL_MESSAGE, "Add this line to <file>, then open a new terminal: <line>");
	const noOp = planPathEntry({ ...f.input, env: { ...f.env, PATH: f.binDir } });
	assert.equal(noOp.kind, "none");
	assert.equal(applyPathEntry(noOp, { home: f.home }).status, "unchanged");
	assert.equal(fs.existsSync(f.receiptPath), false);
	assert.deepEqual(fs.readdirSync(f.home), ["bin"]);
});

test("profile selection, absolute overrides and exact shell lines", (t) => {
	const f = fixture(t);
	const zdot = path.join(f.home, "z");
	const config = path.join(f.home, "config");
	for (const [shell, platform, extra, relative, line] of [
		["/bin/zsh", "linux", {}, ".zshrc", `export PATH="${f.binDir}:$PATH" # gslite bundled install`],
		["/bin/zsh", "linux", { ZDOTDIR: zdot }, "z/.zshrc", `export PATH="${f.binDir}:$PATH" # gslite bundled install`],
		["/bin/zsh", "linux", { ZDOTDIR: "relative" }, ".zshrc", `export PATH="${f.binDir}:$PATH" # gslite bundled install`],
		["/bin/bash", "darwin", {}, ".bash_profile", `export PATH="${f.binDir}:$PATH" # gslite bundled install`],
		["/bin/bash", "linux", {}, ".bashrc", `export PATH="${f.binDir}:$PATH" # gslite bundled install`],
		["/bin/fish", "linux", {}, ".config/fish/conf.d/gslite.fish", `set -gx PATH '${f.binDir}' $PATH # gslite bundled install`],
		["/bin/fish", "linux", { XDG_CONFIG_HOME: config }, "config/fish/conf.d/gslite.fish", `set -gx PATH '${f.binDir}' $PATH # gslite bundled install`],
		["/bin/fish", "linux", { XDG_CONFIG_HOME: "relative" }, ".config/fish/conf.d/gslite.fish", `set -gx PATH '${f.binDir}' $PATH # gslite bundled install`],
		["/bin/dash", "linux", {}, ".profile", `export PATH="${f.binDir}:$PATH" # gslite bundled install`],
	] as const) {
		const plan = planPathEntry({ ...f.input, platform, env: { ...f.env, ...extra, SHELL: shell } });
		assert.deepEqual(plan, { kind: "profile", path: path.join(f.home, relative), line, create: true });
	}
	fs.writeFileSync(path.join(f.home, ".profile"), "profile\n");
	assert.equal(profilePlan({ ...f.input, platform: "darwin" }).path, path.join(f.home, ".profile"));
	fs.writeFileSync(path.join(f.home, ".bash_login"), "login\n");
	let plan = profilePlan({ ...f.input, platform: "darwin" });
	assert.equal(plan.path, path.join(f.home, ".bash_login"));
	fs.writeFileSync(path.join(f.home, ".bash_profile"), "preferred\n");
	plan = profilePlan({ ...f.input, platform: "darwin" });
	assert.equal(plan.path, path.join(f.home, ".bash_profile"));
	assert.equal(plan.create, false);
});

test("unsafe quoting, nonregular profiles and links are manual, without side effects", (t) => {
	const f = fixture(t);
	for (const suffix of ['"', "'", "$x", "`x`", "\n", ":other", "\\x", "\0"]) {
		const plan = planPathEntry({ ...f.input, binDir: f.binDir + suffix });
		assert.ok(plan.kind === "manual", JSON.stringify(suffix));
		assert.ok(plan.reason);
		assert.equal(applyPathEntry(plan, { home: f.home }).status, "manual");
	}
	fs.mkdirSync(path.join(f.home, ".bashrc"));
	assert.equal(planPathEntry(f.input).kind, "manual");
	// Fake lstat models links portably, without Windows symlink privileges.
	const linked = { ...fs, lstatSync: () => Object.assign(fs.lstatSync(f.home), { isSymbolicLink: () => true, isFile: () => false }) } satisfies PathEntryFs;
	assert.equal(planPathEntry({ ...f.input, fs: linked }).kind, "manual");
	assert.equal(fs.existsSync(f.receiptPath), false);
});

test("new profile, single-rename private receipt, and exact rollback deleting an empty created file", (t) => {
	const f = fixture(t);
	const plan = profilePlan(f.input);
	const renames: string[][] = [];
	const opens: Parameters<PathEntryFs["openSync"]>[] = [];
	const io = { ...fs, openSync: (...args: Parameters<PathEntryFs["openSync"]>) => { opens.push(args); return fs.openSync(...args); }, renameSync: (a: string, b: string) => { renames.push([a, b]); fs.renameSync(a, b); } };
	const result = changed(applyPathEntry(plan, { home: f.home, fs: io }));
	assert.equal(result.status, "changed");
	assert.equal(result.message, PATH_ENTRY_CHANGED_MESSAGE);
	assert.equal(fs.readFileSync(plan.path, "utf8"), plan.line + "\n");
	assert.ok(opens.some(([p, flags, mode]) => p === plan.path && flags === "wx" && mode === 0o644));
	assert.equal(renames.length, 1);
	assert.equal(renames[0][1], f.receiptPath);
	assert.equal(result.receipt.schema, "gslite.path-entry/v1");
	assert.equal(PATH_ENTRY_SCHEMA, "gslite.path-entry/v1");
	assert.deepEqual(JSON.parse(fs.readFileSync(f.receiptPath, "utf8")), result.receipt);
	assert.ok(opens.some(([p, flags, mode]) => p !== plan.path && flags === "wx" && mode === 0o600));
	if (process.platform !== "win32") assert.equal(fs.statSync(f.receiptPath).mode & 0o777, 0o600);
	assert.deepEqual(revertPathEntry(result.receipt, { fs: io }), { status: "removed" });
	assert.equal(fs.existsSync(plan.path), false);
});

test("append preserves existing bytes and mode; existing exact line is a no-op; rollback preserves concurrent edits", (t) => {
	const f = fixture(t);
	const target = path.join(f.home, ".bashrc");
	fs.writeFileSync(target, "# previous, no newline", { mode: 0o640 });
	const mode = fs.statSync(target).mode & 0o777;
	const plan = profilePlan(f.input);
	const opens: Parameters<PathEntryFs["openSync"]>[] = [];
	const io = { ...fs, openSync: (...args: Parameters<PathEntryFs["openSync"]>) => { opens.push(args); return fs.openSync(...args); } };
	const result = changed(applyPathEntry(plan, { home: f.home, fs: io }));
	assert.equal(fs.readFileSync(target, "utf8"), "# previous, no newline\n" + plan.line + "\n");
	const opened = opens.find(([p, flags]) => p === target && typeof flags === "number" && (flags & fs.constants.O_APPEND));
	assert.ok(opened && typeof opened[1] === "number");
	assert.ok((opened[1] & fs.constants.O_APPEND) !== 0);
	assert.equal(opened[1] & (fs.constants.O_NOFOLLOW ?? 0), fs.constants.O_NOFOLLOW ?? 0);
	assert.equal(fs.statSync(target).mode & 0o777, mode);
	assert.equal(planPathEntry(f.input).kind, "none");
	fs.appendFileSync(target, "# concurrent\n");
	assert.deepEqual(revertPathEntry(result.receipt, {}), { status: "removed" });
	// Our line goes; the separator stays because the concurrent line after it needs it.
	assert.equal(fs.readFileSync(target, "utf8"), "# previous, no newline\n# concurrent\n");
	assert.equal(fs.statSync(target).mode & 0o777, mode);
	assert.equal(revertPathEntry(result.receipt, {}).status, "kept");
});

test("legacy receipts never guess ownership of an unrecorded separator", (t) => {
	const f = fixture(t);
	const target = path.join(f.home, ".bashrc");
	fs.writeFileSync(target, "# previous, no newline");
	const plan = profilePlan(f.input);
	const { receipt } = changed(applyPathEntry(plan, { home: f.home }));
	assert.equal(receipt.kind, "profile");
	if (receipt.kind !== "profile") assert.fail("expected profile receipt");
	const { separator: _separator, ...legacy } = receipt;
	assert.equal(revertPathEntry(legacy, {}).status, "removed");
	assert.equal(fs.readFileSync(target, "utf8"), "# previous, no newline\n");
});

test("rollback keeps an edited line and an independently replaced profile", (t) => {
	const f = fixture(t);
	const plan = profilePlan(f.input);
	const { receipt } = changed(applyPathEntry(plan, { home: f.home }));
	fs.writeFileSync(plan.path, plan.line + " # edited\n");
	assert.equal(revertPathEntry(receipt, {}).status, "kept");
	assert.equal(fs.readFileSync(plan.path, "utf8"), plan.line + " # edited\n");
	fs.renameSync(plan.path, path.join(f.home, "old-profile"));
	fs.writeFileSync(plan.path, plan.line + "\n");
	assert.equal(revertPathEntry(receipt, {}).status, "kept");
	assert.equal(fs.readFileSync(plan.path, "utf8"), plan.line + "\n");
});

test("apply revalidates stale plans, including links, existing lines and file creation races", (t) => {
	const f = fixture(t);
	const plan = profilePlan(f.input);
	fs.writeFileSync(plan.path, "concurrent\n");
	assert.throws(() => applyPathEntry(plan, { home: f.home }), /changed|exist/i);
	assert.equal(fs.readFileSync(plan.path, "utf8"), "concurrent\n");
	assert.equal(fs.existsSync(f.receiptPath), false);
	const existing = profilePlan(f.input);
	fs.appendFileSync(plan.path, existing.line + "\n");
	assert.equal(applyPathEntry(existing, { home: f.home }).status, "unchanged");
	const linked = { ...fs, lstatSync: (p: string) => p === plan.path ? Object.assign(fs.lstatSync(p), { isSymbolicLink: () => true, isFile: () => false }) : fs.lstatSync(p) } satisfies PathEntryFs;
	assert.throws(() => applyPathEntry(existing, { home: f.home, fs: linked }), /unsafe|regular|link/i);
});

test("receipt failure reverts only this change, retaining prior receipt and concurrent data", (t) => {
	const f = fixture(t);
	const target = path.join(f.home, ".bashrc");
	fs.writeFileSync(target, "# keep\n");
	fs.mkdirSync(path.dirname(f.receiptPath));
	fs.writeFileSync(f.receiptPath, "previous receipt");
	const plan = profilePlan(f.input);
	const io = { ...fs, renameSync: (a: string, b: string) => {
		if (b === f.receiptPath) { fs.appendFileSync(target, "# concurrent\n"); throw new Error("receipt unavailable"); }
		fs.renameSync(a, b);
	} };
	assert.throws(() => applyPathEntry(plan, { home: f.home, fs: io }), /receipt unavailable/);
	assert.equal(fs.readFileSync(target, "utf8"), "# keep\n# concurrent\n");
	assert.equal(fs.readFileSync(f.receiptPath, "utf8"), "previous receipt");
	assert.deepEqual(fs.readdirSync(path.dirname(f.receiptPath)), ["path-entry.json"]);
});

test("Windows planning matches PATH case-insensitively and rejects invalid roots/entries", () => {
	assert.equal(registryPlan().kind, "registry");
	assert.equal(planPathEntry({ platform: "win32", homeDir: "C:\\fixture", binDir: "C:\\fixture\\bin", env: { SystemRoot: "C:\\Windows", PATH: "c:\\FIXTURE\\bin\\;C:\\other" } }).kind, "none");
	for (const env of [{}, { SystemRoot: "relative" }]) assert.equal(planPathEntry({ platform: "win32", homeDir: "C:\\fixture", binDir: "C:\\fixture\\bin", env }).kind, "manual");
});

test("Windows fake runner: absolute executable, constant argv/script, ENV-only data, prepend receipt and exact remove", (t) => {
	const f = fixture(t);
	const plan = registryPlan();
	const fake = runner();
	const result = changed(applyPathEntry(plan, { home: f.home, runPowerShell: fake.runPowerShell }));
	assert.equal(result.status, "changed");
	assert.equal(fake.calls.length, 1);
	const [exe, args, options] = fake.calls[0];
	assert.equal(exe, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
	assert.deepEqual(args, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", PATH_ENTRY_POWERSHELL_SCRIPT]);
	assert.deepEqual(options, {
		encoding: "utf8", shell: false, windowsHide: true, cwd: "C:\\", timeout: 15000, maxBuffer: 65536,
		env: { SystemRoot: "C:\\Windows", GSLITE_PATH_ENTRY: plan.entry, GSLITE_PATH_MODE: "add", GSLITE_PATH_SUBKEY: "Environment" },
	});
	assert.ok(!PATH_ENTRY_POWERSHELL_SCRIPT.includes(plan.entry));
	assert.match(PATH_ENTRY_POWERSHELL_SCRIPT, /DoNotExpandEnvironmentNames/);
	assert.match(PATH_ENTRY_POWERSHELL_SCRIPT, /RegistryValueKind/);
	assert.match(PATH_ENTRY_POWERSHELL_SCRIPT, /OrdinalIgnoreCase/);
	assert.match(PATH_ENTRY_POWERSHELL_SCRIPT, /concurrent/i);
	assert.match(PATH_ENTRY_POWERSHELL_SCRIPT, /SetEnvironmentVariable/);
	const remove = runner("removed");
	assert.equal(revertPathEntry(result.receipt, { runPowerShell: remove.runPowerShell }).status, "removed");
	assert.equal(remove.calls[0][2].env.GSLITE_PATH_MODE, "remove");
	assert.equal(remove.calls[0][2].env.GSLITE_PATH_ENTRY, plan.entry);
	assert.equal(remove.calls[0].at(3), undefined);
});

test("Windows unchanged/missing/edited entries and errors never publish ownership", (t) => {
	const f = fixture(t);
	const plan = registryPlan();
	assert.equal(applyPathEntry(plan, { home: f.home, runPowerShell: runner("unchanged").runPowerShell }).status, "unchanged");
	assert.equal(fs.existsSync(f.receiptPath), false);
	for (const result of [{ status: 1, stdout: "", stderr: "concurrent edit" }, { status: null, stdout: "", stderr: "timeout", error: new Error("timeout") }, { status: 0, stdout: "invalid", stderr: "" }]) {
		assert.throws(() => applyPathEntry(plan, { home: f.home, runPowerShell: () => result }));
		assert.equal(fs.existsSync(f.receiptPath), false);
	}
	const { receipt } = changed(applyPathEntry(plan, { home: f.home, runPowerShell: runner().runPowerShell }));
	assert.equal(revertPathEntry(receipt, { runPowerShell: runner("kept").runPowerShell }).status, "kept");
});

test("registry receipt failure invokes exact remove, and rollback failure is not hidden", (t) => {
	const f = fixture(t);
	const plan = registryPlan();
	const calls: string[] = [];
	const io = { ...fs, renameSync: () => { throw new Error("receipt failed"); } };
	assert.throws(() => applyPathEntry(plan, { home: f.home, fs: io, runPowerShell: (_exe, _args, opts) => {
		calls.push(opts.env.GSLITE_PATH_MODE);
		return { status: 0, stdout: JSON.stringify({ status: opts.env.GSLITE_PATH_MODE === "add" ? "added" : "removed" }), stderr: "" };
	} }), /receipt failed/);
	assert.deepEqual(calls, ["add", "remove"]);
	assert.throws(() => applyPathEntry(plan, { home: f.home, fs: io, runPowerShell: (_exe, _args, opts) => ({ status: 0, stdout: JSON.stringify({ status: opts.env.GSLITE_PATH_MODE === "add" ? "added" : "kept" }), stderr: "" }) }), /rollback/i);
});

test("shadow prediction: POSIX profile prepend, no-op existing prefix, executable files only", (t) => {
	const f = fixture(t);
	const other = "/other";
	const command = path.join(other, "gslite");
	const io = { ...fs, statSync: () => ({ isFile: () => true }), accessSync: () => {} };
	const input = { ...f.input, fs: io };
	const env = { ...f.env, PATH: `${other}:${f.binDir}` };
	assert.equal(predictShadow({ ...input, env, plan: { kind: "none", reason: "existing" } }), command);
	assert.equal(predictShadow({ ...input, env, plan: planPathEntry(f.input) }), null);
	assert.equal(predictShadow({ ...input, env: { ...env, PATH: `${f.binDir}:${other}` }, plan: { kind: "none", reason: "existing" } }), null);
	assert.equal(predictShadow({ ...input, env: { ...env, PATH: "relative:" }, plan: { kind: "none", reason: "existing" } }), null);
	assert.equal(predictShadow({ ...input, env, fs: { ...io, accessSync: () => { throw new Error("not executable"); } }, plan: { kind: "none", reason: "existing" } }), null);
});

test("shadow prediction: Windows case-insensitive extensions, machine prefix and owned-user prepend", () => {
	const files: Record<string, string[]> = { "c:\\machine": ["GsLiTe.CmD"], "c:\\pnpm": ["gslite.ps1"] };
	const io = { ...fs, readdirSync: (p: string) => files[p.toLowerCase()] ?? [], statSync: () => ({ isFile: () => true }) };
	const plan = registryPlan();
	const input = { platform: "win32", env: { PATH: "C:\\pnpm" }, homeDir: "C:\\fixture", binDir: plan.entry, plan, fs: io };
	assert.throws(() => predictShadow(input), /machinePath/i);
	assert.equal(predictShadow({ ...input, machinePath: "C:\\machine" }), "C:\\machine\\GsLiTe.CmD");
	assert.equal(predictShadow({ ...input, machinePath: "" }), null);
	for (const ext of ["exe", "cmd", "bat", "ps1"]) {
		files["c:\\machine"] = [`GSLITE.${ext.toUpperCase()}`];
		assert.equal(predictShadow({ ...input, machinePath: "C:\\machine" }), `C:\\machine\\GSLITE.${ext.toUpperCase()}`);
	}
});

test("fish apply creates conf.d, preserves a prior receipt on no-op, and rolls back only its exact line", (t) => {
	const f = fixture(t);
	const input = { ...f.input, env: { ...f.env, SHELL: "/bin/fish" } };
	const plan = profilePlan(input);
	const { receipt } = changed(applyPathEntry(plan, { home: f.home }));
	assert.equal(fs.readFileSync(plan.path, "utf8"), `set -gx PATH '${f.binDir}' $PATH # gslite bundled install\n`);
	const recorded = fs.readFileSync(f.receiptPath, "utf8");
	assert.equal(applyPathEntry(planPathEntry(input), { home: f.home }).status, "unchanged");
	assert.equal(fs.readFileSync(f.receiptPath, "utf8"), recorded);
	fs.appendFileSync(plan.path, "# keep fish customization\n");
	assert.equal(revertPathEntry(receipt, {}).status, "removed");
	assert.equal(fs.readFileSync(plan.path, "utf8"), "# keep fish customization\n");
});

test("receipt failure for a newly created profile deletes only the new profile", (t) => {
	const f = fixture(t);
	const plan = profilePlan(f.input);
	const io: PathEntryFs = { ...fs, mkdirSync: (p, options) => {
		if (p === path.join(f.home, "gslite")) throw new Error("receipt directory denied");
		return fs.mkdirSync(p, options);
	} };
	assert.throws(() => applyPathEntry(plan, { home: f.home, fs: io }), /receipt directory denied/);
	assert.equal(fs.existsSync(plan.path), false);
	assert.deepEqual(fs.readdirSync(f.home), ["bin"]);
});

test("rollback refuses ambiguous duplicates and concurrent edits before rename", (t) => {
	const f = fixture(t);
	const target = path.join(f.home, ".bashrc");
	fs.writeFileSync(target, "# existing\n");
	const plan = profilePlan(f.input);
	const { receipt } = changed(applyPathEntry(plan, { home: f.home }));
	fs.appendFileSync(target, plan.line + "\n");
	const doubled = fs.readFileSync(target, "utf8");
	assert.equal(revertPathEntry(receipt, {}).status, "kept");
	assert.equal(fs.readFileSync(target, "utf8"), doubled);
	fs.writeFileSync(target, "# existing\n" + plan.line + "\n");
	const io = { ...fs, chmodSync: (p: string, mode: number) => {
		fs.chmodSync(p, mode);
		fs.appendFileSync(target, "# race\n");
	} };
	assert.throws(() => revertPathEntry(receipt, { fs: io }), /concurrent/i);
	assert.equal(fs.readFileSync(target, "utf8"), "# existing\n" + plan.line + "\n# race\n");
	assert.ok(!fs.readdirSync(f.home).some(name => name.endsWith(".tmp")));
});

test("real Windows registry constant script (opt-in, throwaway subkey only)", { skip: process.env.GSLITE_REGISTRY_TEST !== "1" }, (t) => {
	assert.equal(process.platform, "win32", "opt-in requires Windows");
	const f = fixture(t);
	const root = process.env.SystemRoot;
	assert.ok(root && path.win32.isAbsolute(root));
	const key = `Software\\gslite-test-${randomUUID()}`;
	const exe = path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	const childEnv = { ...f.env, SystemRoot: root, GSLITE_PATH_SUBKEY: key };
	const invoke = (script: string, env = childEnv) => spawnSync(exe, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], { env, cwd: f.home, shell: false, timeout: 15000, maxBuffer: 65536, encoding: "utf8" });
	const setup = "$k=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($env:GSLITE_PATH_SUBKEY); $k.SetValue('Path','C:\\pnpm;;%FIXTURE%',[Microsoft.Win32.RegistryValueKind]::ExpandString); $k.Close()";
	const clean = "[Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree($env:GSLITE_PATH_SUBKEY,$false)";
	try {
		assert.equal(invoke(setup).status, 0);
		const plan = { ...registryPlan(), key, systemRoot: root };
		const result = applyPathEntry(plan, { home: f.home, runPowerShell: spawnSync });
		assert.equal(result.status, "changed");
		const read = "$k=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($env:GSLITE_PATH_SUBKEY); [Console]::Write($k.GetValue('Path','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)); $k.Close()";
		assert.equal(invoke(read).stdout, plan.entry + ";C:\\pnpm;;%FIXTURE%");
		assert.equal(applyPathEntry(plan, { home: f.home, runPowerShell: spawnSync }).status, "unchanged");
		assert.equal(revertPathEntry(result.receipt, { runPowerShell: spawnSync }).status, "removed");
		assert.equal(invoke(read).stdout, "C:\\pnpm;;%FIXTURE%");
	} finally { assert.equal(invoke(clean).status, 0); }
});

test("receipt failure preserves a concurrent profile append", (t) => {
	const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "gslite-race-"));
	t.after(() => fs.rmSync(home, { recursive: true, force: true }));
	const profile = path.join(home, ".bashrc");
	fs.writeFileSync(profile, "original");
	const plan = planPathEntry({ platform: "linux", env: { SHELL: "/bin/bash", PATH: "/usr/bin" }, homeDir: home, binDir: "/owned/bin" });
	const io: typeof fs = {
		...fs,
		mkdirSync: ((dir: fs.PathLike, ...args: unknown[]) => {
			if (dir === path.join(home, "gslite")) {
				fs.appendFileSync(profile, "user edit\n");
				throw new Error("receipt failure");
			}
			return (fs.mkdirSync as (...a: unknown[]) => unknown)(dir, ...args);
		}) as typeof fs.mkdirSync,
	};
	assert.throws(() => applyPathEntry(plan, { home, fs: io }), /receipt failure/);
	assert.equal(fs.readFileSync(profile, "utf8"), "original\nuser edit\n");
});

for (const receiptFails of [false, true]) test(`legacy profile bytes survive rollback (receipt failure: ${receiptFails})`, t => {
	const f = fixture(t), target = path.join(f.home, ".bashrc");
	const original = Buffer.from([35, 32, 0xe9, 0xff, 13]);
	fs.writeFileSync(target, original);
	const plan = profilePlan(f.input);
	const io: PathEntryFs = { ...fs, mkdirSync(dir, options) {
		if (receiptFails && dir === path.join(f.home, "gslite")) throw new Error("receipt unavailable");
		return fs.mkdirSync(dir, options);
	} };
	if (receiptFails) assert.throws(() => applyPathEntry(plan, { home: f.home, fs: io }), /receipt unavailable/);
	else {
		const applied = changed(applyPathEntry(plan, { home: f.home, fs: io }));
		assert.deepEqual(revertPathEntry(applied.receipt, {}), { status: "removed" });
	}
	assert.deepEqual(fs.readFileSync(target), original);
	assert.equal(fs.existsSync(f.receiptPath), !receiptFails);
});

test("receipt failure preserves an identical concurrent line's newline", t => {
	const f = fixture(t);
	const profile = path.join(f.home, ".bashrc");
	fs.writeFileSync(profile, "same");
	const plan = profilePlan(f.input);
	const io: typeof fs = { ...fs, mkdirSync: ((dir: fs.PathLike, ...args: unknown[]) => {
		if (dir === path.join(f.home, "gslite")) { const bytes = fs.readFileSync(profile, "utf8"); fs.writeFileSync(profile, bytes.replace(plan.line, `same\n${plan.line}`)); throw new Error("receipt failure"); }
		return (fs.mkdirSync as (...a: unknown[]) => unknown)(dir, ...args); }) as typeof fs.mkdirSync };
	assert.throws(() => applyPathEntry(plan, { home: f.home, fs: io }), /receipt failure/);
	assert.equal(fs.readFileSync(profile, "utf8"), "same\nsame\n");
});

for (const original of ["original", "x".repeat(80) + "original", Buffer.from([35, 0xe9, 0xff, 13])]) test(`rollback keeps the separator after a user prepends a line (${Buffer.byteLength(original)} original bytes)`, t => {
	const f = fixture(t), target = path.join(f.home, ".bashrc");
	const bytes = Buffer.from(original);
	fs.writeFileSync(target, bytes);
	const plan = profilePlan(f.input);
	changed(applyPathEntry(plan, { home: f.home }));
	const receipt = JSON.parse(fs.readFileSync(f.receiptPath, "utf8"));
	const prefix = Buffer.from("prefix\n");
	fs.writeFileSync(target, Buffer.concat([prefix, fs.readFileSync(target)]));
	assert.deepEqual(revertPathEntry(receipt, {}), { status: "removed" });
	assert.deepEqual(fs.readFileSync(target), Buffer.concat([prefix, bytes, Buffer.from("\n")]));
});

test("full-prefix proof records all original bytes and rejects same-length edits with an identical tail", t => {
	const f = fixture(t), target = path.join(f.home, ".bashrc");
	const original = "a" + "x".repeat(80), edited = "b" + "x".repeat(80);
	fs.writeFileSync(target, original);
	const plan = profilePlan(f.input);
	changed(applyPathEntry(plan, { home: f.home }));
	const receipt = JSON.parse(fs.readFileSync(f.receiptPath, "utf8"));
	assert.deepEqual(receipt.prefix, { length: Buffer.byteLength(original), sha256: createHash("sha256").update(original).digest("hex") });
	assert.equal(Object.hasOwn(receipt, "tail"), false);
	fs.writeFileSync(target, `${edited}\n${plan.line}\n`);
	assert.deepEqual(revertPathEntry(receipt, {}), { status: "removed" });
	assert.equal(fs.readFileSync(target, "utf8"), edited + "\n");
});

for (const metadata of ["none", "tail-only", "prefix-and-tail"] as const) test(`legacy ${metadata} receipt keeps unproven separator bytes`, t => {
	const f = fixture(t), target = path.join(f.home, ".bashrc");
	fs.writeFileSync(target, "original");
	const plan = profilePlan(f.input);
	const { receipt } = changed(applyPathEntry(plan, { home: f.home }));
	const legacy = JSON.parse(JSON.stringify(receipt));
	if (metadata !== "prefix-and-tail") delete legacy.prefix;
	if (metadata === "none") delete legacy.tail;
	else legacy.tail = { length: 8, sha256: createHash("sha256").update("original").digest("hex") };
	fs.writeFileSync(target, `prefix\noriginal\n${plan.line}\n`);
	assert.deepEqual(revertPathEntry(legacy, {}), { status: "removed" });
	assert.equal(fs.readFileSync(target, "utf8"), "prefix\noriginal\n");
});

test("rollback preserves an inserted line's newline when original had no newline", t => {
	const f = fixture(t), target = path.join(f.home, ".bashrc");
	fs.writeFileSync(target, "first");
	const plan = profilePlan(f.input);
	const applied = changed(applyPathEntry(plan, { home: f.home }));
	fs.writeFileSync(target, `first\ninserted\n${plan.line}\n`);
	assert.deepEqual(revertPathEntry(applied.receipt, {}), { status: "removed" });
	assert.equal(fs.readFileSync(target, "utf8"), "first\ninserted\n");
});

for (const concurrent of [false, true]) test(`partial append failure: ${concurrent ? "warns and keeps ambiguous bytes" : "restores verified original bytes"}`, t => {
	const f = fixture(t), target = path.join(f.home, ".bashrc");
	const original = Buffer.from([35, 0xe9]); fs.writeFileSync(target, original);
	const plan = profilePlan(f.input);
	let failed = false;
	const io: PathEntryFs = { ...fs, writeFileSync(fd, bytes) {
		if (!failed) {
			failed = true;
			fs.writeFileSync(fd, Buffer.from(bytes).subarray(0, 12));
			if (concurrent) fs.appendFileSync(target, "user edit\n");
			throw new Error("disk full");
		}
		fs.writeFileSync(fd, bytes);
	} };
	assert.throws(() => applyPathEntry(plan, { home: f.home, fs: io }), concurrent ? /profile may be partially modified/i : /disk full/);
	assert.deepEqual(fs.readFileSync(target), concurrent ? Buffer.concat([original, Buffer.from("\n" + plan.line).subarray(0, 12), Buffer.from("user edit\n")]) : original);
	assert.equal(fs.existsSync(f.receiptPath), false);
	assert.deepEqual(fs.readdirSync(f.home).sort(), [".bashrc", "bin"]);
});

test("unsafe manual plan never prints the rejected shell line", t => {
	const f = fixture(t);
	const plan = planPathEntry({ ...f.input, binDir: "/owned/$HOME/bin" });
	assert.equal(plan.kind, "manual");
	const result = applyPathEntry(plan, { home: f.home });
	assert.deepEqual(result, { status: "manual", message: "The bin path cannot be safely quoted; choose a quoting-safe owned launcher path" });
	assert.deepEqual(fs.readdirSync(f.home), ["bin"]);
});

test("Windows PATH script preserves empty components without accessing the registry", { skip: process.platform !== "win32" }, t => {
	const f = fixture(t), systemRoot = process.env.SystemRoot;
	assert.ok(systemRoot);
	const exe = path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	// Replace only the OS boundary; all parsing, mutation and recheck source stays real.
	const boundary = "$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($subkey, $true)";
	assert.ok(PATH_ENTRY_POWERSHELL_SCRIPT.includes(boundary));
	const fake = `$key = [pscustomobject]@{ Raw = [string]$env:FIXTURE_RAW }
$key | Add-Member ScriptMethod GetValueNames { return ,@('Path') }
$key | Add-Member ScriptMethod GetValueKind { return [Microsoft.Win32.RegistryValueKind]::ExpandString }
$key | Add-Member ScriptMethod GetValue { param($name,$default,$options) return $this.Raw }
$key | Add-Member ScriptMethod SetValue { param($name,$value,$kind) $this.Raw = $value }
$key | Add-Member ScriptMethod Close { }`;
	const script = PATH_ENTRY_POWERSHELL_SCRIPT.replace(boundary, fake) + '\nif ($key.Raw -cne [string]$env:FIXTURE_EXPECTED) { throw "Unexpected PATH: $($key.Raw)" }';
	for (const raw of ["C:\\pnpm;;%FIXTURE%", ";C:\\pnpm;", ""]) for (const mode of ["add", "remove"]) {
		const entry = "C:\\owned\\bin";
		const result = spawnSync(exe, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], { cwd: f.home, encoding: "utf8", timeout: 15000,
			env: { ...f.env, SystemRoot: systemRoot, GSLITE_PATH_SUBKEY: "Software\\gslite-test-mock", GSLITE_PATH_ENTRY: entry, GSLITE_PATH_MODE: mode,
				FIXTURE_RAW: mode === "add" ? raw : entry + ";" + raw, FIXTURE_EXPECTED: mode === "add" ? entry + ";" + raw : raw } });
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.stderr, "");
		assert.equal(result.stdout, JSON.stringify({ status: mode === "add" ? "added" : "removed" }));
	}
});

test("revert keeps adversarial profile edits: edited owned line, CRLF content, a line inserted before ours", (t) => {
	// An edited owned line is never removed and the file is left byte for byte.
	{
		const f = fixture(t);
		const target = path.join(f.home, ".bashrc");
		fs.writeFileSync(target, "# before\n");
		const plan = profilePlan(f.input);
		const result = changed(applyPathEntry(plan, { home: f.home }));
		const edited = fs.readFileSync(target, "utf8").replace(plan.line, `${plan.line} # user edit`);
		fs.writeFileSync(target, edited);
		assert.equal(revertPathEntry(result.receipt, {}).status, "kept");
		assert.equal(fs.readFileSync(target, "utf8"), edited);
	}
	// CRLF content and a later appended line survive; only our line goes.
	{
		const f = fixture(t);
		const target = path.join(f.home, ".bashrc");
		fs.writeFileSync(target, "first\r\nsecond\r\n");
		const result = changed(applyPathEntry(profilePlan(f.input), { home: f.home }));
		fs.appendFileSync(target, "later\n");
		assert.deepEqual(revertPathEntry(result.receipt, {}), { status: "removed" });
		assert.equal(fs.readFileSync(target, "utf8"), "first\r\nsecond\r\nlater\n");
	}
	// A line inserted before ours (same file) survives; our line goes.
	{
		const f = fixture(t);
		const target = path.join(f.home, ".bashrc");
		fs.writeFileSync(target, "first\n");
		const plan = profilePlan(f.input);
		const result = changed(applyPathEntry(plan, { home: f.home }));
		fs.writeFileSync(target, `first\ninserted\n${plan.line}\n`);
		assert.deepEqual(revertPathEntry(result.receipt, {}), { status: "removed" });
		assert.equal(fs.readFileSync(target, "utf8"), "first\ninserted\n");
	}
});
