import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path, { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { CHILD_PACKAGE_INJECTION_ENV, parseChildPackageInjection } from "../lib/child-package-injection.ts";
import {
	attachChildSignalForwarding,
	buildGsliteEnv,
	GSLITE_HOME_ENV,
	gsliteInvocation,
	gsliteLayout,
	helpText,
	parseGsliteArgs,
	resolveGsliteHome,
	resolvePiRustOverride,
	runGslite,
	spawnPiRustChild,
	versionText,
	type GsliteDeps,
	type GsliteLayout,
} from "../lib/gslite-launcher.ts";
import {
	ensureActivePiRust,
	ensurePiRust,
	installedPiRustPath,
	parsePiRustChecksums,
	PI_RUST_ACTIVE_FILE,
	PI_RUST_ASSETS,
	PI_RUST_RELEASE_BASE_URL,
	PI_RUST_VERSION,
	piRustAssetUrl,
	piRustInstallDir,
	readActivePiRustVersion,
	resolvePiRustAsset,
	selectPiRustRuntime,
	upgradePiRust,
	writeActivePiRustVersion,
	type PiRustAsset,
} from "../lib/gslite-pi-rust.ts";

const userHome = resolve("/users/jane");
const packageRoot = resolve("/opt/gslite");
const piRustBin = resolve("/users/jane/.gslite/runtime/pi-rust/v0.12.56/pi");

async function tempDir(t: { after(fn: () => Promise<void>): void }): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "gslite-test-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

// ---- home and layout ----

test("home defaults to ~/.gslite and never to ~/.pi", () => {
	assert.equal(resolveGsliteHome({}, userHome), join(userHome, ".gslite"));
	assert.equal(resolveGsliteHome({ [GSLITE_HOME_ENV]: "  " }, userHome), join(userHome, ".gslite"));
	assert.equal(resolveGsliteHome({ PI_CODING_AGENT_DIR: join(userHome, ".pi", "agent"), GENTLE_PI_CONFIG_HOME: join(userHome, "cfg") }, userHome), join(userHome, ".gslite"));
});

test("GSLITE_HOME overrides the home when absolute and is trimmed", () => {
	const custom = resolve("/data/gslite-home");
	assert.equal(resolveGsliteHome({ GSLITE_HOME: ` ${custom} ` }, userHome), custom);
	assert.equal(resolveGsliteHome({ GSLITE_HOME: "D:\\gslite" }, "C:\\Users\\jane", path.win32), "D:\\gslite");
	assert.equal(resolveGsliteHome({}, "C:\\Users\\jane", path.win32), "C:\\Users\\jane\\.gslite");
});

test("a relative GSLITE_HOME is rejected", () => {
	assert.throws(() => resolveGsliteHome({ GSLITE_HOME: "relative/home" }, userHome), /GSLITE_HOME must be an absolute path/);
});

test("layout keeps agent, Gentle AI config and pi-rust runtime under the home", () => {
	const home = join(userHome, ".gslite");
	assert.deepEqual(gsliteLayout(home), {
		home,
		agentDir: join(home, "agent"),
		configDir: join(home, "gentle-ai"),
		runtimeDir: join(home, "runtime", "pi-rust"),
	});
});

// ---- environment isolation ----

const layout: GsliteLayout = gsliteLayout(join(userHome, ".gslite"));

test("env isolates GSLite from inherited Pi homes and records the injection", () => {
	const base = {
		PATH: "/usr/bin",
		GENTLE_PI_CONFIG_HOME: "/elsewhere/gentle-ai",
		GENTLE_SHELL_PREFIX: "/elsewhere/prefix",
		PI_CODING_AGENT_DIR: "/user/pi-agent",
		GENTLE_PI_AGENT_HOME: "/user/other",
	};
	const env = buildGsliteEnv(base, layout, { packageRoot, piRustBin, userHomeDir: userHome });
	assert.equal(env.PATH, "/usr/bin");
	assert.equal("GENTLE_PI_CONFIG_HOME" in env, false);
	assert.equal("GENTLE_SHELL_PREFIX" in env, false);
	assert.equal(env.GSLITE_HOME, layout.home);
	assert.equal(env.PI_CODING_AGENT_DIR, layout.agentDir);
	assert.equal(env.GENTLE_PI_AGENT_HOME, layout.agentDir);
	assert.equal(env.GENTLE_SHELL_CONFIG_HOME, layout.configDir);
	assert.equal(env.GENTLE_SHELL_USER_PI_HOME, "/user/pi-agent");
	assert.equal(env.GENTLE_PI_AGENTS_PI, piRustBin);
	assert.equal(env.PI_EXTENSION_RUNTIME, "node");
	assert.equal(env.PI_PROGRAM_STATUS_APP, "gslite");
	assert.equal(env.PI_SKIP_VERSION_CHECK, "1");
	assert.deepEqual(JSON.parse(env[CHILD_PACKAGE_INJECTION_ENV]!), { version: 1, noExtensions: false, extensionPaths: [packageRoot] });
	assert.deepEqual(parseChildPackageInjection(env), { noExtensions: false, extensionPaths: [packageRoot] });
	// The input environment is not mutated.
	assert.equal(base.GENTLE_PI_CONFIG_HOME, "/elsewhere/gentle-ai");
	assert.equal(base.PI_CODING_AGENT_DIR, "/user/pi-agent");
});

test("env preserves an inherited user Pi home and explicit extension runtime", () => {
	const env = buildGsliteEnv({ GENTLE_SHELL_USER_PI_HOME: "/kept", PI_EXTENSION_RUNTIME: "quickjs" }, layout, { packageRoot, piRustBin, userHomeDir: userHome });
	assert.equal(env.GENTLE_SHELL_USER_PI_HOME, "/kept");
	assert.equal(env.PI_EXTENSION_RUNTIME, "quickjs");
	const fallback = buildGsliteEnv({ PI_EXTENSION_RUNTIME: "" }, layout, { packageRoot, piRustBin, userHomeDir: userHome });
	assert.equal(fallback.GENTLE_SHELL_USER_PI_HOME, join(userHome, ".pi", "agent"));
	assert.equal(fallback.PI_EXTENSION_RUNTIME, "node");
});

test("env quotes a pi-rust path containing whitespace for child runners", () => {
	const spaced = "C:\\Users\\Jane Doe\\.gslite\\runtime\\pi-rust\\v0.12.56\\pi.exe";
	const env = buildGsliteEnv({}, layout, { packageRoot, piRustBin: spaced, userHomeDir: userHome });
	assert.equal(env.GENTLE_PI_AGENTS_PI, `"${spaced}"`);
});

// ---- arguments and invocation (S5) ----

test("invocation injects the package for sessions and leaves subcommands bare", () => {
	assert.deepEqual(gsliteInvocation(packageRoot, piRustBin, []), { command: piRustBin, args: ["--extension", packageRoot] });
	assert.deepEqual(gsliteInvocation(packageRoot, piRustBin, ["--mode", "rpc"]), { command: piRustBin, args: ["--extension", packageRoot, "--mode", "rpc"] });
	for (const args of [["extensions", "list"], ["install", "npm:foo"], ["update", "--extensions"], ["remove", "npm:foo"], ["list"]]) {
		assert.deepEqual(gsliteInvocation(packageRoot, piRustBin, args), { command: piRustBin, args });
	}
});

test("only leading launcher flags, setup, upgrade and deferred package update are intercepted", () => {
	assert.deepEqual(parseGsliteArgs(["--help"]), { kind: "help" });
	assert.deepEqual(parseGsliteArgs(["-h"]), { kind: "help" });
	assert.deepEqual(parseGsliteArgs(["--version"]), { kind: "version" });
	assert.deepEqual(parseGsliteArgs(["-v"]), { kind: "version" });
	assert.deepEqual(parseGsliteArgs(["setup"]), { kind: "setup" });
	assert.deepEqual(parseGsliteArgs(["upgrade"]), { kind: "upgrade" });
	assert.deepEqual(parseGsliteArgs(["upgrade", "0.12.57"]), { kind: "upgrade", version: "0.12.57" });
	assert.deepEqual(parseGsliteArgs(["upgrade", "--help"]), { kind: "help" });
	assert.deepEqual(parseGsliteArgs(["upgrade", "a", "b"]), { kind: "usage-error", message: "Usage: gslite upgrade [version]" });
	assert.deepEqual(parseGsliteArgs(["update"]), { kind: "update-deferred" });
	assert.deepEqual(parseGsliteArgs(["update", "--help"]), { kind: "run", args: ["update", "--help"] });
	assert.deepEqual(parseGsliteArgs(["update", "--self"]), { kind: "update-deferred" });
	assert.deepEqual(parseGsliteArgs(["update", "--all"]), { kind: "update-deferred" });
	assert.deepEqual(parseGsliteArgs(["update", "pi"]), { kind: "update-deferred" });
	assert.deepEqual(parseGsliteArgs(["update", "--extensions"]), { kind: "run", args: ["update", "--extensions"] });
	assert.deepEqual(parseGsliteArgs(["update", "--extension", "npm:foo"]), { kind: "run", args: ["update", "--extension", "npm:foo"] });
	assert.deepEqual(parseGsliteArgs(["update", "npm:foo"]), { kind: "run", args: ["update", "npm:foo"] });
	assert.deepEqual(parseGsliteArgs([]), { kind: "run", args: [] });
	assert.deepEqual(parseGsliteArgs(["setup", "now"]), { kind: "run", args: ["setup", "now"] });
	assert.deepEqual(parseGsliteArgs(["--mode", "rpc", "--help"]), { kind: "run", args: ["--mode", "rpc", "--help"] });
	assert.deepEqual(parseGsliteArgs(["-p", "hi"]), { kind: "run", args: ["-p", "hi"] });
});

test("help and version texts name GSLite, the home and pi-rust", () => {
	const help = helpText("0.1.0", PI_RUST_VERSION);
	for (const needle of ["gslite", "setup", "upgrade", "extensions", "update --extensions", "--help", "--version", "GSLITE_HOME", "~/.gslite", "pi-rust 0.12.56", "--mode rpc"]) {
		assert.ok(help.includes(needle), `help mentions ${needle}`);
	}
	assert.equal(versionText("0.1.0", PI_RUST_VERSION), "gslite 0.1.0 (pi-rust 0.12.56)\n");
});

// ---- orchestration ----

interface FakeChild { on(event: string, listener: (...args: any[]) => void): FakeChild; emit(event: string, ...args: unknown[]): void }
function fakeChild(): FakeChild {
	const listeners = new Map<string, ((...args: any[]) => void)[]>();
	const child: FakeChild = {
		on(event, listener) { listeners.set(event, [...(listeners.get(event) ?? []), listener]); return child; },
		emit(event, ...args) { for (const listener of listeners.get(event) ?? []) listener(...args); },
	};
	return child;
}

function deps(overrides: Partial<GsliteDeps> = {}) {
	const out: string[] = [], err: string[] = [], calls: string[] = [];
	const spawned: { command: string; args: string[]; env: Record<string, string | undefined> }[] = [];
	let child = fakeChild();
	const value: GsliteDeps = {
		version: "0.1.0",
		piRustVersion: PI_RUST_VERSION,
		packageRoot,
		env: { GENTLE_PI_CONFIG_HOME: "/inherited" },
		homeDir: userHome,
		prepareLayout: async (l) => { calls.push(`prepare:${l.home}`); },
		ensurePiRust: async (l) => { calls.push(`ensure:${l.runtimeDir}`); return piRustBin; },
		upgradePiRust: async (l, version) => { calls.push(`upgrade:${l.runtimeDir}:${version ?? "latest"}`); return { version: (version ?? "0.12.57").replace(/^v/, ""), previousVersion: PI_RUST_VERSION, binaryPath: piRustBin, changed: true }; },
		spawn: (command, args, options) => {
			spawned.push({ command, args, env: options.env });
			child = fakeChild();
			queueMicrotask(() => child.emit("exit", 7, null));
			return child;
		},
		stdout: { write: (text) => { out.push(text); } },
		stderr: { write: (text) => { err.push(text); } },
		...overrides,
	};
	return { value, out, err, calls, spawned };
}

const forbidden = {
	prepareLayout: async () => { assert.fail("must not prepare the home"); },
	ensurePiRust: async (): Promise<string> => { assert.fail("must not provision pi-rust"); },
	upgradePiRust: async (): Promise<never> => { assert.fail("must not upgrade pi-rust"); },
	spawn: () => { assert.fail("must not start a session"); },
};

test("--help and --version print without provisioning or spawning", async () => {
	for (const [argv, expected] of [[["--help"], helpText("0.1.0", PI_RUST_VERSION)], [["-v"], versionText("0.1.0", PI_RUST_VERSION)]] as const) {
		const d = deps(forbidden);
		assert.equal(await runGslite([...argv], d.value), 0);
		assert.equal(d.out.join(""), expected);
		assert.deepEqual(d.err, []);
	}
});

test("setup provisions pi-rust without starting a session", async () => {
	const d = deps({ spawn: forbidden.spawn });
	assert.equal(await runGslite(["setup"], d.value), 0);
	assert.deepEqual(d.calls, [`prepare:${layout.home}`, `ensure:${layout.runtimeDir}`]);
	assert.equal(d.out.join(""), `gslite: pi-rust ${PI_RUST_VERSION} ready at ${piRustBin}\n`);
});

test("run provisions, spawns pi-rust with isolated env and returns its exit code", async () => {
	const d = deps();
	assert.equal(await runGslite(["--mode", "rpc"], d.value), 7);
	assert.deepEqual(d.calls, [`prepare:${layout.home}`, `ensure:${layout.runtimeDir}`]);
	assert.equal(d.spawned.length, 1);
	assert.equal(d.spawned[0].command, piRustBin);
	assert.deepEqual(d.spawned[0].args, ["--extension", packageRoot, "--mode", "rpc"]);
	assert.equal(d.spawned[0].env.PI_CODING_AGENT_DIR, layout.agentDir);
	assert.equal(d.spawned[0].env.GENTLE_PI_AGENTS_PI, piRustBin);
	assert.equal("GENTLE_PI_CONFIG_HOME" in d.spawned[0].env, false);
});

test("upgrade provisions the chosen release and reports the result", async () => {
	const d = deps({ spawn: forbidden.spawn });
	assert.equal(await runGslite(["upgrade", "v0.12.57"], d.value), 0);
	assert.deepEqual(d.calls, [`prepare:${layout.home}`, `upgrade:${layout.runtimeDir}:v0.12.57`]);
	assert.equal(d.out.join(""), `gslite: pi-rust 0.12.57 is now active at ${piRustBin}\n`);
});

test("upgrade reports failures and exits 1", async () => {
	const d = deps({ upgradePiRust: async () => { throw new Error("release unavailable"); }, spawn: forbidden.spawn });
	assert.equal(await runGslite(["upgrade"], d.value), 1);
	assert.equal(d.err.join(""), "gslite: release unavailable\n");
});

test("deferred package update fails before preparing the home", async () => {
	const d = deps(forbidden);
	assert.equal(await runGslite(["update"], d.value), 1);
	assert.match(d.err.join(""), /updating the GSLite package is not available yet/);
	assert.deepEqual(d.calls, []);
});

test("invalid upgrade arguments fail without preparing or spawning", async () => {
	const d = deps(forbidden);
	assert.equal(await runGslite(["upgrade", "a", "b"], d.value), 1);
	assert.equal(d.err.join(""), "gslite: Usage: gslite upgrade [version]\n");
	assert.deepEqual(d.calls, []);
});

test("run reports a spawn error and exits 1", async () => {
	const d = deps({
		spawn: () => { const child = fakeChild(); queueMicrotask(() => child.emit("error", new Error("ENOENT boom"))); return child; },
	});
	assert.equal(await runGslite([], d.value), 1);
	assert.match(d.err.join(""), /^gslite: failed to start pi-rust \(.+\): ENOENT boom\n$/);
});

test("run reports a synchronous spawn throw and a provisioning failure", async () => {
	const thrown = deps({ spawn: () => { throw new Error("EACCES"); } });
	assert.equal(await runGslite([], thrown.value), 1);
	assert.match(thrown.err.join(""), /failed to start pi-rust .*EACCES/);
	const failed = deps({ ensurePiRust: async () => { throw new Error("pi-rust download failed"); }, spawn: forbidden.spawn });
	assert.equal(await runGslite([], failed.value), 1);
	assert.equal(failed.err.join(""), "gslite: pi-rust download failed\n");
});

test("a relative GSLITE_HOME fails before provisioning", async () => {
	const d = deps({ ...forbidden, env: { GSLITE_HOME: "rel" } });
	assert.equal(await runGslite([], d.value), 1);
	assert.match(d.err.join(""), /^gslite: GSLITE_HOME must be an absolute path/);
});

// ---- process-level wiring and overrides ----

test("resolvePiRustOverride accepts an absolute regular file and rejects invalid overrides", () => {
	const checks = { isAbsolute: (value: string) => value.startsWith("/"), isRegularFile: (value: string) => value === "/ok/pi" };
	assert.equal(resolvePiRustOverride(undefined, checks), undefined);
	assert.equal(resolvePiRustOverride("   ", checks), undefined);
	assert.equal(resolvePiRustOverride(" /ok/pi ", checks), "/ok/pi");
	assert.throws(() => resolvePiRustOverride("relative/pi", checks), /GSLITE_PI_RUST_BIN must be an absolute path/);
	assert.throws(() => resolvePiRustOverride("/missing/pi", checks), /GSLITE_PI_RUST_BIN must be an absolute path/);
});

function signalHarness(isTTY: boolean) {
	const handlers = new Map<string, Set<() => void>>();
	const childHandlers = new Map<string, Set<() => void>>();
	const killed: string[] = [];
	const add = (map: Map<string, Set<() => void>>, event: string, listener: () => void) => {
		const set = map.get(event) ?? new Set<() => void>();
		set.add(listener);
		map.set(event, set);
	};
	const proc = {
		stdin: { isTTY },
		on(event: string, listener: () => void) { add(handlers, event, listener); },
		off(event: string, listener: () => void) { handlers.get(event)?.delete(listener); },
	};
	const child = {
		exitCode: null as number | null,
		signalCode: null as string | null,
		on(event: string, listener: () => void) { add(childHandlers, event, listener); },
		kill(signal: string) { killed.push(signal); },
	};
	return {
		proc,
		child,
		killed,
		handlers,
		emitSignal(name: string) { for (const listener of handlers.get(name) ?? []) listener(); },
		emitChild(name: string) { for (const listener of childHandlers.get(name) ?? []) listener(); },
	};
}

test("child signal forwarding respects TTY handling and detaches on child exit or error", () => {
	const nonTty = signalHarness(false);
	attachChildSignalForwarding(nonTty.child, nonTty.proc);
	nonTty.emitSignal("SIGINT");
	nonTty.emitSignal("SIGTERM");
	nonTty.emitSignal("SIGHUP");
	assert.deepEqual(nonTty.killed, ["SIGINT", "SIGTERM", "SIGHUP"]);
	nonTty.child.exitCode = 0;
	nonTty.emitSignal("SIGTERM");
	assert.deepEqual(nonTty.killed, ["SIGINT", "SIGTERM", "SIGHUP"]);

	const tty = signalHarness(true);
	attachChildSignalForwarding(tty.child, tty.proc);
	tty.emitSignal("SIGINT");
	assert.deepEqual(tty.killed, []);
	tty.emitSignal("SIGTERM");
	assert.deepEqual(tty.killed, ["SIGTERM"]);
	tty.emitChild("error");
	assert.equal(tty.handlers.get("SIGTERM")?.size, 0);
	tty.emitSignal("SIGTERM");
	assert.deepEqual(tty.killed, ["SIGTERM"]);
});

test("spawnPiRustChild disables the shell and installs signal forwarding", () => {
	const h = signalHarness(false);
	const calls: Array<{ command: string; args: string[]; options: unknown }> = [];
	const result = spawnPiRustChild((command, args, options) => {
		calls.push({ command, args, options });
		return h.child;
	}, "pi", ["--mode", "rpc"], { env: { A: "1" }, stdio: "inherit" }, h.proc);
	assert.equal(result, h.child);
	assert.deepEqual(calls, [{ command: "pi", args: ["--mode", "rpc"], options: { env: { A: "1" }, stdio: "inherit", shell: false } }]);
	h.emitSignal("SIGINT");
	assert.deepEqual(h.killed, ["SIGINT"]);
});

test("bin/gslite.mjs handles version and rejects invalid overrides without provisioning", async (t) => {
	const dir = await tempDir(t);
	const bin = fileURLToPath(new URL("../bin/gslite.mjs", import.meta.url));
	const packageVersion = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).version;
	const env = { ...process.env, GSLITE_HOME: join(dir, "home") };
	const version = spawnSync(process.execPath, [bin, "--version"], { env, encoding: "utf8" });
	assert.equal(version.status, 0, version.stderr);
	assert.equal(version.stdout, versionText(packageVersion, PI_RUST_VERSION));
	const relative = spawnSync(process.execPath, [bin, "setup"], { env: { ...env, GSLITE_PI_RUST_BIN: "relative/pi" }, encoding: "utf8" });
	assert.equal(relative.status, 1);
	assert.match(relative.stderr, /GSLITE_PI_RUST_BIN must be an absolute path/);
	const missing = spawnSync(process.execPath, [bin, "setup"], { env: { ...env, GSLITE_PI_RUST_BIN: join(dir, "missing-pi") }, encoding: "utf8" });
	assert.equal(missing.status, 1);
	assert.match(missing.stderr, /GSLITE_PI_RUST_BIN must be an absolute path/);
});

test("bin/gslite.mjs version reports the managed runtime launch would use", async (t) => {
	const dir = await tempDir(t);
	const bin = fileURLToPath(new URL("../bin/gslite.mjs", import.meta.url));
	const packageVersion = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).version;
	const home = join(dir, "home");
	const runtimeDir = join(home, "runtime", "pi-rust");
	const env = { ...process.env, GSLITE_HOME: home };
	await writeActivePiRustVersion(runtimeDir, "0.12.57");
	const missing = spawnSync(process.execPath, [bin, "--version"], { env, encoding: "utf8" });
	assert.equal(missing.status, 0, missing.stderr);
	assert.equal(missing.stdout, versionText(packageVersion, PI_RUST_VERSION));

	const platform = process.platform;
	const arch = process.arch;
	const pinned = resolvePiRustAsset(platform, arch);
	const extension = pinned.archive.endsWith(".zip") ? "zip" : "tar.gz";
	const installDir = join(runtimeDir, "v0.12.57");
	await mkdir(installDir, { recursive: true });
	await writeFile(join(installDir, "manifest.json"), JSON.stringify({
		version: "0.12.57",
		target: pinned.target,
		asset: `pi-v0.12.57-${pinned.target}.${extension}`,
		sha256: "a".repeat(64),
	}));
	await writeFile(join(installDir, pinned.binary), "binary");
	if (platform !== "win32") await chmod(join(installDir, pinned.binary), 0o755);
	const active = spawnSync(process.execPath, [bin, "--version"], { env, encoding: "utf8" });
	assert.equal(active.status, 0, active.stderr);
	assert.equal(active.stdout, versionText(packageVersion, "0.12.57"));
});

// ---- pi-rust provisioning ----

test("asset table pins every supported target to v0.12.56", () => {
	assert.equal(PI_RUST_VERSION, "0.12.56");
	assert.equal(PI_RUST_RELEASE_BASE_URL, "https://github.com/yannelli/pi-rust/releases/download/v0.12.56/");
	assert.deepEqual(resolvePiRustAsset("win32", "x64"), {
		target: "x86_64-pc-windows-msvc",
		archive: "pi-v0.12.56-x86_64-pc-windows-msvc.zip",
		sha256: "f87bdf6a76c708f5d811f88e5baf8433b240b4e0cec481043cdaca669d3a0534",
		binary: "pi.exe",
	});
	assert.equal(resolvePiRustAsset("linux", "arm64").sha256, "ac1fd81e30eed1ffb51b7e42c07846b1df8e906145ad277b3b73481c6d80bcc9");
	assert.equal(resolvePiRustAsset("darwin", "arm64").binary, "pi");
	assert.deepEqual(Object.keys(PI_RUST_ASSETS).sort(), ["darwin/arm64", "darwin/x64", "linux/arm64", "linux/x64", "win32/arm64", "win32/x64"]);
	for (const asset of Object.values(PI_RUST_ASSETS)) {
		assert.match(asset.sha256, /^[0-9a-f]{64}$/);
		assert.ok(asset.archive.startsWith(`pi-v0.12.56-${asset.target}.`));
	}
	assert.equal(piRustAssetUrl(resolvePiRustAsset("linux", "x64")), "https://github.com/yannelli/pi-rust/releases/download/v0.12.56/pi-v0.12.56-x86_64-unknown-linux-musl.tar.gz");
});

test("unsupported platforms are rejected clearly", () => {
	assert.throws(() => resolvePiRustAsset("freebsd", "x64"), /unsupported pi-rust platform\/architecture: freebsd\/x64/);
	assert.throws(() => resolvePiRustAsset("linux", "ia32"), /linux\/ia32/);
});

const archiveBytes = Buffer.from("fake pi-rust archive");
const testAsset: PiRustAsset = {
	target: "test-target",
	archive: "pi-v0.12.56-test-target.tar.gz",
	sha256: createHash("sha256").update(archiveBytes).digest("hex"),
	binary: "pi",
};

function provisioning(root: string, overrides: Record<string, unknown> = {}) {
	const runtimeDir = join(root, "home", "runtime", "pi-rust");
	const tempRoot = join(root, "tmp");
	const record = { downloads: [] as string[], extracts: 0, logs: [] as string[] };
	const options = {
		runtimeDir,
		tempRoot,
		asset: testAsset,
		platform: "linux",
		download: async (url: string, destination: string) => { record.downloads.push(url); await writeFile(destination, archiveBytes); },
		extract: async (_archive: string, destination: string) => {
			record.extracts += 1;
			await mkdir(join(destination, "pi-v0.12.56-test-target", "bin"), { recursive: true });
			await writeFile(join(destination, "pi-v0.12.56-test-target", "bin", "pi"), "binary");
			await writeFile(join(destination, "pi-v0.12.56-test-target", "README"), "docs");
		},
		log: (message: string) => { record.logs.push(message); },
		...overrides,
	};
	return { options, record, runtimeDir, tempRoot };
}

test("ensurePiRust downloads, verifies, finds the nested binary and writes a manifest", async (t) => {
	const root = await tempDir(t);
	const p = provisioning(root);
	await mkdir(p.tempRoot);
	const bin = await ensurePiRust(p.options);
	assert.equal(bin, join(p.runtimeDir, "v0.12.56", "pi"));
	assert.equal(await readFile(bin, "utf8"), "binary");
	assert.deepEqual(p.record.downloads, [`${PI_RUST_RELEASE_BASE_URL}${testAsset.archive}`]);
	assert.deepEqual(JSON.parse(await readFile(join(p.runtimeDir, "v0.12.56", "manifest.json"), "utf8")), {
		version: PI_RUST_VERSION,
		target: testAsset.target,
		asset: testAsset.archive,
		sha256: testAsset.sha256,
	});
	assert.deepEqual((await readdir(join(p.runtimeDir, "v0.12.56"))).sort(), ["manifest.json", "pi"]);
	assert.deepEqual(await readdir(p.tempRoot), [], "temp dir is cleaned up");
	assert.ok(p.record.logs.some((line) => line.includes("pi-rust 0.12.56")));
	if (process.platform !== "win32") assert.equal((await stat(bin)).mode & 0o777, 0o755);
});

test("ensurePiRust repairs a non-executable cached binary on Unix", { skip: process.platform === "win32" }, async (t) => {
	const root = await tempDir(t);
	const p = provisioning(root);
	await mkdir(p.tempRoot);
	const bin = await ensurePiRust(p.options);
	await chmod(bin, 0o644);
	assert.equal(await installedPiRustPath(p.runtimeDir, PI_RUST_VERSION, "linux", "x64"), undefined);
	assert.equal(await ensurePiRust(p.options), bin);
	assert.equal(p.record.downloads.length, 2);
	assert.equal((await stat(bin)).mode & 0o111, 0o111);
});

test("active selection falls back when an upgraded binary cannot run on Unix", { skip: process.platform === "win32" }, async (t) => {
	const root = await tempDir(t);
	const p = provisioning(root);
	await mkdir(p.tempRoot);
	const installDir = join(p.runtimeDir, "v0.12.57");
	await mkdir(installDir, { recursive: true });
	await writeFile(join(installDir, "pi"), "not executable");
	await writeFile(join(installDir, "manifest.json"), JSON.stringify({
		version: "0.12.57",
		target: "x86_64-unknown-linux-musl",
		asset: "pi-v0.12.57-x86_64-unknown-linux-musl.tar.gz",
		sha256: "a".repeat(64),
	}));
	await writeActivePiRustVersion(p.runtimeDir, "0.12.57");
	assert.equal(await installedPiRustPath(p.runtimeDir, "0.12.57", "linux", "x64"), undefined);
	const selected = await selectPiRustRuntime(p.runtimeDir, "linux", "x64");
	assert.equal(selected.version, PI_RUST_VERSION);
	assert.equal(selected.invalidActiveVersion, "0.12.57");
	const active = await ensureActivePiRust({ ...p.options, platform: "linux", arch: "x64", asset: testAsset });
	assert.equal(active, join(p.runtimeDir, "v0.12.56", "pi"));
	assert.ok(p.record.logs.some((line) => line.includes("active pi-rust v0.12.57 is missing or invalid")));
});

test("selectPiRustRuntime reports the pinned runtime when the active install is missing and the active runtime when valid", async (t) => {
	const root = await tempDir(t);
	const runtimeDir = join(root, "runtime");
	const platform = process.platform;
	const arch = process.arch;
	const pinned = resolvePiRustAsset(platform, arch);
	const extension = pinned.archive.endsWith(".zip") ? "zip" : "tar.gz";
	await writeActivePiRustVersion(runtimeDir, "0.12.57");
	const missing = await selectPiRustRuntime(runtimeDir, platform, arch);
	assert.equal(missing.version, PI_RUST_VERSION);
	assert.equal(missing.binaryPath, undefined);
	assert.equal(missing.invalidActiveVersion, "0.12.57");

	const installDir = join(runtimeDir, "v0.12.57");
	await mkdir(installDir, { recursive: true });
	await writeFile(join(installDir, "manifest.json"), JSON.stringify({
		version: "0.12.57",
		target: pinned.target,
		asset: `pi-v0.12.57-${pinned.target}.${extension}`,
		sha256: "a".repeat(64),
	}));
	await writeFile(join(installDir, pinned.binary), "binary");
	if (platform !== "win32") await chmod(join(installDir, pinned.binary), 0o755);
	const active = await selectPiRustRuntime(runtimeDir, platform, arch);
	assert.equal(active.version, "0.12.57");
	assert.equal(active.binaryPath, join(installDir, pinned.binary));
	assert.equal(active.invalidActiveVersion, undefined);
});

test("ensurePiRust skips the download when the manifest and binary are valid", async (t) => {
	const root = await tempDir(t);
	const p = provisioning(root);
	await mkdir(p.tempRoot);
	const first = await ensurePiRust(p.options);
	const again = provisioning(root, {
		download: async () => { assert.fail("must not download again"); },
		extract: async () => { assert.fail("must not extract again"); },
	});
	assert.equal(await ensurePiRust(again.options), first);
});

test("ensurePiRust reinstalls when the binary is missing despite a manifest", async (t) => {
	const root = await tempDir(t);
	const p = provisioning(root);
	await mkdir(p.tempRoot);
	const bin = await ensurePiRust(p.options);
	await rm(bin);
	assert.equal(await ensurePiRust(p.options), bin);
	assert.equal(p.record.downloads.length, 2);
});

test("ensurePiRust rejects a checksum mismatch before extraction and cleans up", async (t) => {
	const root = await tempDir(t);
	const p = provisioning(root, { download: async (_url: string, destination: string) => { await writeFile(destination, "tampered"); } });
	await mkdir(p.tempRoot);
	await assert.rejects(ensurePiRust(p.options), /pi-rust archive checksum mismatch for pi-v0\.12\.56-test-target\.tar\.gz/);
	assert.equal(p.record.extracts, 0);
	assert.deepEqual(await readdir(p.tempRoot), []);
	await assert.rejects(stat(join(p.runtimeDir, "v0.12.56", "pi")));
});

test("ensurePiRust requires exactly one binary in the archive", async (t) => {
	const root = await tempDir(t);
	const p = provisioning(root, {
		extract: async (_archive: string, destination: string) => {
			for (const dir of ["a", "b"]) {
				await mkdir(join(destination, dir), { recursive: true });
				await writeFile(join(destination, dir, "pi"), "x");
			}
		},
	});
	await mkdir(p.tempRoot);
	await assert.rejects(ensurePiRust(p.options), /exactly one regular pi/);
	assert.deepEqual(await readdir(p.tempRoot), []);
});

test("ensurePiRust wraps download and extraction failures with pi-rust context", async (t) => {
	const root = await tempDir(t);
	const failedDownload = provisioning(root, { download: async () => { throw new Error("HTTP 404"); } });
	await mkdir(failedDownload.tempRoot);
	await assert.rejects(ensurePiRust(failedDownload.options), (error: Error) => /pi-rust 0\.12\.56 download failed/.test(error.message) && /HTTP 404/.test(error.message));
	const failedExtract = provisioning(root, { extract: async () => { throw new Error("bad tar"); } });
	await assert.rejects(ensurePiRust(failedExtract.options), (error: Error) => /pi-rust 0\.12\.56 extraction failed/.test(error.message) && /bad tar/.test(error.message));
	assert.deepEqual(await readdir(failedDownload.tempRoot), []);
});

// ---- pi-rust upgrades and extension discovery ----

test("parsePiRustChecksums selects the exact archive entry", () => {
	const hash = "a".repeat(64);
	const text = `${hash}  pi-v0.12.57-x86_64-unknown-linux-musl.tar.gz\n${hash}  other.tar.gz\n`;
	assert.equal(parsePiRustChecksums(text, "pi-v0.12.57-x86_64-unknown-linux-musl.tar.gz"), hash);
	assert.throws(() => parsePiRustChecksums(text, "missing.tar.gz"), /SHA256SUMS has no entry for missing.tar.gz/);
	assert.throws(() => parsePiRustChecksums("not a checksum", "missing.tar.gz"), /SHA256SUMS has no entry/);
});

test("upgradePiRust resolves the latest release, verifies SHA256SUMS and records the active runtime", async (t) => {
	const root = await tempDir(t);
	const runtimeDir = join(root, "home", "runtime", "pi-rust");
	const tempRoot = join(root, "tmp");
	await mkdir(tempRoot);
	const archive = Buffer.from("upgrade archive bytes");
	const sha256 = createHash("sha256").update(archive).digest("hex");
	const assetName = "pi-v0.12.57-x86_64-unknown-linux-musl.tar.gz";
	const requested: string[] = [];
	const downloads: string[] = [];
	let extracts = 0;
	const options = {
		runtimeDir,
		tempRoot,
		platform: "linux",
		arch: "x64",
		fetchText: async (url: string) => {
			requested.push(url);
			if (url.endsWith("/releases/latest")) return JSON.stringify({ tag_name: "v0.12.57" });
			if (url.endsWith("/v0.12.57/SHA256SUMS")) return `${sha256}  ${assetName}\n`;
			throw new Error(`unexpected URL ${url}`);
		},
		download: async (url: string, destination: string) => {
			downloads.push(url);
			await writeFile(destination, archive);
		},
		extract: async (_archive: string, destination: string) => {
			extracts += 1;
			await mkdir(join(destination, "nested"), { recursive: true });
			await writeFile(join(destination, "nested", "pi"), "upgrade binary");
		},
	};
	const first = await upgradePiRust(options);
	assert.deepEqual(first, { version: "0.12.57", previousVersion: undefined, binaryPath: join(runtimeDir, "v0.12.57", "pi"), changed: true });
	assert.equal(await readActivePiRustVersion(runtimeDir), "0.12.57");
	assert.equal(await readFile(join(runtimeDir, PI_RUST_ACTIVE_FILE), "utf8"), "{\n\t\"version\": \"0.12.57\"\n}\n");
	assert.deepEqual(downloads, ["https://github.com/yannelli/pi-rust/releases/download/v0.12.57/" + assetName]);
	assert.ok(requested.includes("https://api.github.com/repos/yannelli/pi-rust/releases/latest"));
	assert.equal(extracts, 1);

	const second = await upgradePiRust(options);
	assert.equal(second.changed, false);
	assert.equal(second.previousVersion, "0.12.57");
	assert.equal(extracts, 1);
	assert.equal(downloads.length, 1);

	const active = await ensureActivePiRust({ runtimeDir, tempRoot, platform: "linux", arch: "x64", download: async () => { assert.fail("active runtime must not download"); }, extract: async () => { assert.fail("active runtime must not extract"); } });
	assert.equal(active, join(runtimeDir, "v0.12.57", "pi"));
	assert.equal(await installedPiRustPath(runtimeDir, "0.12.57", "linux", "x64"), active);
});

test("upgradePiRust reports changed when it reinstalls the same version after a checksum change", async (t) => {
	const root = await tempDir(t);
	const runtimeDir = join(root, "home", "runtime", "pi-rust");
	const tempRoot = join(root, "tmp");
	await mkdir(tempRoot);
	const assetName = "pi-v0.12.57-x86_64-unknown-linux-musl.tar.gz";
	let archive = Buffer.from("first upgrade archive");
	let sha256 = createHash("sha256").update(archive).digest("hex");
	let extracts = 0;
	const options = {
		runtimeDir,
		tempRoot,
		platform: "linux",
		arch: "x64",
		fetchText: async (url: string) => {
			if (url.endsWith("/releases/latest")) return JSON.stringify({ tag_name: "v0.12.57" });
			if (url.endsWith("/v0.12.57/SHA256SUMS")) return `${sha256}  ${assetName}\n`;
			throw new Error(`unexpected URL ${url}`);
		},
		download: async (_url: string, destination: string) => { await writeFile(destination, archive); },
		extract: async (_archive: string, destination: string) => {
			extracts += 1;
			await mkdir(join(destination, "nested"), { recursive: true });
			await writeFile(join(destination, "nested", "pi"), `upgrade binary ${extracts}`);
		},
	};
	const first = await upgradePiRust(options);
	assert.equal(first.changed, true);
	archive = Buffer.from("replacement upgrade archive");
	sha256 = createHash("sha256").update(archive).digest("hex");
	const reinstalled = await upgradePiRust(options);
	assert.equal(reinstalled.version, "0.12.57");
	assert.equal(reinstalled.previousVersion, "0.12.57");
	assert.equal(reinstalled.changed, true);
	assert.equal(extracts, 2);
});

test("upgradePiRust rejects an unsupported release checksum and does not activate it", async (t) => {
	const root = await tempDir(t);
	const runtimeDir = join(root, "runtime");
	await mkdir(join(root, "tmp"));
	await assert.rejects(upgradePiRust({
		runtimeDir,
		tempRoot: join(root, "tmp"),
		version: "0.12.57",
		platform: "linux",
		arch: "x64",
		fetchText: async () => "missing",
		download: async () => { assert.fail("must not download without a checksum"); },
		extract: async () => { assert.fail("must not extract"); },
	}), /SHA256SUMS has no entry/);
	assert.equal(await readActivePiRustVersion(runtimeDir), undefined);
});

test("writeActivePiRustVersion validates versions and installedPiRustPath requires a manifest", async (t) => {
	const root = await tempDir(t);
	await assert.rejects(writeActivePiRustVersion(root, "../escape"), /invalid pi-rust version/);
	await writeActivePiRustVersion(root, "v0.12.57");
	assert.equal(await readActivePiRustVersion(root), "0.12.57");
	assert.equal(await installedPiRustPath(root, "0.12.57", "linux", "x64"), undefined);
	assert.equal(piRustInstallDir(root, "0.12.57"), join(root, "v0.12.57"));
});
