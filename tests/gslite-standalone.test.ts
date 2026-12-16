import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path, { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { CHILD_PACKAGE_INJECTION_ENV, parseChildPackageInjection } from "../lib/child-package-injection.ts";
import {
	attachChildSignalForwarding,
	buildGsliteEnv,
	GSLITE_HOME_ENV,
	GSLITE_CONFIG_FILE,
	gsliteConfigPath,
	gsliteConfigText,
	gsliteInvocation,
	gsliteLayout,
	gsliteOwnedDirs,
	helpText,
	parseGsliteArgs,
	parseGsliteConfig,
	resolveGsliteHome,
	resolveGsliteLayout,
	resolveHomeChoice,
	resolveUserPiHome,
	resolvePiRustOverride,
	runGslite,
	spawnPiRustChild,
	versionText,
	type GsliteDeps,
	type GsliteEntryKind,
	type GsliteImportFs,
	type GsliteLayout,
	type GslitePersistedHome,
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
		mode: "isolated",
		home,
		agentDir: join(home, "agent"),
		configDir: join(home, "gentle-ai"),
		runtimeDir: join(home, "runtime", "pi-rust"),
		ownsAgentDir: true,
	});
});

// ---- home selection (T1, S1) ----

const linkedPiHome = resolve("/users/jane/.pi/agent");

test("user Pi home resolves from the base env before GSLite overwrites it", () => {
	assert.equal(resolveUserPiHome({}, userHome), linkedPiHome);
	assert.equal(resolveUserPiHome({ PI_CODING_AGENT_DIR: "/custom/pi" }, userHome), "/custom/pi");
	assert.equal(resolveUserPiHome({ GENTLE_SHELL_USER_PI_HOME: "/recorded/pi", PI_CODING_AGENT_DIR: "/gslite/agent" }, userHome), "/recorded/pi");
	assert.equal(resolveUserPiHome({}, "C:\\Users\\jane", path.win32), "C:\\Users\\jane\\.pi\\agent");
});

test("resolveGsliteLayout keeps runtime and config under the GSLite root in every mode", () => {
	const root = join(userHome, ".gslite");
	assert.deepEqual(resolveGsliteLayout({ mode: "isolated" }, {}, userHome), gsliteLayout(root));
	assert.deepEqual(resolveGsliteLayout({ mode: "link" }, {}, userHome), {
		mode: "link",
		home: root,
		agentDir: linkedPiHome,
		configDir: join(root, "gentle-ai"),
		runtimeDir: join(root, "runtime", "pi-rust"),
		ownsAgentDir: false,
	});
	const custom = resolve("/data/gslite-home");
	const linked = resolveGsliteLayout({ mode: "link" }, { GSLITE_HOME: custom, PI_CODING_AGENT_DIR: "/custom/pi" }, userHome);
	assert.equal(linked.home, custom);
	assert.equal(linked.agentDir, "/custom/pi");
	assert.equal(linked.configDir, join(custom, "gentle-ai"));
	assert.equal(linked.runtimeDir, join(custom, "runtime", "pi-rust"));
	const chosen = resolve("/work/agent-home");
	assert.deepEqual(resolveGsliteLayout({ mode: "path", dir: chosen }, {}, userHome), {
		mode: "path",
		home: root,
		agentDir: chosen,
		configDir: join(root, "gentle-ai"),
		runtimeDir: join(root, "runtime", "pi-rust"),
		ownsAgentDir: true,
	});
	assert.throws(() => resolveGsliteLayout({ mode: "link" }, { GSLITE_HOME: "rel" }, userHome), /GSLITE_HOME must be an absolute path/);
});

test("only launcher-owned directories are prepared; a linked Pi home is never created", () => {
	const root = join(userHome, ".gslite");
	assert.deepEqual(gsliteOwnedDirs(gsliteLayout(root)), [root, join(root, "agent"), join(root, "gentle-ai")]);
	assert.deepEqual(gsliteOwnedDirs(resolveGsliteLayout({ mode: "link" }, {}, userHome)), [root, join(root, "gentle-ai")]);
	const chosen = resolve("/work/agent-home");
	assert.deepEqual(gsliteOwnedDirs(resolveGsliteLayout({ mode: "path", dir: chosen }, {}, userHome)), [root, chosen, join(root, "gentle-ai")]);
});

test("leading home flags select the home and pass the remaining arguments through", () => {
	const abs = resolve("/work/agent-home");
	assert.deepEqual(parseGsliteArgs(["--link"]), { kind: "run", args: [], home: { mode: "link" } });
	assert.deepEqual(parseGsliteArgs(["--link", "--session", "abc123"]), { kind: "run", args: ["--session", "abc123"], home: { mode: "link" } });
	assert.deepEqual(parseGsliteArgs(["--link", "--session", "/sessions/s.jsonl"]), { kind: "run", args: ["--session", "/sessions/s.jsonl"], home: { mode: "link" } });
	assert.deepEqual(parseGsliteArgs(["--isolated"]), { kind: "run", args: [], home: { mode: "isolated" } });
	assert.deepEqual(parseGsliteArgs(["--isolated", "-p", "hi"]), { kind: "run", args: ["-p", "hi"], home: { mode: "isolated" } });
	assert.deepEqual(parseGsliteArgs(["--home", abs]), { kind: "run", args: [], home: { mode: "path", dir: abs } });
	assert.deepEqual(parseGsliteArgs([`--home=${abs}`, "--mode", "rpc"]), { kind: "run", args: ["--mode", "rpc"], home: { mode: "path", dir: abs } });
	assert.deepEqual(parseGsliteArgs(["--home", "D:\\agent"], path.win32), { kind: "run", args: [], home: { mode: "path", dir: "D:\\agent" } });
	assert.deepEqual(parseGsliteArgs(["--home", "/work/agent "]), { kind: "run", args: [], home: { mode: "path", dir: "/work/agent " } });
	assert.deepEqual(parseGsliteArgs(["--home=/work/agent "]), { kind: "run", args: [], home: { mode: "path", dir: "/work/agent " } });
	assert.deepEqual(parseGsliteArgs(["--link", "--version"]), { kind: "version", home: { mode: "link" } });
	assert.deepEqual(parseGsliteArgs(["--link", "--help"]), { kind: "help", home: { mode: "link" } });
	assert.deepEqual(parseGsliteArgs(["--link", "setup"]), { kind: "setup", home: { mode: "link" } });
	// Home flags are only launcher flags in the leading position.
	assert.deepEqual(parseGsliteArgs(["--session", "abc", "--link"]), { kind: "run", args: ["--session", "abc", "--link"] });
});

test("conflicting home flags and missing, empty or relative --home values are usage errors", () => {
	const abs = resolve("/work/agent-home");
	const conflict = { kind: "usage-error", message: "use only one of --link, --isolated or --home <dir>" };
	assert.deepEqual(parseGsliteArgs(["--link", "--isolated"]), conflict);
	assert.deepEqual(parseGsliteArgs(["--isolated", "--home", abs]), conflict);
	assert.deepEqual(parseGsliteArgs([`--home=${abs}`, "--link", "--session", "x"]), conflict);
	assert.deepEqual(parseGsliteArgs(["--link", "--link"]), conflict);
	const missing = { kind: "usage-error", message: "--home requires an absolute directory: gslite --home <dir> [pi arguments...]" };
	assert.deepEqual(parseGsliteArgs(["--home"]), missing);
	assert.deepEqual(parseGsliteArgs(["--home="]), missing);
	assert.deepEqual(parseGsliteArgs(["--home", "   "]), missing);
	assert.deepEqual(parseGsliteArgs(["--home", "rel/dir"]), { kind: "usage-error", message: "--home must be an absolute path (got \"rel/dir\")" });
	assert.deepEqual(parseGsliteArgs(["--home=./here", "-p", "hi"]), { kind: "usage-error", message: "--home must be an absolute path (got \"./here\")" });
});

// ---- persisted home preference (T2, S2) ----

test("config.json lives at the GSLite state root and stores only the home mode", () => {
	const root = join(userHome, ".gslite");
	assert.equal(GSLITE_CONFIG_FILE, "config.json");
	assert.equal(gsliteConfigPath(root), join(root, "config.json"));
	assert.equal(gsliteConfigPath("D:\\gslite", path.win32), "D:\\gslite\\config.json");
	assert.equal(gsliteConfigText("link"), "{\"home\":\"link\"}\n");
	assert.equal(gsliteConfigText("isolated"), "{\"home\":\"isolated\"}\n");
});

test("a missing, malformed or unknown config is no persisted preference", () => {
	assert.equal(parseGsliteConfig(gsliteConfigText("link")), "link");
	assert.equal(parseGsliteConfig(gsliteConfigText("isolated")), "isolated");
	assert.equal(parseGsliteConfig("{ \"home\": \"link\", \"other\": 1 }"), "link");
	for (const text of [undefined, "", "not json", "{\"home\":", "null", "[]", "\"link\"", "{}", "{\"home\":\"path\"}", "{\"home\":\"LINK\"}", "{\"home\":1}", "{\"home\":\"/users/jane/.pi/agent\"}"]) {
		assert.equal(parseGsliteConfig(text), undefined, String(text));
	}
});

test("home choice precedence is explicit flag, then persisted mode, then isolated", () => {
	const chosen = resolve("/work/agent-home");
	assert.deepEqual(resolveHomeChoice(undefined, undefined), { mode: "isolated" });
	assert.deepEqual(resolveHomeChoice(undefined, "link"), { mode: "link" });
	assert.deepEqual(resolveHomeChoice(undefined, "isolated"), { mode: "isolated" });
	assert.deepEqual(resolveHomeChoice({ mode: "isolated" }, "link"), { mode: "isolated" });
	assert.deepEqual(resolveHomeChoice({ mode: "link" }, "isolated"), { mode: "link" });
	assert.deepEqual(resolveHomeChoice({ mode: "path", dir: chosen }, "link"), { mode: "path", dir: chosen });
});

test("the home subcommand parses after leading home flags", () => {
	const abs = resolve("/work/agent-home");
	assert.deepEqual(parseGsliteArgs(["home"]), { kind: "home-show" });
	assert.deepEqual(parseGsliteArgs(["--link", "home"]), { kind: "home-show", home: { mode: "link" } });
	assert.deepEqual(parseGsliteArgs(["--home", abs, "home"]), { kind: "home-show", home: { mode: "path", dir: abs } });
	assert.deepEqual(parseGsliteArgs(["home", "link"]), { kind: "home-set", mode: "link" });
	assert.deepEqual(parseGsliteArgs(["home", "isolated"]), { kind: "home-set", mode: "isolated" });
	assert.deepEqual(parseGsliteArgs(["home", "--help"]), { kind: "help" });
	const usage = { kind: "usage-error", message: "Usage: gslite home [link|isolated] or gslite home import-pi [--dry-run]" };
	for (const argv of [["home", "path"], ["home", "Link"], ["home", "link", "extra"], ["home", "--link"], ["home", ""]]) assert.deepEqual(parseGsliteArgs(argv), usage, argv.join(" "));
	const flagged = { kind: "usage-error", message: "gslite home link|isolated does not take --link, --isolated or --home" };
	assert.deepEqual(parseGsliteArgs(["--link", "home", "isolated"]), flagged);
	assert.deepEqual(parseGsliteArgs(["--isolated", "home", "isolated"]), flagged);
	// `home` is a launcher word only in the leading position.
	assert.deepEqual(parseGsliteArgs(["-p", "home"]), { kind: "run", args: ["-p", "home"] });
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

test("linked env points pi-rust at the user Pi home and keeps GSLite config and isolation", () => {
	const linked = resolveGsliteLayout({ mode: "link" }, {}, userHome);
	const env = buildGsliteEnv({ GENTLE_PI_CONFIG_HOME: "/elsewhere", GENTLE_SHELL_PREFIX: "/prefix" }, linked, { packageRoot, piRustBin, userHomeDir: userHome });
	assert.equal(env.PI_CODING_AGENT_DIR, linkedPiHome);
	assert.equal(env.GENTLE_PI_AGENT_HOME, linkedPiHome);
	assert.equal(env.GENTLE_SHELL_USER_PI_HOME, linkedPiHome);
	assert.equal(env.GENTLE_SHELL_CONFIG_HOME, join(userHome, ".gslite", "gentle-ai"));
	assert.equal(env.GSLITE_HOME, join(userHome, ".gslite"));
	assert.equal("GENTLE_PI_CONFIG_HOME" in env, false);
	assert.equal("GENTLE_SHELL_PREFIX" in env, false);
	assert.equal(env.GENTLE_PI_AGENTS_PI, piRustBin);
	assert.equal(env.PI_EXTENSION_RUNTIME, "node");
	assert.deepEqual(parseChildPackageInjection(env), { noExtensions: false, extensionPaths: [packageRoot] });
});

test("a nested linked launch still resolves the original user Pi home", () => {
	const outerEnv = buildGsliteEnv({ PI_CODING_AGENT_DIR: "/user/pi-agent" }, layout, { packageRoot, piRustBin, userHomeDir: userHome });
	assert.equal(outerEnv.PI_CODING_AGENT_DIR, layout.agentDir);
	const nested = resolveGsliteLayout({ mode: "link" }, outerEnv, userHome);
	assert.equal(nested.agentDir, "/user/pi-agent");
	assert.equal(nested.home, layout.home);
	const innerEnv = buildGsliteEnv(outerEnv, nested, { packageRoot, piRustBin, userHomeDir: userHome });
	assert.equal(innerEnv.PI_CODING_AGENT_DIR, "/user/pi-agent");
	assert.equal(innerEnv.GENTLE_PI_AGENT_HOME, "/user/pi-agent");
	assert.equal(innerEnv.GENTLE_SHELL_USER_PI_HOME, "/user/pi-agent");
	assert.equal(innerEnv.GENTLE_SHELL_CONFIG_HOME, layout.configDir);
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
	for (const needle of ["gslite", "setup", "upgrade", "extensions", "update --extensions", "--help", "--version", "GSLITE_HOME", "~/.gslite", "pi-rust 0.12.56", "--mode rpc", "gslite home ", "home link|isolated", "home import-pi", "<home>/config.json"]) {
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

// In-memory filesystem for `home import-pi`: entries are regular files (text)
// or `other` (symlink, directory); `ops` records every write.
type MemoryEntry = { kind: "file"; text: string } | { kind: "other" };
function memoryFs(initial: Record<string, string | MemoryEntry> = {}, options: { canonical?: (p: string) => string; fail?: (op: string, p: string) => Error | undefined } = {}) {
	const entries = new Map<string, MemoryEntry>(Object.entries(initial).map(([p, e]) => [p, typeof e === "string" ? { kind: "file", text: e } : e]));
	const ops: string[] = [];
	const check = (op: string, p: string) => { const error = options.fail?.(op, p); if (error) throw error; };
	const fs: GsliteImportFs = {
		canonicalPath: (p) => options.canonical?.(p) ?? p,
		entryKind: (p): GsliteEntryKind => entries.get(p)?.kind ?? "missing",
			readFile: (p) => {
			check("read", p);
			const entry = entries.get(p);
			if (entry?.kind !== "file") throw new Error(`ENOENT: ${p}`);
			return entry.text;
		},
		checkReadable: (p) => {
			check("read", p);
			if (entries.get(p)?.kind !== "file") throw new Error(`ENOENT: ${p}`);
		},
		copyFile: (source, target, mode) => {
			check("copy", target);
			const entry = entries.get(source);
			if (entry?.kind !== "file") throw new Error(`ENOENT: ${source}`);
			if (entries.has(target)) throw new Error(`EEXIST: ${target}`);
			entries.set(target, { ...entry });
			ops.push(`copy:${source}->${target}:${mode}`);
		},
		writeFileAtomic: (p, text) => {
			check("write", p);
			entries.set(p, { kind: "file", text });
			ops.push(`write:${p}`);
		},
	};
	return { fs, ops, entries, snapshot: (prefix: string) => [...entries].filter(([p]) => p.startsWith(prefix)).map(([p, e]) => [p, JSON.stringify(e)]).sort() };
}

function deps(overrides: Partial<GsliteDeps> = {}, persisted?: GslitePersistedHome) {
	const out: string[] = [], err: string[] = [], calls: string[] = [], reads: string[] = [];
	const spawned: { command: string; args: string[]; env: Record<string, string | undefined> }[] = [];
	let child = fakeChild();
	const value: GsliteDeps = {
		version: "0.1.0",
		piRustVersion: PI_RUST_VERSION,
		packageRoot,
		env: { GENTLE_PI_CONFIG_HOME: "/inherited" },
		homeDir: userHome,
		readHomePreference: async (root) => { reads.push(root); return persisted; },
		writeHomePreference: async (root, mode) => { calls.push(`write:${root}:${mode}`); },
		importFs: memoryFs().fs,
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
	return { value, out, err, calls, reads, spawned };
}

const forbiddenImport = (): never => assert.fail("must not touch the import filesystem");
const forbidden = {
	writeHomePreference: async () => { assert.fail("must not persist the home mode"); },
	importFs: { canonicalPath: forbiddenImport, entryKind: forbiddenImport, readFile: forbiddenImport, checkReadable: forbiddenImport, copyFile: forbiddenImport, writeFileAtomic: forbiddenImport } satisfies GsliteImportFs,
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

test("a persisted preference read failure falls back to isolated without blocking the launch", async () => {
	const d = deps({
		readHomePreference: async () => { throw new Error("unreadable config"); },
	});
	assert.equal(await runGslite([], d.value), 7);
	assert.equal(d.spawned.length, 1);
	assert.equal(d.spawned[0].env.PI_CODING_AGENT_DIR, join(userHome, ".gslite", "agent"));
	assert.deepEqual(d.err, ["gslite: could not read saved home preference (unreadable config); using isolated home\n"]);
});

test("default run prepares the isolated layout", async () => {
	const prepared: GsliteLayout[] = [];
	const d = deps({ prepareLayout: async (l) => { prepared.push(l); } });
	assert.equal(await runGslite([], d.value), 7);
	assert.deepEqual(prepared, [gsliteLayout(join(userHome, ".gslite"))]);
	assert.equal(d.spawned[0].env.PI_CODING_AGENT_DIR, join(userHome, ".gslite", "agent"));
});

test("--link --session spawns pi-rust on the linked Pi home with the package and session args", async () => {
	const custom = resolve("/data/gslite-home");
	const prepared: GsliteLayout[] = [];
	const d = deps({
		env: { GSLITE_HOME: custom, PI_CODING_AGENT_DIR: "/user/pi-agent", GENTLE_PI_CONFIG_HOME: "/inherited" },
		prepareLayout: async (l) => { prepared.push(l); },
	});
	assert.equal(await runGslite(["--link", "--session", "abc123"], d.value), 7);
	assert.deepEqual(prepared.map((l) => [l.mode, l.home, l.agentDir, l.ownsAgentDir]), [["link", custom, "/user/pi-agent", false]]);
	assert.deepEqual(d.calls, [`ensure:${join(custom, "runtime", "pi-rust")}`]);
	assert.equal(d.spawned.length, 1);
	assert.equal(d.spawned[0].command, piRustBin);
	assert.deepEqual(d.spawned[0].args, ["--extension", packageRoot, "--session", "abc123"]);
	const env = d.spawned[0].env;
	assert.equal(env.PI_CODING_AGENT_DIR, "/user/pi-agent");
	assert.equal(env.GENTLE_PI_AGENT_HOME, "/user/pi-agent");
	assert.equal(env.GENTLE_SHELL_USER_PI_HOME, "/user/pi-agent");
	assert.equal(env.GENTLE_SHELL_CONFIG_HOME, join(custom, "gentle-ai"));
	assert.equal(env.GSLITE_HOME, custom);
	assert.equal("GENTLE_PI_CONFIG_HOME" in env, false);
});

test("--home <dir> runs on the chosen agent dir", async () => {
	const chosen = resolve("/work/agent-home");
	const d = deps();
	assert.equal(await runGslite(["--home", chosen, "-p", "hi"], d.value), 7);
	assert.deepEqual(d.spawned[0].args, ["--extension", packageRoot, "-p", "hi"]);
	assert.equal(d.spawned[0].env.PI_CODING_AGENT_DIR, chosen);
	assert.equal(d.spawned[0].env.GENTLE_SHELL_CONFIG_HOME, layout.configDir);
});

test("home flag usage errors fail without preparing or spawning", async () => {
	const d = deps(forbidden);
	assert.equal(await runGslite(["--link", "--isolated"], d.value), 1);
	assert.equal(d.err.join(""), "gslite: use only one of --link, --isolated or --home <dir>\n");
	assert.deepEqual(d.out, []);
	const relative = deps(forbidden);
	assert.equal(await runGslite(["--home", "rel"], relative.value), 1);
	assert.equal(relative.err.join(""), "gslite: --home must be an absolute path (got \"rel\")\n");
});

test("--link --help and --link --version print without provisioning or spawning", async () => {
	for (const [argv, expected] of [[["--link", "--help"], helpText("0.1.0", PI_RUST_VERSION)], [["--link", "--version"], versionText("0.1.0", PI_RUST_VERSION)]] as const) {
		const d = deps(forbidden);
		assert.equal(await runGslite([...argv], d.value), 0);
		assert.equal(d.out.join(""), expected);
		assert.deepEqual(d.err, []);
	}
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

// ---- home subcommand and persisted precedence (T2, S2) ----

const isolatedAgentDir = join(userHome, ".gslite", "agent");
const noLaunch = { prepareLayout: forbidden.prepareLayout, ensurePiRust: forbidden.ensurePiRust, upgradePiRust: forbidden.upgradePiRust, spawn: forbidden.spawn };

test("home reports the effective mode and agent dir without persisting, preparing or provisioning", async () => {
	const chosen = resolve("/work/agent-home");
	const cases: [string[], GslitePersistedHome | undefined, string][] = [
		[["home"], undefined, `isolated ${isolatedAgentDir}\n`],
		[["home"], "isolated", `isolated ${isolatedAgentDir}\n`],
		[["home"], "link", `link ${linkedPiHome}\n`],
		[["--isolated", "home"], "link", `isolated ${isolatedAgentDir}\n`],
		[["--link", "home"], "isolated", `link ${linkedPiHome}\n`],
		[["--home", chosen, "home"], "link", `path ${chosen}\n`],
	];
	for (const [argv, persisted, expected] of cases) {
		const d = deps(forbidden, persisted);
		assert.equal(await runGslite(argv, d.value), 0, argv.join(" "));
		assert.equal(d.out.join(""), expected, argv.join(" "));
		assert.deepEqual(d.err, []);
		assert.deepEqual(d.calls, []);
	}
});

test("home link and home isolated persist the mode at the state root and print the agent dir without provisioning", async () => {
	const root = join(userHome, ".gslite");
	const link = deps(noLaunch);
	assert.equal(await runGslite(["home", "link"], link.value), 0);
	assert.deepEqual(link.calls, [`write:${root}:link`]);
	assert.equal(link.out.join(""), `link ${linkedPiHome}\n`);
	assert.deepEqual(link.err, []);
	const isolated = deps(noLaunch, "link");
	assert.equal(await runGslite(["home", "isolated"], isolated.value), 0);
	assert.deepEqual(isolated.calls, [`write:${root}:isolated`]);
	assert.equal(isolated.out.join(""), `isolated ${isolatedAgentDir}\n`);
	assert.deepEqual(isolated.err, []);
});

test("a custom GSLITE_HOME is where the home mode is read and written", async () => {
	const custom = resolve("/data/gslite-home");
	const set = deps({ ...noLaunch, env: { GSLITE_HOME: custom, PI_CODING_AGENT_DIR: "/user/pi-agent" } });
	assert.equal(await runGslite(["home", "link"], set.value), 0);
	assert.deepEqual(set.calls, [`write:${custom}:link`]);
	assert.equal(set.out.join(""), "link /user/pi-agent\n");
	const show = deps({ ...forbidden, env: { GSLITE_HOME: custom } }, "isolated");
	assert.equal(await runGslite(["home"], show.value), 0);
	assert.deepEqual(show.reads, [custom]);
	assert.equal(show.out.join(""), `isolated ${join(custom, "agent")}\n`);
	const run = deps({ env: { GSLITE_HOME: custom } }, "isolated");
	assert.equal(await runGslite([], run.value), 7);
	assert.deepEqual(run.reads, [custom]);
});

test("invalid home arguments are usage errors without persisting or provisioning", async () => {
	const cases: [string[], string][] = [
		[["home", "path"], "gslite: Usage: gslite home [link|isolated] or gslite home import-pi [--dry-run]\n"],
		[["home", "link", "extra"], "gslite: Usage: gslite home [link|isolated] or gslite home import-pi [--dry-run]\n"],
		[["home", "--link"], "gslite: Usage: gslite home [link|isolated] or gslite home import-pi [--dry-run]\n"],
		[["--link", "home", "isolated"], "gslite: gslite home link|isolated does not take --link, --isolated or --home\n"],
	];
	for (const [argv, expected] of cases) {
		const d = deps(forbidden, "link");
		assert.equal(await runGslite(argv, d.value), 1, argv.join(" "));
		assert.equal(d.err.join(""), expected);
		assert.deepEqual(d.out, []);
		assert.deepEqual(d.calls, []);
	}
});

test("home link fails without persisting on a relative GSLITE_HOME and reports a write failure", async () => {
	const relative = deps({ ...forbidden, env: { GSLITE_HOME: "rel" } });
	assert.equal(await runGslite(["home", "link"], relative.value), 1);
	assert.match(relative.err.join(""), /^gslite: GSLITE_HOME must be an absolute path/);
	assert.deepEqual(relative.out, []);
	const failed = deps({ ...noLaunch, writeHomePreference: async () => { throw new Error("EACCES: config.json"); } });
	assert.equal(await runGslite(["home", "isolated"], failed.value), 1);
	assert.equal(failed.err.join(""), "gslite: EACCES: config.json\n");
	assert.deepEqual(failed.out, []);
});

test("a persisted link applies to sessions, setup, upgrade and extension subcommands", async () => {
	const root = join(userHome, ".gslite");
	const prepared: GsliteLayout[] = [];
	const run = deps({ writeHomePreference: forbidden.writeHomePreference, prepareLayout: async (l) => { prepared.push(l); } }, "link");
	assert.equal(await runGslite(["--session", "abc123"], run.value), 7);
	assert.deepEqual(prepared.map((l) => [l.mode, l.agentDir, l.ownsAgentDir]), [["link", linkedPiHome, false]]);
	assert.deepEqual(run.spawned[0].args, ["--extension", packageRoot, "--session", "abc123"]);
	assert.equal(run.spawned[0].env.PI_CODING_AGENT_DIR, linkedPiHome);
	assert.equal(run.spawned[0].env.GENTLE_SHELL_CONFIG_HOME, join(root, "gentle-ai"));
	const ext = deps({ writeHomePreference: forbidden.writeHomePreference }, "link");
	assert.equal(await runGslite(["extensions", "list"], ext.value), 7);
	assert.deepEqual(ext.spawned[0].args, ["extensions", "list"]);
	assert.equal(ext.spawned[0].env.PI_CODING_AGENT_DIR, linkedPiHome);
	for (const argv of [["setup"], ["upgrade"]]) {
		const layouts: GsliteLayout[] = [];
		const d = deps({ writeHomePreference: forbidden.writeHomePreference, spawn: forbidden.spawn, prepareLayout: async (l) => { layouts.push(l); } }, "link");
		assert.equal(await runGslite(argv, d.value), 0, argv.join(" "));
		assert.deepEqual(layouts.map((l) => [l.mode, l.agentDir, l.runtimeDir]), [["link", linkedPiHome, join(root, "runtime", "pi-rust")]]);
	}
});

test("a persisted isolated mode or no preference launches the isolated home", async () => {
	for (const persisted of ["isolated", undefined] as const) {
		const d = deps({ writeHomePreference: forbidden.writeHomePreference }, persisted);
		assert.equal(await runGslite([], d.value), 7);
		assert.equal(d.spawned[0].env.PI_CODING_AGENT_DIR, isolatedAgentDir);
		assert.deepEqual(d.reads, [join(userHome, ".gslite")]);
	}
});

test("explicit home flags override the persisted mode for one invocation and never rewrite it", async () => {
	const chosen = resolve("/work/agent-home");
	const cases: [string[], GslitePersistedHome, string][] = [
		[["--isolated", "-p", "hi"], "link", isolatedAgentDir],
		[["--home", chosen, "-p", "hi"], "link", chosen],
		[["--link", "-p", "hi"], "isolated", linkedPiHome],
	];
	for (const [argv, persisted, agentDir] of cases) {
		const d = deps({ writeHomePreference: forbidden.writeHomePreference }, persisted);
		assert.equal(await runGslite(argv, d.value), 7, argv.join(" "));
		assert.deepEqual(d.spawned[0].args, ["--extension", packageRoot, "-p", "hi"]);
		assert.equal(d.spawned[0].env.PI_CODING_AGENT_DIR, agentDir);
	}
});

test("a relative GSLITE_HOME fails before provisioning", async () => {
	const d = deps({ ...forbidden, env: { GSLITE_HOME: "rel" } });
	assert.equal(await runGslite([], d.value), 1);
	assert.match(d.err.join(""), /^gslite: GSLITE_HOME must be an absolute path/);
});

// ---- home import-pi (T3, S3) ----

const src = (name: string) => join(linkedPiHome, name);
const dst = (name: string) => join(isolatedAgentDir, name);
const fullSettings = { defaultProvider: "anthropic", defaultModel: "claude-x", defaultThinkingLevel: "high", theme: "dark", npmCommand: ["pnpm"], packages: ["npm:pkg"], extensions: ["/ext"] };
const fullSource: Record<string, string | MemoryEntry> = {
	[src("auth.json")]: "{\"anthropic\":{\"type\":\"api_key\",\"key\":\"synthetic\"}}",
	[src("mcp.json")]: "{\"mcpServers\":{}}",
	[src("settings.json")]: JSON.stringify(fullSettings),
	[src("sessions")]: { kind: "other" },
	[src("extensions")]: { kind: "other" },
	[src("AGENTS.md")]: "project context",
	[src("models.json")]: "{}",
};
const importUsage = { kind: "usage-error", message: "Usage: gslite home import-pi [--dry-run]" };
const importFlagged = { kind: "usage-error", message: "gslite home import-pi always imports into the isolated GSLite home and does not take --link or --home" };

function report(lines: string[], summary: string, dryRun = false, source = linkedPiHome, target = isolatedAgentDir): string {
	const header = dryRun ? `Dry run: would import from ${source} into ${target}\n` : `Importing from ${source} into ${target}\n`;
	return header + lines.map((line) => `  ${line}\n`).join("") + `Summary: ${summary}${dryRun ? "; nothing was written" : ""}\n`;
}

async function runImport(files: Record<string, string | MemoryEntry>, options: Parameters<typeof memoryFs>[1] = {}, argv = ["home", "import-pi"], overrides: Partial<GsliteDeps> = {}, persisted?: GslitePersistedHome) {
	const mem = memoryFs(files, options);
	const sourceBefore = mem.snapshot(linkedPiHome);
	const d = deps({ ...forbidden, importFs: mem.fs, ...overrides }, persisted);
	const code = await runGslite(argv, d.value);
	assert.deepEqual(mem.snapshot(linkedPiHome), sourceBefore, "the source Pi home is never modified");
	assert.deepEqual(d.calls, []);
	assert.deepEqual(d.reads, [], "the persisted home mode is not consulted");
	return { code, out: d.out.join(""), err: d.err.join(""), ops: mem.ops, mem };
}

test("home import-pi parses --dry-run and help, and rejects extra arguments and non-isolated home flags", () => {
	const abs = resolve("/work/agent-home");
	assert.deepEqual(parseGsliteArgs(["home", "import-pi"]), { kind: "home-import-pi", dryRun: false });
	assert.deepEqual(parseGsliteArgs(["home", "import-pi", "--dry-run"]), { kind: "home-import-pi", dryRun: true });
	assert.deepEqual(parseGsliteArgs(["--isolated", "home", "import-pi"]), { kind: "home-import-pi", dryRun: false });
	assert.deepEqual(parseGsliteArgs(["--isolated", "home", "import-pi", "--dry-run"]), { kind: "home-import-pi", dryRun: true });
	for (const argv of [["home", "import-pi", "--help"], ["home", "import-pi", "-h"], ["home", "import-pi", "--dry-run", "--help"]]) assert.deepEqual(parseGsliteArgs(argv), { kind: "help" }, argv.join(" "));
	for (const argv of [["home", "import-pi", "extra"], ["home", "import-pi", "--dry-run", "--dry-run"], ["home", "import-pi", "--force"], ["home", "import-pi", "--help", "x"], ["home", "import-pi", ""], ["home", "import-pi", "--link"]]) {
		assert.deepEqual(parseGsliteArgs(argv), importUsage, argv.join(" "));
	}
	for (const argv of [["--link", "home", "import-pi"], ["--link", "home", "import-pi", "--dry-run"], ["--home", abs, "home", "import-pi"], [`--home=${abs}`, "home", "import-pi", "--dry-run"]]) {
		assert.deepEqual(parseGsliteArgs(argv), importFlagged, argv.join(" "));
	}
	// Other home words and non-leading uses are unchanged.
	assert.deepEqual(parseGsliteArgs(["home", "Import-pi"]), { kind: "usage-error", message: "Usage: gslite home [link|isolated] or gslite home import-pi [--dry-run]" });
	assert.deepEqual(parseGsliteArgs(["-p", "home", "import-pi"]), { kind: "run", args: ["-p", "home", "import-pi"] });
});

test("home import-pi usage errors and help touch nothing", async () => {
	const cases: [string[], number, string, string][] = [
		[["home", "import-pi", "extra"], 1, "", "gslite: Usage: gslite home import-pi [--dry-run]\n"],
		[["--link", "home", "import-pi"], 1, "", `gslite: ${importFlagged.message}\n`],
		[["--home", resolve("/work/agent-home"), "home", "import-pi", "--dry-run"], 1, "", `gslite: ${importFlagged.message}\n`],
		[["home", "import-pi", "--help"], 0, helpText("0.1.0", PI_RUST_VERSION), ""],
	];
	for (const [argv, code, out, err] of cases) {
		const d = deps(forbidden, "link");
		assert.equal(await runGslite(argv, d.value), code, argv.join(" "));
		assert.equal(d.out.join(""), out);
		assert.equal(d.err.join(""), err);
		assert.deepEqual(d.calls, []);
	}
});

test("home import-pi copies only the credential store, MCP config and missing default keys into the isolated home", async () => {
	const r = await runImport(fullSource, {}, ["home", "import-pi"], {}, "link");
	assert.equal(r.code, 0);
	assert.equal(r.err, "");
	assert.equal(r.out, report(["auth.json: copied", "mcp.json: copied", "settings.json: copied defaultProvider, defaultModel, defaultThinkingLevel"], "3 copied, 0 kept, 0 not found, 0 skipped, 0 failed"));
	assert.deepEqual(r.ops, [
		`copy:${src("auth.json")}->${dst("auth.json")}:private`,
		`copy:${src("mcp.json")}->${dst("mcp.json")}:preserve`,
		`write:${dst("settings.json")}`,
	]);
	assert.deepEqual(r.mem.snapshot(isolatedAgentDir).map(([p]) => p), [dst("auth.json"), dst("mcp.json"), dst("settings.json")].sort(), "sessions, extensions, context and other files are not copied");
	const settings = r.mem.entries.get(dst("settings.json"));
	assert.equal(settings?.kind === "file" && settings.text, `${JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-x", defaultThinkingLevel: "high" }, null, 2)}\n`);
});

test("home import-pi --dry-run reports the same plan and writes nothing", async () => {
	const empty = await runImport(fullSource, {}, ["home", "import-pi", "--dry-run"]);
	assert.equal(empty.code, 0);
	assert.equal(empty.out, report(["auth.json: would copy", "mcp.json: would copy", "settings.json: would copy defaultProvider, defaultModel, defaultThinkingLevel"], "3 would copy, 0 kept, 0 not found, 0 skipped, 0 failed", true));
	assert.deepEqual(empty.ops, []);
	assert.deepEqual(empty.mem.snapshot(isolatedAgentDir), []);
	const existing = await runImport({ ...fullSource, [dst("auth.json")]: "mine", [dst("settings.json")]: "{\"defaultModel\":\"mine\"}" }, {}, ["--isolated", "home", "import-pi", "--dry-run"]);
	assert.equal(existing.out, report(["auth.json: already present, kept", "mcp.json: would copy", "settings.json: would copy defaultProvider, defaultThinkingLevel"], "2 would copy, 1 kept, 0 not found, 0 skipped, 0 failed", true));
	assert.deepEqual(existing.ops, []);
	const settings = existing.mem.entries.get(dst("settings.json"));
	assert.equal(settings?.kind === "file" && settings.text, "{\"defaultModel\":\"mine\"}");
});

test("home import-pi keeps existing target files and keys and rewrites settings only when a key is added", async () => {
	const target = { [dst("auth.json")]: "mine", [dst("mcp.json")]: "{\"mcpServers\":{\"own\":{}}}", [dst("settings.json")]: "{\"defaultModel\":\"mine\",\"theme\":\"light\",\"nested\":{\"a\":1}}" };
	const first = await runImport({ ...fullSource, ...target });
	assert.equal(first.code, 0);
	assert.equal(first.out, report(["auth.json: already present, kept", "mcp.json: already present, kept", "settings.json: copied defaultProvider, defaultThinkingLevel"], "1 copied, 2 kept, 0 not found, 0 skipped, 0 failed"));
	assert.deepEqual(first.ops, [`write:${dst("settings.json")}`]);
	const text = (p: string) => { const e = first.mem.entries.get(p); return e?.kind === "file" ? e.text : undefined; };
	assert.equal(text(dst("auth.json")), "mine");
	assert.equal(text(dst("mcp.json")), "{\"mcpServers\":{\"own\":{}}}");
	assert.equal(text(dst("settings.json")), `${JSON.stringify({ defaultModel: "mine", theme: "light", nested: { a: 1 }, defaultProvider: "anthropic", defaultThinkingLevel: "high" }, null, 2)}\n`);

	const again = await runImport(Object.fromEntries([...first.mem.entries].map(([p, e]) => [p, e])));
	assert.equal(again.code, 0);
	assert.equal(again.out, report(["auth.json: already present, kept", "mcp.json: already present, kept", "settings.json: already present, kept"], "0 copied, 3 kept, 0 not found, 0 skipped, 0 failed"));
	assert.deepEqual(again.ops, [], "settings are not rewritten when nothing changes");

	const nullKey = await runImport({ ...fullSource, [dst("settings.json")]: "{\"defaultProvider\":null,\"defaultModel\":\"\",\"defaultThinkingLevel\":\"off\"}" });
	assert.match(nullKey.out, /\n {2}settings\.json: already present, kept\n/, "existing target keys are never overwritten, even null or empty");
	assert.deepEqual(nullKey.ops.filter((op) => op.startsWith("write:")), []);
});

test("home import-pi reports missing, non-regular and malformed items without writing them", async () => {
	const none = await runImport({ [src("sessions")]: { kind: "other" } });
	assert.equal(none.code, 0);
	assert.equal(none.out, report(["auth.json: not found", "mcp.json: not found", "settings.json: not found"], "0 copied, 0 kept, 3 not found, 0 skipped, 0 failed"));
	assert.deepEqual(none.ops, []);

	const links = await runImport({ [src("auth.json")]: { kind: "other" }, [src("mcp.json")]: { kind: "other" }, [src("settings.json")]: { kind: "other" } });
	assert.equal(links.code, 0);
	assert.equal(links.out, report(["auth.json: skipped: source is not a regular file", "mcp.json: skipped: source is not a regular file", "settings.json: skipped: source is not a regular file"], "0 copied, 0 kept, 0 not found, 3 skipped, 0 failed"));
	assert.deepEqual(links.ops, []);

	const settingsCases: [Record<string, string | MemoryEntry>, string][] = [
		[{ [src("settings.json")]: "{ not json" }, "skipped: source is not a JSON object"],
		[{ [src("settings.json")]: "[1]" }, "skipped: source is not a JSON object"],
		[{ [src("settings.json")]: "null" }, "skipped: source is not a JSON object"],
		[{ [src("settings.json")]: JSON.stringify(fullSettings), [dst("settings.json")]: "{ broken" }, "skipped: target is not a JSON object, left unchanged"],
		[{ [src("settings.json")]: JSON.stringify(fullSettings), [dst("settings.json")]: "[]" }, "skipped: target is not a JSON object, left unchanged"],
		[{ [src("settings.json")]: JSON.stringify(fullSettings), [dst("settings.json")]: { kind: "other" } }, "skipped: target is not a regular file, left unchanged"],
		[{ [src("settings.json")]: "{\"theme\":\"dark\",\"npmCommand\":[\"npm\"]}" }, "not found (no defaultProvider, defaultModel or defaultThinkingLevel)"],
		[{ [src("settings.json")]: "{\"defaultModel\":5,\"defaultProvider\":\"\"}" }, "not found (no defaultProvider, defaultModel or defaultThinkingLevel)"],
	];
	for (const [files, status] of settingsCases) {
		const r = await runImport(files);
		assert.equal(r.code, 0, status);
		assert.equal(r.out.split("\n")[3], `  settings.json: ${status}`);
		assert.deepEqual(r.ops, [], status);
		for (const [p, e] of Object.entries(files)) assert.deepEqual(r.mem.entries.get(p), typeof e === "string" ? { kind: "file", text: e } : e, "a malformed target is left unchanged");
	}
});

test("home import-pi refuses when the source and target are the same directory", async () => {
	const message = `gslite: home import-pi source and target are the same directory (${isolatedAgentDir}); nothing was imported\n`;
	const files = { [dst("settings.json")]: JSON.stringify(fullSettings), [dst("auth.json")]: "x" };
	for (const argv of [["home", "import-pi"], ["home", "import-pi", "--dry-run"]]) {
		const mem = memoryFs(files);
		const d = deps({ ...forbidden, importFs: mem.fs, env: { PI_CODING_AGENT_DIR: isolatedAgentDir } });
		assert.equal(await runGslite(argv, d.value), 1);
		assert.equal(d.err.join(""), message);
		assert.deepEqual(d.out, []);
		assert.deepEqual(mem.ops, []);
	}
	// A symlinked alias of the target is the same canonical directory.
	const alias = memoryFs(fullSource, { canonical: (p) => (p === linkedPiHome ? isolatedAgentDir : p) });
	const d = deps({ ...forbidden, importFs: alias.fs });
	assert.equal(await runGslite(["home", "import-pi"], d.value), 1);
	assert.equal(d.err.join(""), message);
	assert.deepEqual(alias.ops, []);
	const relative = deps({ ...forbidden, importFs: memoryFs().fs, env: { GSLITE_HOME: "rel" } });
	assert.equal(await runGslite(["home", "import-pi"], relative.value), 1);
	assert.match(relative.err.join(""), /^gslite: GSLITE_HOME must be an absolute path/);
	// Overlapping directories are refused in both directions.
	for (const env of [{ GENTLE_SHELL_USER_PI_HOME: join(userHome, ".gslite") }, { PI_CODING_AGENT_DIR: join(isolatedAgentDir, "nested") }]) {
		const mem = memoryFs(files);
		const overlap = deps({ ...forbidden, importFs: mem.fs, env });
		assert.equal(await runGslite(["home", "import-pi"], overlap.value), 1);
		assert.match(overlap.err.join(""), /^gslite: home import-pi source and target overlap \(.+ and .+\); nothing was imported\n$/);
		assert.deepEqual(overlap.out, []);
		assert.deepEqual(mem.ops, []);
	}
	// Aliases that canonicalize to a strict ancestor or descendant are still overlapping.
	for (const [alias, resolved] of [["/alias/ancestor", join(userHome, ".gslite")], ["/alias/descendant", join(isolatedAgentDir, "nested")]] as const) {
		const aliasOverlap = memoryFs(files, { canonical: (p) => (p === alias ? resolved : p) });
		const aliased = deps({ ...forbidden, importFs: aliasOverlap.fs, env: { GENTLE_SHELL_USER_PI_HOME: alias } });
		assert.equal(await runGslite(["home", "import-pi"], aliased.value), 1);
		assert.match(aliased.err.join(""), /^gslite: home import-pi source and target overlap \(.+ and .+\); nothing was imported\n$/);
		assert.deepEqual(aliased.out, []);
		assert.deepEqual(aliasOverlap.ops, []);
	}
	// A sibling sharing a name prefix with the target is not overlapping and imports normally.
	const siblingSource = `${isolatedAgentDir}-old`;
	const sibling = memoryFs({ [join(siblingSource, "auth.json")]: "sibling-key" });
	const siblingRun = deps({ ...forbidden, importFs: sibling.fs, env: { PI_CODING_AGENT_DIR: siblingSource } });
	assert.equal(await runGslite(["home", "import-pi"], siblingRun.value), 0);
	assert.equal(siblingRun.err.join(""), "");
	assert.match(siblingRun.out.join(""), /auth\.json: copied/);
	assert.deepEqual(sibling.ops, [`copy:${join(siblingSource, "auth.json")}->${dst("auth.json")}:private`]);
	assert.deepEqual(sibling.entries.get(dst("auth.json")), { kind: "file", text: "sibling-key" });
});

test("home import-pi reads the user Pi home recorded by a nested launch and imports into a custom GSLITE_HOME", async () => {
	const custom = resolve("/data/gslite-home");
	const recorded = resolve("/recorded/pi");
	const mem = memoryFs({ [join(recorded, "auth.json")]: "k" });
	const d = deps({ ...forbidden, importFs: mem.fs, env: { GSLITE_HOME: custom, GENTLE_SHELL_USER_PI_HOME: recorded, PI_CODING_AGENT_DIR: join(custom, "agent") } });
	assert.equal(await runGslite(["home", "import-pi"], d.value), 0);
	assert.equal(d.out.join(""), report(["auth.json: copied", "mcp.json: not found", "settings.json: not found"], "1 copied, 0 kept, 2 not found, 0 skipped, 0 failed", false, recorded, join(custom, "agent")));
	assert.deepEqual(mem.ops, [`copy:${join(recorded, "auth.json")}->${join(custom, "agent", "auth.json")}:private`]);
});

test("home import-pi reports a failed item, exits 1 and keeps items already copied", async () => {
	const failCopy = await runImport(fullSource, { fail: (op, p) => (op === "copy" && p === dst("mcp.json") ? new Error("EACCES: permission denied") : undefined) });
	assert.equal(failCopy.code, 1);
	assert.equal(failCopy.out, report(["auth.json: copied", "mcp.json: failed: EACCES: permission denied", "settings.json: copied defaultProvider, defaultModel, defaultThinkingLevel"], "2 copied, 0 kept, 0 not found, 0 skipped, 1 failed"));
	assert.equal(failCopy.err, "gslite: home import-pi failed for 1 item(s); items already copied were kept\n");
	assert.ok(failCopy.mem.entries.has(dst("auth.json")), "the credential copy stays");
	assert.equal(failCopy.mem.entries.has(dst("mcp.json")), false);

	const failWrite = await runImport(fullSource, { fail: (op) => (op === "write" ? new Error("ENOSPC: no space left") : undefined) });
	assert.equal(failWrite.code, 1);
	assert.equal(failWrite.out.split("\n")[3], "  settings.json: failed: ENOSPC: no space left");
	assert.deepEqual(failWrite.ops, [`copy:${src("auth.json")}->${dst("auth.json")}:private`, `copy:${src("mcp.json")}->${dst("mcp.json")}:preserve`]);

	const failRead = await runImport(fullSource, { fail: (op, p) => (op === "read" && p === src("settings.json") ? new Error("EACCES: settings") : undefined) }, ["home", "import-pi", "--dry-run"]);
	assert.equal(failRead.code, 1);
	assert.equal(failRead.out.split("\n")[3], "  settings.json: failed: EACCES: settings");
	assert.deepEqual(failRead.ops, []);

	// Dry-run validates copy sources too: an unreadable credential file is failed, not reported as copyable.
	const failDrySource = await runImport(fullSource, { fail: (op, p) => (op === "read" && p === src("auth.json") ? new Error("EACCES: credentials") : undefined) }, ["home", "import-pi", "--dry-run"]);
	assert.equal(failDrySource.code, 1);
	assert.match(failDrySource.out, /auth\.json: failed: EACCES: credentials/);
	assert.deepEqual(failDrySource.ops, []);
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

test("bin/gslite.mjs --link setup creates GSLite state but never the linked Pi home", async (t) => {
	const dir = await tempDir(t);
	const bin = fileURLToPath(new URL("../bin/gslite.mjs", import.meta.url));
	const home = join(dir, "gslite-home");
	const piHome = join(dir, "user-pi", "agent");
	const fakePi = join(dir, "fake-pi");
	await writeFile(fakePi, "binary");
	const env: Record<string, string | undefined> = { ...process.env, GSLITE_HOME: home, GENTLE_SHELL_USER_PI_HOME: piHome, PI_CODING_AGENT_DIR: piHome, GSLITE_PI_RUST_BIN: fakePi };
	const version = spawnSync(process.execPath, [bin, "--link", "--version"], { env, encoding: "utf8" });
	assert.equal(version.status, 0, version.stderr);
	await assert.rejects(stat(home), "--version must not create the GSLite home");
	const linked = spawnSync(process.execPath, [bin, "--link", "setup"], { env, encoding: "utf8" });
	assert.equal(linked.status, 0, linked.stderr);
	assert.match(linked.stdout, /ready at /);
	assert.ok((await stat(join(home, "gentle-ai"))).isDirectory());
	await assert.rejects(stat(join(home, "agent")));
	await assert.rejects(stat(piHome), "the linked Pi home must not be created");
	const chosen = join(dir, "chosen-agent");
	const pathMode = spawnSync(process.execPath, [bin, "--home", chosen, "setup"], { env, encoding: "utf8" });
	assert.equal(pathMode.status, 0, pathMode.stderr);
	assert.ok((await stat(chosen)).isDirectory());
	const conflict = spawnSync(process.execPath, [bin, "--link", "--isolated"], { env, encoding: "utf8" });
	assert.equal(conflict.status, 1);
	assert.equal(conflict.stderr, "gslite: use only one of --link, --isolated or --home <dir>\n");
});

test("bin/gslite.mjs home link/isolated persist config.json under GSLITE_HOME without creating the linked Pi home", async (t) => {
	const dir = await tempDir(t);
	const bin = fileURLToPath(new URL("../bin/gslite.mjs", import.meta.url));
	const home = join(dir, "gslite-home");
	const piHome = join(dir, "user-pi", "agent");
	const config = join(home, "config.json");
	const fakePi = join(dir, "fake-pi");
	await writeFile(fakePi, "binary");
	const env: Record<string, string | undefined> = { ...process.env, GSLITE_HOME: home, GENTLE_SHELL_USER_PI_HOME: piHome, PI_CODING_AGENT_DIR: piHome, GSLITE_PI_RUST_BIN: fakePi };
	const run = (...argv: string[]) => spawnSync(process.execPath, [bin, ...argv], { env, encoding: "utf8" });

	const initial = run("home");
	assert.equal(initial.status, 0, initial.stderr);
	assert.equal(initial.stdout, `isolated ${join(home, "agent")}\n`);
	await assert.rejects(stat(home), "home must not create the GSLite state root");

	const link = run("home", "link");
	assert.equal(link.status, 0, link.stderr);
	assert.equal(link.stdout, `link ${piHome}\n`);
	assert.equal(link.stderr, "");
	assert.equal(await readFile(config, "utf8"), "{\"home\":\"link\"}\n");
	assert.deepEqual(await readdir(home), ["config.json"], "only config.json, no temp file, layout or runtime");
	if (process.platform !== "win32") {
		assert.equal((await stat(config)).mode & 0o777, 0o600);
		assert.equal((await stat(home)).mode & 0o777, 0o700);
	}
	await assert.rejects(stat(piHome), "the linked Pi home must not be created");

	const shown = run("home");
	assert.equal(shown.status, 0, shown.stderr);
	assert.equal(shown.stdout, `link ${piHome}\n`);
	const override = run("--isolated", "home");
	assert.equal(override.stdout, `isolated ${join(home, "agent")}\n`);
	assert.equal(await readFile(config, "utf8"), "{\"home\":\"link\"}\n", "an explicit flag never rewrites config");

	const setup = run("setup");
	assert.equal(setup.status, 0, setup.stderr);
	assert.ok((await stat(join(home, "gentle-ai"))).isDirectory());
	await assert.rejects(stat(join(home, "agent")), "a persisted link must not create the isolated agent dir");
	await assert.rejects(stat(piHome), "a persisted link must not create the linked Pi home");

	const invalid = run("home", "bogus");
	assert.equal(invalid.status, 1);
	assert.equal(invalid.stderr, "gslite: Usage: gslite home [link|isolated] or gslite home import-pi [--dry-run]\n");
	assert.equal(await readFile(config, "utf8"), "{\"home\":\"link\"}\n");

	const isolated = run("home", "isolated");
	assert.equal(isolated.status, 0, isolated.stderr);
	assert.equal(isolated.stdout, `isolated ${join(home, "agent")}\n`);
	assert.equal(await readFile(config, "utf8"), "{\"home\":\"isolated\"}\n");
	assert.equal(run("home").stdout, `isolated ${join(home, "agent")}\n`);

	await writeFile(config, "{ not json");
	assert.equal(run("home").stdout, `isolated ${join(home, "agent")}\n`, "a malformed config falls back to isolated");
	await writeFile(config, "{\"home\":\"path\"}\n");
	assert.equal(run("home").stdout, `isolated ${join(home, "agent")}\n`, "an unknown mode falls back to isolated");
	assert.deepEqual((await readdir(home)).sort(), ["config.json", "gentle-ai"]);
});

// Every entry under root with its type, mode and content, without following symlinks.
async function treeSnapshot(root: string): Promise<string[]> {
	const out: string[] = [];
	const walk = async (dir: string) => {
		for (const name of (await readdir(dir)).sort()) {
			const full = join(dir, name);
			const info = await lstat(full);
			const rel = path.relative(root, full);
			if (info.isDirectory()) {
				out.push(`dir ${rel} ${info.mode & 0o777}`);
				await walk(full);
			} else if (info.isFile()) out.push(`file ${rel} ${info.mode & 0o777} ${createHash("sha256").update(await readFile(full)).digest("hex")}`);
			else out.push(`other ${rel}`);
		}
	};
	await walk(root);
	return out;
}

async function importFixture(t: { after(fn: () => Promise<void>): void }) {
	const dir = await tempDir(t);
	const bin = fileURLToPath(new URL("../bin/gslite.mjs", import.meta.url));
	const home = join(dir, "gslite-home");
	const piHome = join(dir, "user-pi", "agent");
	const target = join(home, "agent");
	const env: Record<string, string | undefined> = { ...process.env, GSLITE_HOME: home, GENTLE_SHELL_USER_PI_HOME: piHome, PI_CODING_AGENT_DIR: piHome, GSLITE_PI_RUST_BIN: join(dir, "missing-pi") };
	const run = (...argv: string[]) => spawnSync(process.execPath, [bin, ...argv], { env, encoding: "utf8" });
	return { dir, bin, home, piHome, target, env, run };
}

test("bin/gslite.mjs home import-pi copies only credentials, MCP config and missing default keys from a synthetic Pi home", async (t) => {
	const { home, piHome, target, env, bin, run } = await importFixture(t);
	const settings = { defaultProvider: "anthropic", defaultModel: "claude-x", defaultThinkingLevel: "high", theme: "dark", npmCommand: ["pnpm"], packages: ["npm:pkg"], extensions: ["/ext"] };
	for (const sub of ["sessions", "packages", "extensions", "themes", "cache"]) await mkdir(join(piHome, sub), { recursive: true });
	await writeFile(join(piHome, "auth.json"), "{\"anthropic\":{\"type\":\"api_key\",\"key\":\"synthetic\"}}");
	await writeFile(join(piHome, "mcp.json"), "{\"mcpServers\":{}}");
	await writeFile(join(piHome, "settings.json"), JSON.stringify(settings));
	await writeFile(join(piHome, "sessions", "s.jsonl"), "{}\n");
	await writeFile(join(piHome, "extensions", "e.ts"), "export {}");
	await writeFile(join(piHome, "themes", "t.json"), "{}");
	await writeFile(join(piHome, "cache", "c"), "cache");
	await writeFile(join(piHome, "AGENTS.md"), "context");
	await writeFile(join(piHome, "models.json"), "{}");
	if (process.platform !== "win32") {
		await chmod(join(piHome, "auth.json"), 0o644);
		await chmod(join(piHome, "mcp.json"), 0o640);
	}
	const sourceBefore = await treeSnapshot(piHome);

	const dry = run("home", "import-pi", "--dry-run");
	assert.equal(dry.status, 0, dry.stderr);
	assert.equal(dry.stderr, "");
	assert.equal(dry.stdout, report(["auth.json: would copy", "mcp.json: would copy", "settings.json: would copy defaultProvider, defaultModel, defaultThinkingLevel"], "3 would copy, 0 kept, 0 not found, 0 skipped, 0 failed", true, piHome, target));
	await assert.rejects(stat(home), "a dry run creates nothing");

	const real = run("home", "import-pi");
	assert.equal(real.status, 0, real.stderr);
	assert.equal(real.stderr, "");
	assert.equal(real.stdout, report(["auth.json: copied", "mcp.json: copied", "settings.json: copied defaultProvider, defaultModel, defaultThinkingLevel"], "3 copied, 0 kept, 0 not found, 0 skipped, 0 failed", false, piHome, target));
	assert.deepEqual(await readdir(home), ["agent"]);
	assert.deepEqual((await readdir(target)).sort(), ["auth.json", "mcp.json", "settings.json"], "no sessions, packages, extensions, themes, caches, context or temp files");
	assert.equal(await readFile(join(target, "auth.json"), "utf8"), "{\"anthropic\":{\"type\":\"api_key\",\"key\":\"synthetic\"}}");
	assert.equal(await readFile(join(target, "mcp.json"), "utf8"), "{\"mcpServers\":{}}");
	assert.deepEqual(JSON.parse(await readFile(join(target, "settings.json"), "utf8")), { defaultProvider: "anthropic", defaultModel: "claude-x", defaultThinkingLevel: "high" });
	if (process.platform !== "win32") {
		assert.equal((await stat(join(target, "auth.json"))).mode & 0o777, 0o600, "the credential store is private");
		assert.equal((await stat(join(target, "mcp.json"))).mode & 0o777, 0o640, "the MCP config keeps the source mode");
		assert.equal((await stat(target)).mode & 0o777, 0o700);
	}
	assert.deepEqual(await treeSnapshot(piHome), sourceBefore, "the source Pi home is unchanged");

	const targetBefore = await treeSnapshot(target);
	const again = run("home", "import-pi");
	assert.equal(again.status, 0, again.stderr);
	assert.equal(again.stdout, report(["auth.json: already present, kept", "mcp.json: already present, kept", "settings.json: already present, kept"], "0 copied, 3 kept, 0 not found, 0 skipped, 0 failed", false, piHome, target));
	assert.deepEqual(await treeSnapshot(target), targetBefore);

	const same = spawnSync(process.execPath, [bin, "home", "import-pi"], { env: { ...env, GENTLE_SHELL_USER_PI_HOME: target, PI_CODING_AGENT_DIR: target }, encoding: "utf8" });
	assert.equal(same.status, 1);
	assert.equal(same.stdout, "");
	assert.equal(same.stderr, `gslite: home import-pi source and target are the same directory (${target}); nothing was imported\n`);
	const flagged = run("--link", "home", "import-pi");
	assert.equal(flagged.status, 1);
	assert.equal(flagged.stderr, "gslite: gslite home import-pi always imports into the isolated GSLite home and does not take --link or --home\n");
	assert.deepEqual(await treeSnapshot(target), targetBefore);
	assert.deepEqual(await treeSnapshot(piHome), sourceBefore);
});

test("bin/gslite.mjs home import-pi merges missing default keys, keeps existing files and leaves malformed settings alone", async (t) => {
	const { home, piHome, target, run } = await importFixture(t);
	await mkdir(piHome, { recursive: true });
	await mkdir(target, { recursive: true });
	await writeFile(join(piHome, "auth.json"), "source");
	await writeFile(join(piHome, "settings.json"), JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-x", defaultThinkingLevel: "high", theme: "dark" }));
	await writeFile(join(target, "auth.json"), "mine");
	await writeFile(join(target, "settings.json"), "{\"defaultModel\":\"mine\",\"theme\":\"light\"}\n");
	if (process.platform !== "win32") await chmod(join(target, "settings.json"), 0o664);

	const merged = run("--isolated", "home", "import-pi");
	assert.equal(merged.status, 0, merged.stderr);
	assert.equal(merged.stdout, report(["auth.json: already present, kept", "mcp.json: not found", "settings.json: copied defaultProvider, defaultThinkingLevel"], "1 copied, 1 kept, 1 not found, 0 skipped, 0 failed", false, piHome, target));
	assert.equal(await readFile(join(target, "auth.json"), "utf8"), "mine");
	assert.deepEqual(JSON.parse(await readFile(join(target, "settings.json"), "utf8")), { defaultModel: "mine", theme: "light", defaultProvider: "anthropic", defaultThinkingLevel: "high" });
	if (process.platform !== "win32") assert.equal((await stat(join(target, "settings.json"))).mode & 0o777, 0o664, "the existing settings mode survives replacement");
	assert.deepEqual((await readdir(target)).sort(), ["auth.json", "settings.json"], "no temp file is left behind");
	assert.deepEqual(await readdir(home), ["agent"]);

	await writeFile(join(target, "settings.json"), "{ broken");
	const malformed = run("home", "import-pi");
	assert.equal(malformed.status, 0, malformed.stderr);
	assert.equal(malformed.stdout.split("\n")[3], "  settings.json: skipped: target is not a JSON object, left unchanged");
	assert.equal(await readFile(join(target, "settings.json"), "utf8"), "{ broken");
});

test("bin/gslite.mjs home import-pi skips symlinked source files and creates nothing when nothing is copied", { skip: process.platform === "win32" }, async (t) => {
	const { dir, home, piHome, target, run } = await importFixture(t);
	await mkdir(piHome, { recursive: true });
	const outside = join(dir, "outside");
	await writeFile(outside, "{\"defaultModel\":\"outside\"}");
	await symlink(outside, join(piHome, "auth.json"));
	await symlink(outside, join(piHome, "settings.json"));
	const result = run("home", "import-pi");
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stdout, report(["auth.json: skipped: source is not a regular file", "mcp.json: not found", "settings.json: skipped: source is not a regular file"], "0 copied, 0 kept, 1 not found, 2 skipped, 0 failed", false, piHome, target));
	await assert.rejects(stat(home), "no target directory is created when nothing is written");
});

test("bin/gslite.mjs home import-pi rejects a symlinked target component", async (t) => {
	const { dir, home, piHome, target, run } = await importFixture(t);
	const outside = join(dir, "outside");
	await mkdir(outside, { recursive: true });
	await mkdir(home, { recursive: true });
	await symlink(outside, target, process.platform === "win32" ? "junction" : "dir");
	await mkdir(piHome, { recursive: true });
	await writeFile(join(piHome, "auth.json"), "source");
	await writeFile(join(piHome, "settings.json"), JSON.stringify({ defaultProvider: "anthropic" }));
	const result = run("home", "import-pi");
	assert.equal(result.status, 1);
	assert.match(result.stdout, /auth\.json: failed: .*symlink components are not allowed/);
	assert.match(result.stdout, /settings\.json: failed: .*symlink components are not allowed/);
	await assert.rejects(stat(join(outside, "auth.json")), "nothing is written through the symlinked target");
});

test("bin/gslite.mjs home import-pi rejects a symlinked source component", async (t) => {
	const { dir, piHome, target, run } = await importFixture(t);
	const realPiHome = join(dir, "real-pi");
	await mkdir(realPiHome, { recursive: true });
	await writeFile(join(realPiHome, "auth.json"), "source");
	await mkdir(path.dirname(piHome), { recursive: true });
	await symlink(realPiHome, piHome, process.platform === "win32" ? "junction" : "dir");
	const dry = run("home", "import-pi", "--dry-run");
	assert.equal(dry.status, 1);
	assert.match(dry.stdout, /auth\.json: failed: .*symlink components are not allowed/);
	await assert.rejects(stat(target), "a dry run writes nothing");
	const result = run("home", "import-pi");
	assert.equal(result.status, 1);
	assert.match(result.stdout, /auth\.json: failed: .*symlink components are not allowed/);
	await assert.rejects(stat(target), "nothing is copied through the symlinked source");
});

test("bin/gslite.mjs home import-pi allows a symlinked ancestor above the configured source root", async (t) => {
	const { dir, piHome, target, run } = await importFixture(t);
	const realUserDir = join(dir, "real-user");
	await mkdir(join(realUserDir, "agent"), { recursive: true });
	await writeFile(join(realUserDir, "agent", "auth.json"), "source");
	await symlink(realUserDir, path.dirname(piHome), process.platform === "win32" ? "junction" : "dir");
	const result = run("home", "import-pi");
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /auth\.json: copied/);
	assert.equal(await readFile(join(target, "auth.json"), "utf8"), "source");
});

test("bin/gslite.mjs home link cleans its temp file when config replacement fails", async (t) => {
	const dir = await tempDir(t);
	const bin = fileURLToPath(new URL("../bin/gslite.mjs", import.meta.url));
	const home = join(dir, "home");
	await mkdir(join(home, "config.json"), { recursive: true });
	const result = spawnSync(process.execPath, [bin, "home", "link"], { env: { ...process.env, GSLITE_HOME: home }, encoding: "utf8" });
	assert.equal(result.status, 1);
	assert.match(result.stderr, /^gslite: /);
	assert.deepEqual((await readdir(home)).filter((name) => name.includes(".tmp")), []);
});

test("bin/gslite.mjs warns and falls back when config.json is unreadable", { skip: process.platform === "win32" }, async (t) => {
	const dir = await tempDir(t);
	const bin = fileURLToPath(new URL("../bin/gslite.mjs", import.meta.url));
	const home = join(dir, "home");
	await mkdir(home, { recursive: true });
	const config = join(home, "config.json");
	await writeFile(config, "{\"home\":\"link\"}\n");
	await chmod(config, 0o000);
	let readable = true;
	try {
		await readFile(config);
	} catch {
		readable = false;
	}
	if (readable) {
		await chmod(config, 0o600);
		t.skip("this process can read files with mode 000 (for example root with CAP_DAC_OVERRIDE)");
		return;
	}
	try {
		const result = spawnSync(process.execPath, [bin, "home"], { env: { ...process.env, GSLITE_HOME: home }, encoding: "utf8" });
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stderr, /^gslite: could not read saved home preference \(.+\); using isolated home\n$/);
		assert.equal(result.stdout, `isolated ${join(home, "agent")}\n`);
	} finally {
		await chmod(config, 0o600);
	}
});

test("bin/gslite.mjs treats a non-regular config.json as no preference", async (t) => {
	const dir = await tempDir(t);
	const bin = fileURLToPath(new URL("../bin/gslite.mjs", import.meta.url));
	const home = join(dir, "home");
	await mkdir(join(home, "config.json"), { recursive: true });
	const result = spawnSync(process.execPath, [bin, "home"], { env: { ...process.env, GSLITE_HOME: home }, encoding: "utf8" });
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stdout, `isolated ${join(home, "agent")}\n`);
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
