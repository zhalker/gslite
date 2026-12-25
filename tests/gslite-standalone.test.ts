import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path, { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { MigrationFlowDeps } from "../lib/gslite-migration-flow.ts";
import { CHILD_PACKAGE_INJECTION_ENV, parseChildPackageInjection } from "../lib/child-package-injection.ts";
import { installBundledLauncher } from "../lib/gslite-bundled-launcher.ts";
import {
	attachChildSignalForwarding,
	buildGsliteEnv,
	bundledInstallReport,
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
	resolveLinkedPiConfigHome,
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
	type PackageResource,
	type PathKind,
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
import {
	buildGentleAiMain,
	findExecutableOnPath,
	GENTLE_AI_MAIN_MINIMUM_GO_VERSION,
	GENTLE_AI_MAIN_MODULE,
	GENTLE_AI_MAIN_PACKAGE,
	githubMainCommitUrl,
	GSLITE_GITHUB_RELEASE_URL,
	GSLITE_NPM_LATEST_URL,
	gsliteChannelText,
	gsliteInstallCommand,
	installOwner,
	parseGoVersionOutput,
	parseGsliteChannelState,
	pnpmHomeDir,
	readGsliteChannelState,
	removeOwnedMainOverride,
	resolveLatestGsliteRelease,
	sealedGoEnvironment,
	upgradeGslite,
	type UpgradeCommandOptions,
	type UpgradeCommandResult,
	type UpgradeFetchText,
} from "../lib/gslite-upgrade.ts";

const userHome = resolve("/users/jane");
const packageRoot = resolve("/opt/gslite");
const nodeExec = resolve("/usr/local/bin/node");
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
	// pi-rust 0.12.56 expands a leading `~` in PI_CODING_AGENT_DIR (config.rs).
	assert.equal(resolveUserPiHome({ PI_CODING_AGENT_DIR: "~/.pi/agent" }, userHome), join(userHome, ".pi", "agent"));
	assert.equal(resolveUserPiHome({ PI_CODING_AGENT_DIR: "~/custom" }, userHome), join(userHome, "custom"));
	assert.equal(resolveUserPiHome({ PI_CODING_AGENT_DIR: "~" }, userHome), userHome);
	assert.equal(resolveUserPiHome({ PI_CODING_AGENT_DIR: "~user/x" }, userHome), "~user/x");
	assert.equal(resolveUserPiHome({ GENTLE_SHELL_USER_PI_HOME: "~\\pi\\agent" }, "C:\\Users\\jane", path.win32), "C:\\Users\\jane\\pi\\agent");
});

test("resolveGsliteLayout keeps the runtime under the GSLite root in every mode and the config there outside link mode", () => {
	const root = join(userHome, ".gslite");
	assert.deepEqual(resolveGsliteLayout({ mode: "isolated" }, {}, userHome), gsliteLayout(root));
	assert.deepEqual(resolveGsliteLayout({ mode: "link" }, {}, userHome), {
		mode: "link",
		home: root,
		agentDir: linkedPiHome,
		configDir: join(userHome, ".pi", "gentle-ai"),
		runtimeDir: join(root, "runtime", "pi-rust"),
		ownsAgentDir: false,
	});
	const custom = resolve("/data/gslite-home");
	const linked = resolveGsliteLayout({ mode: "link" }, { GSLITE_HOME: custom, PI_CODING_AGENT_DIR: "/custom/pi" }, userHome);
	assert.equal(linked.home, custom);
	assert.equal(linked.agentDir, "/custom/pi");
	assert.equal(linked.configDir, join(userHome, ".pi", "gentle-ai"), "the linked Pi config home, not <GSLITE_HOME>/gentle-ai");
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
	assert.deepEqual(gsliteOwnedDirs(resolveGsliteLayout({ mode: "link" }, {}, userHome)), [root]);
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

test("linked env points pi-rust at the user Pi home and its config home and keeps the isolation", () => {
	const linked = resolveGsliteLayout({ mode: "link" }, {}, userHome);
	const env = buildGsliteEnv({ GENTLE_PI_CONFIG_HOME: "/elsewhere", GENTLE_SHELL_PREFIX: "/prefix" }, linked, { packageRoot, piRustBin, userHomeDir: userHome });
	assert.equal(env.PI_CODING_AGENT_DIR, linkedPiHome);
	assert.equal(env.GENTLE_PI_AGENT_HOME, linkedPiHome);
	assert.equal(env.GENTLE_SHELL_USER_PI_HOME, linkedPiHome);
	assert.equal(env.GENTLE_SHELL_CONFIG_HOME, join(userHome, ".pi", "gentle-ai"));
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
	assert.equal(innerEnv.GENTLE_SHELL_CONFIG_HOME, join(userHome, ".pi", "gentle-ai"), "a nested linked launch uses the linked Pi config home");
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

test("only leading launcher flags, setup, update, upgrade and deferred self-update are intercepted", () => {
	assert.deepEqual(parseGsliteArgs(["--help"]), { kind: "help" });
	assert.deepEqual(parseGsliteArgs(["-h"]), { kind: "help" });
	assert.deepEqual(parseGsliteArgs(["--version"]), { kind: "version" });
	assert.deepEqual(parseGsliteArgs(["-v"]), { kind: "version" });
	assert.deepEqual(parseGsliteArgs(["setup"]), { kind: "setup" });
	// S1: `update [version]` is the pi-rust updater.
	assert.deepEqual(parseGsliteArgs(["update"]), { kind: "update-pi-rust" });
	assert.deepEqual(parseGsliteArgs(["update", "0.12.57"]), { kind: "update-pi-rust", version: "0.12.57" });
	assert.deepEqual(parseGsliteArgs(["update", "v0.12.57-rc.1"]), { kind: "update-pi-rust", version: "v0.12.57-rc.1" });
	assert.deepEqual(parseGsliteArgs(["update", "--help"]), { kind: "help" });
	assert.deepEqual(parseGsliteArgs(["update", "-h"]), { kind: "help" });
	assert.deepEqual(parseGsliteArgs(["update", "0.12.57", "extra"]), { kind: "usage-error", message: "Usage: gslite update [version]" });
	assert.deepEqual(parseGsliteArgs(["update", "--models"]), { kind: "usage-error", message: "Usage: gslite update [version]" });
	assert.deepEqual(parseGsliteArgs(["update", "--self"]), { kind: "update-deferred" });
	assert.deepEqual(parseGsliteArgs(["update", "--all"]), { kind: "update-deferred" });
	assert.deepEqual(parseGsliteArgs(["update", "pi"]), { kind: "update-deferred" });
	assert.deepEqual(parseGsliteArgs(["update", "self"]), { kind: "update-deferred" });
	// S2: `upgrade [--channel release|main]` updates GSLite itself.
	assert.deepEqual(parseGsliteArgs(["upgrade"]), { kind: "upgrade-gslite", channel: "release" });
	assert.deepEqual(parseGsliteArgs(["upgrade", "--channel", "release"]), { kind: "upgrade-gslite", channel: "release" });
	assert.deepEqual(parseGsliteArgs(["upgrade", "--channel", "main"]), { kind: "upgrade-gslite", channel: "main" });
	assert.deepEqual(parseGsliteArgs(["upgrade", "--channel=main"]), { kind: "upgrade-gslite", channel: "main" });
	assert.deepEqual(parseGsliteArgs(["upgrade", "--channel=release"]), { kind: "upgrade-gslite", channel: "release" });
	assert.deepEqual(parseGsliteArgs(["--link", "upgrade"]), { kind: "upgrade-gslite", channel: "release", home: { mode: "link" } });
	assert.deepEqual(parseGsliteArgs(["upgrade", "--help"]), { kind: "help" });
	assert.deepEqual(parseGsliteArgs(["upgrade", "-h"]), { kind: "help" });
	for (const argv of [["upgrade", "0.12.57"], ["upgrade", "--channel"], ["upgrade", "--channel", "beta"], ["upgrade", "--channel=beta"], ["upgrade", "--channel="], ["upgrade", "--channel", "main", "extra"], ["upgrade", "main"]]) {
		assert.deepEqual(parseGsliteArgs(argv), { kind: "usage-error", message: "Usage: gslite upgrade [--channel release|main]" }, argv.join(" "));
	}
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
	for (const needle of ["gslite", "setup", "gslite update [version]", "pi-rust release", "gslite upgrade [--channel release|main]", "gslite bundled-install", "upgrade GSLite in the bundled home", "release reinstalls the latest published", "main installs GSLite main", "needs Go on PATH", "before pnpm", "<home>/bin", "<home>/gslite/versions", "extensions", "update --extensions", "--help", "--version", "GSLITE_HOME", "~/.gslite", "pi-rust 0.12.77", "--mode rpc", "gslite home ", "home link|isolated", "home import-pi", "<home>/config.json"]) {
		assert.ok(help.includes(needle), `help mentions ${needle}`);
	}
	for (const needle of ["the first session without a bundled install installs the latest", "GSLite release into <home>, then starts it there; --link never does", "explicitly (re)install the bundled launcher", "re-run or migration"]) {
		assert.ok(help.includes(needle), `help describes the first-run auto-provision: ${needle}`);
	}
	assert.equal(help.includes("gslite upgrade [version]"), false, "upgrade no longer names a pi-rust version");
	assert.equal(help.includes("<home>/channel.json"), false, "help no longer names the legacy channel file");
	assert.equal(help.includes("main is not supported yet"), false, "help no longer calls main unsupported");
	assert.equal(versionText("0.1.0", PI_RUST_VERSION), "gslite 0.1.0 (pi-rust 0.12.77)\n");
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
		platform: "linux",
		readHomePreference: async (root) => { reads.push(root); return persisted; },
		writeHomePreference: async (root, mode) => { calls.push(`write:${root}:${mode}`); },
		importFs: memoryFs().fs,
		prepareLayout: async (l) => { calls.push(`prepare:${l.home}`); },
		ensurePiRust: async (l) => { calls.push(`ensure:${l.runtimeDir}`); return piRustBin; },
		upgradePiRust: async (l, version) => { calls.push(`upgrade:${l.runtimeDir}:${version ?? "latest"}`); return { version: (version ?? "0.12.57").replace(/^v/, ""), previousVersion: PI_RUST_VERSION, binaryPath: piRustBin, changed: true }; },
		bundledInstall: async (home, channel) => { calls.push(`bundled-install:${home}:${channel}`); return { channel, spec: "@zhalker/gslite@0.1.0", version: "0.1.0", binDir: join(home, "bin"), launcherPath: join(home, "bin", "gslite"), cleanupIssues: [], createdHome: false }; },
		// Already running the selected package: keep its local pi-rust path.
		hasBundledInstall: async () => true,
		resolveBundledHandoff: async () => undefined,
		verifyBundledDispatcher: async (home) => join(home, "bin", "gslite-dispatch.mjs"),
		execPath: nodeExec,
		cwd: () => resolve("/work/project"),
		readAgentSettings: async () => undefined,
		readAgentPackageManifest: async () => undefined,
		readPackageResource: async () => ({ kind: "directory", files: ["index.ts"], directories: [] }),
		readTextFile: async () => undefined,
		pathExists: async () => true,
		pathKind: async (): Promise<PathKind> => "missing",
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
	bundledInstall: async (): Promise<never> => { assert.fail("must not run a bundled install"); },
	readAgentSettings: async (): Promise<never> => { assert.fail("must not read agent settings"); },
	readAgentPackageManifest: async (): Promise<never> => { assert.fail("must not read an agent package manifest"); },
	readPackageResource: async (): Promise<never> => { assert.fail("must not check package resources"); },
	readTextFile: async (): Promise<never> => { assert.fail("must not read a text file"); },
	pathExists: async (): Promise<never> => { assert.fail("must not check a path"); },
	pathKind: async (): Promise<never> => { assert.fail("must not inspect a path kind"); },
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

test("no-bundle help, version and usage errors keep their behavior with an invalid home override", async () => {
	for (const [argv, stdout, stderr] of [
		[["--help"], helpText("0.1.0", PI_RUST_VERSION), ""],
		[["--version"], versionText("0.1.0", PI_RUST_VERSION), ""],
		[["--link", "--isolated"], "", "gslite: use only one of --link, --isolated or --home <dir>\n"],
	] as const) {
		const d = deps({ ...forbidden, env: { GSLITE_HOME: "relative/home" }, resolveBundledHandoff: async () => assert.fail("never inspect a relative home") });
		assert.equal(await runGslite([...argv], d.value), stderr ? 1 : 0);
		assert.equal(d.out.join(""), stdout);
		assert.equal(d.err.join(""), stderr);
		assert.deepEqual(d.calls, []);
		assert.deepEqual(d.spawned, []);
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
	assert.equal(env.GENTLE_SHELL_CONFIG_HOME, "/inherited", "the absolute inherited GENTLE_PI_CONFIG_HOME is the linked config home");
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

test("update provisions the chosen pi-rust release and reports the result", async () => {
	const d = deps({ spawn: forbidden.spawn, ensurePiRust: forbidden.ensurePiRust, bundledInstall: forbidden.bundledInstall });
	assert.equal(await runGslite(["update", "v0.12.57"], d.value), 0);
	assert.deepEqual(d.calls, [`prepare:${layout.home}`, `upgrade:${layout.runtimeDir}:v0.12.57`]);
	assert.equal(d.out.join(""), `gslite: pi-rust 0.12.57 is now active at ${piRustBin}\n`);
	assert.deepEqual(d.err, []);
	const latest = deps({ spawn: forbidden.spawn, bundledInstall: forbidden.bundledInstall });
	assert.equal(await runGslite(["update"], latest.value), 0);
	assert.deepEqual(latest.calls, [`prepare:${layout.home}`, `upgrade:${layout.runtimeDir}:latest`]);
});

test("update reports pi-rust failures and exits 1", async () => {
	const d = deps({ upgradePiRust: async () => { throw new Error("release unavailable"); }, spawn: forbidden.spawn, bundledInstall: forbidden.bundledInstall });
	assert.equal(await runGslite(["update"], d.value), 1);
	assert.equal(d.err.join(""), "gslite: release unavailable\n");
	assert.deepEqual(d.out, []);
});

test("update --extensions and update <package> still pass through to pi-rust", async () => {
	for (const argv of [["update", "--extensions"], ["update", "--extension", "npm:foo"], ["update", "npm:foo"]]) {
		const d = deps({ upgradePiRust: forbidden.upgradePiRust, bundledInstall: forbidden.bundledInstall });
		assert.equal(await runGslite(argv, d.value), 7, argv.join(" "));
		assert.deepEqual(d.spawned.map((s) => [s.command, s.args]), [[piRustBin, argv]]);
	}
});

test("deferred self-update requests fail before preparing the home", async () => {
	for (const argv of [["update", "--self"], ["update", "--all"], ["update", "pi"], ["update", "self"]]) {
		const d = deps(forbidden);
		assert.equal(await runGslite(argv, d.value), 1, argv.join(" "));
		assert.equal(d.err.join(""), "gslite: unsupported update request. Use 'gslite update [version]' for pi-rust, 'gslite update --extensions' for extensions, or 'gslite upgrade' for GSLite.\n");
		assert.deepEqual(d.calls, []);
	}
});

test("invalid update and upgrade arguments fail without preparing or spawning", async () => {
	for (const [argv, usage] of [[["update", "0.12.57", "extra"], "Usage: gslite update [version]"], [["upgrade", "--channel", "beta"], "Usage: gslite upgrade [--channel release|main]"], [["upgrade", "0.12.57"], "Usage: gslite upgrade [--channel release|main]"]] as const) {
		const d = deps(forbidden);
		assert.equal(await runGslite([...argv], d.value), 1, argv.join(" "));
		assert.equal(d.err.join(""), `gslite: ${usage}\n`);
		assert.deepEqual(d.calls, []);
		assert.deepEqual(d.out, []);
	}
});

test("upgrade and update --help print the help without preparing or upgrading", async () => {
	for (const argv of [["upgrade", "--help"], ["update", "--help"], ["update", "-h"]]) {
		const d = deps(forbidden);
		assert.equal(await runGslite(argv, d.value), 0, argv.join(" "));
		assert.equal(d.out.join(""), helpText("0.1.0", PI_RUST_VERSION));
	}
});

test("bundled-install parses as a release-only command and rejects extra arguments", () => {
	assert.deepEqual(parseGsliteArgs(["bundled-install"]), { kind: "bundled-install" });
	assert.deepEqual(parseGsliteArgs(["bundled-install", "--help"]), { kind: "help" });
	assert.deepEqual(parseGsliteArgs(["bundled-install", "-h"]), { kind: "help" });
	assert.deepEqual(parseGsliteArgs(["--link", "bundled-install"]), { kind: "bundled-install", home: { mode: "link" } });
	for (const argv of [["bundled-install", "extra"], ["bundled-install", "--channel", "release"], ["bundled-install", "--channel=main"]]) {
		assert.deepEqual(parseGsliteArgs(argv), { kind: "usage-error", message: "Usage: gslite bundled-install" }, argv.join(" "));
	}
});

test("bundled-install report quotes spaces, apostrophes and dollar signs in the PowerShell PATH instruction", () => {
	const binDir = "C:\\Users\\Jane O'Brien\\My$Apps\\.gslite\\bin";
	const lines = bundledInstallReport({ channel: "release", spec: "@zhalker/gslite@0.1.0", version: "0.1.0", binDir, launcherPath: `${binDir}\\gslite.cmd`, cleanupIssues: [], createdHome: false }, "win32");
	assert.deepEqual(lines, [
		"installed GSLite 0.1.0 (release channel, @zhalker/gslite@0.1.0) into the bundled home",
		"owned launcher: C:\\Users\\Jane O'Brien\\My$Apps\\.gslite\\bin\\gslite.cmd",
		"no PATH or shell profile was changed, and the previous global gslite was left unchanged",
		"to use it, put its bin directory before pnpm on PATH, then open a new terminal (PowerShell, current user):",
		"  [Environment]::SetEnvironmentVariable('Path', 'C:\\Users\\Jane O''Brien\\My$Apps\\.gslite\\bin;' + [Environment]::GetEnvironmentVariable('Path', 'User'), 'User')",
		"run 'gslite --version' to confirm the owned launcher is first on PATH",
	]);
});

test("bundled-install report prints a POSIX export instruction and cleanup warnings", () => {
	const lines = bundledInstallReport({ channel: "release", spec: "@zhalker/gslite@0.1.0", version: "0.1.0", binDir: "/home/jane/my$apps/.gslite/bin", launcherPath: "/home/jane/my$apps/.gslite/bin/gslite", cleanupIssues: ["activation lock was not released"], createdHome: false }, "linux");
	assert.deepEqual(lines, [
		"installed GSLite 0.1.0 (release channel, @zhalker/gslite@0.1.0) into the bundled home",
		"owned launcher: /home/jane/my$apps/.gslite/bin/gslite",
		"no PATH or shell profile was changed, and the previous global gslite was left unchanged",
		"warning: activation lock was not released",
		"to use it, put its bin directory before pnpm on PATH, then open a new shell:",
		"  export PATH=\"/home/jane/my\\$apps/.gslite/bin:$PATH\"",
		"run 'gslite --version' to confirm the owned launcher is first on PATH",
	]);
});

test("bundled-install report notes a freshly created home", () => {
	const lines = bundledInstallReport({ channel: "release", spec: "@zhalker/gslite@0.1.0", version: "0.1.0", binDir: "/home/jane/.gslite/bin", launcherPath: "/home/jane/.gslite/bin/gslite", cleanupIssues: [], createdHome: true }, "linux");
	assert.equal(lines[1], "created the bundled home (it did not exist before this command)");
});

test("bundled-install report names the built Gentle AI main commit for the main channel", () => {
	const lines = bundledInstallReport({ channel: "main", spec: "github:zhalker/gslite#abc", version: "0.3.0-dev.1", binDir: "/home/jane/.gslite/bin", launcherPath: "/home/jane/.gslite/bin/gslite", cleanupIssues: [], createdHome: false, gsliteCommit: "a".repeat(40), gentleAiCommit: "b".repeat(40) }, "linux");
	assert.equal(lines[0], "installed GSLite 0.3.0-dev.1 (main channel, github:zhalker/gslite#abc) into the bundled home");
	assert.equal(lines[1], `built Gentle AI main at commit ${'b'.repeat(40)}`);
});

test("bundled-install and release upgrade run the bundled install on the state root without preparing the home", async () => {
	for (const argv of [["bundled-install"], ["upgrade"], ["upgrade", "--channel=release"]] as const) {
		const d = deps({ prepareLayout: forbidden.prepareLayout, ensurePiRust: forbidden.ensurePiRust, upgradePiRust: forbidden.upgradePiRust, spawn: forbidden.spawn });
		assert.equal(await runGslite([...argv], d.value), 0, argv.join(" "));
		assert.deepEqual(d.calls, [`bundled-install:${join(userHome, ".gslite")}:release`], argv.join(" "));
		const out = d.out.join("");
		assert.ok(out.includes("installed GSLite 0.1.0 (release channel, @zhalker/gslite@0.1.0)"), out);
		assert.ok(out.includes(`owned launcher: ${join(userHome, ".gslite", "bin", "gslite")}`), out);
		assert.ok(out.includes("no PATH or shell profile was changed, and the previous global gslite was left unchanged"), out);
		assert.deepEqual(d.err, [], argv.join(" "));
	}
});

test("upgrade --channel main reports a composition failure and exits 1 without preparing", async () => {
	const d = deps({ ...forbidden, bundledInstall: async () => { throw new Error("the main channel builds Gentle AI from source and needs Go 1.25 or newer on PATH; install Go and rerun 'gslite upgrade --channel main'. Nothing was changed."); } });
	assert.equal(await runGslite(["upgrade", "--channel", "main"], d.value), 1);
	assert.match(d.err.join(""), /needs Go .* on PATH/);
	assert.deepEqual(d.out, []);
	assert.deepEqual(d.calls, []);
});

test("bundled-install and upgrade report composition failures on stderr and exit 1 without preparing", async () => {
	for (const argv of [["bundled-install"], ["upgrade"]] as const) {
		const d = deps({ ...forbidden, bundledInstall: async () => { throw new Error("the release channel fell back to the latest main commit (abc123) instead of a release: unreleased main is never installed when a release was requested; nothing was installed or changed"); } });
		assert.equal(await runGslite([...argv], d.value), 1, argv.join(" "));
		assert.match(d.err.join(""), /fell back to the latest main commit/, argv.join(" "));
		assert.deepEqual(d.out, [], argv.join(" "));
		assert.deepEqual(d.calls, [], argv.join(" "));
	}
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

// ---- guided migration CLI wiring ----
function migrationFixture(failed = false) {
	const questions: string[] = [], actions: string[] = [];
	const core: MigrationFlowDeps = {
		platform: "linux", env: {}, homeDir: userHome, stateHome: join(userHome, ".gslite"), packageRoot, scratch: resolve("/fixture-scratch"),
		stdinIsTTY: true, stderrIsTTY: true, stderr: { write: () => {} },
		prompt: async question => { questions.push(question); return "y"; },
		runCommand: async () => assert.fail("no real commands"),
		planPathEntry: () => ({ kind: "none", reason: "bin-already-on-path" }),
		applyPathEntry: () => assert.fail("no PATH changes"), predictShadow: () => null,
		ownerOfPackageRoot: async () => ({ status: "found", owner: "npm", packageRoot }),
		locateGlobalGslite: async () => ({ status: "found", owner: "pnpm", packageRoot }),
		removeGlobalGslite: async ({ expected }) => { actions.push(`remove:${expected.owner}`); return failed ? { status: "failed", command: "npm uninstall -g @zhalker/gslite", detail: "fixture failure" } : { status: "removed" }; },
		readMigrationState: () => ({ status: "found", state: { pendingRemoval: { owner: "pnpm", packageRoot } } }),
		writeMigrationState: () => { actions.push("state"); return { status: "written" }; },
	};
	return { questions, actions, migration: { ...core, withScratch: async <T>(run: (scratch: string) => Promise<T>) => run(core.scratch) } };
}

for (const firstRun of [false, true]) test(`guided migration npm failure ${firstRun ? "still hands off first run" : "exits bundled-install 1"}`, async () => {
	const migration = migrationFixture(true);
	const d = deps({ migration: migration.migration, hasBundledInstall: async () => false });
	assert.equal(await runGslite(firstRun ? [] : ["bundled-install"], d.value), firstRun ? 7 : 1);
	assert.deepEqual(migration.questions, ["Remove the old global @zhalker/gslite with npm (npm uninstall -g @zhalker/gslite)? [y/N]"]);
	assert.deepEqual(migration.actions, ["remove:npm"]);
	assert.ok(d.err.includes("gslite: could not remove the global @zhalker/gslite with npm; it may be partially removed. The bundled GSLite launcher stays installed. Remove it manually with: npm uninstall -g @zhalker/gslite\n"));
	assert.ok(d.err.includes("gslite: fixture failure\n"));
	assert.equal(d.spawned.length, firstRun ? 1 : 0);
	if (firstRun) assert.equal(d.out.join(""), "");
});

test("guided reports do not claim PATH/global were left unchanged before offering changes", async () => {
	const migration = migrationFixture();
	const d = deps({ migration: migration.migration });
	assert.equal(await runGslite(["bundled-install"], d.value), 0);
	assert.doesNotMatch(d.out.join(""), /no PATH or shell profile was changed|previous global gslite was left unchanged|SetEnvironmentVariable|export PATH=/);
	assert.deepEqual(migration.actions, ["remove:npm", "state"]);
});

test("deferred owned-run removal failure exits 1 instead of starting pi", async () => {
	const migration = migrationFixture(true);
	const d = deps({ ownedLauncher: true, migration: migration.migration });
	assert.equal(await runGslite([], d.value), 1);
	assert.equal(d.spawned.length, 0); assert.deepEqual(migration.actions, ["remove:pnpm"]);
});

test("bundled-install verifies before prompting; verification failure leaves global untouched", async () => {
	const migration = migrationFixture();
	const d = deps({ migration: migration.migration, verifyBundledDispatcher: async () => { throw new Error("unverified dispatcher"); } });
	assert.equal(await runGslite(["bundled-install"], d.value), 1);
	assert.deepEqual(migration.actions, []); assert.deepEqual(migration.questions, []);
	assert.deepEqual(d.err, ["gslite: Migration was not completed: unverified dispatcher; the bundled launcher stays installed. The old global installation was not removed\n"]);
});

test("noninteractive CLI migration prints stderr instructions and changes nothing", async () => {
	for (const argv of [["bundled-install"], ["--mode", "rpc"], ["--mode", "json"], ["-p", "message"]]) {
		const migration = migrationFixture(); migration.migration.stdinIsTTY = false;
		const d = deps({ migration: migration.migration, hasBundledInstall: async () => false });
		assert.equal(await runGslite(argv, d.value), argv[0] === "bundled-install" ? 0 : 7);
		assert.deepEqual(migration.actions, []); assert.deepEqual(migration.questions, []);
		assert.ok(d.err.includes("gslite: Remove the old global @zhalker/gslite manually with: npm uninstall -g @zhalker/gslite\n"));
	}
});

test("deferred offer runs only locally with owned-wrapper evidence, and marker never reaches children", async () => {
	for (const ownedLauncher of [false, true]) {
		const migration = migrationFixture();
		const d = deps({ ownedLauncher, migration: migration.migration });
		assert.equal(await runGslite([], d.value), 7);
		assert.deepEqual(migration.questions, ownedLauncher ? ["Remove the old global @zhalker/gslite with pnpm (pnpm remove -g @zhalker/gslite)? [y/N]"] : []);
		assert.equal(d.spawned[0]!.env.GSLITE_OWNED_LAUNCHER, undefined);
	}
	const migration = migrationFixture();
	const d = deps({ ownedLauncher: true, migration: migration.migration, resolveBundledHandoff: async () => "/verified/dispatcher.mjs", env: { GSLITE_OWNED_LAUNCHER: "v1" } });
	assert.equal(await runGslite([], d.value), 7);
	assert.deepEqual(migration.questions, []); assert.deepEqual(migration.actions, []);
	assert.equal(d.spawned[0]!.env.GSLITE_OWNED_LAUNCHER, undefined);
});

// ---- first-run auto-provision of the bundled home (first-run bootstrap T2-T4) ----

const stateRoot = join(userHome, ".gslite");
const dispatcherPath = join(stateRoot, "bin", "gslite-dispatch.mjs");
const provisionNotice = `gslite: no bundled GSLite install found in ${stateRoot}; installing the latest GSLite release there now (this can take a few minutes on Windows)\n`;
const handOffNotice = "gslite: starting the bundled GSLite session\n";
const fakeOutcome = { channel: "release" as const, spec: "@zhalker/gslite@0.1.0", version: "0.1.0", binDir: join(stateRoot, "bin"), launcherPath: join(stateRoot, "bin", "gslite"), cleanupIssues: [], createdHome: false };
const provisionReport = bundledInstallReport(fakeOutcome, "linux").map((line) => `gslite: ${line}\n`).join("");

// A fake bundled store: `hasBundledInstall` reports whether a pointer exists and
// the fake `bundledInstall` creates it, like the real composition does.
function bundledStore(installed = false) {
	const state = { installed, checked: [] as string[] };
	return {
		state,
		hasBundledInstall: async (home: string) => { state.checked.push(home); return state.installed; },
	};
}

test("a first session run auto-provisions the release into the state root and hands off to the bundled dispatcher", async () => {
	for (const argv of [[], ["-p", "hi there"], ["--mode", "rpc"]]) {
		const store = bundledStore();
		const d = deps({ hasBundledInstall: store.hasBundledInstall, prepareLayout: forbidden.prepareLayout, ensurePiRust: forbidden.ensurePiRust });
		assert.equal(await runGslite(argv, d.value), 7, argv.join(" "));
		assert.deepEqual(store.state.checked, [stateRoot], argv.join(" "));
		assert.deepEqual(d.calls, [`bundled-install:${stateRoot}:release`], argv.join(" "));
		assert.deepEqual(d.spawned.map((s) => [s.command, s.args]), [[nodeExec, [dispatcherPath, ...argv]]], argv.join(" "));
		assert.deepEqual(d.spawned[0].env, { GENTLE_PI_CONFIG_HOME: "/inherited" }, "the dispatcher inherits the launcher environment unchanged");
		// stdout belongs to the session (RPC/JSON modes), so every notice goes to stderr.
		assert.deepEqual(d.out, [], argv.join(" "));
		assert.equal(d.err.join(""), `${provisionNotice}${provisionReport}${handOffNotice}`, argv.join(" "));
	}
});

test("noninteractive owned run skips unavailable migration scratch", async () => {
	const migration = migrationFixture();
	let scratches = 0;
	migration.migration.withScratch = async () => { scratches++; throw new Error("scratch unavailable"); };
	for (const argv of [["--mode", "rpc"], ["-p", "message"]]) {
		const d = deps({ ownedLauncher: true, migration: migration.migration });
		assert.equal(await runGslite(argv, d.value), 7);
		assert.equal(d.spawned.length, 1);
		assert.deepEqual(d.err, []);
		assert.deepEqual(d.out, []);
	}
	assert.equal(scratches, 0);
	assert.deepEqual(migration.questions, []);
	assert.deepEqual(migration.actions, []);
});

test("initial and subsequent bootstrap hand-offs cannot forward user-typed wrapper evidence", async () => {
	const sentinel = "--gslite-owned-launcher-v1";
	for (const initial of [false, true]) {
		for (const target of [dispatcherPath, { path: dispatcherPath, nodeArgs: ["--input-type=module", "--eval", "trusted routing", "--"] }]) {
			const env = { GSLITE_OWNED_LAUNCHER: dispatcherPath, KEEP: "yes" };
			const d = deps({
				env,
				hasBundledInstall: async () => false,
				resolveBundledHandoff: async () => initial ? undefined : target,
				verifyBundledDispatcher: async () => target,
				prepareLayout: forbidden.prepareLayout,
				ensurePiRust: forbidden.ensurePiRust,
			});
			assert.equal(await runGslite([sentinel, sentinel, "--link", "-p", "message", sentinel], d.value), 7);
			assert.deepEqual(d.spawned.map(s => [s.command, s.args, s.env]), [[nodeExec, [
				...(typeof target === "string" ? [target] : target.nodeArgs), "--link", "-p", "message", sentinel,
			], { KEEP: "yes" }]]);
			assert.deepEqual(env, { GSLITE_OWNED_LAUNCHER: dispatcherPath, KEEP: "yes" }, "do not mutate the caller's environment");
			assert.deepEqual(d.out, []);
			if (!initial) assert.deepEqual(d.err, []);
		}
	}
});

test("the hand-off forwards a leading --isolated or --home so the bundled session keeps the chosen home", async () => {
	const chosen = resolve("/work/agent-home");
	for (const argv of [["--isolated", "-p", "hi"], ["--home", chosen, "-p", "hi"], [`--home=${chosen}`]]) {
		const store = bundledStore();
		const d = deps({ hasBundledInstall: store.hasBundledInstall, prepareLayout: forbidden.prepareLayout, ensurePiRust: forbidden.ensurePiRust }, "link");
		assert.equal(await runGslite(argv, d.value), 7, argv.join(" "));
		assert.deepEqual(d.calls, [`bundled-install:${stateRoot}:release`], argv.join(" "));
		assert.deepEqual(d.spawned.map((s) => [s.command, s.args]), [[nodeExec, [dispatcherPath, ...argv]]], argv.join(" "));
	}
});

test("a selected bundled entry never re-provisions and keeps its local pi-rust path", async () => {
	const store = bundledStore();
	const first = deps({ hasBundledInstall: store.hasBundledInstall, bundledInstall: async (home, channel) => { store.state.installed = true; return { ...fakeOutcome, binDir: join(home, "bin"), channel }; } });
	assert.equal(await runGslite([], first.value), 7);
	assert.deepEqual(first.spawned.map((s) => s.command), [nodeExec]);
	const second = deps({ hasBundledInstall: store.hasBundledInstall, bundledInstall: forbidden.bundledInstall });
	assert.equal(await runGslite(["-p", "hi"], second.value), 7);
	assert.deepEqual(store.state.checked, [stateRoot, stateRoot]);
	assert.deepEqual(second.calls, [`prepare:${layout.home}`, `ensure:${layout.runtimeDir}`]);
	assert.deepEqual(second.spawned.map((s) => [s.command, s.args]), [[piRustBin, ["--extension", packageRoot, "-p", "hi"]]]);
	assert.deepEqual(second.err, []);
});

test("a bundle selected during bootstrap preflight still receives the original session", async () => {
	let checks = 0;
	const d = deps({
		prepareLayout: forbidden.prepareLayout,
		ensurePiRust: forbidden.ensurePiRust,
		bundledInstall: forbidden.bundledInstall,
		resolveBundledHandoff: async () => ++checks === 1 ? undefined : dispatcherPath,
	});
	const args = ["--mode", "rpc", "-p", "hi there"];
	assert.equal(await runGslite(args, d.value), 7);
	assert.equal(checks, 2);
	assert.deepEqual(d.calls, []);
	assert.deepEqual(d.out, []);
	assert.deepEqual(d.err, []);
	assert.deepEqual(d.spawned.map((s) => [s.command, s.args, s.env]), [[nodeExec, [dispatcherPath, ...args], d.value.env]]);
});

test("a linked run, a persisted link and every non-session command never auto-provision", async () => {
	const cases: [string[], GslitePersistedHome | undefined, string[]][] = [
		[["--link"], undefined, []],
		[["--link", "-p", "hi"], undefined, []],
		[["--link", "--session", "abc123"], undefined, []],
		[[], "link", []],
		[["-p", "hi"], "link", []],
		[["--help"], undefined, []],
		[["-h"], undefined, []],
		[["--version"], undefined, []],
		[["-v"], undefined, []],
		[["home"], undefined, []],
		[["home", "link"], undefined, []],
		[["home", "isolated"], undefined, []],
		[["setup"], undefined, []],
		[["update"], undefined, []],
		[["update", "v0.12.57"], undefined, []],
		[["update", "--extensions"], undefined, []],
		[["extensions", "list"], undefined, []],
		[["install", "npm:foo"], undefined, []],
		[["upgrade"], undefined, [`bundled-install:${stateRoot}:release`]],
		[["upgrade", "--channel", "main"], undefined, [`bundled-install:${stateRoot}:main`]],
		[["bundled-install"], undefined, [`bundled-install:${stateRoot}:release`]],
	];
	for (const [argv, persisted, installs] of cases) {
		const store = bundledStore();
		const d = deps({ hasBundledInstall: store.hasBundledInstall }, persisted);
		await runGslite(argv, d.value);
		const label = `${argv.join(" ")} (persisted ${persisted ?? "none"})`;
		assert.deepEqual(store.state.checked, [], label);
		assert.deepEqual(d.calls.filter((call) => call.startsWith("bundled-install:")), installs, label);
		assert.equal(d.spawned.some((s) => s.command === nodeExec), false, label);
		assert.equal(d.err.join("").includes("no bundled GSLite install found"), false, label);
	}
});

test("the explicit bundled-install and upgrade --channel main keep printing their report on stdout", async () => {
	for (const [argv, channel] of [[["bundled-install"], "release"], [["upgrade", "--channel", "main"], "main"]] as const) {
		const d = deps({ hasBundledInstall: async () => assert.fail("must not check the bundled install"), prepareLayout: forbidden.prepareLayout, ensurePiRust: forbidden.ensurePiRust, spawn: forbidden.spawn });
		assert.equal(await runGslite([...argv], d.value), 0, argv.join(" "));
		assert.deepEqual(d.calls, [`bundled-install:${stateRoot}:${channel}`]);
		assert.equal(d.out.join(""), bundledInstallReport({ ...fakeOutcome, channel }, "linux").map((line) => `gslite: ${line}\n`).join(""));
		assert.deepEqual(d.err, []);
	}
});

test("a failed auto-provision exits 1 and never falls through to the bootstrap pi-rust path", async () => {
	const failure = "npm-cli.js was not found next to the running Node; Nothing was installed or changed.";
	const store = bundledStore();
	const d = deps({ ...noLaunchExceptInstall(), hasBundledInstall: store.hasBundledInstall, bundledInstall: async (home, channel) => { d.calls.push(`bundled-install:${home}:${channel}`); throw new Error(failure); } });
	assert.equal(await runGslite(["-p", "hi"], d.value), 1);
	assert.deepEqual(d.calls, [`bundled-install:${stateRoot}:release`]);
	assert.deepEqual(d.spawned, []);
	assert.deepEqual(d.out, []);
	assert.equal(d.err.join(""), `${provisionNotice}gslite: ${failure}\n`);
});

test("an unreadable bundled pointer fails closed before installing, preparing or spawning", async () => {
	const d = deps({ ...noLaunchExceptInstall(), bundledInstall: forbidden.bundledInstall, hasBundledInstall: async () => { throw new Error("invalid bundled current pointer"); } });
	assert.equal(await runGslite([], d.value), 1);
	assert.deepEqual(d.out, []);
	assert.equal(d.err.join(""), `gslite: could not check the bundled GSLite install in ${stateRoot} (invalid bundled current pointer); nothing was installed or started\n`);
});

test("a hand-off that cannot start the dispatcher exits 1 and names it", async () => {
	const thrown = deps({ hasBundledInstall: async () => false, prepareLayout: forbidden.prepareLayout, ensurePiRust: forbidden.ensurePiRust, spawn: () => { throw new Error("EACCES"); } });
	assert.equal(await runGslite([], thrown.value), 1);
	assert.equal(thrown.err.join(""), `${provisionNotice}${provisionReport}${handOffNotice}gslite: failed to start the bundled GSLite launcher (${dispatcherPath}): EACCES\n`);
	const failed = deps({
		hasBundledInstall: async () => false,
		prepareLayout: forbidden.prepareLayout,
		ensurePiRust: forbidden.ensurePiRust,
		spawn: () => { const child = fakeChild(); queueMicrotask(() => child.emit("error", new Error("ENOENT boom"))); return child; },
	});
	assert.equal(await runGslite([], failed.value), 1);
	assert.equal(failed.err.join(""), `${provisionNotice}${provisionReport}${handOffNotice}gslite: failed to start the bundled GSLite launcher (${dispatcherPath}): ENOENT boom\n`);
	const signalled = deps({
		hasBundledInstall: async () => false,
		prepareLayout: forbidden.prepareLayout,
		ensurePiRust: forbidden.ensurePiRust,
		spawn: () => { const child = fakeChild(); queueMicrotask(() => child.emit("exit", null, "SIGTERM")); return child; },
	});
	assert.equal(await runGslite([], signalled.value), 143);
});

function noLaunchExceptInstall() {
	return { prepareLayout: forbidden.prepareLayout, ensurePiRust: forbidden.ensurePiRust, upgradePiRust: forbidden.upgradePiRust, spawn: forbidden.spawn };
}

// ---- home subcommand and persisted precedence (T2, S2) ----

const isolatedAgentDir = join(userHome, ".gslite", "agent");
const noLaunch = { prepareLayout: forbidden.prepareLayout, ensurePiRust: forbidden.ensurePiRust, upgradePiRust: forbidden.upgradePiRust, bundledInstall: forbidden.bundledInstall, spawn: forbidden.spawn };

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

test("a persisted link applies to sessions, setup, update, upgrade and extension subcommands", async () => {
	const root = join(userHome, ".gslite");
	const prepared: GsliteLayout[] = [];
	const run = deps({ writeHomePreference: forbidden.writeHomePreference, prepareLayout: async (l) => { prepared.push(l); } }, "link");
	assert.equal(await runGslite(["--session", "abc123"], run.value), 7);
	assert.deepEqual(prepared.map((l) => [l.mode, l.agentDir, l.ownsAgentDir]), [["link", linkedPiHome, false]]);
	assert.deepEqual(run.spawned[0].args, ["--extension", packageRoot, "--session", "abc123"]);
	assert.equal(run.spawned[0].env.PI_CODING_AGENT_DIR, linkedPiHome);
	assert.equal(run.spawned[0].env.GENTLE_SHELL_CONFIG_HOME, "/inherited", "the linked config home follows the absolute inherited GENTLE_PI_CONFIG_HOME");
	const ext = deps({ writeHomePreference: forbidden.writeHomePreference }, "link");
	assert.equal(await runGslite(["extensions", "list"], ext.value), 7);
	assert.deepEqual(ext.spawned[0].args, ["extensions", "list"]);
	assert.equal(ext.spawned[0].env.PI_CODING_AGENT_DIR, linkedPiHome);
	for (const argv of [["setup"], ["update"]]) {
		const layouts: GsliteLayout[] = [];
		const d = deps({ writeHomePreference: forbidden.writeHomePreference, spawn: forbidden.spawn, prepareLayout: async (l) => { layouts.push(l); } }, "link");
		assert.equal(await runGslite(argv, d.value), 0, argv.join(" "));
		assert.deepEqual(layouts.map((l) => [l.mode, l.agentDir, l.runtimeDir]), [["link", linkedPiHome, join(root, "runtime", "pi-rust")]]);
	}
	// upgrade and bundled-install use the state root as the bundled home and never
	// prepare the (linked) agent home, so a linked Pi home is left untouched.
	const upgrade = deps({ writeHomePreference: forbidden.writeHomePreference, prepareLayout: forbidden.prepareLayout, ensurePiRust: forbidden.ensurePiRust, upgradePiRust: forbidden.upgradePiRust, spawn: forbidden.spawn }, "link");
	assert.equal(await runGslite(["upgrade"], upgrade.value), 0);
	assert.deepEqual(upgrade.calls, [`bundled-install:${root}:release`]);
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

// ---- a linked Pi home that declares gentle-pi (issue #24, S1-S4) ----

const linkedSettingsPath = join(linkedPiHome, "settings.json");
const injectedSignal = JSON.stringify({ version: 1, noExtensions: false, extensionPaths: [packageRoot] });
const outerSignal = JSON.stringify({ version: 1, noExtensions: false, extensionPaths: [resolve("/outer/gslite")] });
const piSettings = (packages: unknown) => JSON.stringify({ defaultModel: "claude-x", theme: "dark", packages });

// pi-rust 0.12.56 installs a user npm package under <agent>/npm/node_modules/<name>.
const linkedGentlePiDir = join(linkedPiHome, "npm", "node_modules", "gentle-pi");
const linkedManifestPath = join(linkedGentlePiDir, "package.json");
const installedManifest = JSON.stringify({ name: "gentle-pi", version: "5.3.0", pi: { extensions: ["./extensions"] } });
const manifestWith = (fields: Record<string, unknown>) => JSON.stringify({ name: "gentle-pi", version: "5.3.0", pi: { extensions: ["./extensions"] }, ...fields });

// pi-rust 0.12.56 reads project settings from <cwd>/.pi and installs project packages below it.
const projectCwd = resolve("/work/project");
const projectPiDir = join(projectCwd, ".pi");
const projectSettingsPath = join(projectPiDir, "settings.json");
const projectManifestPath = join(projectPiDir, "npm", "node_modules", "gentle-pi", "package.json");

interface LinkedFiles {
	project?: string | Error;
	projectManifest?: string | Error;
	// Every listed resource is a directory holding index.ts unless this answers.
	resources?: (path: string) => PackageResource | undefined;
}

const dirWith = (files: string[], directories: string[] = []): PackageResource => ({ kind: "directory", files, directories });

// Every agent-home and project settings, manifest and resource read is
// recorded; nothing may write anywhere.
function settingsRun(settings: string | undefined | Error, persisted?: GslitePersistedHome, overrides: Partial<GsliteDeps> = {}, manifest: { text: string | undefined | Error } = { text: installedManifest }, files: LinkedFiles = {}) {
	const settingsReads: string[] = [];
	const manifestReads: string[] = [];
	const resourceChecks: string[] = [];
	const pick = <T,>(dir: string, home: T, project: T): T => {
		if (dir === linkedPiHome) return home;
		if (dir === projectPiDir) return project;
		return assert.fail(`unexpected read of ${dir}`);
	};
	const d = deps({
		env: { GENTLE_PI_CONFIG_HOME: "/inherited", [CHILD_PACKAGE_INJECTION_ENV]: outerSignal },
		writeHomePreference: forbidden.writeHomePreference,
		importFs: forbidden.importFs,
		readAgentSettings: async (agentDir) => {
			settingsReads.push(agentDir);
			const text = pick(agentDir, settings, files.project);
			if (text instanceof Error) throw text;
			return text;
		},
		readAgentPackageManifest: async (agentDir, name) => {
			manifestReads.push(`${agentDir}|${name}`);
			const text = pick(agentDir, manifest.text, files.projectManifest);
			if (text instanceof Error) throw text;
			return text;
		},
		readPackageResource: async (path) => {
			resourceChecks.push(path);
			return files.resources?.(path) ?? dirWith(["index.ts"]);
		},
		// The project settings file exists only when the case gives it.
		pathExists: async (path) => path !== projectSettingsPath || files.project !== undefined,
		...overrides,
	}, persisted);
	return { ...d, settingsReads, manifestReads, resourceChecks };
}

function assertDeferred(d: ReturnType<typeof settingsRun>, args: readonly string[], label: string) {
	assert.equal(d.spawned.length, 1, label);
	assert.deepEqual(d.spawned[0].args, args, label);
	assert.equal(CHILD_PACKAGE_INJECTION_ENV in d.spawned[0].env, false, label);
	assert.equal(d.spawned[0].env.PI_CODING_AGENT_DIR, linkedPiHome, label);
	assert.deepEqual(d.err, [], label);
}

// Issue #45: a confirmed linked gentle-pi whose project adds no package or
// extension (no `.pi/extensions` either) is taken over, not deferred to.
function assertLinkedTakeover(d: Pick<ReturnType<typeof settingsRun>, "spawned" | "err">, args: readonly string[], label: string, checkedCwd = projectCwd) {
	const paths = [gsliteExtensionsDir, ...builtinEntries];
	assert.equal(d.spawned.length, 1, label);
	assert.deepEqual(d.spawned[0].args, takeoverArgs(paths, args), label);
	assert.deepEqual(parseChildPackageInjection(d.spawned[0].env), { noExtensions: true, extensionPaths: paths, projectCwd: checkedCwd }, label);
	assert.equal(d.spawned[0].env.PI_CODING_AGENT_DIR, linkedPiHome, label);
	assert.deepEqual(d.err, [], label);
}

function assertInjected(d: ReturnType<typeof settingsRun>, args: readonly string[], err: readonly string[], label: string) {
	assert.equal(d.spawned.length, 1, label);
	assert.deepEqual(d.spawned[0].args, ["--extension", packageRoot, ...args], label);
	assert.equal(d.spawned[0].env[CHILD_PACKAGE_INJECTION_ENV], injectedSignal, label);
	assert.equal(d.spawned[0].env.PI_CODING_AGENT_DIR, linkedPiHome, label);
	assert.deepEqual(d.err, err, label);
}

const gentlePiDeclarations: unknown[] = ["npm:gentle-pi", "npm:gentle-pi@5.3.0", "npm:gentle-pi@^5.0.0", "npm:gentle-pi@latest", "npm:gentle-pi@>=5.0.0 <6.0.0", "npm:gentle-pi@5.3.0 - 5.4.0", "npm:gentle-pi@5.2.0 || 5.3.0", { source: "npm:gentle-pi" }, { source: "npm:gentle-pi@5.3.0" }, { source: "npm:gentle-pi@>=5.0.0 <6.0.0" }];

test("a linked Pi home that declares npm gentle-pi runs that package without injecting GSLite or its child signal", async () => {
	for (const declaration of gentlePiDeclarations) {
		// A custom session directory keeps the session id in the launch project.
		const sessionDir = resolve("/sessions/custom");
		for (const [argv, persisted] of [[["--link", "--session", "abc123", "--session-dir", sessionDir], undefined], [["--session", "abc123", "--session-dir", sessionDir], "link"]] as const) {
			const label = `${JSON.stringify(declaration)} ${argv.join(" ")}`;
			const d = settingsRun(piSettings(["npm:other-extension", declaration, { source: "npm:themes-only", themes: ["x"] }]), persisted);
			assert.equal(await runGslite([...argv], d.value), 7, label);
			assert.deepEqual(d.settingsReads, [linkedPiHome, projectPiDir], label);
			assert.deepEqual(d.manifestReads, [`${linkedPiHome}|gentle-pi`], label);
			assert.deepEqual(d.resourceChecks, [join(linkedGentlePiDir, "extensions")], label);
			assert.deepEqual(d.calls, [`prepare:${layout.home}`, `ensure:${layout.runtimeDir}`], label);
			assert.equal(d.spawned.length, 1, label);
			assert.equal(d.spawned[0].command, piRustBin, label);
			assert.deepEqual(d.spawned[0].args, ["--session", "abc123", "--session-dir", sessionDir], label);
			const env = d.spawned[0].env;
			assert.equal(CHILD_PACKAGE_INJECTION_ENV in env, false, `${label}: no GSLite child injection, not even an inherited one`);
			assert.equal(env.PI_CODING_AGENT_DIR, linkedPiHome, label);
			assert.equal(env.GENTLE_PI_AGENT_HOME, linkedPiHome, label);
			assert.equal(env.GENTLE_SHELL_CONFIG_HOME, "/inherited", label);
			assert.equal(env.GENTLE_PI_AGENTS_PI, piRustBin, label);
			assert.equal(env.PI_EXTENSION_RUNTIME, "node", label);
			assert.equal(env.PI_PROGRAM_STATUS_APP, "gslite", label);
			assert.equal("GENTLE_PI_CONFIG_HOME" in env, false, label);
			assert.deepEqual(d.err, [], label);
			assert.deepEqual(d.out, [], label);
		}
	}
});

test("a linked Pi home without a gentle-pi declaration keeps the GSLite injection and its unrelated packages", async () => {
	const cases: [string, string | undefined][] = [
		["missing settings", undefined],
		["malformed settings", "{ not json"],
		["array settings", "[\"npm:gentle-pi\"]"],
		["no packages", JSON.stringify({ defaultModel: "claude-x" })],
		["packages not an array", JSON.stringify({ packages: "npm:gentle-pi" })],
		["unrelated packages", piSettings(["npm:other-extension", "npm:gentle-pi-tools", "npm:gentle-pi-x@1.0.0", "npm:@scope/gentle-pi", "npm:@zhalker/gslite", "git:github.com/example/gentle-pi", "./gentle-pi", "npm:Gentle-Pi", " npm:gentle-pi", "npm:gentle-pi@", { source: "npm:other" }, { source: 5 }, 5, null, []])],
	];
	for (const [label, settings] of cases) {
		const d = settingsRun(settings, undefined);
		assert.equal(await runGslite(["--link", "--session", "abc123"], d.value), 7, label);
		assert.deepEqual(d.settingsReads, [linkedPiHome], label);
		assert.deepEqual(d.spawned[0].args, ["--extension", packageRoot, "--session", "abc123"], label);
		assert.equal(d.spawned[0].env[CHILD_PACKAGE_INJECTION_ENV], injectedSignal, label);
		assert.equal(d.spawned[0].env.PI_CODING_AGENT_DIR, linkedPiHome, label);
		assert.deepEqual(d.err, [], label);
	}
});

// Observed on pi-rust 0.12.56 (PR #29 review, seventh round): a `packages`
// entry that fails the package-entry schema drops the whole key, so no package
// loads from it, exactly as if gentle-pi were not declared.
test("a schema-invalid packages entry keeps the injection like no declaration", async () => {
	const invalid: unknown[][] = [
		["npm:gentle-pi", null],
		["npm:gentle-pi", 5],
		["npm:gentle-pi", []],
		["npm:gentle-pi", {}],
		["npm:gentle-pi", { source: 5 }],
		["npm:gentle-pi", { source: "npm:gentle-pi", extensions: "x" }],
		["npm:gentle-pi", { source: "npm:gentle-pi", autoload: "yes" }],
		["npm:gentle-pi", { source: "npm:gentle-pi", skills: [5] }],
		[null, "npm:gentle-pi"],
	];
	for (const packages of invalid) {
		const label = JSON.stringify(packages);
		const d = settingsRun(piSettings(packages), "link");
		assert.equal(await runGslite(["-p", "hi"], d.value), 7, label);
		assertInjected(d, ["-p", "hi"], [], label);
		assert.deepEqual(d.settingsReads, [linkedPiHome], label);
	}
});

// Observed on pi-rust 0.12.56 (PR #29 review, new major): the five optional
// package-entry fields are Option<T> in settings/schema.rs, so JSON null
// deserializes to None (absent), never a schema failure and never a filter.
// A null field therefore defers exactly like an entry holding only `source`,
// while a real filter (an empty array, or autoload: false) stays uncertain.
test("JSON null on the five optional package fields is absent, so the entry still loads the whole package", async () => {
	const cases: unknown[][] = [
		[{ source: "npm:gentle-pi", autoload: null }],
		[{ source: "npm:gentle-pi", extensions: null }],
		[{ source: "npm:gentle-pi", skills: null }],
		[{ source: "npm:gentle-pi", prompts: null }],
		[{ source: "npm:gentle-pi", themes: null }],
		[{ source: "npm:gentle-pi@5.3.0", autoload: null, extensions: null, skills: null, prompts: null, themes: null }],
	];
	for (const packages of cases) {
		const label = JSON.stringify(packages);
		const d = settingsRun(piSettings(packages), "link");
		assert.equal(await runGslite(["-p", "hi"], d.value), 7, label);
		assertDeferred(d, ["-p", "hi"], label);
	}
});

// Observed on pi-rust 0.12.56 (PR #29 review, new major): `pi list` keeps the
// whole packages array when a field is null, so the launcher must not drop it.
// With a filtered gentle-pi entry (`extensions: []`) plus an unrelated entry
// whose `autoload` is null, the surviving gentle-pi entry is still filtered and
// GSLite must stay injected; treating the array as dropped would defer and lose
// the harness.
test("a null optional field on an unrelated package entry no longer drops the whole packages array", async () => {
	const example = [{ source: "npm:gentle-pi", extensions: [] }, { source: "npm:other", autoload: null }];
	const homeWarning = `gslite: ${linkedSettingsPath} declares npm:gentle-pi with package options GSLite cannot confirm load all of it; injecting the GSLite package, so Pi may report resource name collisions\n`;
	const home = settingsRun(piSettings(example), "link");
	assert.equal(await runGslite(["-p", "hi"], home.value), 7);
	assertInjected(home, ["-p", "hi"], [homeWarning], "home scope");
	const projectWarning = `gslite: ${projectSettingsPath} declares npm:gentle-pi with package options GSLite cannot confirm load all of it; injecting the GSLite package, so Pi may report resource name collisions\n`;
	const project = settingsRun(piSettings(["npm:gentle-pi"]), "link", {}, { text: installedManifest }, { project: JSON.stringify({ packages: example }) });
	assert.equal(await runGslite(["-a", "-p", "hi"], project.value), 7);
	assertInjected(project, ["-a", "-p", "hi"], [projectWarning], "project scope");
	assert.deepEqual(project.settingsReads, [linkedPiHome, projectPiDir]);
});

test("gentle-pi declarations GSLite cannot confirm load the whole package keep the injection and say so", async () => {
	const warning = `gslite: ${linkedSettingsPath} declares npm:gentle-pi with package options GSLite cannot confirm load all of it; injecting the GSLite package, so Pi may report resource name collisions\n`;
	const cases: unknown[][] = [
		[{ source: "npm:gentle-pi", extensions: [] }],
		[{ source: "npm:gentle-pi@5.3.0", skills: ["sdd-*"] }],
		[{ source: "npm:gentle-pi", prompts: [] }],
		[{ source: "npm:gentle-pi", themes: [] }],
		[{ source: "npm:gentle-pi", enabled: false }],
	];
	for (const packages of cases) {
		const label = JSON.stringify(packages);
		const d = settingsRun(piSettings(packages), undefined);
		assert.equal(await runGslite(["--link", "-p", "hi"], d.value), 7, label);
		assert.deepEqual(d.spawned[0].args, ["--extension", packageRoot, "-p", "hi"], label);
		assert.equal(d.spawned[0].env[CHILD_PACKAGE_INJECTION_ENV], injectedSignal, label);
		assert.deepEqual(d.err, [warning], label);
	}
});

test("an unreadable linked settings file keeps the injection with a warning and never blocks the launch", async () => {
	const d = settingsRun(new Error("EACCES: permission denied"), "link");
	assert.equal(await runGslite(["-p", "hi"], d.value), 7);
	assert.deepEqual(d.spawned[0].args, ["--extension", packageRoot, "-p", "hi"]);
	assert.equal(d.spawned[0].env[CHILD_PACKAGE_INJECTION_ENV], injectedSignal);
	assert.deepEqual(d.err, [`gslite: could not read ${linkedSettingsPath} (EACCES: permission denied); injecting the GSLite package\n`]);
});

// Observed on pi-rust 0.12.56: a declared npm package that is not installed
// under <agent>/npm/node_modules loads nothing (offline, no auto-install).
test("a declared gentle-pi that is not installed in the linked home keeps the injection and says so", async () => {
	const manifestPath = join(linkedGentlePiDir, "package.json");
	const missing = `gslite: ${linkedSettingsPath} declares npm:gentle-pi, but ${manifestPath} is not an installed gentle-pi package; injecting the GSLite package\n`;
	const cases: [string, string | undefined | Error, string][] = [
		["not installed", undefined, missing],
		["malformed manifest", "{ broken", missing],
		["array manifest", "[]", missing],
		["another package", JSON.stringify({ name: "other", version: "1.0.0" }), missing],
		["unreadable manifest", new Error("EACCES: package.json"), `gslite: could not read ${manifestPath} (EACCES: package.json); injecting the GSLite package\n`],
	];
	for (const [label, manifest, warning] of cases) {
		const d = settingsRun(piSettings(["npm:gentle-pi@5.3.0"]), "link", {}, { text: manifest });
		assert.equal(await runGslite(["-p", "hi"], d.value), 7, label);
		assert.deepEqual(d.manifestReads, [`${linkedPiHome}|gentle-pi`], label);
		assert.deepEqual(d.spawned[0].args, ["--extension", packageRoot, "-p", "hi"], label);
		assert.equal(d.spawned[0].env[CHILD_PACKAGE_INJECTION_ENV], injectedSignal, label);
		assert.deepEqual(d.err, [warning], label);
	}
});

// Observed on pi-rust 0.12.56: --no-extensions / -ne skips settings packages
// while an explicit --extension still loads, so the launcher keeps it.
test("an explicit --no-extensions keeps the GSLite injection and the user flag in a linked session", async () => {
	const declared = piSettings(["npm:gentle-pi@5.3.0"]);
	for (const [argv, persisted, rest] of [
		[["--link", "--no-extensions", "-p", "hi"], undefined, ["--no-extensions", "-p", "hi"]],
		[["--link", "-p", "hi", "-ne"], undefined, ["-p", "hi", "-ne"]],
		[["-ne"], "link", ["-ne"]],
	] as const) {
		const d = settingsRun(declared, persisted, { readAgentSettings: forbidden.readAgentSettings, readAgentPackageManifest: forbidden.readAgentPackageManifest });
		assert.equal(await runGslite([...argv], d.value), 7, argv.join(" "));
		assert.deepEqual(d.spawned[0].args, ["--extension", packageRoot, ...rest], argv.join(" "));
		assert.equal(d.spawned[0].env[CHILD_PACKAGE_INJECTION_ENV], injectedSignal, argv.join(" "));
		assert.equal(d.spawned[0].env.PI_CODING_AGENT_DIR, linkedPiHome, argv.join(" "));
		assert.deepEqual(d.err, [], argv.join(" "));
	}
	const message = settingsRun(declared, undefined);
	assert.equal(await runGslite(["--link", "-p", "--", "-ne"], message.value), 7);
	assert.deepEqual(message.spawned[0].args, ["-p", "--", "-ne"], "after -- the text is a message, not the flag");
	assert.equal(CHILD_PACKAGE_INJECTION_ENV in message.spawned[0].env, false);
});

// Observed on pi-rust 0.12.56 (PR #29 review): an option that takes a value
// consumes the next argument even when it is `--` or `-ne`.
test("pi-rust options that take a value consume the next argument when the launcher looks for -ne", async () => {
	const declared = piSettings(["npm:gentle-pi@5.3.0"]);
	const readers = { readAgentSettings: forbidden.readAgentSettings, readAgentPackageManifest: forbidden.readAgentPackageManifest, readPackageResource: forbidden.readPackageResource };
	for (const args of [["--name", "--", "-ne"], ["-n", "--", "-ne"], ["--model", "m", "hello", "--no-extensions"]]) {
		const d = settingsRun(declared, "link", readers);
		assert.equal(await runGslite([...args], d.value), 7, args.join(" "));
		assertInjected(d, args, [], args.join(" "));
	}
	for (const option of ["--name", "-n", "--model", "--provider", "--api-key", "--system-prompt", "--append-system-prompt", "--session", "--session-id", "--fork", "--session-dir", "--models", "--tools", "-t", "--exclude-tools", "-xt", "--thinking", "--extension", "-e", "--skill", "--prompt-template", "--theme", "--export", "--max-turns", "--max-cost", "--output-schema", "--output-retries"]) {
		// --no-session keeps a `-ne` session id from naming another project's session.
		const args = option === "--session" || option === "--session-id" ? [option, "-ne", "--no-session"] : [option, "-ne"];
		const d = settingsRun(declared, "link");
		assert.equal(await runGslite(args, d.value), 7, option);
		assertDeferred(d, args, option);
	}
	// Observed on pi-rust 0.12.56 (PR #30 review, third round): --mode,
	// --use-theme, --tui-mode and --extension-runtime consume the next argument
	// only when it does not start with `-`. `--mode --no-extensions` and
	// `--mode -ne` read the flag (pi then reports the missing mode), `--mode --foo`
	// leaves `--foo` an unknown flag, and `--mode -- -ne` ends the options before -ne.
	for (const option of ["--mode", "--use-theme", "--tui-mode", "--extension-runtime"]) {
		for (const args of [[option, "-ne"], [option, "--no-extensions"], [option, "-x", "-ne"], [option, "-", "-ne"], [option, "--foo", "-ne"]]) {
			const d = settingsRun(declared, "link", readers);
			assert.equal(await runGslite([...args], d.value), 7, args.join(" "));
			assertInjected(d, args, [], args.join(" "));
		}
		for (const args of [[option, "--foo"], [option, "--", "-ne"], [option, "value", "-p", "hi"]]) {
			const d = settingsRun(declared, "link");
			assert.equal(await runGslite([...args], d.value), 7, args.join(" "));
			assertDeferred(d, args, args.join(" "));
		}
		const valueThenFlag = settingsRun(declared, "link", readers);
		assert.equal(await runGslite([option, "value", "-ne"], valueThenFlag.value), 7, option);
		assertInjected(valueThenFlag, [option, "value", "-ne"], [], `${option} value -ne`);
	}
	for (const args of [["-p", "--", "-ne"], ["hello", "--", "--no-extensions"], ["--name", "x", "--", "-ne"]]) {
		const d = settingsRun(declared, "link");
		assert.equal(await runGslite([...args], d.value), 7, args.join(" "));
		assertDeferred(d, args, args.join(" "));
	}
});

// Observed on pi-rust 0.12.56 (PR #29 review): it loads an installed npm
// package only when the version string satisfies the declared spec (npm
// ranges, x-ranges, hyphen ranges and `||`; a dist-tag or no spec accepts any
// string version) and loads nothing when `version` is not a string.
test("a linked gentle-pi defers only when its installed version satisfies the declared spec", async () => {
	const accepted: [unknown, unknown][] = [
		["npm:gentle-pi@5.3.0", "5.3.0"], ["npm:gentle-pi@5.3.0", "v5.3.0"], ["npm:gentle-pi@5.3.0", "5.3.0+build.1"], ["npm:gentle-pi@=5.3.0", "5.3.0"], ["npm:gentle-pi@v5.3.0", "5.3.0"],
		["npm:gentle-pi@^5.0.0", "5.2.0"], ["npm:gentle-pi@~5.3.0", "5.3.9"], ["npm:gentle-pi@~5.2.0", "5.2.0"], ["npm:gentle-pi@5.x", "5.2.0"], ["npm:gentle-pi@5.3", "5.3.0"], ["npm:gentle-pi@5", "5.3.0"],
		["npm:gentle-pi@*", "5.3.0"], ["npm:gentle-pi@x", "5.3.0"], ["npm:gentle-pi@<=5.3.0", "5.3.0"], ["npm:gentle-pi@>= 5.0.0 < 6", "5.3.0"], ["npm:gentle-pi@>=5.0.0 <6.0.0", "5.2.0"],
		["npm:gentle-pi@5.3.0 - 5.4.0", "5.3.0"], ["npm:gentle-pi@5.2.0 || 5.3.0", "5.2.0"], ["npm:gentle-pi@^0.2.3", "0.2.9"], ["npm:gentle-pi@^5.4.0-beta.0", "5.4.0-beta.1"],
		["npm:gentle-pi@latest", "5.2.0"], ["npm:gentle-pi@next", "garbage"], ["npm:gentle-pi", "garbage"], ["npm:gentle-pi", ""], [{ source: "npm:gentle-pi@>=5.0.0 <6.0.0" }, "5.3.0"],
	];
	for (const [declaration, version] of accepted) {
		const label = `${JSON.stringify(declaration)} with ${JSON.stringify(version)}`;
		const d = settingsRun(piSettings([declaration]), "link", {}, { text: manifestWith({ version }) });
		assert.equal(await runGslite(["-p", "hi"], d.value), 7, label);
		assertDeferred(d, ["-p", "hi"], label);
	}
	const rejected: [string, string][] = [
		["npm:gentle-pi@5.3.0", "5.2.0"], ["npm:gentle-pi@5.3.0", "5.4.0"], ["npm:gentle-pi@~5.2.0", "5.3.0"], ["npm:gentle-pi@^6.0.0", "5.3.0"], ["npm:gentle-pi@>=6.0.0", "5.3.0"],
		["npm:gentle-pi@6.x", "5.3.0"], ["npm:gentle-pi@<5.0.0", "5.3.0"], ["npm:gentle-pi@>=5.0.0 <5.3.0", "5.3.0"], ["npm:gentle-pi@>=5.0.0 <6.0.0", "6.0.0"], ["npm:gentle-pi@5.2.0 || 5.2.1", "5.3.0"],
		["npm:gentle-pi@5.3.0-beta.1", "5.3.0"], ["npm:gentle-pi@>5.3.0", "5.3.0"], ["npm:gentle-pi@^5.3.1", "5.3.0"], ["npm:gentle-pi@~5.3.1", "5.3.0"], ["npm:gentle-pi@^0.2.3", "0.3.0"], ["npm:gentle-pi@^5.0.0", "5.4.0-beta.1"],
	];
	for (const [source, version] of rejected) {
		const d = settingsRun(piSettings(["npm:other", source]), "link", {}, { text: manifestWith({ version }) });
		assert.equal(await runGslite(["-p", "hi"], d.value), 7, `${source} with ${version}`);
		assertInjected(d, ["-p", "hi"], [`gslite: ${linkedSettingsPath} declares ${source}, but the installed gentle-pi ${version} (${linkedManifestPath}) does not satisfy it; injecting the GSLite package\n`], `${source} with ${version}`);
	}
	const unchecked: [string, string, string][] = [
		["npm:gentle-pi@>=abc", "5.3.0", `gslite: ${linkedSettingsPath} declares npm:gentle-pi@>=abc, a version spec GSLite cannot check; injecting the GSLite package, so Pi may report resource name collisions\n`],
		["npm:gentle-pi@5.3.0.1", "5.3.0", `gslite: ${linkedSettingsPath} declares npm:gentle-pi@5.3.0.1, a version spec GSLite cannot check; injecting the GSLite package, so Pi may report resource name collisions\n`],
		["npm:gentle-pi@5.0.0 - >6", "5.3.0", `gslite: ${linkedSettingsPath} declares npm:gentle-pi@5.0.0 - >6, a version spec GSLite cannot check; injecting the GSLite package, so Pi may report resource name collisions\n`],
		["npm:gentle-pi@^5.0.0", "garbage", `gslite: ${linkedSettingsPath} declares npm:gentle-pi@^5.0.0, but GSLite cannot check the installed gentle-pi version "garbage" (${linkedManifestPath}) against it; injecting the GSLite package, so Pi may report resource name collisions\n`],
	];
	for (const [source, version, warning] of unchecked) {
		const d = settingsRun(piSettings([source]), "link", {}, { text: manifestWith({ version }) });
		assert.equal(await runGslite(["-p", "hi"], d.value), 7, source);
		assertInjected(d, ["-p", "hi"], [warning], source);
	}
	const notInstalled = `gslite: ${linkedSettingsPath} declares npm:gentle-pi, but ${linkedManifestPath} is not an installed gentle-pi package; injecting the GSLite package\n`;
	for (const [source, manifest] of [["npm:gentle-pi", JSON.stringify({ name: "gentle-pi", pi: { extensions: ["./extensions"] } })], ["npm:gentle-pi", manifestWith({ version: 5 })], ["npm:gentle-pi", manifestWith({ version: null })], ["npm:gentle-pi@5.3.0", JSON.stringify({ name: "gentle-pi", pi: { extensions: ["./extensions"] } })]]) {
		const d = settingsRun(piSettings([source]), "link", {}, { text: manifest });
		assert.equal(await runGslite(["-p", "hi"], d.value), 7, manifest);
		assertInjected(d, ["-p", "hi"], [notInstalled], manifest);
	}
});

// Observed on pi-rust 0.12.56 (PR #29 review, seventh round): nodejs-semver
// 7.0.0 stores digit-only prerelease identifiers as u64 and compares them
// exactly, so two identifiers above Number.MAX_SAFE_INTEGER stay distinct.
test("digit-only prerelease identifiers above Number.MAX_SAFE_INTEGER stay distinct", async () => {
	const d = settingsRun(piSettings(["npm:gentle-pi@5.3.0-9007199254740993"]), "link", {}, { text: manifestWith({ version: "5.3.0-9007199254740992" }) });
	assert.equal(await runGslite(["-p", "hi"], d.value), 7);
	assertInjected(d, ["-p", "hi"], [`gslite: ${linkedSettingsPath} declares npm:gentle-pi@5.3.0-9007199254740993, but the installed gentle-pi 5.3.0-9007199254740992 (${linkedManifestPath}) does not satisfy it; injecting the GSLite package\n`], "distinct identifiers are not equal");
	const equal = settingsRun(piSettings(["npm:gentle-pi@5.3.0-9007199254740992"]), "link", {}, { text: manifestWith({ version: "5.3.0-9007199254740992" }) });
	assert.equal(await runGslite(["-p", "hi"], equal.value), 7);
	assertDeferred(equal, ["-p", "hi"], "an exact match still defers");
});

// Observed on pi-rust 0.12.56 (PR #29 review): it strips a leading UTF-8 BOM
// from settings.json and package.json.
test("a leading UTF-8 BOM in the linked settings or installed manifest still defers; malformed JSON still injects", async () => {
	const bom = "\uFEFF";
	for (const [settings, manifest] of [[`${bom}${piSettings(["npm:gentle-pi@5.3.0"])}`, installedManifest], [piSettings(["npm:gentle-pi@5.3.0"]), `${bom}${installedManifest}`], [`${bom}${piSettings(["npm:gentle-pi"])}`, `${bom}${installedManifest}`]]) {
		const d = settingsRun(settings, "link", {}, { text: manifest });
		assert.equal(await runGslite(["-p", "hi"], d.value), 7, settings);
		assertDeferred(d, ["-p", "hi"], settings);
	}
	const malformedSettings = settingsRun(`${bom}{ broken`, "link");
	assert.equal(await runGslite(["-p", "hi"], malformedSettings.value), 7);
	assertInjected(malformedSettings, ["-p", "hi"], [], "malformed settings after a BOM");
	const malformedManifest = settingsRun(piSettings(["npm:gentle-pi"]), "link", {}, { text: `${bom}{ broken` });
	assert.equal(await runGslite(["-p", "hi"], malformedManifest.value), 7);
	assertInjected(malformedManifest, ["-p", "hi"], [`gslite: ${linkedSettingsPath} declares npm:gentle-pi, but ${linkedManifestPath} is not an installed gentle-pi package; injecting the GSLite package\n`], "malformed manifest after a BOM");
});

// Observed on pi-rust 0.12.56 (PR #29 review): it loads only the paths a
// package's `pi` manifest lists and silently skips missing ones.
test("a linked gentle-pi defers only when every resource its manifest lists exists", async () => {
	const all = { extensions: ["./extensions"], skills: ["skills"], prompts: ["./prompts"], themes: ["./themes"] };
	// Each listed directory holds a resource pi-rust discovers for its kind.
	const byKind = (path: string): PackageResource | undefined => (path.endsWith("skills") ? dirWith(["SKILL.md"]) : path.endsWith("prompts") ? dirWith(["review.md"]) : path.endsWith("themes") ? dirWith(["dark.json"]) : undefined);
	const complete = settingsRun(piSettings(["npm:gentle-pi"]), "link", {}, { text: manifestWith({ pi: all }) }, { resources: byKind });
	assert.equal(await runGslite(["-p", "hi"], complete.value), 7);
	assertDeferred(complete, ["-p", "hi"], "every listed resource exists");
	assert.deepEqual(complete.resourceChecks, ["extensions", "skills", "prompts", "themes"].map((name) => join(linkedGentlePiDir, name)));

	const warning = `gslite: ${linkedManifestPath} lists no gentle-pi extension pi-rust would load, or resources GSLite cannot find in the installed package; injecting the GSLite package\n`;
	const missing = (): PackageResource => ({ kind: "missing" });
	const cases: [string, Record<string, unknown>, LinkedFiles["resources"]][] = [
		["manifest only", { pi: { extensions: ["./extensions"] } }, missing],
		["one listed path missing", { pi: all }, (path) => (path.endsWith("prompts") ? missing() : byKind(path))],
		["one listed path an empty directory", { pi: all }, (path) => (path.endsWith("themes") ? dirWith([]) : byKind(path))],
		["no pi manifest", { pi: undefined }, undefined],
		["empty pi manifest", { pi: {} }, undefined],
		["empty lists", { pi: { extensions: [], skills: [] } }, undefined],
		["pi manifest not an object", { pi: ["./extensions"] }, undefined],
		["list not an array", { pi: { extensions: "./extensions" } }, undefined],
		["non-string entry", { pi: { extensions: [5] } }, undefined],
		["glob entry", { pi: { extensions: ["extensions/*.ts"] } }, undefined],
		["exclusion entry", { pi: { extensions: ["./extensions", "!extensions/x.ts"] } }, undefined],
		["outside the package", { pi: { extensions: ["./extensions"], skills: ["../skills"] } }, undefined],
		["absolute path", { pi: { extensions: ["./extensions"], skills: [resolve("/abs/skills")] } }, undefined],
	];
	for (const [label, fields, resources] of cases) {
		const d = settingsRun(piSettings(["npm:gentle-pi@5.3.0"]), "link", {}, { text: manifestWith(fields) }, { resources });
		assert.equal(await runGslite(["-p", "hi"], d.value), 7, label);
		assertInjected(d, ["-p", "hi"], [warning], label);
	}
});

// Observed on pi-rust 0.12.56 with the node extension runtime: a listed
// extension file loads when it ends in .ts or .js; a listed directory loads
// its index.ts/index.js, else its top-level non-hidden .ts/.js files and the
// index.ts/index.js of its subdirectories. It does not load .mjs, .cjs, .mts,
// .tsx, upper-case .TS, hidden files or deeper files, and a .d.ts or a
// non-script file fails the launch. Skills alone are not the GSLite harness.
test("a linked gentle-pi defers only when its manifest lists an extension pi-rust would load", async () => {
	const warning = `gslite: ${linkedManifestPath} lists no gentle-pi extension pi-rust would load, or resources GSLite cannot find in the installed package; injecting the GSLite package\n`;
	const ext = join(linkedGentlePiDir, "extensions");
	const injected: [string, Record<string, unknown>, LinkedFiles["resources"]][] = [
		["skills only", { skills: ["./skills"] }, undefined],
		["empty extensions with skills", { extensions: [], skills: ["./skills"], prompts: ["./prompts"] }, undefined],
		["extension directory of non-loadable files", { extensions: ["./extensions"], skills: ["./skills"] }, (path) => (path === ext ? dirWith(["README.md", "a.mjs", "a.cjs", "a.mts", "a.tsx", "A.TS", ".hidden.ts", "types.d.ts", "index.mjs"], ["lib", "deep"]) : path === join(ext, "lib") ? dirWith(["other.ts"], ["nested"]) : path === join(ext, "deep") ? dirWith([], ["x"]) : undefined)],
		["non-script extension file", { extensions: ["./notes.md"] }, () => ({ kind: "file" })],
		["declaration extension file", { extensions: ["./extensions/types.d.ts"] }, () => ({ kind: "file" })],
		["one of two extension entries without a loadable file", { extensions: ["./extensions", "./more"] }, (path) => (path.endsWith("more") ? dirWith(["README.md"]) : undefined)],
	];
	for (const [label, pi, resources] of injected) {
		const d = settingsRun(piSettings(["npm:gentle-pi"]), "link", {}, { text: manifestWith({ pi }) }, { resources });
		assert.equal(await runGslite(["-p", "hi"], d.value), 7, label);
		assertInjected(d, ["-p", "hi"], [warning], label);
	}
	const deferred: [string, Record<string, unknown>, LinkedFiles["resources"], string[]][] = [
		["top-level .ts", { extensions: ["./extensions"] }, () => dirWith(["README.md", "gentle-ai.ts"], ["history"]), [ext]],
		["top-level .js", { extensions: ["./extensions"] }, () => dirWith(["main.js"]), [ext]],
		["underscore .ts", { extensions: ["./extensions"] }, () => dirWith(["_private.ts"]), [ext]],
		["subdirectory index.js", { extensions: ["./extensions"] }, (path) => (path === ext ? dirWith(["README.md"], ["empty", "sub"]) : path.endsWith("sub") ? dirWith(["index.js"]) : dirWith([])), [ext, join(ext, "empty"), join(ext, "sub")]],
		["extension file", { extensions: ["./extensions/main.ts"] }, () => ({ kind: "file" }), [join(ext, "main.ts")]],
		["extension and skills", { extensions: ["./extensions"], skills: ["./skills"] }, (path) => (path === ext ? dirWith(["index.ts"]) : dirWith(["SKILL.md"])), [ext, join(linkedGentlePiDir, "skills")]],
	];
	for (const [label, pi, resources, checks] of deferred) {
		const d = settingsRun(piSettings(["npm:gentle-pi"]), "link", {}, { text: manifestWith({ pi }) }, { resources });
		assert.equal(await runGslite(["-p", "hi"], d.value), 7, label);
		assertDeferred(d, ["-p", "hi"], label);
		assert.deepEqual(d.resourceChecks, checks, label);
	}
});

// Observed on pi-rust 0.12.56 (PR #29 review): a trusted project's
// <cwd>/.pi/settings.json entry for npm:gentle-pi replaces the home's, filters
// included; an untrusted project's is ignored. --approve/-a and
// --no-approve/-na decide trust for the run (the last one wins); without them
// a saved decision, defaultProjectTrust or a prompt decides.
test("a project gentle-pi entry that can replace the linked home's keeps the injection unless the run ignores the project", async () => {
	const declared = piSettings(["npm:gentle-pi@5.3.0"]);
	const filtered = JSON.stringify({ packages: [{ source: "npm:gentle-pi", extensions: [] }] });
	const plain = JSON.stringify({ packages: ["npm:gentle-pi"] });
	const replaces = `gslite: ${projectSettingsPath} declares npm:gentle-pi, which replaces the linked home's package when Pi trusts this project; injecting the GSLite package, so Pi may report resource name collisions\n`;
	const uncertain = `gslite: ${projectSettingsPath} declares npm:gentle-pi with package options GSLite cannot confirm load all of it; injecting the GSLite package, so Pi may report resource name collisions\n`;
	const notInstalled = `gslite: ${projectSettingsPath} declares npm:gentle-pi, but ${projectManifestPath} is not an installed gentle-pi package; injecting the GSLite package\n`;
	const injected: [string[], LinkedFiles, string][] = [
		[[], { project: filtered }, replaces],
		[[], { project: plain }, replaces],
		[[], { project: JSON.stringify({ packages: ["npm:gentle-pi@9.9.9"] }) }, replaces],
		[[], { project: `\uFEFF${filtered}` }, replaces],
		[["--name", "-na"], { project: filtered }, replaces],
		[["--approve"], { project: filtered }, uncertain],
		[["-na", "-a"], { project: filtered }, uncertain],
		[["-a"], { project: plain }, notInstalled],
		[["-a"], { project: new Error("EACCES: project") }, `gslite: could not read ${projectSettingsPath} (EACCES: project); injecting the GSLite package\n`],
	];
	for (const [flags, files, warning] of injected) {
		const label = `${flags.join(" ")} ${String(files.project)}`;
		const d = settingsRun(declared, "link", {}, { text: installedManifest }, files);
		assert.equal(await runGslite([...flags, "-p", "hi"], d.value), 7, label);
		assertInjected(d, [...flags, "-p", "hi"], [warning], label);
		assert.deepEqual(d.settingsReads, [linkedPiHome, projectPiDir], label);
	}
	const deferred: [string[], LinkedFiles, string[]][] = [
		[["--no-approve"], { project: filtered }, [linkedPiHome]],
		[["-a", "-na"], { project: filtered }, [linkedPiHome]],
		[["hello", "-na"], { project: plain }, [linkedPiHome]],
		[["--approve"], { project: plain, projectManifest: installedManifest }, [linkedPiHome, projectPiDir]],
		[["-a"], { project: JSON.stringify({ packages: ["npm:other"] }) }, [linkedPiHome, projectPiDir]],
		[[], { project: undefined }, [linkedPiHome, projectPiDir]],
		[[], { project: "{ broken" }, [linkedPiHome, projectPiDir]],
		[[], { project: JSON.stringify({ theme: "dark", packages: [] }) }, [linkedPiHome, projectPiDir]],
	];
	for (const [flags, files, reads] of deferred) {
		const label = `${flags.join(" ")} ${String(files.project)}`;
		const d = settingsRun(declared, "link", {}, { text: installedManifest }, files);
		assert.equal(await runGslite([...flags, "-p", "hi"], d.value), 7, label);
		assertDeferred(d, [...flags, "-p", "hi"], label);
		assert.deepEqual(d.settingsReads, reads, label);
	}
});

// Observed on pi-rust 0.12.56 (PR #29 review, seventh round): dedupe keeps the
// first duplicate in user settings and the last in project settings, so the
// launcher checks only the entry pi-rust selects.
test("the launcher checks the duplicate gentle-pi entry pi-rust selects per scope", async () => {
	const home = settingsRun(piSettings(["npm:gentle-pi@5.3.0", "npm:gentle-pi@6.0.0"]), "link", {}, { text: installedManifest });
	assert.equal(await runGslite(["-p", "hi"], home.value), 7);
	assertDeferred(home, ["-p", "hi"], "the first duplicate wins in the home");
	const homeFiltered = settingsRun(piSettings(["npm:gentle-pi", { source: "npm:gentle-pi@5.3.0", extensions: [] }]), "link", {}, { text: installedManifest });
	assert.equal(await runGslite(["-p", "hi"], homeFiltered.value), 7);
	assertDeferred(homeFiltered, ["-p", "hi"], "a plain first entry beats a later filtered duplicate");
	const declared = piSettings(["npm:gentle-pi@5.3.0"]);
	const project = settingsRun(declared, "link", {}, { text: installedManifest }, { project: JSON.stringify({ packages: ["npm:gentle-pi@6.0.0", "npm:gentle-pi@5.3.0"] }), projectManifest: installedManifest });
	assert.equal(await runGslite(["-a", "-p", "hi"], project.value), 7);
	assertDeferred(project, ["-a", "-p", "hi"], "the last duplicate wins in the project");
});

// Observed on pi-rust 0.12.56 (PR #29 review, seventh round): an ACP server's
// launch directory does not identify the projects its clients will open.
test("an ACP server keeps the injection because its launch directory does not identify the projects it serves", async () => {
	const declared = piSettings(["npm:gentle-pi@5.3.0"]);
	const warning = "gslite: --mode acp lets a client open a session in another project, whose settings GSLite cannot check before the launch; injecting the GSLite package, so Pi may report resource name collisions\n";
	const acp = settingsRun(declared, "link", {}, { text: installedManifest });
	assert.equal(await runGslite(["--mode", "acp", "--approve", "-p", "hi"], acp.value), 7);
	assertInjected(acp, ["--mode", "acp", "--approve", "-p", "hi"], [warning], "acp keeps injection");
	const noApprove = settingsRun(declared, "link", {}, { text: installedManifest });
	assert.equal(await runGslite(["--mode", "acp", "--no-approve", "-p", "hi"], noApprove.value), 7);
	assertDeferred(noApprove, ["--mode", "acp", "--no-approve", "-p", "hi"], "acp --no-approve defers");
});

test("a padded npm gentle-pi spec is normalized like pi-rust trims it", async () => {
	const declared = piSettings(["npm:gentle-pi@5.3.0"]);
	const paddedFiltered = (source: string) => JSON.stringify({ packages: [{ source, extensions: [] }] });
	const replaces = `gslite: ${projectSettingsPath} declares npm:gentle-pi, which replaces the linked home's package when Pi trusts this project; injecting the GSLite package, so Pi may report resource name collisions\n`;
	const uncertain = `gslite: ${projectSettingsPath} declares npm:gentle-pi with package options GSLite cannot confirm load all of it; injecting the GSLite package, so Pi may report resource name collisions\n`;
	for (const source of ["npm:gentle-pi ", "npm: gentle-pi", "npm:gentle-pi@5.3.0 ", "npm:gentle-pi@ 5.3.0"]) {
		const approved = settingsRun(declared, "link", {}, { text: installedManifest }, { project: paddedFiltered(source) });
		assert.equal(await runGslite(["-a", "-p", "hi"], approved.value), 7, source);
		assertInjected(approved, ["-a", "-p", "hi"], [uncertain], source);
		const unapproved = settingsRun(declared, "link", {}, { text: installedManifest }, { project: paddedFiltered(source) });
		assert.equal(await runGslite(["-p", "hi"], unapproved.value), 7, source);
		assertInjected(unapproved, ["-p", "hi"], [replaces], source);
		const home = settingsRun(piSettings([source]), "link", {}, { text: installedManifest });
		assert.equal(await runGslite(["-p", "hi"], home.value), 7, source);
		assertDeferred(home, ["-p", "hi"], source);
	}
	// A leading space is not an npm: source, so it is no gentle-pi declaration.
	const leading = settingsRun(declared, "link", {}, { text: installedManifest }, { project: paddedFiltered(" npm:gentle-pi") });
	assert.equal(await runGslite(["-a", "-p", "hi"], leading.value), 7);
	assertDeferred(leading, ["-a", "-p", "hi"], "leading space is not npm:gentle-pi");
});

test("an installed version over 256 bytes is rejected like pi-rust's parser when a range is checked", async () => {
	const long = (bytes: number) => `5.3.0+${"a".repeat(bytes - 6)}`;
	const rejected = (spec: string, version: string) => `gslite: ${linkedSettingsPath} declares ${spec}, but the installed gentle-pi ${version} (${linkedManifestPath}) does not satisfy it; injecting the GSLite package\n`;
	for (const [spec, version] of [["npm:gentle-pi@>=5.0.0", long(257)], ["npm:gentle-pi@5.3.0", long(257)], ["npm:gentle-pi@>=5.0.0", "v" + long(256)]]) {
		const label = `${spec} with ${version.length} bytes`;
		const d = settingsRun(piSettings([spec]), "link", {}, { text: manifestWith({ version }) });
		assert.equal(await runGslite(["-p", "hi"], d.value), 7, label);
		assertInjected(d, ["-p", "hi"], [rejected(spec, version)], label);
	}
	for (const [spec, version] of [["npm:gentle-pi@>=5.0.0", long(256)], ["npm:gentle-pi@5.3.0", long(256)], ["npm:gentle-pi", long(300)], ["npm:gentle-pi@latest", long(300)]]) {
		const label = `${spec} with ${version.length} bytes`;
		const d = settingsRun(piSettings([spec]), "link", {}, { text: manifestWith({ version }) });
		assert.equal(await runGslite(["-p", "hi"], d.value), 7, label);
		assertDeferred(d, ["-p", "hi"], label);
	}
});

// Observed on pi-rust 0.12.56 (PR #30 review, third round): its locked
// nodejs-semver 7.0.0 rejects a version component above 900719925474099, so
// with a range `1.2.900719925474100` loads nothing, while a no-spec or
// dist-tag source still loads it.
test("an installed version component above nodejs-semver's bound is rejected when a range is checked", async () => {
	const rejected = (spec: string, version: string) => `gslite: ${linkedSettingsPath} declares ${spec}, but the installed gentle-pi ${version} (${linkedManifestPath}) does not satisfy it; injecting the GSLite package\n`;
	for (const version of ["1.2.900719925474100", "1.900719925474100.0", "900719925474100.0.0", "1.2.99999999999999999999"]) {
		const d = settingsRun(piSettings(["npm:gentle-pi@>=1.0.0"]), "link", {}, { text: manifestWith({ version }) });
		assert.equal(await runGslite(["-p", "hi"], d.value), 7, version);
		assertInjected(d, ["-p", "hi"], [rejected("npm:gentle-pi@>=1.0.0", version)], version);
	}
	for (const [spec, version] of [["npm:gentle-pi@>=1.0.0", "1.2.900719925474099"], ["npm:gentle-pi", "1.2.900719925474100"], ["npm:gentle-pi@latest", "900719925474100.0.0"]]) {
		const label = `${spec} with ${version}`;
		const d = settingsRun(piSettings([spec]), "link", {}, { text: manifestWith({ version }) });
		assert.equal(await runGslite(["-p", "hi"], d.value), 7, label);
		assertDeferred(d, ["-p", "hi"], label);
	}
});

test("manifest entries starting with - or + are override directives, not path evidence", async () => {
	const warning = `gslite: ${linkedManifestPath} lists no gentle-pi extension pi-rust would load, or resources GSLite cannot find in the installed package; injecting the GSLite package\n`;
	for (const pi of [{ extensions: ["-main.ts"] }, { extensions: ["+main.ts"] }, { extensions: ["-extensions"] }, { extensions: ["+extensions"] }, { extensions: ["./extensions", "-extensions/main.ts"] }]) {
		const d = settingsRun(piSettings(["npm:gentle-pi"]), "link", {}, { text: manifestWith({ pi }) });
		assert.equal(await runGslite(["-p", "hi"], d.value), 7, JSON.stringify(pi));
		assertInjected(d, ["-p", "hi"], [warning], JSON.stringify(pi));
	}
	const plain = settingsRun(piSettings(["npm:gentle-pi"]), "link", {}, { text: manifestWith({ pi: { extensions: ["main.ts"] } }) }, { resources: (path) => (path === join(linkedGentlePiDir, "main.ts") ? { kind: "file" } : { kind: "missing" }) });
	assert.equal(await runGslite(["-p", "hi"], plain.value), 7);
	assert.deepEqual(plain.resourceChecks, [join(linkedGentlePiDir, "main.ts")]);
	assertDeferred(plain, ["-p", "hi"], "a regular main.ts entry still qualifies");
});

test("directory discovery honors pi-rust ignore files like .gitignore/.ignore/.fdignore", async () => {
	const warning = `gslite: ${linkedManifestPath} lists no gentle-pi extension pi-rust would load, or resources GSLite cannot find in the installed package; injecting the GSLite package\n`;
	const ext = join(linkedGentlePiDir, "extensions");
	const runCase = async (resources: LinkedFiles["resources"], readTextFile: (path: string) => string | undefined) => {
		const d = settingsRun(piSettings(["npm:gentle-pi"]), "link", { readTextFile: async (p) => readTextFile(p) }, { text: installedManifest }, { resources });
		assert.equal(await runGslite(["-p", "hi"], d.value), 7);
		return d;
	};
	let d = await runCase((p) => (p === ext ? dirWith(["main.ts"]) : undefined), (p) => (p === join(ext, ".gitignore") ? "main.ts\n" : undefined));
	assertInjected(d, ["-p", "hi"], [warning], ".gitignore excludes the only script");
	for (const name of [".ignore", ".fdignore"]) {
		d = await runCase((p) => (p === ext ? dirWith(["main.ts"]) : undefined), (p) => (p === join(ext, name) ? "main.ts\n" : undefined));
		assertInjected(d, ["-p", "hi"], [warning], `${name} excludes the only script`);
	}
	d = await runCase((p) => (p === ext ? dirWith(["main.ts", "other.ts"]) : undefined), (p) => (p === join(ext, ".gitignore") ? "main.ts\n" : undefined));
	assertDeferred(d, ["-p", "hi"], "an unignored script still qualifies");
	d = await runCase((p) => (p === ext ? dirWith(["main.ts", "other.ts"]) : undefined), (p) => (p === join(ext, ".gitignore") ? "*\n!main.ts\n" : undefined));
	assertDeferred(d, ["-p", "hi"], "negation re-includes main.ts");
	d = await runCase((p) => (p === ext ? dirWith(["README.md"], ["sub"]) : p === join(ext, "sub") ? dirWith(["index.ts"]) : undefined), (p) => (p === join(ext, ".gitignore") ? "sub\n" : undefined));
	assertInjected(d, ["-p", "hi"], [warning], "an ignored subdirectory prunes its index.ts");
	d = await runCase((p) => (p === ext ? dirWith(["README.md"], ["sub"]) : p === join(ext, "sub") ? dirWith(["index.ts"]) : undefined), (p) => (p === join(ext, "sub", ".gitignore") ? "index.ts\n" : undefined));
	assertDeferred(d, ["-p", "hi"], "a nested .gitignore is not consulted for this walk");
	d = await runCase((p) => (p === ext ? dirWith(["main.ts"]) : undefined), (p) => (p === join(ext, ".gitignore") ? "**/main.ts\n" : undefined));
	assertInjected(d, ["-p", "hi"], [warning], "an unevaluable pattern keeps the injection");
	// Observed on pi-rust 0.12.56 (PR #30 review, third round): its globset
	// expands braces, so `{main,other}.ts` ignores main.ts; GSLite does not
	// evaluate braces and keeps the injection.
	for (const pattern of ["{main,other}.ts", "ma{in}.ts", "{x}.ts"]) {
		d = await runCase((p) => (p === ext ? dirWith(["main.ts"]) : undefined), (p) => (p === join(ext, ".gitignore") ? `${pattern}\n` : undefined));
		assertInjected(d, ["-p", "hi"], [warning], `${pattern} is not evaluated`);
	}
	// Observed on pi-rust 0.12.56: the listed directory's own index.ts/index.js
	// resolves before its ignore files are read, and a subdirectory's
	// index.ts/index.js is not filtered once the subdirectory itself is kept.
	for (const [files, rules] of [[["index.ts"], "index.ts\n"], [["index.js", "main.ts"], "*\n"], [["index.ts"], "**/x\n"]] as const) {
		d = await runCase((p) => (p === ext ? dirWith([...files]) : undefined), (p) => (p === join(ext, ".gitignore") ? rules : undefined));
		assertDeferred(d, ["-p", "hi"], `own ${files[0]} with ${JSON.stringify(rules)}`);
	}
	const ownIndex = settingsRun(piSettings(["npm:gentle-pi"]), "link", { readTextFile: forbidden.readTextFile }, { text: installedManifest }, { resources: (p) => (p === ext ? dirWith(["index.ts"]) : undefined) });
	assert.equal(await runGslite(["-p", "hi"], ownIndex.value), 7);
	assertDeferred(ownIndex, ["-p", "hi"], "the own index never reads the ignore files");
	for (const rules of ["sub/index.ts\n", "index.ts\n", "/sub/index.js\n", "*.ts\n*.js\n"]) {
		d = await runCase((p) => (p === ext ? dirWith(["README.md"], ["sub"]) : p === join(ext, "sub") ? dirWith(["index.ts", "index.js"]) : undefined), (p) => (p === join(ext, ".gitignore") ? rules : undefined));
		assertDeferred(d, ["-p", "hi"], `subdirectory index with ${JSON.stringify(rules)}`);
	}
	d = await runCase((p) => (p === ext ? dirWith(["main.ts", "README.md"]) : undefined), (p) => (p === join(ext, ".gitignore") ? "*.ts\n" : undefined));
	assertInjected(d, ["-p", "hi"], [warning], "an ignored ordinary top-level script is still filtered");
	d = settingsRun(piSettings(["npm:gentle-pi"]), "link", { readTextFile: async (p) => (p === join(ext, ".gitignore") ? "main.ts\n" : undefined) }, { text: manifestWith({ pi: { extensions: ["./extensions/main.ts"] } }) }, { resources: () => ({ kind: "file" }) });
	assert.equal(await runGslite(["-p", "hi"], d.value), 7);
	assertDeferred(d, ["-p", "hi"], "a listed file is not filtered by directory ignore rules");
});

// A synthetic installed gentle-pi: `files` maps paths relative to the
// package to their text; directories follow from the paths. Every listing,
// existence check and text read answers from it.
function packageTree(files: Record<string, string | Error>) {
	const root = linkedGentlePiDir;
	const abs = (rel: string) => join(root, ...rel.split("/"));
	const texts = new Map(Object.entries(files).map(([rel, text]) => [abs(rel), text]));
	const dirs = new Set<string>([root]);
	for (const rel of Object.keys(files)) {
		const parts = rel.split("/");
		for (let index = 1; index < parts.length; index += 1) dirs.add(abs(parts.slice(0, index).join("/")));
	}
	const resources = (p: string): PackageResource => {
		if (texts.has(p)) return { kind: "file" };
		if (!dirs.has(p)) return { kind: "missing" };
		const children = (set: Iterable<string>) => [...set].filter((child) => path.dirname(child) === p).map((child) => path.basename(child));
		return dirWith(children(texts.keys()), children(dirs));
	};
	const overrides: Partial<GsliteDeps> = {
		readTextFile: async (p) => {
			const text = texts.get(p);
			if (text instanceof Error) throw text;
			return text;
		},
		pathExists: async (p) => texts.has(p) || dirs.has(p),
	};
	return { resources, overrides };
}

async function packageTreeRun(pi: Record<string, unknown>, files: Record<string, string | Error>) {
	const tree = packageTree(files);
	const d = settingsRun(piSettings(["npm:gentle-pi"]), "link", tree.overrides, { text: manifestWith({ pi }) }, { resources: tree.resources });
	assert.equal(await runGslite(["-p", "hi"], d.value), 7);
	return d;
}

const noLoadableWarning = `gslite: ${linkedManifestPath} lists no gentle-pi extension pi-rust would load, or resources GSLite cannot find in the installed package; injecting the GSLite package\n`;

// Observed on pi-rust 0.12.56 (PR #30 review, fourth round; discovery.rs
// resolve_extension_entries): a directory's own package.json `pi.extensions`
// entries that exist resolve before its index.ts/index.js, for the listed
// directory and for each kept subdirectory, and once one exists the
// directory is not walked. The listed directory's ignore rules still prune a
// subdirectory before it resolves; the subdirectory's own ignore files are
// not read.
test("directory extension discovery resolves a directory's own package.json entries before its index", async () => {
	const subManifest = (...entries: unknown[]) => JSON.stringify({ name: "sub", pi: { extensions: entries } });
	const ext = { extensions: ["./extensions"] };
	const subEntry = { "extensions/README.md": "docs", "extensions/sub/package.json": subManifest("entry/main.ts"), "extensions/sub/entry/main.ts": "export default () => {}" };
	const deferred: [string, Record<string, string | Error>][] = [
		["a subdirectory's manifest entry without an index", subEntry],
		["the listed directory's own manifest entry", { "extensions/README.md": "docs", "extensions/package.json": subManifest("./entry/main.ts"), "extensions/entry/main.ts": "x" }],
		["a subdirectory's own .gitignore is not read", { ...subEntry, "extensions/sub/.gitignore": "entry\n" }],
		["a missing manifest entry falls back to index.ts", { "extensions/sub/package.json": subManifest("entry/missing.ts"), "extensions/sub/index.ts": "x" }],
		["a manifest without pi.extensions falls back to index.js", { "extensions/package.json": JSON.stringify({ name: "x" }), "extensions/index.js": "x" }],
		["a BOM manifest entry", { "extensions/package.json": `﻿${subManifest("main.js")}`, "extensions/main.js": "x" }],
	];
	for (const [label, files] of deferred) {
		const d = await packageTreeRun(ext, files);
		assertLinkedTakeover(d, ["-p", "hi"], label);
	}
	const injected: [string, Record<string, string | Error>][] = [
		["the listed directory's .gitignore prunes the subdirectory", { ...subEntry, "extensions/.gitignore": "sub\n" }],
		["a subdirectory without manifest entry or index", { "extensions/sub/entry/main.ts": "x" }],
		// pi-rust loads only the manifest entries (main.mjs, which GSLite does
		// not count) and never the top-level top.ts.
		["a manifest entry wins over the walk", { "extensions/package.json": subManifest("entry/main.mjs"), "extensions/entry/main.mjs": "x", "extensions/top.ts": "x" }],
		["a manifest entry that is a directory", { "extensions/package.json": subManifest("entry"), "extensions/entry/main.ts": "x", "extensions/index.ts": "x" }],
		["an unreadable manifest", { "extensions/package.json": new Error("EACCES: manifest"), "extensions/index.ts": "x" }],
	];
	for (const [label, files] of injected) {
		const d = await packageTreeRun(ext, files);
		assertInjected(d, ["-p", "hi"], [noLoadableWarning], label);
	}
});

// Observed on pi-rust 0.12.56 (PR #29 review, seventh round): the extension
// directory's own package.json is read with read_to_string (strict UTF-8), so
// the launcher asks the filesystem for a strict read, like pi-rust.
test("the extension directory's own manifest is read as strict UTF-8", async () => {
	const ext = join(linkedGentlePiDir, "extensions");
	const reads: [string, { strictUtf8?: boolean } | undefined][] = [];
	const d = settingsRun(piSettings(["npm:gentle-pi"]), "link", {
		readTextFile: async (p, options) => { reads.push([p, options]); return p === join(ext, "package.json") ? JSON.stringify({ name: "x", pi: { extensions: ["entry/main.mjs"] } }) : undefined; },
	}, { text: manifestWith({ pi: { extensions: ["./extensions"] } }) }, { resources: (p) => (p === ext ? dirWith(["package.json"]) : undefined) });
	assert.equal(await runGslite(["-p", "hi"], d.value), 7);
	const manifestRead = reads.find(([p]) => p === join(ext, "package.json"));
	assert.deepEqual(manifestRead, [join(ext, "package.json"), { strictUtf8: true }]);
});

// Observed on pi-rust 0.12.56 (PR #30 review, fifth round; settings/manager.rs
// and packages/manifest.rs read_package_json strip with
// trim_start_matches('\u{feff}')): every consecutive leading UTF-8 BOM is
// stripped before the JSON is parsed, in settings, installed manifests, an
// extension directory's own package.json and a project override.
test("consecutive leading UTF-8 BOMs are stripped like pi-rust strips them", async () => {
	const boms = "\uFEFF\uFEFF";
	for (const [settings, manifest] of [[`${boms}${piSettings(["npm:gentle-pi@5.3.0"])}`, installedManifest], [piSettings(["npm:gentle-pi@5.3.0"]), `${boms}${installedManifest}`], [`\uFEFF${boms}${piSettings(["npm:gentle-pi"])}`, `${boms}${installedManifest}`]]) {
		const d = settingsRun(settings, "link", {}, { text: manifest });
		assert.equal(await runGslite(["-p", "hi"], d.value), 7, settings);
		assertDeferred(d, ["-p", "hi"], settings);
	}
	// A filtered project override behind two BOMs still replaces the home's entry.
	const filtered = JSON.stringify({ packages: [{ source: "npm:gentle-pi", extensions: [] }] });
	const project = settingsRun(piSettings(["npm:gentle-pi"]), "link", {}, { text: installedManifest }, { project: `${boms}${filtered}` });
	assert.equal(await runGslite(["-a", "-p", "hi"], project.value), 7);
	assertInjected(project, ["-a", "-p", "hi"], [`gslite: ${projectSettingsPath} declares npm:gentle-pi with package options GSLite cannot confirm load all of it; injecting the GSLite package, so Pi may report resource name collisions\n`], "filtered project override behind two BOMs");
	// pi-rust selects the listed entry/notes.txt of a directory manifest
	// behind two BOMs over index.ts, so no script GSLite counts loads.
	const listed = await packageTreeRun({ extensions: ["./extensions"] }, { "extensions/package.json": `${boms}${JSON.stringify({ name: "x", pi: { extensions: ["entry/notes.txt"] } })}`, "extensions/entry/notes.txt": "x", "extensions/index.ts": "x" });
	assertInjected(listed, ["-p", "hi"], [noLoadableWarning], "directory manifest behind two BOMs");
	// A BOM after other text is not leading and still fails the JSON parse.
	const inner = settingsRun(` ${boms}${piSettings(["npm:gentle-pi"])}`, "link");
	assert.equal(await runGslite(["-p", "hi"], inner.value), 7);
	assertInjected(inner, ["-p", "hi"], [], "a BOM after a space");
});

// Observed on pi-rust 0.12.56 (PR #30 review, fourth round) through name
// collision warnings: a listed skills directory yields every SKILL.md below
// it (one ends the search in its directory) and only its root .md files; a
// listed prompts or themes directory yields every .md or .json file below
// it. Hidden entries and node_modules are skipped, and every .gitignore,
// .ignore and .fdignore met on the way applies with its patterns prefixed by
// its directory after a leading `/` is dropped: a root `/x.json` matches at
// any depth, while a nested `x.json` matches only beside its ignore file.
test("listed skills, prompts and themes directories count only resources pi-rust discovers for their kind", async () => {
	const listing = (key: string) => ({ extensions: ["./extensions"], [key]: [`./${key}`] });
	const base = { "extensions/index.ts": "x" };
	const cases: [string, string, Record<string, string>, boolean][] = [
		["themes", "a README only", { "themes/README.md": "x" }, false],
		["themes", "a nested theme", { "themes/README.md": "x", "themes/deep/probe.json": "{}" }, true],
		["themes", "an upper-case extension", { "themes/probe.JSON": "{}" }, false],
		["themes", "hidden and node_modules", { "themes/.hidden/probe.json": "{}", "themes/node_modules/probe.json": "{}", "themes/.probe.json": "{}" }, false],
		["themes", "an ignored directory", { "themes/.gitignore": "deep\n", "themes/deep/probe.json": "{}" }, false],
		["themes", "a nested ignore file", { "themes/deep/.ignore": "probe.json\n", "themes/deep/probe.json": "{}" }, false],
		["themes", "a root /pattern matches at any depth", { "themes/.fdignore": "/probe.json\n", "themes/deep/probe.json": "{}" }, false],
		["themes", "a nested pattern matches only beside its file", { "themes/a/.gitignore": "probe.json\n", "themes/a/b/probe.json": "{}" }, true],
		["themes", "an unevaluable nested ignore file skips only its subtree", { "themes/a/.gitignore": "**/x\n", "themes/a/probe.json": "{}", "themes/b/other.json": "{}" }, true],
		["themes", "an unevaluable nested ignore file hides its subtree", { "themes/a/.gitignore": "**/x\n", "themes/a/probe.json": "{}" }, false],
		["prompts", "no markdown", { "prompts/notes.txt": "x" }, false],
		["prompts", "a nested prompt", { "prompts/deep/review.md": "x" }, true],
		["skills", "markdown below the root without SKILL.md", { "skills/deep/notes.md": "x", "skills/deep/skill.md": "x" }, false],
		["skills", "a root markdown skill", { "skills/probe.md": "x" }, true],
		["skills", "a nested SKILL.md", { "skills/deep/probe/SKILL.md": "x" }, true],
		["skills", "a SKILL.md in an ignored directory", { "skills/.gitignore": "deep/\n", "skills/deep/probe/SKILL.md": "x" }, false],
	];
	for (const [key, label, files, loads] of cases) {
		const d = await packageTreeRun(listing(key), { ...base, ...files });
		if (loads) assertLinkedTakeover(d, ["-p", "hi"], `${key}: ${label}`);
		else assertInjected(d, ["-p", "hi"], [noLoadableWarning], `${key}: ${label}`);
	}
	// A listed file counts whatever its kind, as before.
	const file = await packageTreeRun({ extensions: ["./extensions"], themes: ["./themes/dark.json"] }, { ...base, "themes/dark.json": "{}" });
	assertLinkedTakeover(file, ["-p", "hi"], "a listed theme file");
});

test("a resumed session from a different project is checked against that project's settings", async () => {
	const sessionB = resolve("/work/project-b");
	const sessionPath = resolve("/sessions/s.jsonl");
	const header = (cwd: string) => `${JSON.stringify({ type: "session", version: 3, id: "x", cwd })}\n`;
	const declared = piSettings(["npm:gentle-pi@5.3.0"]);
	const filteredB = JSON.stringify({ packages: [{ source: "npm:gentle-pi", extensions: [] }] });
	const makeDeps = (projectText: string | undefined, readTextFile: (p: string) => string | undefined | Promise<string | undefined>) => deps({
		env: { GENTLE_PI_CONFIG_HOME: "/inherited", [CHILD_PACKAGE_INJECTION_ENV]: outerSignal },
		writeHomePreference: forbidden.writeHomePreference,
		importFs: forbidden.importFs,
		readAgentSettings: async (dir) => {
			if (dir === linkedPiHome) return declared;
			if (dir === join(sessionB, ".pi")) return projectText;
			return undefined;
		},
		readAgentPackageManifest: async (dir) => (dir === linkedPiHome ? installedManifest : undefined),
		readPackageResource: async () => dirWith(["index.ts"]),
		readTextFile,
	});
	const uncertain = `gslite: ${join(sessionB, ".pi", "settings.json")} declares npm:gentle-pi with package options GSLite cannot confirm load all of it; injecting the GSLite package, so Pi may report resource name collisions\n`;
	let d = makeDeps(filteredB, async (p) => (p === sessionPath ? header(sessionB) : undefined));
	assert.equal(await runGslite(["--link", "-a", "--session", sessionPath, "-p", "hi"], d.value), 7);
	assert.deepEqual(d.spawned[0].args, ["--extension", packageRoot, "-a", "--session", sessionPath, "-p", "hi"]);
	assert.equal(d.spawned[0].env[CHILD_PACKAGE_INJECTION_ENV], injectedSignal);
	assert.deepEqual(d.err, [uncertain]);
	d = makeDeps(JSON.stringify({ theme: "dark", packages: [] }), async (p) => (p === sessionPath ? header(sessionB) : undefined));
	assert.equal(await runGslite(["--link", "-a", "--session", sessionPath, "-p", "hi"], d.value), 7);
	assert.deepEqual(d.spawned[0].args, ["-a", "--session", sessionPath, "-p", "hi"]);
	assert.equal(CHILD_PACKAGE_INJECTION_ENV in d.spawned[0].env, false);
	assert.deepEqual(d.err, []);
	d = makeDeps(filteredB, async (p) => (p === sessionPath ? header("") : undefined));
	assert.equal(await runGslite(["--link", "-a", "--session", sessionPath, "-p", "hi"], d.value), 7);
	assert.deepEqual(d.spawned[0].args, ["--extension", packageRoot, "-a", "--session", sessionPath, "-p", "hi"]);
	assert.deepEqual(d.err, [`gslite: could not establish the resumed session's project from ${sessionPath}; injecting the GSLite package\n`]);
	d = makeDeps(filteredB, async (p) => { if (p === sessionPath) throw new Error("EACCES"); return undefined; });
	assert.equal(await runGslite(["--link", "-a", "--session", sessionPath, "-p", "hi"], d.value), 7);
	assert.deepEqual(d.err, [`gslite: could not read the resumed session ${sessionPath} (EACCES); injecting the GSLite package\n`]);
});

// Observed on pi-rust 0.12.56 (PR #30 review, third round): the last
// --session wins and --no-session (anywhere before `--`) ignores it; only
// `--session <value>` is the option (`--session=<value>` is an unknown flag).
// An operand containing `/` or `\` or ending in `.jsonl` is a path resolved
// lexically against the launch directory (`missing/../b.jsonl` opens b.jsonl
// even when `missing` does not exist); anything else is a session id, which
// stays in the launch project. A stored working directory that no longer
// exists makes Pi fail or, interactively, continue in the launch directory,
// and --resume opens a picker that can select another project's session.
test("the resumed session's project follows pi-rust's --session, --no-session and --resume rules", async () => {
	const launch = resolve("/work/project");
	const projectB = resolve("/work/project-b");
	const other = resolve("/work/other");
	const sessionB = resolve("/sessions/b.jsonl");
	const sessionOther = resolve("/sessions/other.jsonl");
	const header = (cwd: string) => `${JSON.stringify({ type: "session", version: 3, id: "x", cwd })}\n`;
	const declared = piSettings(["npm:gentle-pi@5.3.0"]);
	const filtered = JSON.stringify({ packages: [{ source: "npm:gentle-pi", extensions: [] }] });
	const uncertainB = `gslite: ${join(projectB, ".pi", "settings.json")} declares npm:gentle-pi with package options GSLite cannot confirm load all of it; injecting the GSLite package, so Pi may report resource name collisions\n`;
	const run = async (args: string[], options: { files?: Record<string, string>; exists?: (p: string) => boolean; cwd?: () => string } = {}) => {
		const textReads: string[] = [];
		const existsChecks: string[] = [];
		const files = options.files ?? { [sessionB]: header(projectB), [sessionOther]: header(other) };
		const d = deps({
			env: { GENTLE_PI_CONFIG_HOME: "/inherited", [CHILD_PACKAGE_INJECTION_ENV]: outerSignal },
			writeHomePreference: forbidden.writeHomePreference,
			importFs: forbidden.importFs,
			readAgentSettings: async (dir) => (dir === linkedPiHome ? declared : dir === join(projectB, ".pi") ? filtered : undefined),
			readAgentPackageManifest: async (dir) => (dir === linkedPiHome ? installedManifest : undefined),
			readPackageResource: async () => dirWith(["index.ts"]),
			readTextFile: async (p) => { textReads.push(p); return files[p]; },
			pathExists: async (p) => { existsChecks.push(p); return options.exists ? options.exists(p) : true; },
			...(options.cwd ? { cwd: options.cwd } : {}),
		});
		assert.equal(await runGslite(["--link", "-a", ...args, "-p", "hi"], d.value), 7, args.join(" "));
		return { ...d, textReads, existsChecks };
	};
	const injected = (d: Awaited<ReturnType<typeof run>>, args: string[], err: string[], label: string) => {
		assert.deepEqual(d.spawned[0].args, ["--extension", packageRoot, "-a", ...args, "-p", "hi"], label);
		assert.equal(d.spawned[0].env[CHILD_PACKAGE_INJECTION_ENV], injectedSignal, label);
		assert.deepEqual(d.err, err, label);
	};
	const deferred = (d: Awaited<ReturnType<typeof run>>, args: string[], label: string) => {
		assert.deepEqual(d.spawned[0].args, ["-a", ...args, "-p", "hi"], label);
		assert.equal(CHILD_PACKAGE_INJECTION_ENV in d.spawned[0].env, false, label);
		assert.deepEqual(d.err, [], label);
	};

	// The last --session wins.
	let args = ["--session", sessionOther, "--session", sessionB];
	let d = await run(args);
	injected(d, args, [uncertainB], "last --session is project B");
	assert.deepEqual(d.textReads, [sessionB]);
	assert.deepEqual(d.existsChecks, [projectB]);
	args = ["--session", sessionB, "--session", sessionOther];
	d = await run(args);
	deferred(d, args, "last --session is the other project");
	assert.deepEqual(d.textReads, [sessionOther]);

	// --no-session ignores every --session; the launch project is checked.
	for (args of [["--session", sessionB, "--no-session"], ["--no-session", "--session", sessionB], ["--no-session", "-r"]]) {
		d = await run(args);
		deferred(d, args, args.join(" "));
		assert.deepEqual(d.textReads, [], args.join(" "));
	}

	// Only `--session <value>` outside an option value and before `--` counts.
	for (args of [[`--session=${sessionB}`], ["--name", "--session", sessionB], ["--", "--session", sessionB]]) {
		d = await run(args);
		deferred(d, args, args.join(" "));
		assert.deepEqual(d.textReads, [], args.join(" "));
	}

	// A path operand is resolved lexically against the launch directory.
	const inLaunch = join(launch, "b.jsonl");
	for (const operand of ["missing/../b.jsonl", "b.jsonl", "./b.jsonl", `missing${path.sep}..${path.sep}b.jsonl`]) {
		d = await run(["--session", operand], { files: { [inLaunch]: header(projectB) } });
		injected(d, ["--session", operand], [uncertainB], operand);
		assert.deepEqual(d.textReads, [inLaunch], operand);
	}
	// A missing session file starts a new session in the launch directory.
	d = await run(["--session", "new.jsonl"], { files: {} });
	deferred(d, ["--session", "new.jsonl"], "a missing session file");
	assert.deepEqual(d.textReads, [join(launch, "new.jsonl")]);
	assert.deepEqual(d.existsChecks, [join(launch, ".pi", "settings.json"), join(launch, ".pi", "settings.json"), join(launch, ".pi", "extensions")]);
	// A relative path operand without a working directory keeps the injection.
	d = await run(["--session", "b.jsonl"], { cwd: () => { throw new Error("ENOENT: cwd"); } });
	injected(d, ["--session", "b.jsonl"], ["gslite: could not resolve the working directory (ENOENT: cwd); injecting the GSLite package\n"], "relative path without a cwd");

	// A session id is never read as a file, even when one has that name; in
	// a custom session directory it stays in the launch project.
	const customDir = resolve("/sessions/custom");
	for (const id of ["bid", "0190abcd", "b.json"]) {
		d = await run(["--session", id, "--session-dir", customDir], { files: { [join(launch, id)]: header(projectB), [id]: header(projectB) } });
		deferred(d, ["--session", id, "--session-dir", customDir], id);
		assert.deepEqual(d.textReads, [], id);
	}

	// A stored working directory that no longer exists keeps the injection.
	d = await run(["--session", sessionB], { exists: (p) => p !== projectB });
	injected(d, ["--session", sessionB], [`gslite: the resumed session ${sessionB} records the working directory ${projectB}, which does not exist, so Pi may continue it in the launch directory; injecting the GSLite package, so Pi may report resource name collisions\n`], "missing stored directory");
	assert.deepEqual(d.existsChecks, [projectB]);
	// An existing stored directory without project settings defers.
	d = await run(["--session", sessionOther]);
	deferred(d, ["--session", sessionOther], "existing stored directory without .pi");
	assert.deepEqual(d.existsChecks, [other, join(other, ".pi", "settings.json"), join(other, ".pi", "settings.json"), join(other, ".pi", "extensions")]);

	// --resume lets the picker choose another project's session after the launch.
	const resumeWarning = "gslite: --resume lets Pi open a session from another project, whose settings GSLite cannot check before the launch; injecting the GSLite package, so Pi may report resource name collisions\n";
	for (args of [["--resume"], ["-r"], ["-c", "-r"]]) {
		d = await run(args);
		injected(d, args, [resumeWarning], args.join(" "));
		assert.deepEqual(d.textReads, [], args.join(" "));
	}
	// An explicit --session still decides the project, and -r as a value is no flag.
	for (args of [["-r", "--session", sessionOther], ["--session", sessionOther, "--resume"]]) {
		d = await run(args);
		deferred(d, args, args.join(" "));
		assert.deepEqual(d.textReads, [sessionOther], args.join(" "));
	}
	for (args of [["--name", "-r"], ["--", "-r"]]) {
		d = await run(args);
		deferred(d, args, args.join(" "));
	}
	// An untrusted run ignores every project, so --resume defers.
	const untrusted = deps({
		readAgentSettings: async (dir) => (dir === linkedPiHome ? declared : assert.fail(`unexpected read of ${dir}`)),
		readAgentPackageManifest: async (dir) => (dir === linkedPiHome ? installedManifest : undefined),
		readPackageResource: async () => dirWith(["index.ts"]),
		readTextFile: forbidden.readTextFile,
	});
	assert.equal(await runGslite(["--link", "-na", "-r"], untrusted.value), 7);
	assert.deepEqual(untrusted.spawned[0].args, ["-na", "-r"]);
	assert.deepEqual(untrusted.err, []);
});

// Observed on pi-rust 0.12.56 (PR #30 review, fourth round; session/mod.rs
// session_dir, listing.rs resolve_session_arg): the default session
// directory is keyed by the working directory with `/`, `\` and `:`
// replaced by `-`, so `/work/a-b` and `/work/a/b` share it, and a bare or
// partial `--session <id>` found there opens in the session's stored
// project without a check. A custom session directory (--session-dir, then
// PI_CODING_AGENT_SESSION_DIR, then the sessionDir setting) that differs
// from the default only resolves sessions of the launch project; otherwise
// Pi offers to fork into the launch project or aborts.
test("a bare or partial session id keeps the injection unless a custom session directory confines it to the launch project", async () => {
	const declared = piSettings(["npm:gentle-pi@5.3.0"]);
	const withSessionDir = (text: string, sessionDir: unknown) => JSON.stringify({ ...JSON.parse(text), sessionDir });
	const defaultDir = join(linkedPiHome, "sessions", `--${projectCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
	const custom = resolve("/sessions/custom");
	const run = async (args: string[], options: { env?: Record<string, string>; home?: string; project?: string; projectRead?: false } = {}) => {
		const textReads: string[] = [];
		const d = deps({
			env: { GENTLE_PI_CONFIG_HOME: "/inherited", HOME: userHome, [CHILD_PACKAGE_INJECTION_ENV]: outerSignal, ...options.env },
			writeHomePreference: forbidden.writeHomePreference,
			importFs: forbidden.importFs,
			readAgentSettings: async (dir) => {
				if (dir === linkedPiHome) return options.home ?? declared;
				if (dir === projectPiDir && options.projectRead !== false) return options.project;
				return assert.fail(`unexpected read of ${dir}`);
			},
			readAgentPackageManifest: async (dir) => (dir === linkedPiHome ? installedManifest : undefined),
			readPackageResource: async () => dirWith(["index.ts"]),
			readTextFile: async (p) => { textReads.push(p); return undefined; },
		});
		assert.equal(await runGslite(["--link", ...args, "-p", "hi"], d.value), 7, args.join(" "));
		assert.deepEqual(textReads, [], `${args.join(" ")}: an id is never read as a file`);
		return d;
	};
	const warning = (id: string) => `gslite: --session ${id} is a session id Pi looks up in its default session directory without checking the session's project, so it may open another project's session whose settings GSLite cannot check before the launch; injecting the GSLite package, so Pi may report resource name collisions\n`;
	const injected: [string, string[], Parameters<typeof run>[1]][] = [
		["0190abcd-1111", ["--session", "0190abcd-1111"], {}],
		["0190ab", ["-a", "--session", "0190ab"], {}],
		["bid", ["--session", "other", "--session", "bid"], {}],
		["bid", ["--session", "bid", "--session-dir", defaultDir], {}],
		// Windows paths compare without case, like the real directory.
		...(path.sep === "\\" ? [["bid", ["--session", "bid", "--session-dir", defaultDir.toUpperCase()], {}] as [string, string[], Parameters<typeof run>[1]]] : []),
		["bid", ["--session", "bid", "--session-dir", join(defaultDir, "x", "..")], {}],
		["bid", ["--session", "bid"], { project: JSON.stringify({ sessionDir: null }), home: withSessionDir(declared, custom) }],
		["bid", ["--session", "bid"], { env: { PI_CODING_AGENT_SESSION_DIR: "" } }],
		["bid", ["--session", "bid"], { home: withSessionDir(declared, "") }],
		["bid", ["--session", "bid"], { home: withSessionDir(declared, custom), project: JSON.stringify({ sessionDir: "" }) }],
		["bid", ["--session", "bid"], { home: withSessionDir(declared, 5) }],
	];
	for (const [id, args, options] of injected) {
		const d = await run(args, options);
		assert.deepEqual(d.spawned[0].args, ["--extension", packageRoot, ...args, "-p", "hi"], args.join(" "));
		assert.equal(d.spawned[0].env[CHILD_PACKAGE_INJECTION_ENV], injectedSignal, args.join(" "));
		assert.deepEqual(d.err, [warning(id)], args.join(" "));
	}
	const deferredCases: [string[], Parameters<typeof run>[1]][] = [
		[["--session", "bid", "--no-session"], {}],
		[["-na", "--session", "bid"], { projectRead: false }],
		[["--session", "bid", "--session-dir", custom], {}],
		[["--session", "bid", "--session-dir", "~/sessions"], {}],
		[["--session", "bid"], { env: { PI_CODING_AGENT_SESSION_DIR: custom } }],
		[["--session", "bid"], { home: withSessionDir(declared, custom) }],
		[["--session", "bid"], { project: JSON.stringify({ sessionDir: "~/sessions" }) }],
	];
	for (const [args, options] of deferredCases) {
		const d = await run(args, options);
		assert.deepEqual(d.spawned[0].args, [...args, "-p", "hi"], args.join(" "));
		assert.equal(CHILD_PACKAGE_INJECTION_ENV in d.spawned[0].env, false, args.join(" "));
		assert.deepEqual(d.err, [], args.join(" "));
	}
	// A custom directory confines the id to the launch project, whose own
	// gentle-pi entry still decides.
	const project = await run(["--session", "bid", "--session-dir", custom], { project: JSON.stringify({ packages: [{ source: "npm:gentle-pi", extensions: [] }] }) });
	assert.deepEqual(project.err, [`gslite: ${projectSettingsPath} declares npm:gentle-pi, which replaces the linked home's package when Pi trusts this project; injecting the GSLite package, so Pi may report resource name collisions\n`]);

	// Observed on pi-rust 0.12.56 (PR #30 review, fifth round; main.rs
	// create_session_manager, listing.rs find_by_id): an exact `--session-id
	// <id>` opens the session with that id from the same session directory,
	// checking its stored cwd only in a custom directory, and --no-session
	// creates a new session with that id without a lookup. The last
	// --session-id wins.
	const idWarning = (id: string) => `gslite: --session-id ${id} is a session id Pi looks up in its default session directory without checking the session's project, so it may open another project's session whose settings GSLite cannot check before the launch; injecting the GSLite package, so Pi may report resource name collisions\n`;
	const idInjected: [string, string[], Parameters<typeof run>[1]][] = [
		["0190abcd-1111", ["--session-id", "0190abcd-1111"], {}],
		["bid", ["-a", "--session-id", "bid"], {}],
		["bid", ["--session-id", "other", "--session-id", "bid"], {}],
		["bid", ["--session-id", "bid", "--session-dir", defaultDir], {}],
		["bid", ["--session-id", "bid"], { env: { PI_CODING_AGENT_SESSION_DIR: "" } }],
		["bid", ["--session-id", "bid"], { home: withSessionDir(declared, custom), project: JSON.stringify({ sessionDir: "" }) }],
	];
	for (const [id, args, options] of idInjected) {
		const d = await run(args, options);
		assert.deepEqual(d.spawned[0].args, ["--extension", packageRoot, ...args, "-p", "hi"], args.join(" "));
		assert.equal(d.spawned[0].env[CHILD_PACKAGE_INJECTION_ENV], injectedSignal, args.join(" "));
		assert.deepEqual(d.err, [idWarning(id)], args.join(" "));
	}
	const idDeferred: [string[], Parameters<typeof run>[1]][] = [
		[["--session-id", "bid", "--no-session"], {}],
		[["--no-session", "--session-id", "bid"], {}],
		[["-na", "--session-id", "bid"], { projectRead: false }],
		[["--session-id", "bid", "--session-dir", custom], {}],
		[["--session-id", "bid"], { env: { PI_CODING_AGENT_SESSION_DIR: custom } }],
		[["--session-id", "bid"], { home: withSessionDir(declared, custom) }],
		[["--session-id", "bid"], { project: JSON.stringify({ sessionDir: "~/sessions" }) }],
		// Only `--session-id <value>` outside an option value and before `--` counts.
		[["--name", "--session-id"], {}],
		[["--", "--session-id", "bid"], {}],
	];
	for (const [args, options] of idDeferred) {
		const d = await run(args, options);
		assert.deepEqual(d.spawned[0].args, [...args, "-p", "hi"], args.join(" "));
		assert.equal(CHILD_PACKAGE_INJECTION_ENV in d.spawned[0].env, false, args.join(" "));
		assert.deepEqual(d.err, [], args.join(" "));
	}
	// A custom directory confines the id to the launch project, whose own
	// gentle-pi entry still decides.
	const idProject = await run(["--session-id", "bid", "--session-dir", custom], { project: JSON.stringify({ packages: [{ source: "npm:gentle-pi", extensions: [] }] }) });
	assert.deepEqual(idProject.err, [`gslite: ${projectSettingsPath} declares npm:gentle-pi, which replaces the linked home's package when Pi trusts this project; injecting the GSLite package, so Pi may report resource name collisions\n`]);
});

// Observed on pi-rust 0.12.56 (PR #30 review, fourth round; settings/storage.rs
// and brand.rs project_config_path): in a linked Git worktree without its own
// .pi/settings.json, Pi reads the main checkout's at the same relative
// directory and installs project packages beside it. A worktree is linked
// when its nearest `.git` is a `gitdir:` file naming a git dir with HEAD and
// a commondir inside a `.git` directory whose gitdir file links back.
test("a linked Git worktree without its own project settings is checked against the main checkout's", async () => {
	const main = resolve("/repo/main");
	const wt = resolve("/repo/wt");
	const gitDir = join(main, ".git", "worktrees", "wt");
	const posix = (p: string) => p.replace(/\\/g, "/");
	const declared = piSettings(["npm:gentle-pi@5.3.0"]);
	const filtered = JSON.stringify({ packages: [{ source: "npm:gentle-pi", extensions: [] }] });
	const linked = (): Record<string, string | Error> => ({
		[join(wt, ".git")]: `gitdir: ${posix(gitDir)}\n`,
		[join(gitDir, "HEAD")]: "ref: refs/heads/wt\n",
		[join(gitDir, "commondir")]: "../..\n",
		[join(gitDir, "gitdir")]: `${posix(join(wt, ".git"))}\n`,
	});
	const run = async (args: string[], files: Record<string, string | Error>, options: { cwd?: string; dirs?: string[] } = {}) => {
		const all: Record<string, string | Error> = { [linkedSettingsPath]: declared, [linkedManifestPath]: installedManifest, ...files };
		const dirs = new Set(options.dirs ?? []);
		const textReads: string[] = [];
		const settingsReads: string[] = [];
		const read = (p: string) => { const text = all[p]; if (text instanceof Error) throw text; return text; };
		const d = deps({
			env: { GENTLE_PI_CONFIG_HOME: "/inherited", [CHILD_PACKAGE_INJECTION_ENV]: outerSignal },
			writeHomePreference: forbidden.writeHomePreference,
			importFs: forbidden.importFs,
			cwd: () => options.cwd ?? wt,
			readAgentSettings: async (dir) => { settingsReads.push(join(dir, "settings.json")); return read(join(dir, "settings.json")); },
			readAgentPackageManifest: async (dir, name) => read(join(dir, "npm", "node_modules", name, "package.json")),
			readPackageResource: async () => dirWith(["index.ts"]),
			readTextFile: async (p) => { textReads.push(p); return read(p); },
			pathExists: async (p) => p in all || dirs.has(p),
			pathKind: async (p): Promise<PathKind> => (p in all ? "file" : dirs.has(p) ? "directory" : "missing"),
		});
		assert.equal(await runGslite(["--link", ...args, "-p", "hi"], d.value), 7, args.join(" "));
		return { ...d, textReads, settingsReads };
	};
	const injected = (d: Awaited<ReturnType<typeof run>>, args: string[], err: string[], label: string) => {
		assert.deepEqual(d.spawned[0].args, ["--extension", packageRoot, ...args, "-p", "hi"], label);
		assert.equal(d.spawned[0].env[CHILD_PACKAGE_INJECTION_ENV], injectedSignal, label);
		assert.deepEqual(d.err, err, label);
	};
	const deferred = (d: Awaited<ReturnType<typeof run>>, args: string[], label: string) => {
		assert.deepEqual(d.spawned[0].args, [...args, "-p", "hi"], label);
		assert.equal(CHILD_PACKAGE_INJECTION_ENV in d.spawned[0].env, false, label);
		assert.deepEqual(d.err, [], label);
	};
	// Issue #45: project settings that add nothing let the takeover run.
	const tookOver = (d: Awaited<ReturnType<typeof run>>, args: string[], label: string) => assertLinkedTakeover(d, [...args, "-p", "hi"], label, wt);
	const mainSettings = join(main, ".pi", "settings.json");
	const uncertain = (settings: string) => `gslite: ${settings} declares npm:gentle-pi with package options GSLite cannot confirm load all of it; injecting the GSLite package, so Pi may report resource name collisions\n`;
	const replaces = (settings: string) => `gslite: ${settings} declares npm:gentle-pi, which replaces the linked home's package when Pi trusts this project; injecting the GSLite package, so Pi may report resource name collisions\n`;

	// The main checkout's settings apply to the worktree.
	let d = await run(["-a"], { ...linked(), [mainSettings]: filtered });
	injected(d, ["-a"], [uncertain(mainSettings)], "inherited filtered entry with -a");
	assert.deepEqual(d.settingsReads, [linkedSettingsPath, join(wt, ".pi", "settings.json"), mainSettings], "inherited settings are read through the settings reader");
	d = await run([], { ...linked(), [mainSettings]: filtered });
	injected(d, [], [replaces(mainSettings)], "inherited entry without trust flags");
	d = await run([], { ...linked(), [mainSettings]: JSON.stringify({ packages: [] }) });
	tookOver(d, [], "inherited settings without gentle-pi");
	// Project packages install beside the inherited settings.
	d = await run(["-a"], { ...linked(), [mainSettings]: JSON.stringify({ packages: ["npm:gentle-pi"] }), [join(main, ".pi", "npm", "node_modules", "gentle-pi", "package.json")]: installedManifest });
	deferred(d, ["-a"], "inherited entry installed beside the main settings");
	// A subdirectory maps to the same subdirectory of the main checkout.
	const subSettings = join(main, "sub", ".pi", "settings.json");
	d = await run(["-a"], { ...linked(), [mainSettings]: JSON.stringify({ packages: [] }), [subSettings]: filtered }, { cwd: join(wt, "sub") });
	injected(d, ["-a"], [uncertain(subSettings)], "worktree subdirectory");
	// A resumed session stored in the worktree resolves the same way.
	const sessionFile = resolve("/sessions/wt.jsonl");
	d = await run(["-a", "--session", sessionFile], { ...linked(), [mainSettings]: filtered, [sessionFile]: `${JSON.stringify({ type: "session", version: 3, id: "x", cwd: wt })}\n` }, { cwd: resolve("/elsewhere"), dirs: [wt] });
	injected(d, ["-a", "--session", sessionFile], [uncertain(mainSettings)], "resumed worktree session");

	// The worktree's own settings file wins, even when it reads as no settings.
	d = await run(["-a"], { ...linked(), [mainSettings]: filtered, [join(wt, ".pi", "settings.json")]: "{}" });
	tookOver(d, ["-a"], "own settings");
	d = await run(["-a"], { ...linked(), [mainSettings]: filtered }, { dirs: [join(wt, ".pi", "settings.json")] });
	tookOver(d, ["-a"], "own non-regular settings path");

	// Not a linked worktree: the main checkout is never read.
	const notLinked: [string, Record<string, string | Error>, string[]][] = [
		["a .git directory", { [mainSettings]: filtered }, [join(wt, ".git")]],
		["no HEAD in the git dir", { ...linked(), [join(gitDir, "HEAD")]: undefined as unknown as string, [mainSettings]: filtered }, []],
		["no commondir", { ...linked(), [join(gitDir, "commondir")]: undefined as unknown as string, [mainSettings]: filtered }, []],
		["no gitdir back-link", { ...linked(), [join(gitDir, "gitdir")]: undefined as unknown as string, [mainSettings]: filtered }, []],
		["a common dir not named .git", { ...linked(), [join(gitDir, "commondir")]: "../../../other\n", [mainSettings]: filtered }, []],
	];
	for (const [label, files, dirs] of notLinked) {
		const present = Object.fromEntries(Object.entries(files).filter(([, text]) => text !== undefined));
		d = await run(["-a"], present, { dirs });
		tookOver(d, ["-a"], label);
		assert.equal(d.settingsReads.includes(mainSettings), false, label);
		assert.equal(d.textReads.includes(mainSettings), false, label);
	}
	// A `.git` file without `gitdir:` is skipped for the next ancestor.
	d = await run(["-a"], { [join(wt, ".git")]: "not a link\n", [mainSettings]: filtered }, { dirs: [resolve("/repo/.git")] });
	tookOver(d, ["-a"], "a .git file without gitdir");

	// What GSLite cannot establish keeps the injection.
	const unknown = (reason: string) => `gslite: could not establish whether ${wt} is a linked Git worktree whose project settings Pi reads from its main checkout${reason}; injecting the GSLite package\n`;
	d = await run(["-a"], { ...linked(), [mainSettings]: JSON.stringify({ packages: [] }), [join(gitDir, "gitdir")]: `${posix(resolve("/repo/elsewhere/.git"))}\n` });
	injected(d, ["-a"], [unknown("")], "a back-link GSLite cannot match");
	d = await run(["-a"], { ...linked(), [join(wt, ".git")]: new Error("EACCES: .git") });
	injected(d, ["-a"], [unknown(" (EACCES: .git)")], "an unreadable .git file");
	d = await run(["-a"], { ...linked(), [mainSettings]: new Error("EACCES: main") });
	injected(d, ["-a"], [`gslite: could not read ${mainSettings} (EACCES: main); injecting the GSLite package\n`], "unreadable inherited settings");
});

// PR #30 review, fifth round: a project settings file created between the
// launcher's first read (missing) and its existence check is the file Pi
// reads, so the launcher reads it again instead of deciding on the stale
// missing text; a re-read that fails keeps the injection.
test("a project settings file that appears after the first read is read again before the package decision", async () => {
	const declared = piSettings(["npm:gentle-pi@5.3.0"]);
	const filtered = JSON.stringify({ packages: [{ source: "npm:gentle-pi", extensions: [] }] });
	const appearing = (...later: (string | undefined | Error)[]) => {
		let projectReads = 0;
		let settingsPathChecks = 0;
		return settingsRun(declared, "link", {
			readAgentSettings: async (dir) => {
				if (dir === linkedPiHome) return declared;
				if (dir !== projectPiDir) return assert.fail(`unexpected read of ${dir}`);
				projectReads += 1;
				const text = projectReads === 1 ? undefined : later[projectReads - 2];
				if (text instanceof Error) throw text;
				return text;
			},
			pathExists: async (path) => {
				if (path === projectSettingsPath) {
					settingsPathChecks += 1;
					return settingsPathChecks === 1;
				}
				return true;
			},
		});
	};
	let d = appearing(filtered);
	assert.equal(await runGslite(["-a", "-p", "hi"], d.value), 7);
	assertInjected(d, ["-a", "-p", "hi"], [`gslite: ${projectSettingsPath} declares npm:gentle-pi with package options GSLite cannot confirm load all of it; injecting the GSLite package, so Pi may report resource name collisions\n`], "settings created after the first read");
	d = appearing(new Error("EACCES: appeared"));
	assert.equal(await runGslite(["-a", "-p", "hi"], d.value), 7);
	assertInjected(d, ["-a", "-p", "hi"], [`gslite: could not read ${projectSettingsPath} (EACCES: appeared); injecting the GSLite package\n`], "a re-read that fails");
	// A path that still reads as no file after it appeared is uncertain: pi-rust
	// may read the main checkout's settings, which can filter out gentle-pi.
	d = appearing(undefined);
	assert.equal(await runGslite(["-a", "-p", "hi"], d.value), 7);
	assertInjected(d, ["-a", "-p", "hi"], [], "a re-read that finds no text");
});

test("--help and --version never resolve the working directory; a link run that cannot keeps the injection", async () => {
	const throwing = (): never => { throw new Error("ENOENT: no such file or directory"); };
	const h = deps({ cwd: throwing });
	assert.equal(await runGslite(["--help"], h.value), 0);
	assert.match(h.out.join(""), /Usage:/);
	assert.deepEqual(h.calls, []);
	const v = deps({ cwd: throwing });
	assert.equal(await runGslite(["--version"], v.value), 0);
	assert.match(v.out.join(""), /^gslite 0\.1\.0 /);
	const declared = piSettings(["npm:gentle-pi@5.3.0"]);
	const l = deps({
		cwd: throwing,
		env: { GENTLE_PI_CONFIG_HOME: "/inherited" },
		readAgentSettings: async (dir) => (dir === linkedPiHome ? declared : undefined),
		readAgentPackageManifest: async (dir) => (dir === linkedPiHome ? installedManifest : undefined),
		readPackageResource: async () => dirWith(["index.ts"]),
	});
	assert.equal(await runGslite(["--link", "-p", "hi"], l.value), 7);
	assert.deepEqual(l.spawned[0].args, ["--extension", packageRoot, "-p", "hi"]);
	assert.deepEqual(l.err, [`gslite: could not resolve the working directory (ENOENT: no such file or directory); injecting the GSLite package\n`]);
});

test("only linked sessions consult the agent settings; isolated, --home and pass-through subcommands are unchanged", async () => {
	const declared = piSettings(["npm:gentle-pi@5.3.0"]);
	const chosen = resolve("/work/agent-home");
	for (const [argv, persisted, agentDir] of [[["-p", "hi"], undefined, isolatedAgentDir], [["--isolated", "-p", "hi"], "link", isolatedAgentDir], [["--home", chosen, "-p", "hi"], "link", chosen]] as const) {
		const d = settingsRun(declared, persisted);
		assert.equal(await runGslite([...argv], d.value), 7, argv.join(" "));
		assert.deepEqual(d.settingsReads, [], argv.join(" "));
		assert.deepEqual(d.spawned[0].args, ["--extension", packageRoot, "-p", "hi"], argv.join(" "));
		assert.equal(d.spawned[0].env[CHILD_PACKAGE_INJECTION_ENV], injectedSignal, argv.join(" "));
		assert.equal(d.spawned[0].env.PI_CODING_AGENT_DIR, agentDir, argv.join(" "));
	}
	for (const args of [["extensions", "list"], ["install", "npm:foo"], ["remove", "npm:gentle-pi"], ["update", "--extensions"], ["list"]]) {
		const d = settingsRun(declared, undefined);
		assert.equal(await runGslite(["--link", ...args], d.value), 7, args.join(" "));
		assert.deepEqual(d.settingsReads, [], args.join(" "));
		assert.deepEqual(d.spawned.map((s) => [s.command, s.args]), [[piRustBin, args]], args.join(" "));
		assert.equal(d.spawned[0].env[CHILD_PACKAGE_INJECTION_ENV], injectedSignal, args.join(" "));
		assert.equal(d.spawned[0].env.PI_CODING_AGENT_DIR, linkedPiHome, args.join(" "));
	}
	for (const argv of [["--link", "setup"], ["--link", "home"]]) {
		const d = settingsRun(declared, undefined, { spawn: forbidden.spawn, readAgentSettings: forbidden.readAgentSettings });
		assert.equal(await runGslite(argv, d.value), 0, argv.join(" "));
	}
});

test("a relative GSLITE_HOME fails before provisioning", async () => {
	const d = deps({ ...forbidden, env: { GSLITE_HOME: "rel" } });
	assert.equal(await runGslite([], d.value), 1);
	assert.match(d.err.join(""), /^gslite: GSLITE_HOME must be an absolute path/);
});

// ---- linked-mode parity (issue #45) ----

// Pi/Gentle AI keep model profiles in the linked Pi config home, so a linked
// session must read that home, never <GSLITE_HOME>/gentle-ai.
const linkedConfigHome = join(userHome, ".pi", "gentle-ai");
const customPiConfig = resolve("/data/pi-config");

test("the linked Pi Gentle AI config home follows an absolute GENTLE_PI_CONFIG_HOME, else ~/.pi/gentle-ai", () => {
	assert.equal(resolveLinkedPiConfigHome({}, userHome), linkedConfigHome);
	assert.equal(resolveLinkedPiConfigHome({ GENTLE_PI_CONFIG_HOME: ` ${customPiConfig} ` }, userHome), customPiConfig);
	for (const value of ["", "   ", "relative/config", "./cfg", "~/cfg"]) {
		assert.equal(resolveLinkedPiConfigHome({ GENTLE_PI_CONFIG_HOME: value }, userHome), linkedConfigHome, JSON.stringify(value));
	}
	assert.equal(resolveLinkedPiConfigHome({}, "C:\\Users\\jane", path.win32), "C:\\Users\\jane\\.pi\\gentle-ai");
	assert.equal(resolveLinkedPiConfigHome({ GENTLE_PI_CONFIG_HOME: "D:\\pi\\gentle-ai" }, "C:\\Users\\jane", path.win32), "D:\\pi\\gentle-ai");
	assert.equal(resolveLinkedPiConfigHome({ GENTLE_PI_CONFIG_HOME: "D:pi" }, "C:\\Users\\jane", path.win32), "C:\\Users\\jane\\.pi\\gentle-ai");
});

test("a linked layout uses the linked Pi config home and the launcher owns only the GSLite state root", () => {
	const root = join(userHome, ".gslite");
	const linked = resolveGsliteLayout({ mode: "link" }, {}, userHome);
	assert.equal(linked.configDir, linkedConfigHome);
	assert.deepEqual(gsliteOwnedDirs(linked), [root]);
	const custom = resolveGsliteLayout({ mode: "link" }, { GENTLE_PI_CONFIG_HOME: customPiConfig }, userHome);
	assert.equal(custom.configDir, customPiConfig);
	assert.deepEqual(gsliteOwnedDirs(custom), [root], "the linked Pi config home is never created");
	assert.equal(resolveGsliteLayout({ mode: "link" }, { GENTLE_PI_CONFIG_HOME: "rel" }, userHome).configDir, linkedConfigHome);
	// Isolated and --home keep GSLite's own config home whatever the env says.
	assert.equal(resolveGsliteLayout({ mode: "isolated" }, { GENTLE_PI_CONFIG_HOME: customPiConfig }, userHome).configDir, join(root, "gentle-ai"));
	const chosen = resolve("/work/agent-home");
	const pathLayout = resolveGsliteLayout({ mode: "path", dir: chosen }, { GENTLE_PI_CONFIG_HOME: customPiConfig }, userHome);
	assert.equal(pathLayout.configDir, join(root, "gentle-ai"));
	assert.deepEqual(gsliteOwnedDirs(pathLayout), [root, chosen, join(root, "gentle-ai")]);
});

test("linked env points GSLite's config at the linked Pi config home, and nested linked launches resolve the same one", () => {
	const base = { GENTLE_PI_CONFIG_HOME: customPiConfig, GENTLE_SHELL_PREFIX: "/prefix", PI_CODING_AGENT_DIR: "/user/pi-agent" };
	const options = { packageRoot, piRustBin, userHomeDir: userHome };
	const linked = resolveGsliteLayout({ mode: "link" }, base, userHome);
	const env = buildGsliteEnv(base, linked, options);
	assert.equal(env.GENTLE_SHELL_CONFIG_HOME, customPiConfig);
	assert.equal("GENTLE_PI_CONFIG_HOME" in env, false);
	assert.equal("GENTLE_SHELL_PREFIX" in env, false);
	assert.equal(env.PI_CODING_AGENT_DIR, "/user/pi-agent");
	// A linked launch nested in a linked or an isolated session.
	for (const outer of [linked, layout]) {
		const outerEnv = buildGsliteEnv(base, outer, options);
		const nested = resolveGsliteLayout({ mode: "link" }, outerEnv, userHome);
		assert.equal(nested.configDir, customPiConfig, outer.mode);
		assert.equal(nested.agentDir, "/user/pi-agent", outer.mode);
		const innerEnv = buildGsliteEnv(outerEnv, nested, options);
		assert.equal(innerEnv.GENTLE_SHELL_CONFIG_HOME, customPiConfig, outer.mode);
		assert.equal("GENTLE_PI_CONFIG_HOME" in innerEnv, false, outer.mode);
	}
	assert.equal(buildGsliteEnv({}, resolveGsliteLayout({ mode: "link" }, {}, userHome), options).GENTLE_SHELL_CONFIG_HOME, linkedConfigHome);
	// Isolated sessions keep GSLite's own config home.
	assert.equal(buildGsliteEnv(base, layout, options).GENTLE_SHELL_CONFIG_HOME, layout.configDir);
});

const gsliteExtensionsDir = join(packageRoot, "extensions");
const builtinEntries = ["builtin:llama.cpp", "builtin:codemode", "builtin:tool-search", "builtin:mcp"];
const takeoverArgs = (paths: readonly string[], args: readonly string[]) => ["--no-extensions", ...paths.flatMap((p) => ["--extension", p]), ...args];
const npmDir = (name: string) => join(linkedPiHome, "npm", "node_modules", ...name.split("/"));
const npmManifest = (name: string, version: unknown = "1.2.0", manifestName = name) => ({ [join(npmDir(name), "package.json")]: JSON.stringify({ name: manifestName, version, pi: { extensions: ["./extensions"] } }) });

test("invocation and env build the full, deferred and takeover launch shapes", () => {
	const takeover = { mode: "takeover" as const, extensionPaths: [gsliteExtensionsDir, "builtin:mcp"] };
	const options = { packageRoot, piRustBin, userHomeDir: userHome };
	assert.deepEqual(gsliteInvocation(packageRoot, piRustBin, ["-p", "hi"], { mode: "full" }), { command: piRustBin, args: ["--extension", packageRoot, "-p", "hi"] });
	assert.deepEqual(gsliteInvocation(packageRoot, piRustBin, ["-p", "hi"], { mode: "defer" }), { command: piRustBin, args: ["-p", "hi"] });
	assert.deepEqual(gsliteInvocation(packageRoot, piRustBin, ["-p", "hi"], takeover), { command: piRustBin, args: takeoverArgs(takeover.extensionPaths, ["-p", "hi"]) });
	assert.deepEqual(gsliteInvocation(packageRoot, piRustBin, ["-p", "hi"], false), { command: piRustBin, args: ["-p", "hi"] });
	assert.deepEqual(gsliteInvocation(packageRoot, piRustBin, ["-p", "hi"], true), { command: piRustBin, args: ["--extension", packageRoot, "-p", "hi"] });
	assert.deepEqual(gsliteInvocation(packageRoot, piRustBin, ["extensions", "list"], takeover), { command: piRustBin, args: ["extensions", "list"] });
	const taken = buildGsliteEnv({ [CHILD_PACKAGE_INJECTION_ENV]: outerSignal }, layout, { ...options, launch: takeover });
	assert.deepEqual(JSON.parse(taken[CHILD_PACKAGE_INJECTION_ENV]!), { version: 1, noExtensions: true, extensionPaths: takeover.extensionPaths });
	const tied = { ...takeover, projectCwd: "/work/project" };
	const tiedEnv = buildGsliteEnv({ [CHILD_PACKAGE_INJECTION_ENV]: outerSignal }, layout, { ...options, launch: tied });
	assert.deepEqual(parseChildPackageInjection(tiedEnv), { noExtensions: true, extensionPaths: takeover.extensionPaths, projectCwd: "/work/project" });
	assert.equal(CHILD_PACKAGE_INJECTION_ENV in buildGsliteEnv({ [CHILD_PACKAGE_INJECTION_ENV]: outerSignal }, layout, { ...options, launch: { mode: "defer" } }), false);
	assert.equal(buildGsliteEnv({ [CHILD_PACKAGE_INJECTION_ENV]: outerSignal }, layout, { ...options, launch: { mode: "full" } })[CHILD_PACKAGE_INJECTION_ENV], injectedSignal);
});

// A linked Pi home on an in-memory filesystem: `files` are regular files,
// `dirs` directories (every file's parents are directories too). Nothing may
// write: preference writes and the import filesystem are forbidden, and the
// prepared layouts are recorded.
interface TakeoverFixture { files?: Record<string, string | Error>; dirs?: string[]; project?: string }

function takeoverRun(home: Record<string, unknown>, fixture: TakeoverFixture = {}) {
	const files: Record<string, string | Error> = {
		[linkedSettingsPath]: JSON.stringify(home),
		[linkedManifestPath]: installedManifest,
		...(fixture.project === undefined ? {} : { [projectSettingsPath]: fixture.project }),
		...fixture.files,
	};
	const dirs = new Set(fixture.dirs ?? []);
	for (const entry of [...Object.keys(files), ...dirs]) for (let dir = path.dirname(entry); dir !== path.dirname(dir); dir = path.dirname(dir)) dirs.add(dir);
	const read = (p: string) => { const text = files[p]; if (text instanceof Error) throw text; return text; };
	const prepared: GsliteLayout[] = [];
	const d = deps({
		env: { [CHILD_PACKAGE_INJECTION_ENV]: outerSignal },
		writeHomePreference: forbidden.writeHomePreference,
		importFs: forbidden.importFs,
		prepareLayout: async (l) => { prepared.push(l); },
		readAgentSettings: async (dir) => read(join(dir, "settings.json")),
		readAgentPackageManifest: async (dir, name) => read(join(dir, "npm", "node_modules", name, "package.json")),
		readPackageResource: async () => dirWith(["index.ts"]),
		readTextFile: async (p) => read(p),
		pathExists: async (p) => p in files || dirs.has(p),
	}, "link");
	return { ...d, prepared };
}

function assertTakenOver(d: ReturnType<typeof takeoverRun>, paths: readonly string[], args: readonly string[], label: string) {
	assert.equal(d.spawned.length, 1, label);
	assert.deepEqual(d.spawned[0].args, takeoverArgs(paths, args), label);
	assert.equal(d.spawned[0].args.includes(packageRoot), false, `${label}: never the GSLite package root`);
	assert.deepEqual(JSON.parse(d.spawned[0].env[CHILD_PACKAGE_INJECTION_ENV]!), { version: 1, noExtensions: true, extensionPaths: [...paths], projectCwd }, label);
	assert.deepEqual(parseChildPackageInjection(d.spawned[0].env), { noExtensions: true, extensionPaths: [...paths], projectCwd }, label);
	assert.equal(d.spawned[0].env.PI_CODING_AGENT_DIR, linkedPiHome, label);
	assert.equal(d.spawned[0].env.GENTLE_SHELL_CONFIG_HOME, linkedConfigHome, label);
	assert.deepEqual(d.prepared.map(gsliteOwnedDirs), [[join(userHome, ".gslite")]], `${label}: only the GSLite state root is prepared`);
	assert.deepEqual(d.err, [], label);
	assert.deepEqual(d.out, [], label);
}

function assertFellBack(d: ReturnType<typeof takeoverRun>, args: readonly string[], label: string) {
	assert.equal(d.spawned.length, 1, label);
	assert.deepEqual(d.spawned[0].args, args, label);
	assert.equal(CHILD_PACKAGE_INJECTION_ENV in d.spawned[0].env, false, label);
	assert.equal(d.spawned[0].env.PI_CODING_AGENT_DIR, linkedPiHome, label);
	assert.equal(d.spawned[0].env.GENTLE_SHELL_CONFIG_HOME, linkedConfigHome, label);
	assert.deepEqual(d.err, [], `${label}: the fallback deferral reports nothing`);
}

test("a linked home declaring only npm gentle-pi takes over with GSLite's extensions directory and the built-in extensions", async () => {
	const cases: [string, unknown, string[], TakeoverFixture][] = [
		["plain", "npm:gentle-pi", ["-p", "hi"], {}],
		["pinned", "npm:gentle-pi@5.3.0", ["-p", "hi"], {}],
		["source object", { source: "npm:gentle-pi", autoload: null }, ["-p", "hi"], {}],
		["trusted project without packages or extensions", "npm:gentle-pi", ["-a", "-p", "hi"], { project: JSON.stringify({ theme: "dark", packages: [], extensions: [] }) }],
		["project settings with null packages", "npm:gentle-pi", ["-p", "hi"], { project: JSON.stringify({ theme: "dark", packages: null }) }],
	];
	for (const [label, declaration, args, fixture] of cases) {
		const d = takeoverRun({ defaultModel: "claude-x", packages: [declaration] }, fixture);
		assert.equal(await runGslite(["--link", ...args], d.value), 7, label);
		assertTakenOver(d, [gsliteExtensionsDir, ...builtinEntries], args, label);
		assert.equal("GENTLE_PI_CONFIG_HOME" in d.spawned[0].env, false, label);
	}
});

test("a takeover keeps the linked home's other packages, its local extensions and the enabled built-ins, in order", async () => {
	const localPkg = join(linkedPiHome, "local-pkg");
	const sharedPkg = resolve(linkedPiHome, "..", "shared", "pkg");
	const localExtensions = join(linkedPiHome, "extensions");
	const home = {
		packages: ["npm:other-ext@^1.0.0", "npm:gentle-pi@5.3.0", "npm: @scope/tool@~2.0.0", "./local-pkg", { source: "../shared/pkg", autoload: null, skills: null }, "npm:other-ext", "npm:@zhalker/gslite", "npm:gentle-pi-tools@latest"],
		extensions: ["-builtin:codemode", "!builtin:tool-*", "+builtin:tool-search", "!builtin:llama.?pp"],
	};
	const d = takeoverRun(home, { files: { ...npmManifest("other-ext", "1.4.0"), ...npmManifest("@scope/tool", "2.0.3"), ...npmManifest("gentle-pi-tools", "0.1.0") }, dirs: [localPkg, sharedPkg, localExtensions] });
	assert.equal(await runGslite(["--link", "-p", "hi"], d.value), 7);
	assertTakenOver(d, [gsliteExtensionsDir, npmDir("other-ext"), npmDir("@scope/tool"), localPkg, sharedPkg, npmDir("gentle-pi-tools"), localExtensions, "builtin:tool-search", "builtin:mcp"], ["-p", "hi"], "full list");

	for (const [label, extensions, builtins] of [
		["-builtin:codemode", ["-builtin:codemode"], ["builtin:llama.cpp", "builtin:tool-search", "builtin:mcp"]],
		["!builtin:*", ["!builtin:*"], []],
		["!builtin:* then +builtin:mcp", ["!builtin:*", "+builtin:mcp"], ["builtin:mcp"]],
		["+ then - on the same built-in", ["+builtin:mcp", "-builtin:mcp"], ["builtin:llama.cpp", "builtin:codemode", "builtin:tool-search"]],
		["- then + on the same built-in", ["-builtin:mcp", "+builtin:mcp"], ["builtin:llama.cpp", "builtin:codemode", "builtin:tool-search"]],
		["+ then ! on the same built-in", ["+builtin:mcp", "!builtin:mcp"], builtinEntries],
		["empty list", [], builtinEntries],
		["null", null, builtinEntries],
	] as [string, unknown, string[]][]) {
		const only = takeoverRun({ packages: ["npm:gentle-pi"], extensions }, { dirs: [localExtensions] });
		assert.equal(await runGslite(["--link", "-p", "hi"], only.value), 7, label);
		assertTakenOver(only, [gsliteExtensionsDir, localExtensions, ...builtins], ["-p", "hi"], label);
	}
});

test("a takeover the launcher cannot reconstruct faithfully falls back to the old deferral without warnings", async () => {
	const other = npmManifest("other-ext");
	const localPkg = join(linkedPiHome, "local-pkg");
	const packages = (...entries: unknown[]) => ({ packages: ["npm:gentle-pi", ...entries] });
	const cases: [string, Record<string, unknown>, TakeoverFixture][] = [
		["a package entry with a skills filter", packages({ source: "npm:other-ext", skills: ["x"] }), { files: other }],
		["a package entry with autoload false", packages({ source: "npm:other-ext", autoload: false }), { files: other }],
		["a package entry with an extensions filter", packages({ source: "npm:other-ext", extensions: [] }), { files: other }],
		["a local package entry with a themes filter", packages({ source: "./local-pkg", themes: ["x"] }), { dirs: [localPkg] }],
		["a package entry with an unknown key", packages({ source: "npm:other-ext", enabled: true }), { files: other }],
		["a git source", packages("git:github.com/example/tool"), {}],
		["a github source", packages("github:example/tool"), {}],
		["an https source", packages("https://example.com/tool.tgz"), {}],
		["an ssh source", packages("ssh://git@example.com/tool"), {}],
		["a git@ source", packages("git@github.com:example/tool.git"), {}],
		["a marketplace source", packages("marketplace:tool"), {}],
		["a file: source", packages("file:./local-pkg"), { dirs: [localPkg] }],
		["a ~ source", packages("~/local-pkg"), { dirs: [localPkg] }],
		["a padded local source", packages(" ./local-pkg"), { dirs: [localPkg] }],
		["a missing local source", packages("./missing-pkg"), {}],
		["a missing npm package", packages("npm:missing-ext"), {}],
		["an npm package directory without a manifest", packages("npm:other-ext"), { dirs: [npmDir("other-ext")] }],
		["an installed version the spec rejects", packages("npm:other-ext@^2.0.0"), { files: other }],
		["a version spec GSLite cannot check", packages("npm:other-ext@not a range!"), { files: other }],
		["an empty version spec", packages("npm:other-ext@"), { files: other }],
		["a manifest naming another package", packages("npm:other-ext"), { files: npmManifest("other-ext", "1.2.0", "something-else") }],
		["a manifest without a string version", packages("npm:other-ext"), { files: npmManifest("other-ext", 5) }],
		["an unreadable manifest", packages("npm:other-ext"), { files: { [join(npmDir("other-ext"), "package.json")]: new Error("EACCES: manifest") } }],
		["an invalid npm name", packages("npm:../escape"), {}],
		["a local extension path in extensions", { packages: ["npm:gentle-pi"], extensions: ["./my-ext.ts"] }, {}],
		["an absolute extension path in extensions", { packages: ["npm:gentle-pi"], extensions: [resolve("/ext/a.ts")] }, {}],
		["a !* filter on every extension", { packages: ["npm:gentle-pi"], extensions: ["!*"] }, {}],
		["a -path override", { packages: ["npm:gentle-pi"], extensions: ["-extensions/a.ts"] }, {}],
		["a +path override", { packages: ["npm:gentle-pi"], extensions: ["+extensions/a.ts"] }, {}],
		["a brace glob", { packages: ["npm:gentle-pi"], extensions: ["!builtin:{mcp,codemode}"] }, {}],
		["a character class", { packages: ["npm:gentle-pi"], extensions: ["!builtin:[mc]*"] }, {}],
		["a ** glob", { packages: ["npm:gentle-pi"], extensions: ["!builtin:**"] }, {}],
		["an unknown built-in", { packages: ["npm:gentle-pi"], extensions: ["-builtin:unknown"] }, {}],
		["a built-in glob on +", { packages: ["npm:gentle-pi"], extensions: ["+builtin:*"] }, {}],
		["a glob on -", { packages: ["npm:gentle-pi"], extensions: ["-builtin:*"] }, {}],
		["a plain built-in include", { packages: ["npm:gentle-pi"], extensions: ["builtin:mcp"] }, {}],
		["a padded built-in override", { packages: ["npm:gentle-pi"], extensions: [" !builtin:mcp"] }, {}],
		["a trailing-space built-in override", { packages: ["npm:gentle-pi"], extensions: ["!builtin:mcp "] }, {}],
		["extensions that is not an array", { packages: ["npm:gentle-pi"], extensions: "builtin:mcp" }, {}],
		["a non-string extensions item", { packages: ["npm:gentle-pi"], extensions: [5] }, {}],
		["project packages", { packages: ["npm:gentle-pi"] }, { project: JSON.stringify({ packages: ["npm:other-ext"] }) }],
		["project extensions", { packages: ["npm:gentle-pi"] }, { project: JSON.stringify({ extensions: ["./x.ts"] }) }],
		["project extensions that are not an array", { packages: ["npm:gentle-pi"] }, { project: JSON.stringify({ extensions: "x" }) }],
		["a project .pi/extensions directory", { packages: ["npm:gentle-pi"] }, { dirs: [join(projectPiDir, "extensions")] }],
		["malformed project settings", { packages: ["npm:gentle-pi"] }, { project: "{ not json" }],
	];
	for (const [label, home, fixture] of cases) {
		const d = takeoverRun(home, fixture);
		assert.equal(await runGslite(["--link", "-p", "hi"], d.value), 7, label);
		assertFellBack(d, ["-p", "hi"], label);
	}
	// --no-approve never reads the project, so the takeover cannot check it.
	const untrusted = takeoverRun({ packages: ["npm:gentle-pi"] });
	assert.equal(await runGslite(["--link", "-na", "-p", "hi"], untrusted.value), 7);
	assertFellBack(untrusted, ["-na", "-p", "hi"], "--no-approve");
});

test("full injection is unchanged next to a takeover: no declaration, an explicit -ne, uncertain entries and subcommands", async () => {
	const noDeclaration = takeoverRun({ packages: ["npm:other-ext"] }, { files: npmManifest("other-ext") });
	assert.equal(await runGslite(["--link", "-p", "hi"], noDeclaration.value), 7);
	assert.deepEqual(noDeclaration.spawned[0].args, ["--extension", packageRoot, "-p", "hi"]);
	assert.equal(noDeclaration.spawned[0].env[CHILD_PACKAGE_INJECTION_ENV], injectedSignal);
	const ne = takeoverRun({ packages: ["npm:gentle-pi"] });
	assert.equal(await runGslite(["--link", "-ne", "-p", "hi"], ne.value), 7);
	assert.deepEqual(ne.spawned[0].args, ["--extension", packageRoot, "-ne", "-p", "hi"]);
	assert.equal(ne.spawned[0].env[CHILD_PACKAGE_INJECTION_ENV], injectedSignal);
	const subcommand = takeoverRun({ packages: ["npm:gentle-pi"] });
	assert.equal(await runGslite(["--link", "extensions", "list"], subcommand.value), 7);
	assert.deepEqual(subcommand.spawned[0].args, ["extensions", "list"]);
	assert.equal(subcommand.spawned[0].env[CHILD_PACKAGE_INJECTION_ENV], injectedSignal);
	const uncertain = takeoverRun({ packages: [{ source: "npm:gentle-pi", extensions: [] }] });
	assert.equal(await runGslite(["--link", "-p", "hi"], uncertain.value), 7);
	assert.deepEqual(uncertain.spawned[0].args, ["--extension", packageRoot, "-p", "hi"]);
	assert.deepEqual(uncertain.err, [`gslite: ${linkedSettingsPath} declares npm:gentle-pi with package options GSLite cannot confirm load all of it; injecting the GSLite package, so Pi may report resource name collisions\n`]);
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
	assert.ok((await stat(home)).isDirectory());
	await assert.rejects(stat(join(home, "gentle-ai")), "a linked launch uses the linked Pi config home and never creates <GSLITE_HOME>/gentle-ai");
	await assert.rejects(stat(join(home, "agent")));
	await assert.rejects(stat(piHome), "the linked Pi home must not be created");
	const chosen = join(dir, "chosen-agent");
	const pathMode = spawnSync(process.execPath, [bin, "--home", chosen, "setup"], { env, encoding: "utf8" });
	assert.equal(pathMode.status, 0, pathMode.stderr);
	assert.ok((await stat(chosen)).isDirectory());
	assert.ok((await stat(join(home, "gentle-ai"))).isDirectory(), "--home still owns <GSLITE_HOME>/gentle-ai");
	const conflict = spawnSync(process.execPath, [bin, "--link", "--isolated"], { env, encoding: "utf8" });
	assert.equal(conflict.status, 1);
	assert.equal(conflict.stderr, "gslite: use only one of --link, --isolated or --home <dir>\n");
});

// The real bin wiring: an existing bundled pointer delegates to the selected
// entry without preparing bootstrap state; an invalid pointer fails closed.
// A missing pointer is never exercised here: it would run the real install.
test("bin/gslite.mjs checks the real bundled pointer before a session and fails closed on an invalid one", async (t) => {
	const dir = await tempDir(t);
	const bin = fileURLToPath(new URL("../bin/gslite.mjs", import.meta.url));
	const home = join(dir, "gslite-home");
	const user = join(dir, "user");
	const temp = join(dir, "tmp");
	for (const path of [join(home, "gslite", "versions", "0.1.0"), join(user, "AppData", "Roaming"), join(user, "AppData", "Local"), temp]) await mkdir(path, { recursive: true });
	const env: Record<string, string | undefined> = {
		GSLITE_HOME: home,
		GSLITE_PI_RUST_BIN: process.execPath,
		HOME: user,
		USERPROFILE: user,
		APPDATA: join(user, "AppData", "Roaming"),
		LOCALAPPDATA: join(user, "AppData", "Local"),
		TEMP: temp,
		TMP: temp,
		TMPDIR: temp,
	};
	for (const key of ["SystemRoot", "SYSTEMROOT", "windir"]) if (process.env[key]) env[key] = process.env[key];
	const pointer = join(home, "gslite", "current.json");
	const run = () => spawnSync(process.execPath, [bin, "-p", "hi"], { env, encoding: "utf8", cwd: dir, timeout: 20_000, windowsHide: true });
	await writeFile(pointer, "not json");
	const invalid = run();
	assert.equal(invalid.error, undefined);
	assert.equal(invalid.status, 1, invalid.stderr);
	assert.equal(invalid.stdout, "");
	assert.equal(invalid.stderr, `gslite: could not check the bundled GSLite install in ${home} (invalid bundled current pointer); nothing was installed or started\n`);
	await assert.rejects(stat(join(home, "agent")), "a failed check prepares no agent home");
	await assert.rejects(stat(join(home, "bin")), "a failed check installs no launcher");
	await writeFile(pointer, `${JSON.stringify({ schema: "gslite.bundled-current/v1", version: "0.1.0" })}\n`);
	const entry = join(home, "gslite", "versions", "0.1.0", "payload", "node_modules", "@zhalker", "gslite", "bin", "gslite.mjs");
	await mkdir(path.dirname(entry), { recursive: true });
	await writeFile(entry, 'process.stdout.write("selected bundle\\n");\n');
	await installBundledLauncher({ home });
	const installed = run();
	assert.equal(installed.error, undefined);
	assert.equal(installed.status, 0, installed.stderr);
	assert.equal(installed.stdout, "selected bundle\n");
	assert.equal(installed.stderr, "");
	await assert.rejects(stat(join(home, "agent")), "delegation never prepares the bootstrap agent home");
});

// Node stands in for pi-rust: it runs the probe only when the launcher passes
// no `--extension` option, which Node itself rejects.
test("bin/gslite.mjs --link reads the real linked settings.json, defers to a declared gentle-pi and leaves the home untouched", async (t) => {
	const dir = await tempDir(t);
	const bin = fileURLToPath(new URL("../bin/gslite.mjs", import.meta.url));
	const home = join(dir, "gslite-home");
	const piHome = join(dir, "user-pi", "agent");
	const settingsPath = join(piHome, "settings.json");
	const probe = join(dir, "probe.mjs");
	await mkdir(piHome, { recursive: true });
	await writeFile(probe, `process.stdout.write(JSON.stringify({ args: process.argv.slice(2), injection: process.env.${CHILD_PACKAGE_INJECTION_ENV} ?? null, agentDir: process.env.PI_CODING_AGENT_DIR }));\n`);
	const env: Record<string, string | undefined> = { ...process.env, GSLITE_HOME: home, GENTLE_SHELL_USER_PI_HOME: piHome, PI_CODING_AGENT_DIR: piHome, GSLITE_PI_RUST_BIN: process.execPath, [CHILD_PACKAGE_INJECTION_ENV]: outerSignal };
	const declared = `${JSON.stringify({ defaultModel: "claude-x", packages: ["npm:other-extension", "npm:gentle-pi@5.3.0"] }, null, 2)}\n`;
	await writeFile(settingsPath, declared);
	const before = await stat(settingsPath);
	const gentlePiDir = join(piHome, "npm", "node_modules", "gentle-pi");
	const project = join(dir, "project");
	await mkdir(project);
	const run = (...args: string[]) => spawnSync(process.execPath, [bin, "--link", ...args], { env, encoding: "utf8", cwd: project });

	const notInstalled = run(probe, "one");
	assert.notEqual(notInstalled.status, 0, "a declared but uninstalled gentle-pi keeps --extension");
	assert.match(notInstalled.stderr, /^gslite: .*settings\.json declares npm:gentle-pi, but .*package\.json is not an installed gentle-pi package; injecting the GSLite package\n.*--extension/s);
	assert.deepEqual(await readdir(piHome), ["settings.json"], "nothing is created in the linked Pi home");

	await mkdir(gentlePiDir, { recursive: true });
	await writeFile(join(gentlePiDir, "package.json"), installedManifest);
	const noResources = /^gslite: .*package\.json lists no gentle-pi extension pi-rust would load, or resources GSLite cannot find in the installed package; injecting the GSLite package\n.*--extension/s;
	const manifestOnly = run(probe, "one");
	assert.notEqual(manifestOnly.status, 0, "a manifest whose ./extensions is missing keeps --extension");
	assert.match(manifestOnly.stderr, noResources);
	await mkdir(join(gentlePiDir, "extensions"));
	const emptyDir = run(probe, "one");
	assert.notEqual(emptyDir.status, 0, "an empty ./extensions keeps --extension");
	assert.match(emptyDir.stderr, noResources);

	await writeFile(join(gentlePiDir, "extensions", "README.md"), "not an extension\n");
	await writeFile(join(gentlePiDir, "extensions", "helper.mjs"), "export default function () {}\n");
	const noLoadable = run(probe, "one");
	assert.notEqual(noLoadable.status, 0, "an ./extensions without a .ts or .js pi-rust loads keeps --extension");
	assert.match(noLoadable.stderr, noResources);
	await writeFile(join(gentlePiDir, "extensions", "index.ts"), "export default function () {}\n");
	const deferred = run(probe, "one");
	assert.equal(deferred.status, 0, deferred.stderr);
	assert.equal(deferred.stderr, "");
	assert.deepEqual(JSON.parse(deferred.stdout), { args: ["one"], injection: null, agentDir: piHome });
	assert.equal(await readFile(settingsPath, "utf8"), declared, "the linked settings are never rewritten");
	assert.equal((await stat(settingsPath)).mtimeMs, before.mtimeMs);
	assert.deepEqual(await readdir(piHome), ["npm", "settings.json"], "nothing is created in the linked Pi home");
	assert.deepEqual(await readdir(gentlePiDir), ["extensions", "package.json"]);
	assert.deepEqual(await readdir(project), [], "nothing is created in the project");

	await writeFile(settingsPath, `\uFEFF${declared}`);
	await writeFile(join(gentlePiDir, "package.json"), `\uFEFF${installedManifest}`);
	const bom = run(probe, "one");
	assert.equal(bom.status, 0, bom.stderr);
	assert.deepEqual(JSON.parse(bom.stdout), { args: ["one"], injection: null, agentDir: piHome });

	await mkdir(join(project, ".pi"));
	const projectSettings = JSON.stringify({ packages: [{ source: "npm:gentle-pi", extensions: [] }] });
	await writeFile(join(project, ".pi", "settings.json"), projectSettings);
	const projectEntry = run(probe, "one");
	assert.notEqual(projectEntry.status, 0, "a project entry that may replace the home's keeps --extension");
	assert.match(projectEntry.stderr, /^gslite: .*project[\\/]\.pi[\\/]settings\.json declares npm:gentle-pi, which replaces the linked home's package when Pi trusts this project; injecting the GSLite package, so Pi may report resource name collisions\n.*--extension/s);
	const ignoredProject = run(probe, "one", "-na");
	assert.equal(ignoredProject.status, 0, ignoredProject.stderr);
	assert.deepEqual(JSON.parse(ignoredProject.stdout), { args: ["one", "-na"], injection: null, agentDir: piHome });
	assert.equal(await readFile(join(project, ".pi", "settings.json"), "utf8"), projectSettings, "the project settings are never rewritten");

	const noExtensions = spawnSync(process.execPath, [bin, "--link", "-ne", probe], { env, encoding: "utf8" });
	assert.notEqual(noExtensions.status, 0, "an explicit -ne keeps --extension");
	assert.match(noExtensions.stderr, /--extension/);

	await writeFile(settingsPath, JSON.stringify({ packages: ["npm:other-extension"] }));
	const injected = spawnSync(process.execPath, [bin, "--link", probe, "one"], { env, encoding: "utf8" });
	assert.notEqual(injected.status, 0, "without a declaration the launcher still passes --extension");
	assert.match(injected.stderr, /--extension/);
	assert.equal(injected.stdout, "");

	await rm(settingsPath);
	await mkdir(settingsPath);
	const nonRegular = spawnSync(process.execPath, [bin, "--link", probe], { env, encoding: "utf8" });
	assert.notEqual(nonRegular.status, 0, "a non-regular settings.json is no declaration");
	assert.match(nonRegular.stderr, /--extension/);
	assert.doesNotMatch(nonRegular.stderr, /gslite: could not read/);
});

// The generated runtime must apply the same extension rules as lib/: the
// build rewrites `.ts` before a quote to `.mjs`, which once turned the
// `.d.ts` and `index.ts` names into `.d.mjs` and `index.mjs`.
test("bin/gslite.mjs --link applies the extension script rules through the generated runtime", async (t) => {
	const dir = await tempDir(t);
	const bin = fileURLToPath(new URL("../bin/gslite.mjs", import.meta.url));
	const piHome = join(dir, "user-pi", "agent");
	const gentlePiDir = join(piHome, "npm", "node_modules", "gentle-pi");
	const probe = join(dir, "probe.mjs");
	const project = join(dir, "project");
	await mkdir(project);
	await mkdir(join(gentlePiDir, "extensions"), { recursive: true });
	await mkdir(join(gentlePiDir, "more", "sub"), { recursive: true });
	await writeFile(probe, `process.stdout.write(JSON.stringify({ args: process.argv.slice(2), injection: process.env.${CHILD_PACKAGE_INJECTION_ENV} ?? null }));\n`);
	await writeFile(join(piHome, "settings.json"), JSON.stringify({ packages: ["npm:gentle-pi"] }));
	const env: Record<string, string | undefined> = { ...process.env, GSLITE_HOME: join(dir, "gslite-home"), GENTLE_SHELL_USER_PI_HOME: piHome, PI_CODING_AGENT_DIR: piHome, GSLITE_PI_RUST_BIN: process.execPath, [CHILD_PACKAGE_INJECTION_ENV]: outerSignal };
	const run = () => spawnSync(process.execPath, [bin, "--link", probe, "one"], { env, encoding: "utf8", cwd: project });

	// pi-rust 0.12.56 fails the launch on a .d.ts and loads nothing else here.
	await writeFile(join(gentlePiDir, "package.json"), manifestWith({ pi: { extensions: ["./extensions"] } }));
	await writeFile(join(gentlePiDir, "extensions", "types.d.ts"), "export {};\n");
	const declaration = run();
	assert.notEqual(declaration.status, 0, "a .d.ts is not an extension pi-rust loads, so --extension stays");
	assert.match(declaration.stderr, /^gslite: .*package\.json lists no gentle-pi extension pi-rust would load, or resources GSLite cannot find in the installed package; injecting the GSLite package\n.*--extension/s);

	// pi-rust 0.12.56 loads a subdirectory's index.ts, so the linked gentle-pi
	// is taken over (issue #45): Node as pi-rust rejects --no-extensions.
	await writeFile(join(gentlePiDir, "package.json"), manifestWith({ pi: { extensions: ["./more"] } }));
	await writeFile(join(gentlePiDir, "more", "sub", "index.ts"), "export default function () {}\n");
	const subIndex = run();
	assert.notEqual(subIndex.status, 0);
	assert.match(subIndex.stderr, /^[^\r\n]*bad option: --no-extensions\r?\n/);
	assert.doesNotMatch(subIndex.stderr, /gslite:/);
	assert.equal(subIndex.stdout, "");
});

test("bin/gslite.mjs --link applies the conditional operand rule through the generated runtime", async (t) => {
	const dir = await tempDir(t);
	const bin = fileURLToPath(new URL("../bin/gslite.mjs", import.meta.url));
	const piHome = join(dir, "user-pi", "agent");
	const gentlePiDir = join(piHome, "npm", "node_modules", "gentle-pi");
	const probe = join(dir, "probe.mjs");
	const project = join(dir, "project");
	await mkdir(project);
	await mkdir(join(gentlePiDir, "extensions"), { recursive: true });
	await writeFile(join(gentlePiDir, "extensions", "index.ts"), "export default function () {}\n");
	await writeFile(join(gentlePiDir, "package.json"), installedManifest);
	await writeFile(join(piHome, "settings.json"), JSON.stringify({ packages: ["npm:gentle-pi"] }));
	await writeFile(probe, `process.stdout.write(JSON.stringify({ args: process.argv.slice(2) }));\n`);
	const env: Record<string, string | undefined> = { ...process.env, GSLITE_HOME: join(dir, "gslite-home"), GENTLE_SHELL_USER_PI_HOME: piHome, PI_CODING_AGENT_DIR: piHome, GSLITE_PI_RUST_BIN: process.execPath, [CHILD_PACKAGE_INJECTION_ENV]: outerSignal };
	const run = (...args: string[]) => spawnSync(process.execPath, [bin, "--link", ...args, probe], { env, encoding: "utf8", cwd: project });

	// `--mode -ne`: -ne is the no-extensions flag, so GSLite is injected (Node
	// as pi-rust rejects --extension before it ever sees --mode).
	const ne = run("--mode", "-ne");
	assert.notEqual(ne.status, 0);
	assert.match(ne.stderr, /bad option: --extension/);
	assert.doesNotMatch(ne.stderr, /bad option: --no-extensions/);
	assert.doesNotMatch(ne.stderr, /bad option: --mode/);

	// `--mode --no-extensions`: pi-rust 0.12.56 never consumes a `-`-prefixed
	// token as --mode's value, so --no-extensions is the flag and GSLite is
	// injected.
	const noext = run("--mode", "--no-extensions");
	assert.notEqual(noext.status, 0);
	assert.match(noext.stderr, /bad option: --extension/);
	assert.doesNotMatch(noext.stderr, /bad option: --no-extensions/);
	assert.doesNotMatch(noext.stderr, /bad option: --mode/);

	// `--mode --foo`: --foo is an unknown flag, not -ne, so the home's
	// gentle-pi is taken over (issue #45; Node rejects --no-extensions, not
	// --extension).
	const foo = run("--mode", "--foo");
	assert.notEqual(foo.status, 0);
	assert.match(foo.stderr, /^[^\r\n]*bad option: --no-extensions\r?\n/);
	assert.doesNotMatch(foo.stderr, /bad option: --mode/);

	// `--mode -- -ne`: `--` ends the options, so -ne is a message and the home
	// is taken over.
	const end = run("--mode", "--", "-ne");
	assert.notEqual(end.status, 0);
	assert.match(end.stderr, /^[^\r\n]*bad option: --no-extensions\r?\n/);
	assert.doesNotMatch(end.stderr, /bad option: --mode/);
});

// The generated runtime and the real filesystem readers apply pi-rust
// 0.12.56's ignore and session rules (PR #30 review, third round).
test("bin/gslite.mjs --link applies the ignore and resumed-session rules through the generated runtime", async (t) => {
	const dir = await tempDir(t);
	const bin = fileURLToPath(new URL("../bin/gslite.mjs", import.meta.url));
	const piHome = join(dir, "user-pi", "agent");
	const gentlePiDir = join(piHome, "npm", "node_modules", "gentle-pi");
	const ext = join(gentlePiDir, "extensions");
	const probe = join(dir, "probe.mjs");
	const launch = join(dir, "launch");
	const projectB = join(dir, "project-b");
	await mkdir(launch);
	await mkdir(join(projectB, ".pi"), { recursive: true });
	await mkdir(ext, { recursive: true });
	await writeFile(join(gentlePiDir, "package.json"), installedManifest);
	await writeFile(join(piHome, "settings.json"), JSON.stringify({ packages: ["npm:gentle-pi"] }));
	await writeFile(join(projectB, ".pi", "settings.json"), JSON.stringify({ packages: [{ source: "npm:gentle-pi", extensions: [] }] }));
	await writeFile(probe, `process.stdout.write(JSON.stringify({ args: process.argv.slice(2), injection: process.env.${CHILD_PACKAGE_INJECTION_ENV} ?? null }));\n`);
	const header = (cwd: string) => `${JSON.stringify({ type: "session", version: 3, id: "x", cwd })}\n`;
	await writeFile(join(launch, "b.jsonl"), header(projectB));
	await writeFile(join(launch, "bid"), header(projectB));
	await writeFile(join(launch, "gone.jsonl"), header(join(dir, "gone")));
	const env: Record<string, string | undefined> = { ...process.env, GSLITE_HOME: join(dir, "gslite-home"), GENTLE_SHELL_USER_PI_HOME: piHome, PI_CODING_AGENT_DIR: piHome, PI_CODING_AGENT_SESSION_DIR: undefined, GSLITE_PI_RUST_BIN: process.execPath, [CHILD_PACKAGE_INJECTION_ENV]: outerSignal };
	const run = (...args: string[]) => spawnSync(process.execPath, [bin, "--link", probe, ...args], { env, encoding: "utf8", cwd: launch });
	const injected = (result: ReturnType<typeof run>, stderr: RegExp, label: string) => {
		assert.notEqual(result.status, 0, label);
		assert.match(result.stderr, stderr, label);
		assert.match(result.stderr, /bad option: --extension/, label);
		assert.doesNotMatch(result.stderr, /bad option: --no-extensions/, label);
	};
	// Issue #45: a confirmed linked gentle-pi is taken over; Node as pi-rust
	// rejects the leading --no-extensions before the probe runs.
	const tookOver = (result: ReturnType<typeof run>, _args: string[], label: string) => {
		assert.notEqual(result.status, 0, label);
		assert.match(result.stderr, /^[^\r\n]*bad option: --no-extensions\r?\n/, label);
		assert.doesNotMatch(result.stderr, /gslite:/, label);
		assert.equal(result.stdout, "", label);
	};

	// The listed directory's own index.ts loads even when its .gitignore lists it.
	await writeFile(join(ext, "index.ts"), "export default function () {}\n");
	await writeFile(join(ext, ".gitignore"), "index.ts\n");
	tookOver(run("one"), ["one"], "own index.ts is not filtered");
	// A brace pattern is not evaluated, so an ordinary script keeps the injection.
	await rm(join(ext, "index.ts"));
	await writeFile(join(ext, "main.ts"), "export default function () {}\n");
	await writeFile(join(ext, ".gitignore"), "{main,other}.ts\n");
	injected(run("one"), /lists no gentle-pi extension pi-rust would load/, "brace pattern");
	await writeFile(join(ext, ".gitignore"), "");

	// `missing/../b.jsonl` opens b.jsonl from the launch directory: project B.
	const uncertainB = /declares npm:gentle-pi with package options GSLite cannot confirm load all of it/;
	injected(run("-a", "--session", "missing/../b.jsonl"), uncertainB, "normalized session path");
	// --no-session ignores it; a bare id is never read as a file.
	tookOver(run("-a", "--session", "b.jsonl", "--no-session"), ["-a", "--session", "b.jsonl", "--no-session"], "--no-session");
	// A bare id may open another project's session from the shared default
	// session directory; a custom one confines it to the launch project.
	injected(run("-a", "--session", "bid"), /--session bid is a session id Pi looks up in its default session directory/, "session id");
	const sessions = join(dir, "sessions");
	tookOver(run("-a", "--session", "bid", "--session-dir", sessions), ["-a", "--session", "bid", "--session-dir", sessions], "session id in a custom directory");
	// A stored working directory that no longer exists keeps the injection.
	injected(run("-a", "--session", "gone.jsonl"), /records the working directory .*gone, which does not exist/, "missing stored directory");
	// --resume can pick another project's session.
	injected(run("-a", "--resume"), /--resume lets Pi open a session from another project/, "--resume");
});

// The generated runtime and the real filesystem readers apply pi-rust
// 0.12.56's manifest entry, per-kind discovery and linked-worktree settings
// rules (PR #30 review, fourth round).
test("bin/gslite.mjs --link applies manifest entries, per-kind discovery and worktree settings through the generated runtime", async (t) => {
	const dir = await tempDir(t);
	const bin = fileURLToPath(new URL("../bin/gslite.mjs", import.meta.url));
	const piHome = join(dir, "user-pi", "agent");
	const gentlePiDir = join(piHome, "npm", "node_modules", "gentle-pi");
	const ext = join(gentlePiDir, "extensions");
	const probe = join(dir, "probe.mjs");
	const project = join(dir, "project");
	await mkdir(project);
	await mkdir(join(ext, "sub", "entry"), { recursive: true });
	await mkdir(join(gentlePiDir, "themes", "deep"), { recursive: true });
	await writeFile(join(piHome, "settings.json"), JSON.stringify({ packages: ["npm:gentle-pi"] }));
	await writeFile(probe, `process.stdout.write(JSON.stringify({ args: process.argv.slice(2), injection: process.env.${CHILD_PACKAGE_INJECTION_ENV} ?? null }));\n`);
	const env: Record<string, string | undefined> = { ...process.env, GSLITE_HOME: join(dir, "gslite-home"), GENTLE_SHELL_USER_PI_HOME: piHome, PI_CODING_AGENT_DIR: piHome, PI_CODING_AGENT_SESSION_DIR: undefined, GSLITE_PI_RUST_BIN: process.execPath, [CHILD_PACKAGE_INJECTION_ENV]: outerSignal };
	const run = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [bin, "--link", probe, ...args], { env, encoding: "utf8", cwd });
	const injected = (result: ReturnType<typeof run>, stderr: RegExp, label: string) => {
		assert.notEqual(result.status, 0, label);
		assert.match(result.stderr, stderr, label);
		assert.match(result.stderr, /bad option: --extension/, label);
		assert.doesNotMatch(result.stderr, /bad option: --no-extensions/, label);
	};
	// Issue #45: a confirmed linked gentle-pi is taken over; Node as pi-rust
	// rejects the leading --no-extensions before the probe runs.
	const tookOver = (result: ReturnType<typeof run>, _args: string[], label: string) => {
		assert.notEqual(result.status, 0, label);
		assert.match(result.stderr, /^[^\r\n]*bad option: --no-extensions\r?\n/, label);
		assert.doesNotMatch(result.stderr, /gslite:/, label);
		assert.equal(result.stdout, "", label);
	};
	const noLoadable = /lists no gentle-pi extension pi-rust would load/;

	// A subdirectory's own manifest entry loads without an index.
	await writeFile(join(gentlePiDir, "package.json"), installedManifest);
	await writeFile(join(ext, "sub", "package.json"), JSON.stringify({ name: "sub", pi: { extensions: ["entry/main.ts"] } }));
	await writeFile(join(ext, "sub", "entry", "main.ts"), "export default function () {}\n");
	tookOver(run(project, "one"), ["one"], "subdirectory manifest entry");
	await writeFile(join(ext, ".gitignore"), "sub\n");
	injected(run(project, "one"), noLoadable, "ignored subdirectory");
	await writeFile(join(ext, ".gitignore"), "");

	// A listed themes directory needs a .json theme somewhere below it.
	await writeFile(join(gentlePiDir, "package.json"), manifestWith({ pi: { extensions: ["./extensions"], themes: ["./themes"] } }));
	await writeFile(join(gentlePiDir, "themes", "README.md"), "not a theme\n");
	injected(run(project, "one"), noLoadable, "themes README only");
	await writeFile(join(gentlePiDir, "themes", "deep", "dark.json"), "{}\n");
	tookOver(run(project, "one"), ["one"], "nested theme");

	// A linked worktree without its own settings reads the main checkout's.
	const main = join(dir, "repo", "main");
	const wt = join(dir, "repo", "wt");
	const gitDir = join(main, ".git", "worktrees", "wt");
	await mkdir(gitDir, { recursive: true });
	await mkdir(join(main, ".pi"));
	await mkdir(wt);
	await writeFile(join(gitDir, "HEAD"), "ref: refs/heads/wt\n");
	await writeFile(join(gitDir, "commondir"), "../..\n");
	await writeFile(join(gitDir, "gitdir"), `${join(wt, ".git").replace(/\\/g, "/")}\n`);
	await writeFile(join(wt, ".git"), `gitdir: ${gitDir.replace(/\\/g, "/")}\n`);
	await writeFile(join(main, ".pi", "settings.json"), JSON.stringify({ packages: [{ source: "npm:gentle-pi", extensions: [] }] }));
	injected(run(wt, "-a"), /main[\\/]\.pi[\\/]settings\.json declares npm:gentle-pi with package options GSLite cannot confirm load all of it/, "inherited worktree settings");
	await mkdir(join(wt, ".pi"));
	await writeFile(join(wt, ".pi", "settings.json"), "{}\n");
	tookOver(run(wt, "-a"), ["-a"], "own worktree settings");
});

// The generated runtime and the real filesystem readers apply pi-rust
// 0.12.56's ignore-file decoding, BOM and --session-id rules (PR #30
// review, fifth round).
test("bin/gslite.mjs --link applies strict ignore decoding, leading BOMs and --session-id through the generated runtime", async (t) => {
	const dir = await tempDir(t);
	const bin = fileURLToPath(new URL("../bin/gslite.mjs", import.meta.url));
	const piHome = join(dir, "user-pi", "agent");
	const gentlePiDir = join(piHome, "npm", "node_modules", "gentle-pi");
	const themes = join(gentlePiDir, "themes");
	const probe = join(dir, "probe.mjs");
	const project = join(dir, "project");
	await mkdir(project);
	await mkdir(join(gentlePiDir, "extensions"), { recursive: true });
	await mkdir(themes);
	await writeFile(join(gentlePiDir, "extensions", "index.ts"), "export default function () {}\n");
	await writeFile(join(gentlePiDir, "package.json"), manifestWith({ pi: { extensions: ["./extensions"], themes: ["./themes"] } }));
	await writeFile(join(themes, "dark.json"), "{}\n");
	const settings = JSON.stringify({ packages: ["npm:gentle-pi"] });
	await writeFile(join(piHome, "settings.json"), settings);
	await writeFile(probe, `process.stdout.write(JSON.stringify({ args: process.argv.slice(2), injection: process.env.${CHILD_PACKAGE_INJECTION_ENV} ?? null }));\n`);
	const env: Record<string, string | undefined> = { ...process.env, GSLITE_HOME: join(dir, "gslite-home"), GENTLE_SHELL_USER_PI_HOME: piHome, PI_CODING_AGENT_DIR: piHome, PI_CODING_AGENT_SESSION_DIR: undefined, GSLITE_PI_RUST_BIN: process.execPath, [CHILD_PACKAGE_INJECTION_ENV]: outerSignal };
	const run = (...args: string[]) => spawnSync(process.execPath, [bin, "--link", probe, ...args], { env, encoding: "utf8", cwd: project });
	const injected = (result: ReturnType<typeof run>, stderr: RegExp, label: string) => {
		assert.notEqual(result.status, 0, label);
		assert.match(result.stderr, stderr, label);
		assert.match(result.stderr, /bad option: --extension/, label);
		assert.doesNotMatch(result.stderr, /bad option: --no-extensions/, label);
	};
	// Issue #45: a confirmed linked gentle-pi is taken over; Node as pi-rust
	// rejects the leading --no-extensions before the probe runs.
	const tookOver = (result: ReturnType<typeof run>, _args: string[], label: string) => {
		assert.notEqual(result.status, 0, label);
		assert.match(result.stderr, /^[^\r\n]*bad option: --no-extensions\r?\n/, label);
		assert.doesNotMatch(result.stderr, /gslite:/, label);
		assert.equal(result.stdout, "", label);
	};

	// pi-rust skips an ignore file that is not valid UTF-8 entirely, so its
	// `!dark.json` never re-includes the theme .gitignore excludes; GSLite
	// cannot evaluate it and keeps the injection.
	await writeFile(join(themes, ".gitignore"), "dark.json\n");
	await writeFile(join(themes, ".ignore"), Buffer.concat([Buffer.from([0xff, 0x0a]), Buffer.from("!dark.json\n")]));
	injected(run("one"), /lists no gentle-pi extension pi-rust would load/, "invalid UTF-8 ignore file");
	// A valid UTF-8 negation still re-includes it.
	await writeFile(join(themes, ".ignore"), "!dark.json\n");
	tookOver(run("one"), ["one"], "valid UTF-8 negation");

	// Every leading BOM of the linked settings is stripped.
	await writeFile(join(piHome, "settings.json"), `\uFEFF\uFEFF${settings}`);
	tookOver(run("one"), ["one"], "two leading BOMs");

	// An exact --session-id is looked up in the shared default session
	// directory unless a custom one confines it to the launch project.
	injected(run("-a", "--session-id", "bid"), /--session-id bid is a session id Pi looks up in its default session directory/, "--session-id");
	const sessions = join(dir, "sessions");
	tookOver(run("-a", "--session-id", "bid", "--session-dir", sessions), ["-a", "--session-id", "bid", "--session-dir", sessions], "--session-id in a custom directory");
	tookOver(run("-a", "--session-id", "bid", "--no-session"), ["-a", "--session-id", "bid", "--no-session"], "--session-id with --no-session");
});

test("bin/gslite.mjs --link decodes the installed package manifest as strict UTF-8 like pi-rust", async (t) => {
	const dir = await tempDir(t);
	const bin = fileURLToPath(new URL("../bin/gslite.mjs", import.meta.url));
	const home = join(dir, "gslite-home");
	const piHome = join(dir, "user-pi", "agent");
	const gentlePiDir = join(piHome, "npm", "node_modules", "gentle-pi");
	const probe = join(dir, "probe.mjs");
	const project = join(dir, "project");
	await mkdir(project, { recursive: true });
	await mkdir(join(gentlePiDir, "extensions"), { recursive: true });
	await writeFile(join(gentlePiDir, "extensions", "index.ts"), "export default function () {}\n");
	await writeFile(probe, `process.stdout.write(JSON.stringify({ injection: process.env.${CHILD_PACKAGE_INJECTION_ENV} ?? null }));\n`);
	await writeFile(join(piHome, "settings.json"), JSON.stringify({ packages: ["npm:gentle-pi"] }));
	const env: Record<string, string | undefined> = { ...process.env, GSLITE_HOME: home, GENTLE_SHELL_USER_PI_HOME: piHome, PI_CODING_AGENT_DIR: piHome, GSLITE_PI_RUST_BIN: process.execPath, [CHILD_PACKAGE_INJECTION_ENV]: outerSignal };
	// An invalid UTF-8 byte inside description still leaves a parseable body, but
	// pi-rust rejects the manifest with read_to_string before checking version.
	await writeFile(join(gentlePiDir, "package.json"), Buffer.concat([
		Buffer.from('{"name":"gentle-pi","version":"5.3.0","description":"'),
		Buffer.from([0x80]),
		Buffer.from('","pi":{"extensions":["./extensions"]}}'),
	]));
	const run = spawnSync(process.execPath, [bin, "--link", probe, "one"], { env, encoding: "utf8", cwd: project });
	assert.notEqual(run.status, 0, "an invalid UTF-8 installed manifest keeps --extension");
	assert.match(run.stderr, /gslite: could not read .*package\.json \(.*\); injecting the GSLite package\n.*--extension/s);
});

// Issue #45 through the generated runtime and the real filesystem: Node
// stands in for pi-rust and rejects the first launcher option, which is
// --no-extensions for a takeover; a project .pi/extensions falls back to the
// old deferral, where the probe runs. Neither writes the linked Pi home, the
// linked Pi config home or <GSLITE_HOME>/gentle-ai.
test("bin/gslite.mjs --link takes over a linked gentle-pi and never creates the linked or GSLite config homes", async (t) => {
	const dir = await tempDir(t);
	const bin = fileURLToPath(new URL("../bin/gslite.mjs", import.meta.url));
	const home = join(dir, "gslite-home");
	const piHome = join(dir, "user-pi", "agent");
	const piConfig = join(dir, "user-pi", "gentle-ai");
	const gentlePiDir = join(piHome, "npm", "node_modules", "gentle-pi");
	const probe = join(dir, "probe.mjs");
	const project = join(dir, "project");
	await mkdir(project);
	await mkdir(join(gentlePiDir, "extensions"), { recursive: true });
	await writeFile(join(gentlePiDir, "extensions", "index.ts"), "export default function () {}\n");
	await writeFile(join(gentlePiDir, "package.json"), installedManifest);
	const settings = JSON.stringify({ packages: ["npm:gentle-pi"] });
	await writeFile(join(piHome, "settings.json"), settings);
	await writeFile(probe, `process.stdout.write(JSON.stringify({ args: process.argv.slice(2), injection: process.env.${CHILD_PACKAGE_INJECTION_ENV} ?? null, config: process.env.GENTLE_SHELL_CONFIG_HOME }));\n`);
	const env: Record<string, string | undefined> = { ...process.env, GSLITE_HOME: home, GENTLE_SHELL_USER_PI_HOME: piHome, PI_CODING_AGENT_DIR: piHome, GENTLE_PI_CONFIG_HOME: piConfig, GENTLE_SHELL_USER_PI_CONFIG_HOME: undefined, PI_CODING_AGENT_SESSION_DIR: undefined, GSLITE_PI_RUST_BIN: process.execPath, [CHILD_PACKAGE_INJECTION_ENV]: outerSignal };
	const run = (...args: string[]) => spawnSync(process.execPath, [bin, "--link", probe, ...args], { env, encoding: "utf8", cwd: project });

	const takeover = run("one");
	assert.notEqual(takeover.status, 0);
	assert.match(takeover.stderr, /^[^\r\n]*bad option: --no-extensions\r?\n/);
	assert.doesNotMatch(takeover.stderr, /gslite:/);
	assert.equal(takeover.stdout, "");

	await mkdir(join(project, ".pi", "extensions"), { recursive: true });
	const deferred = run("one");
	assert.equal(deferred.status, 0, deferred.stderr);
	assert.equal(deferred.stderr, "");
	assert.deepEqual(JSON.parse(deferred.stdout), { args: ["one"], injection: null, config: piConfig });

	assert.equal(await readFile(join(piHome, "settings.json"), "utf8"), settings, "the linked settings are never rewritten");
	assert.deepEqual((await readdir(piHome)).sort(), ["npm", "settings.json"], "nothing is created in the linked Pi home");
	await assert.rejects(stat(piConfig), "the linked Pi config home is never created");
	await assert.rejects(stat(join(home, "gentle-ai")), "a linked launch no longer creates <GSLITE_HOME>/gentle-ai");
	await assert.rejects(stat(join(home, "agent")));
	assert.deepEqual(await readdir(join(project, ".pi")), ["extensions"], "nothing is created in the project");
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
	await assert.rejects(stat(join(home, "gentle-ai")), "a persisted link uses the linked Pi config home and never creates <GSLITE_HOME>/gentle-ai");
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
	assert.deepEqual((await readdir(home)).sort(), ["config.json"]);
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

test("asset table pins every supported target to v0.12.77", () => {
	assert.equal(PI_RUST_VERSION, "0.12.77");
	assert.equal(PI_RUST_RELEASE_BASE_URL, "https://github.com/yannelli/pi-rust/releases/download/v0.12.77/");
	assert.deepEqual(resolvePiRustAsset("win32", "x64"), {
		target: "x86_64-pc-windows-msvc",
		archive: "pi-v0.12.77-x86_64-pc-windows-msvc.zip",
		sha256: "d884dd3d0da6cc726725f453bd60723a3ccbc54a097ccd53c0a9bd30d9701d6a",
		binary: "pi.exe",
	});
	assert.equal(resolvePiRustAsset("win32", "arm64").sha256, "1d20581283a3c13f193bc0a396c55564916b58020e1b74e242b47d93e25e853a");
	assert.equal(resolvePiRustAsset("darwin", "x64").sha256, "bd80251293e8cc4f868c9419607193b9b15e9b03f7940910b360e856067d74be");
	assert.equal(resolvePiRustAsset("darwin", "arm64").sha256, "ce36959468dd43d9ee44b0ef9d3a189b9c3c316d2d6e6eb187f4d21805da746a");
	assert.equal(resolvePiRustAsset("linux", "x64").sha256, "2526af5c476e316aaff9bab6aca44db558b05e0cc560f062972c4470a6ca7a6c");
	assert.equal(resolvePiRustAsset("linux", "arm64").sha256, "abeead8268f632eff9adc6bbca7f95521c3b19bd027163cc88d4409881db7dca");
	assert.equal(resolvePiRustAsset("darwin", "arm64").binary, "pi");
	assert.deepEqual(Object.keys(PI_RUST_ASSETS).sort(), ["darwin/arm64", "darwin/x64", "linux/arm64", "linux/x64", "win32/arm64", "win32/x64"]);
	for (const asset of Object.values(PI_RUST_ASSETS)) {
		assert.match(asset.sha256, /^[0-9a-f]{64}$/);
		assert.ok(asset.archive.startsWith(`pi-v0.12.77-${asset.target}.`));
	}
	assert.equal(piRustAssetUrl(resolvePiRustAsset("linux", "x64")), "https://github.com/yannelli/pi-rust/releases/download/v0.12.77/pi-v0.12.77-x86_64-unknown-linux-musl.tar.gz");
});

test("unsupported platforms are rejected clearly", () => {
	assert.throws(() => resolvePiRustAsset("freebsd", "x64"), /unsupported pi-rust platform\/architecture: freebsd\/x64/);
	assert.throws(() => resolvePiRustAsset("linux", "ia32"), /linux\/ia32/);
});

const archiveBytes = Buffer.from("fake pi-rust archive");
const testAsset: PiRustAsset = {
	target: "test-target",
	archive: "pi-v0.12.77-test-target.tar.gz",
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
			await mkdir(join(destination, "pi-v0.12.77-test-target", "bin"), { recursive: true });
			await writeFile(join(destination, "pi-v0.12.77-test-target", "bin", "pi"), "binary");
			await writeFile(join(destination, "pi-v0.12.77-test-target", "README"), "docs");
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
	assert.equal(bin, join(p.runtimeDir, "v0.12.77", "pi"));
	assert.equal(await readFile(bin, "utf8"), "binary");
	assert.deepEqual(p.record.downloads, [`${PI_RUST_RELEASE_BASE_URL}${testAsset.archive}`]);
	assert.deepEqual(JSON.parse(await readFile(join(p.runtimeDir, "v0.12.77", "manifest.json"), "utf8")), {
		version: PI_RUST_VERSION,
		target: testAsset.target,
		asset: testAsset.archive,
		sha256: testAsset.sha256,
	});
	assert.deepEqual((await readdir(join(p.runtimeDir, "v0.12.77"))).sort(), ["manifest.json", "pi"]);
	assert.deepEqual(await readdir(p.tempRoot), [], "temp dir is cleaned up");
	assert.ok(p.record.logs.some((line) => line.includes("pi-rust 0.12.77")));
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
	assert.equal(active, join(p.runtimeDir, "v0.12.77", "pi"));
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
	await assert.rejects(ensurePiRust(p.options), /pi-rust archive checksum mismatch for pi-v0\.12\.77-test-target\.tar\.gz/);
	assert.equal(p.record.extracts, 0);
	assert.deepEqual(await readdir(p.tempRoot), []);
	await assert.rejects(stat(join(p.runtimeDir, "v0.12.77", "pi")));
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
	await assert.rejects(ensurePiRust(failedDownload.options), (error: Error) => /pi-rust 0\.12\.77 download failed/.test(error.message) && /HTTP 404/.test(error.message));
	const failedExtract = provisioning(root, { extract: async () => { throw new Error("bad tar"); } });
	await assert.rejects(ensurePiRust(failedExtract.options), (error: Error) => /pi-rust 0\.12\.77 extraction failed/.test(error.message) && /bad tar/.test(error.message));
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

// ---- gslite upgrade: GSLite release and main channels (S2, S3) ----

const GSLITE_SHA = "a".repeat(40);
const GENTLE_AI_SHA = "b".repeat(40);
const OTHER_SHA = "c".repeat(40);
const EXE = process.platform === "win32" ? "gentle-ai.exe" : "gentle-ai";

type FetchAnswer = string | Error;
function fakeFetch(answers: Record<string, FetchAnswer>) {
	const calls: { url: string; accept: string | undefined }[] = [];
	const fetchText: UpgradeFetchText = async (url, headers) => {
		calls.push({ url, accept: headers.Accept });
		const answer = answers[url];
		if (answer === undefined) throw new Error(`HTTP 404 from ${url}`);
		if (answer instanceof Error) throw answer;
		return answer;
	};
	return { fetchText, calls };
}

const forbiddenFetch: UpgradeFetchText = async (url) => assert.fail(`must not fetch ${url}`);

type CommandHandler = (command: string, args: readonly string[], options: UpgradeCommandOptions) => Partial<UpgradeCommandResult> | Error | Promise<Partial<UpgradeCommandResult> | Error>;
function fakeCommands(handler: CommandHandler) {
	const calls: { command: string; args: readonly string[]; line: string; options: UpgradeCommandOptions }[] = [];
	const runCommand = async (command: string, args: readonly string[], options: UpgradeCommandOptions): Promise<UpgradeCommandResult> => {
		calls.push({ command, args, line: [path.basename(command), ...args].join(" "), options });
		const answer = await handler(command, args, options);
		if (answer instanceof Error) throw answer;
		return { code: 0, stdout: "", stderr: "", ...answer };
	};
	return { runCommand, calls, lines: () => calls.map((call) => call.line) };
}

test("release resolution prefers a stable npm version", async () => {
	const fetch = fakeFetch({ [GSLITE_NPM_LATEST_URL]: JSON.stringify({ name: "@zhalker/gslite", version: "1.2.3" }) });
	assert.deepEqual(await resolveLatestGsliteRelease(fetch.fetchText), { source: "npm", ref: "1.2.3", spec: "@zhalker/gslite@1.2.3" });
	assert.deepEqual(fetch.calls, [{ url: "https://registry.npmjs.org/@zhalker%2Fgslite/latest", accept: "application/json" }]);
});

test("release resolution falls back to the GitHub release tag when npm is unavailable", async () => {
	const fetch = fakeFetch({ [GSLITE_GITHUB_RELEASE_URL]: JSON.stringify({ tag_name: "v1.2.4" }) });
	assert.deepEqual(await resolveLatestGsliteRelease(fetch.fetchText), { source: "github-release", ref: "v1.2.4", spec: "github:zhalker/gslite#v1.2.4" });
	assert.deepEqual(fetch.calls.map((call) => call.url), [GSLITE_NPM_LATEST_URL, "https://api.github.com/repos/zhalker/gslite/releases/latest"]);
});

test("release resolution falls back to the main commit when npm is invalid and no release exists", async () => {
	for (const npm of [JSON.stringify({ version: "1.2.3-beta.1" }), "not json", new Error("getaddrinfo ENOTFOUND registry.npmjs.org")]) {
		const fetch = fakeFetch({
			[GSLITE_NPM_LATEST_URL]: npm,
			[GSLITE_GITHUB_RELEASE_URL]: JSON.stringify({ tag_name: "v1 && calc" }),
			[githubMainCommitUrl("zhalker/gslite")]: `${GSLITE_SHA.toUpperCase()}\n`,
		});
		assert.deepEqual(await resolveLatestGsliteRelease(fetch.fetchText), { source: "github-commit", ref: GSLITE_SHA, spec: `github:zhalker/gslite#${GSLITE_SHA}` });
		assert.deepEqual(fetch.calls.at(-1), { url: "https://api.github.com/repos/zhalker/gslite/commits/main", accept: "application/vnd.github.sha" });
	}
});

test("release resolution fails clearly when every source fails", async () => {
	const fetch = fakeFetch({ [GSLITE_NPM_LATEST_URL]: JSON.stringify({}), [githubMainCommitUrl("zhalker/gslite")]: "not-a-sha" });
	await assert.rejects(resolveLatestGsliteRelease(fetch.fetchText), (error: Error) => {
		assert.match(error.message, /^could not resolve the latest GSLite release; nothing was installed \(/);
		assert.match(error.message, /npm registry: no stable version \(got null\)/);
		assert.match(error.message, /GitHub latest release: HTTP 404 from/);
		assert.match(error.message, /GitHub main commit: .* did not return a 40-hex commit SHA/);
		return true;
	});
});

test("installOwner detects pnpm homes per platform and the npm global root, refusing anything else", () => {
	const win = "C:\\Users\\Ana";
	const winRoot = "C:\\Users\\Ana\\AppData\\Local\\pnpm\\global\\v11\\x\\node_modules\\@zhalker\\gslite";
	assert.equal(pnpmHomeDir({ LOCALAPPDATA: "C:\\Users\\Ana\\AppData\\Local" }, win, "win32"), "C:\\Users\\Ana\\AppData\\Local\\pnpm");
	assert.equal(pnpmHomeDir({}, win, "win32"), "C:\\Users\\Ana\\AppData\\Local\\pnpm");
	assert.equal(installOwner({ packageRoot: winRoot, platform: "win32", env: { LOCALAPPDATA: "C:\\Users\\Ana\\AppData\\Local" }, homeDir: win }), "pnpm");
	assert.equal(installOwner({ packageRoot: winRoot.toUpperCase(), platform: "win32", env: {}, homeDir: win }), "pnpm");
	assert.equal(installOwner({ packageRoot: "D:\\pnpm\\global\\5\\node_modules\\@zhalker\\gslite", platform: "win32", env: { PNPM_HOME: "D:\\pnpm" }, homeDir: win }), "pnpm");
	assert.equal(pnpmHomeDir({ PNPM_HOME: "relative" }, "/home/ana", "linux"), "/home/ana/.local/share/pnpm");
	assert.equal(pnpmHomeDir({ XDG_DATA_HOME: "/data" }, "/home/ana", "linux"), "/data/pnpm");
	assert.equal(pnpmHomeDir({}, "/Users/ana", "darwin"), "/Users/ana/Library/pnpm");
	assert.equal(installOwner({ packageRoot: "/home/ana/.local/share/pnpm/global/5/node_modules/@zhalker/gslite", platform: "linux", env: {}, homeDir: "/home/ana" }), "pnpm");
	assert.equal(installOwner({ packageRoot: "/Users/ana/Library/pnpm/global/5/node_modules/@zhalker/gslite", platform: "darwin", env: {}, homeDir: "/Users/ana" }), "pnpm");
	assert.equal(installOwner({ packageRoot: "/usr/lib/node_modules/@zhalker/gslite", platform: "linux", env: {}, homeDir: "/home/ana", npmGlobalRoot: "/usr/lib/node_modules" }), "npm");
	assert.equal(installOwner({ packageRoot: "/usr/lib/node_modules/other", platform: "linux", env: {}, homeDir: "/home/ana", npmGlobalRoot: "/usr/lib/node_modules" }), undefined);
	assert.equal(installOwner({ packageRoot: "/home/ana/src/gslite", platform: "linux", env: {}, homeDir: "/home/ana", npmGlobalRoot: "/usr/lib/node_modules" }), undefined, "a linked checkout has no owner");
	assert.equal(installOwner({ packageRoot: "/home/ana/.local/share/pnpm", platform: "linux", env: {}, homeDir: "/home/ana" }), undefined, "the pnpm home itself is not an install");
	assert.deepEqual(gsliteInstallCommand("pnpm", "@zhalker/gslite@1.2.3"), { command: "pnpm", args: ["add", "-g", "@zhalker/gslite@1.2.3", "--allow-build=@zhalker/gslite"] });
	assert.deepEqual(gsliteInstallCommand("npm", `github:zhalker/gslite#${GSLITE_SHA}`), { command: "npm", args: ["install", "-g", `github:zhalker/gslite#${GSLITE_SHA}`] });
});

test("channel state: missing is release, valid states round-trip, malformed fails closed", () => {
	const origin = "/g/channel.json";
	assert.deepEqual(parseGsliteChannelState(undefined, origin), { channel: "release" });
	assert.equal(gsliteChannelText({ channel: "release" }), '{"schema":"gslite.channel/v1","channel":"release"}\n');
	const main = { channel: "main" as const, gsliteCommit: GSLITE_SHA, gentleAiCommit: GENTLE_AI_SHA };
	assert.equal(gsliteChannelText(main), `{"schema":"gslite.channel/v1","channel":"main","gsliteCommit":"${GSLITE_SHA}","gentleAiCommit":"${GENTLE_AI_SHA}"}\n`);
	assert.deepEqual(parseGsliteChannelState(gsliteChannelText(main), origin), main);
	assert.deepEqual(parseGsliteChannelState(gsliteChannelText({ channel: "release" }), origin), { channel: "release" });
	for (const text of ["{", "[]", '{"channel":"release"}', '{"schema":"gslite.channel/v1","channel":"beta"}', '{"schema":"gslite.channel/v1","channel":"release","extra":1}', `{"schema":"gslite.channel/v1","channel":"main","gsliteCommit":"abc","gentleAiCommit":"${GENTLE_AI_SHA}"}`]) {
		assert.throws(() => parseGsliteChannelState(text, origin), /^Error: \/g\/channel\.json .*; fix or delete it \(a missing file means the release channel\), then rerun 'gslite upgrade'$/, text);
	}
});

interface UpgradeFixture {
	root: string;
	home: string;
	layout: GsliteLayout;
	userHome: string;
	tempDir: string;
	registration: string;
	channelFile: string;
}

async function upgradeFixture(t: { after(fn: () => Promise<void>): void }): Promise<UpgradeFixture> {
	const root = await tempDir(t);
	const home = join(root, "gslite-home");
	const userHome = join(root, "user");
	const temp = join(root, "tmp");
	await mkdir(temp, { recursive: true });
	await mkdir(join(home, "gentle-ai"), { recursive: true });
	return { root, home, layout: gsliteLayout(home), userHome, tempDir: temp, registration: join(home, "gentle-ai", "dev-binary.json"), channelFile: join(home, "channel.json") };
}

async function pnpmPackageRoot(f: UpgradeFixture): Promise<{ packageRoot: string; env: Record<string, string> }> {
	const pnpmHome = join(f.root, "pnpm");
	const packageRoot = join(pnpmHome, "global", "5", "node_modules", "@zhalker", "gslite");
	await mkdir(packageRoot, { recursive: true });
	return { packageRoot, env: { PNPM_HOME: pnpmHome, PATH: "" } };
}

async function exists(p: string): Promise<boolean> {
	return lstat(p).then(() => true, () => false);
}

const registrationText = (p: string) => `${JSON.stringify({ schema: "gentle-pi.dev-binary/v1", path: p })}\n`;

test("release upgrade reinstalls with pnpm from a temp dir, removes only the GSLite main override and records the channel", async (t) => {
	const f = await upgradeFixture(t);
	const { packageRoot, env } = await pnpmPackageRoot(f);
	const ownedBinary = join(f.home, "main", "gentle-ai", OTHER_SHA, EXE);
	await writeFile(f.registration, registrationText(ownedBinary));
	const userRegistration = join(f.userHome, ".pi", "gentle-ai", "dev-binary.json");
	await mkdir(path.dirname(userRegistration), { recursive: true });
	await writeFile(userRegistration, registrationText(ownedBinary));
	const fetch = fakeFetch({ [GSLITE_NPM_LATEST_URL]: JSON.stringify({ version: "1.2.3" }) });
	const commands = fakeCommands((command, args) => (args[0] === "root" ? { stdout: `${join(f.root, "pnpm", "global")}\n` } : {}));
	const result = await upgradeGslite({ layout: f.layout, channel: "release", packageRoot, env, homeDir: f.userHome, fetchText: fetch.fetchText, runCommand: commands.runCommand, tempDir: f.tempDir });
	assert.deepEqual(commands.lines(), ["pnpm --version", "pnpm add -g @zhalker/gslite@1.2.3 --allow-build=@zhalker/gslite", "pnpm root -g"]);
	for (const call of commands.calls) {
		assert.ok(call.options.cwd.startsWith(join(f.tempDir, "gslite-upgrade-")), call.options.cwd);
		assert.equal(call.options.shell, process.platform === "win32");
	}
	assert.deepEqual(result, {
		channel: "release",
		lines: [
			"GSLite upgraded to @zhalker/gslite@1.2.3 with pnpm (release channel, from the npm registry)",
			"removed the main-channel Gentle AI override; the pinned Gentle AI is active again",
			`the package postinstall provisions its pinned Gentle AI (not verified: the installed package was not found under ${join(f.root, "pnpm", "global")})`,
		],
	});
	assert.equal(await exists(f.registration), false);
	assert.equal(await readFile(userRegistration, "utf8"), registrationText(ownedBinary), "the user's Pi registration is untouched");
	assert.equal(await readFile(f.channelFile, "utf8"), '{"schema":"gslite.channel/v1","channel":"release"}\n');
	assert.deepEqual(await readdir(f.tempDir), [], "the scratch directory is removed");
});

test("release upgrade with npm verifies the postinstall Gentle AI and keeps a foreign registration", async (t) => {
	const f = await upgradeFixture(t);
	const npmRoot = join(f.root, "npm-global");
	const packageRoot = join(npmRoot, "@zhalker", "gslite");
	await mkdir(join(packageRoot, "scripts"), { recursive: true });
	await writeFile(join(packageRoot, "scripts", "gentle-ai-installer.mjs"), 'export const INSTALLER_VERSION = "5.3.0";\n');
	const pinned = join(packageRoot, ".gentle-ai", "v5.3.0", EXE);
	const foreign = join(f.root, "my-gentle-ai", EXE);
	await writeFile(f.registration, registrationText(foreign));
	const fetch = fakeFetch({ [GSLITE_GITHUB_RELEASE_URL]: JSON.stringify({ tag_name: "v1.2.4" }) });
	const commands = fakeCommands((command, args) => (args[0] === "root" ? { stdout: `${npmRoot}\n` } : {}));
	const run = () => upgradeGslite({ layout: f.layout, channel: "release", packageRoot, env: { PATH: "" }, homeDir: f.userHome, fetchText: fetch.fetchText, runCommand: commands.runCommand, tempDir: f.tempDir });
	await assert.rejects(run(), /^Error: GSLite was installed, but its postinstall did not provision Gentle AI v5\.3\.0 at .*Unset GENTLE_PI_SKIP_GENTLE_AI_INSTALL if it is set, then run 'node scripts\/install-gentle-ai\.mjs' from /);
	assert.equal(await readFile(f.channelFile, "utf8"), '{"schema":"gslite.channel/v1","channel":"release"}\n', "the release state is finalized before the postinstall check throws");
	await mkdir(path.dirname(pinned), { recursive: true });
	await writeFile(pinned, "pinned");
	const result = await run();
	assert.ok(commands.lines().includes("npm install -g github:zhalker/gslite#v1.2.4"));
	assert.deepEqual(result.lines, [
		"GSLite upgraded to github:zhalker/gslite#v1.2.4 with npm (release channel, from the GitHub latest release)",
		`kept the dev-binary registration at ${f.registration}: it was not created by the main channel`,
		`Gentle AI v5.3.0 provisioned by the package postinstall at ${pinned}`,
	]);
	assert.equal(await readFile(f.registration, "utf8"), registrationText(foreign));
	assert.equal(await readFile(f.channelFile, "utf8"), '{"schema":"gslite.channel/v1","channel":"release"}\n');
});

test("release upgrade removes the owned main override and records release before a failing postinstall check", async (t) => {
	const f = await upgradeFixture(t);
	const npmRoot = join(f.root, "npm-global");
	const packageRoot = join(npmRoot, "@zhalker", "gslite");
	await mkdir(join(packageRoot, "scripts"), { recursive: true });
	await writeFile(join(packageRoot, "scripts", "gentle-ai-installer.mjs"), 'export const INSTALLER_VERSION = "5.3.0";\n');
	await writeFile(f.registration, registrationText(join(f.home, "main", "gentle-ai", OTHER_SHA, EXE)));
	const fetch = fakeFetch({ [GSLITE_NPM_LATEST_URL]: JSON.stringify({ version: "1.2.3" }) });
	const commands = fakeCommands((command, args) => (args[0] === "root" ? { stdout: `${npmRoot}\n` } : {}));
	await assert.rejects(upgradeGslite({ layout: f.layout, channel: "release", packageRoot, env: { PATH: "" }, homeDir: f.userHome, fetchText: fetch.fetchText, runCommand: commands.runCommand, tempDir: f.tempDir }),
		/GSLite was installed, but its postinstall did not provision Gentle AI/);
	assert.equal(await exists(f.registration), false, "the owned override is removed before the check throws");
	assert.equal(await readFile(f.channelFile, "utf8"), '{"schema":"gslite.channel/v1","channel":"release"}\n');
});

test("release upgrade refuses a linked checkout or a missing package manager before resolving or installing", async (t) => {
	const f = await upgradeFixture(t);
	const checkout = join(f.root, "src", "gslite");
	await mkdir(checkout, { recursive: true });
	const linked = fakeCommands((command, args) => (args[0] === "root" ? { stdout: join(f.root, "npm-global") } : assert.fail(`must not run ${command} ${args.join(" ")}`)));
	await assert.rejects(upgradeGslite({ layout: f.layout, channel: "release", packageRoot: checkout, env: { PATH: "" }, homeDir: f.userHome, fetchText: forbiddenFetch, runCommand: linked.runCommand, tempDir: f.tempDir }),
		/^Error: cannot upgrade GSLite: .* is not a global pnpm or npm installation of @zhalker\/gslite \(for example a linked source checkout\)\..*Nothing was changed\.$/);
	assert.deepEqual(linked.lines(), ["npm root -g"]);
	const { packageRoot, env } = await pnpmPackageRoot(f);
	const missing = fakeCommands(() => Object.assign(new Error("spawn pnpm ENOENT"), { code: "ENOENT" }));
	await assert.rejects(upgradeGslite({ layout: f.layout, channel: "release", packageRoot, env, homeDir: f.userHome, fetchText: forbiddenFetch, runCommand: missing.runCommand, tempDir: f.tempDir }),
		/^Error: cannot upgrade GSLite: it is installed with pnpm, but pnpm is not available on PATH \(pnpm --version could not run: spawn pnpm ENOENT\)\. Nothing was changed\.$/);
	assert.equal(await exists(f.channelFile), false);
});

test("release upgrade reports a failed install with its output tail and records nothing", async (t) => {
	const f = await upgradeFixture(t);
	const { packageRoot, env } = await pnpmPackageRoot(f);
	const owned = registrationText(join(f.home, "main", "gentle-ai", OTHER_SHA, EXE));
	await writeFile(f.registration, owned);
	const fetch = fakeFetch({ [GSLITE_NPM_LATEST_URL]: JSON.stringify({ version: "1.2.3" }) });
	const commands = fakeCommands((command, args) => (args[0] === "add" ? { code: 1, stdout: "progress", stderr: "ERR_PNPM_FETCH_404 not found\n" } : {}));
	await assert.rejects(upgradeGslite({ layout: f.layout, channel: "release", packageRoot, env, homeDir: f.userHome, fetchText: fetch.fetchText, runCommand: commands.runCommand, tempDir: f.tempDir }),
		/^Error: pnpm add -g @zhalker\/gslite@1\.2\.3 --allow-build=@zhalker\/gslite failed \(exit 1\):\nERR_PNPM_FETCH_404 not found$/);
	assert.equal(await readFile(f.registration, "utf8"), owned, "the override stays until an install succeeds");
	assert.equal(await exists(f.channelFile), false);
});

test("removeOwnedMainOverride leaves a missing or malformed registration alone", async (t) => {
	const f = await upgradeFixture(t);
	assert.equal(removeOwnedMainOverride(f.layout, {}, f.userHome), "none");
	await writeFile(f.registration, "{not json");
	assert.equal(removeOwnedMainOverride(f.layout, {}, f.userHome), "kept");
	await writeFile(f.registration, registrationText(join(f.home, "main", "gentle-ai-other", EXE)));
	assert.equal(removeOwnedMainOverride(f.layout, {}, f.userHome), "kept");
	await writeFile(f.registration, registrationText(join(f.home, "main", "gentle-ai", GENTLE_AI_SHA, EXE)));
	assert.equal(removeOwnedMainOverride(f.layout, { GENTLE_PI_CONFIG_HOME: join(f.root, "elsewhere") }, f.userHome), "removed");
	assert.equal(await exists(f.registration), false);
});

test("Go helpers find go on PATH through symlinks, parse only stable versions and seal the build environment", async (t) => {
	const dir = path.resolve("/tools/go/bin");
	const goFile = path.join(dir, process.platform === "win32" ? "go.exe" : "go");
	assert.equal(findExecutableOnPath("go", { Path: ["relative", dir].join(path.delimiter) }, process.platform, (p) => p === goFile), goFile);
	const root = await tempDir(t);
	const realGo = join(root, "real-go");
	await writeFile(realGo, "go");
	const binDir = join(root, "bin");
	await mkdir(binDir);
	try {
		await symlink(realGo, join(binDir, process.platform === "win32" ? "go.exe" : "go"));
		assert.equal(findExecutableOnPath("go", { PATH: binDir }, process.platform), join(binDir, process.platform === "win32" ? "go.exe" : "go"));
	} catch (error) {
		if (process.platform !== "win32") throw error;
		t.skip(`symlink unavailable on this Windows host: ${error instanceof Error ? error.message : String(error)}`);
	}
	assert.equal(findExecutableOnPath("go", { PATH: "" }, process.platform, () => true), undefined);
	assert.equal(parseGoVersionOutput("go version go1.25.10 windows/amd64\n"), "go1.25.10");
	assert.equal(parseGoVersionOutput("go version go1.26rc1 linux/amd64"), undefined);
	const linux = sealedGoEnvironment("/usr/local/go/bin/go", "/g/main/.build/b-1", "linux", { GOFLAGS: "-mod=mod", GOPROXY: "direct", HTTPS_PROXY: "http://proxy:8080", SECRET: "x" });
	assert.deepEqual(linux, {
		HTTPS_PROXY: "http://proxy:8080",
		GOENV: "off", GOFLAGS: "", GOWORK: "off", GOTOOLCHAIN: "local", GOSUMDB: "sum.golang.org",
		GONOSUMDB: "", GOPRIVATE: "", GONOPROXY: "", GOINSECURE: "", GOPROXY: "https://proxy.golang.org", CGO_ENABLED: "0",
		GOBIN: "/g/main/.build/b-1/gobin", GOPATH: "/g/main/.build/b-1/gopath", GOMODCACHE: "/g/main/.build/b-1/gomodcache", GOCACHE: "/g/main/.build/b-1/gocache",
		TEMP: "/g/main/.build/b-1/tmp", TMP: "/g/main/.build/b-1/tmp", TMPDIR: "/g/main/.build/b-1/tmp", HOME: "/g/main/.build/b-1",
		PATH: "/usr/local/go/bin:/usr/local/bin:/usr/bin:/bin",
	});
	const windows = sealedGoEnvironment("C:\\Go\\bin\\go.exe", "C:\\g\\main\\.build\\b-1", "win32", { SystemRoot: "D:\\Win" });
	assert.equal(windows.PATH, "C:\\Go\\bin;D:\\Win\\System32;D:\\Win");
	assert.equal(windows.SystemRoot, "D:\\Win");
	assert.equal(windows.TEMP, "C:\\g\\main\\.build\\b-1\\tmp");
	assert.equal(windows.CGO_ENABLED, "0");
});

// A fake Go toolchain: `go install` writes GOBIN/gentle-ai, `go list` reports
// the module origin, `go version -m` the embedded module and the binary its version.
async function fakeGo(f: UpgradeFixture, overrides: { goVersion?: string; origin?: string; install?: Partial<UpgradeCommandResult> } = {}) {
	const goDir = join(f.root, "go", "bin");
	await mkdir(goDir, { recursive: true });
	const goPath = join(goDir, process.platform === "win32" ? "go.exe" : "go");
	await writeFile(goPath, "go");
	const version = `v5.4.0-0.20261215000000-${GENTLE_AI_SHA.slice(0, 12)}`;
	const envs: Record<string, string | undefined>[] = [];
	const handler: CommandHandler = async (command, args, options) => {
		if (command === goPath) {
			envs.push(options.env);
			if (args[0] === "version" && args.length === 1) return { stdout: `go version ${overrides.goVersion ?? "go1.25.10"} linux/amd64\n` };
			if (args[0] === "install") {
				if (overrides.install) return overrides.install;
				await writeFile(join(options.env.GOBIN!, EXE), "built gentle-ai");
				return {};
			}
			if (args[0] === "list") return { stdout: JSON.stringify({ Path: GENTLE_AI_MAIN_MODULE, Version: version, Origin: { VCS: "git", Hash: overrides.origin ?? GENTLE_AI_SHA } }) };
			if (args[0] === "version" && args[1] === "-m") return { stdout: `${args[2]}: go1.25.10\n\tpath\t${GENTLE_AI_MAIN_PACKAGE}\n\tmod\t${GENTLE_AI_MAIN_MODULE}\t${version}\th1:abc=\n\tbuild\tCGO_ENABLED=0\n` };
		}
		if (path.basename(command) === EXE && args[0] === "version") return { stdout: `gentle-ai ${version.slice(1)}\n` };
		if (command === "pnpm") return args[0] === "root" ? { stdout: join(f.root, "pnpm", "global") } : {};
		return new Error(`unexpected command ${command} ${args.join(" ")}`);
	};
	return { goDir, goPath, version, envs, handler };
}

function mainFetch() {
	return fakeFetch({
		[githubMainCommitUrl("zhalker/gslite")]: GSLITE_SHA,
		[githubMainCommitUrl("Gentleman-Programming/gentle-ai")]: `${GENTLE_AI_SHA}\n`,
	});
}

test("main upgrade installs GSLite main, builds Gentle AI main through the SumDB, registers it in GSLITE_HOME and records the channel", async (t) => {
	const f = await upgradeFixture(t);
	const { packageRoot, env } = await pnpmPackageRoot(f);
	const go = await fakeGo(f);
	const commands = fakeCommands(go.handler);
	const fetch = mainFetch();
	const result = await upgradeGslite({ layout: f.layout, channel: "main", packageRoot, env: { ...env, PATH: go.goDir, GOFLAGS: "-mod=mod" }, homeDir: f.userHome, fetchText: fetch.fetchText, runCommand: commands.runCommand, tempDir: f.tempDir });
	const binary = join(f.home, "main", "gentle-ai", GENTLE_AI_SHA, EXE);
	assert.deepEqual(fetch.calls, [
		{ url: "https://api.github.com/repos/zhalker/gslite/commits/main", accept: "application/vnd.github.sha" },
		{ url: "https://api.github.com/repos/Gentleman-Programming/gentle-ai/commits/main", accept: "application/vnd.github.sha" },
	]);
	const goExe = path.basename(go.goPath);
	const normalized = commands.calls
		.map((call) => [path.basename(call.command), ...call.args.map((arg) => arg.includes(".staging-") ? "<staged>" : arg)].join(" "))
		.filter((line) => !line.startsWith(EXE));
	assert.deepEqual(normalized, [
		"pnpm --version",
		`${goExe} version`,
		`pnpm add -g github:zhalker/gslite#${GSLITE_SHA} --allow-build=@zhalker/gslite`,
		`${goExe} install ${GENTLE_AI_MAIN_PACKAGE}@${GENTLE_AI_SHA}`,
		`${goExe} list -m -json ${GENTLE_AI_MAIN_MODULE}@${GENTLE_AI_SHA}`,
		`${goExe} version -m <staged>`,
	]);
	assert.ok(commands.lines().includes(`${EXE} version`));
	assert.deepEqual(result, {
		channel: "main",
		lines: [
			`GSLite main ${GSLITE_SHA.slice(0, 12)} installed with pnpm`,
			`Gentle AI main ${GENTLE_AI_SHA.slice(0, 12)} (${go.version}) built and registered at ${binary}`,
		],
	});
	assert.equal(await readFile(binary, "utf8"), "built gentle-ai");
	assert.equal(await readFile(f.registration, "utf8"), registrationText(binary));
	assert.equal(await readFile(f.channelFile, "utf8"), `{"schema":"gslite.channel/v1","channel":"main","gsliteCommit":"${GSLITE_SHA}","gentleAiCommit":"${GENTLE_AI_SHA}"}\n`);
	assert.equal(await exists(join(f.home, "main", ".build")), false, "the build directory is cleaned");
	assert.deepEqual((await readdir(join(f.home, "main", "gentle-ai"))).sort(), [GENTLE_AI_SHA]);
	for (const sealed of go.envs) {
		assert.equal(sealed.GOFLAGS, "");
		assert.equal(sealed.GOPROXY, "https://proxy.golang.org");
		assert.equal(sealed.GOSUMDB, "sum.golang.org");
		assert.equal(sealed.CGO_ENABLED, "0");
		assert.equal(sealed.PNPM_HOME, undefined);
		assert.equal(sealed.PATH!.split(path.delimiter)[0], go.goDir);
	}
	const build = go.envs.find((sealed) => sealed.GOBIN?.startsWith(join(f.home, "main", ".build")));
	assert.ok(build, "the build runs in <GSLITE_HOME>/main/.build");
});

test("main upgrade at the latest commits still reinstalls GSLite main and keeps Gentle AI current", async (t) => {
	const f = await upgradeFixture(t);
	const { packageRoot, env } = await pnpmPackageRoot(f);
	await writeFile(f.channelFile, gsliteChannelText({ channel: "main", gsliteCommit: GSLITE_SHA, gentleAiCommit: GENTLE_AI_SHA }));
	const binary = join(f.home, "main", "gentle-ai", GENTLE_AI_SHA, EXE);
	await mkdir(path.dirname(binary), { recursive: true });
	await writeFile(binary, "built gentle-ai");
	if (process.platform !== "win32") await chmod(binary, 0o755);
	await writeFile(f.registration, registrationText(binary));
	const commands = fakeCommands((command, args) => {
		if (command === "pnpm" && (args[0] === "--version" || args[0] === "add")) return {};
		assert.fail(`must not build Gentle AI: ${command} ${args.join(" ")}`);
	});
	const result = await upgradeGslite({ layout: f.layout, channel: "main", packageRoot, env, homeDir: f.userHome, fetchText: mainFetch().fetchText, runCommand: commands.runCommand, tempDir: f.tempDir });
	assert.deepEqual(result.lines, [`GSLite main ${GSLITE_SHA.slice(0, 12)} installed with pnpm`, `Gentle AI main ${GENTLE_AI_SHA.slice(0, 12)} is already current`]);
	assert.ok(commands.lines().includes(`pnpm add -g github:zhalker/gslite#${GSLITE_SHA} --allow-build=@zhalker/gslite`));
	assert.deepEqual(readGsliteChannelState(f.home), { channel: "main", gsliteCommit: GSLITE_SHA, gentleAiCommit: GENTLE_AI_SHA });
});

test("main upgrade fails closed on a malformed channel state before any network access", async (t) => {
	const f = await upgradeFixture(t);
	await writeFile(f.channelFile, '{"schema":"gslite.channel/v1","channel":"nightly"}');
	await assert.rejects(upgradeGslite({ layout: f.layout, channel: "main", packageRoot: f.root, env: {}, homeDir: f.userHome, fetchText: forbiddenFetch, runCommand: fakeCommands(() => assert.fail("must not run")).runCommand, tempDir: f.tempDir }),
		/channel\.json must record channel "release", or channel "main" .*; fix or delete it/);
	assert.equal(await readFile(f.channelFile, "utf8"), '{"schema":"gslite.channel/v1","channel":"nightly"}', "the malformed state is left for the user");
	assert.equal(await exists(join(f.home, "main")), false);
});

test("main upgrade reinstalls GSLite main and rebuilds Gentle AI when its commit changed", async (t) => {
	const f = await upgradeFixture(t);
	const { packageRoot, env } = await pnpmPackageRoot(f);
	await writeFile(f.channelFile, gsliteChannelText({ channel: "main", gsliteCommit: GSLITE_SHA, gentleAiCommit: OTHER_SHA }));
	const go = await fakeGo(f);
	const commands = fakeCommands(go.handler);
	const result = await upgradeGslite({ layout: f.layout, channel: "main", packageRoot, env: { ...env, PATH: go.goDir }, homeDir: f.userHome, fetchText: mainFetch().fetchText, runCommand: commands.runCommand, tempDir: f.tempDir });
	assert.ok(commands.lines().includes(`pnpm add -g github:zhalker/gslite#${GSLITE_SHA} --allow-build=@zhalker/gslite`));
	assert.equal(result.lines[0], `GSLite main ${GSLITE_SHA.slice(0, 12)} installed with pnpm`);
	assert.match(result.lines[1], /^Gentle AI main /);
	assert.deepEqual(readGsliteChannelState(f.home), { channel: "main", gsliteCommit: GSLITE_SHA, gentleAiCommit: GENTLE_AI_SHA });
});

test("main upgrade installs GSLite main without rebuilding an already current Gentle AI main", async (t) => {
	const f = await upgradeFixture(t);
	const { packageRoot, env } = await pnpmPackageRoot(f);
	await writeFile(f.channelFile, gsliteChannelText({ channel: "main", gsliteCommit: OTHER_SHA, gentleAiCommit: GENTLE_AI_SHA }));
	const binary = join(f.home, "main", "gentle-ai", GENTLE_AI_SHA, EXE);
	await mkdir(path.dirname(binary), { recursive: true });
	await writeFile(binary, "built gentle-ai");
	if (process.platform !== "win32") await chmod(binary, 0o755);
	await writeFile(f.registration, registrationText(binary));
	const commands = fakeCommands((command, args) => {
		if (command === "pnpm" && args[0] === "--version") return {};
		if (command === "pnpm" && args[0] === "add") return {};
		assert.fail(`must not build Gentle AI: ${command} ${args.join(" ")}`);
	});
	const result = await upgradeGslite({ layout: f.layout, channel: "main", packageRoot, env, homeDir: f.userHome, fetchText: mainFetch().fetchText, runCommand: commands.runCommand, tempDir: f.tempDir });
	assert.deepEqual(result.lines, [`GSLite main ${GSLITE_SHA.slice(0, 12)} installed with pnpm`, `Gentle AI main ${GENTLE_AI_SHA.slice(0, 12)} is already current`]);
	assert.deepEqual(readGsliteChannelState(f.home), { channel: "main", gsliteCommit: GSLITE_SHA, gentleAiCommit: GENTLE_AI_SHA });
});

test("main upgrade rebuilds Gentle AI when the main registration is invalid, foreign or its binary is missing", async (t) => {
	const binary = (home: string) => join(home, "main", "gentle-ai", GENTLE_AI_SHA, EXE);
	for (const setup of ["wrong-schema", "foreign", "missing-binary"] as const) {
		const f = await upgradeFixture(t);
		const { packageRoot, env } = await pnpmPackageRoot(f);
		await writeFile(f.channelFile, gsliteChannelText({ channel: "main", gsliteCommit: GSLITE_SHA, gentleAiCommit: GENTLE_AI_SHA }));
		const target = binary(f.home);
		await mkdir(path.dirname(target), { recursive: true });
		if (setup === "missing-binary") await writeFile(f.registration, registrationText(target));
		else {
			await writeFile(target, "built gentle-ai");
			if (process.platform !== "win32") await chmod(target, 0o755);
			const registered = setup === "foreign" ? join(f.root, "other-gentle-ai", EXE) : target;
			if (setup === "foreign") {
				await mkdir(path.dirname(registered), { recursive: true });
				await writeFile(registered, "other");
				if (process.platform !== "win32") await chmod(registered, 0o755);
				await writeFile(f.registration, registrationText(registered));
			} else await writeFile(f.registration, `${JSON.stringify({ schema: "wrong-schema", path: target })}\n`);
		}
		const go = await fakeGo(f);
		const commands = fakeCommands(go.handler);
		const result = await upgradeGslite({ layout: f.layout, channel: "main", packageRoot, env: { ...env, PATH: go.goDir }, homeDir: f.userHome, fetchText: mainFetch().fetchText, runCommand: commands.runCommand, tempDir: f.tempDir });
		assert.equal(result.lines[1]?.startsWith(`Gentle AI main ${GENTLE_AI_SHA.slice(0, 12)}`), true, `${setup} must rebuild Gentle AI`);
		assert.equal(await readFile(f.registration, "utf8"), registrationText(target));
	}
});

test("main upgrade reports GSLite updated but Gentle AI not when the build fails, recording nothing", async (t) => {
	for (const failure of [{ install: { code: 1, stderr: "verifying module: checksum mismatch\nSECURITY ERROR" } }, { origin: OTHER_SHA }]) {
		const f = await upgradeFixture(t);
		const { packageRoot, env } = await pnpmPackageRoot(f);
		const go = await fakeGo(f, failure);
		const commands = fakeCommands(go.handler);
		await assert.rejects(upgradeGslite({ layout: f.layout, channel: "main", packageRoot, env: { ...env, PATH: go.goDir }, homeDir: f.userHome, fetchText: mainFetch().fetchText, runCommand: commands.runCommand, tempDir: f.tempDir }),
			new RegExp(`^Error: GSLite was updated to main ${GSLITE_SHA.slice(0, 12)} but Gentle AI was not: .*\\. Rerun 'gslite upgrade --channel main' to retry the Gentle AI build\\.$`, "s"));
		assert.ok(commands.lines().includes(`pnpm add -g github:zhalker/gslite#${GSLITE_SHA} --allow-build=@zhalker/gslite`));
		assert.equal(await exists(f.channelFile), false, "no channel state");
		assert.equal(await exists(f.registration), false, "no override");
		assert.equal(await exists(join(f.home, "main", ".build")), false);
		assert.deepEqual(await readdir(join(f.home, "main", "gentle-ai")), [], "nothing unverified is published");
	}
});

test("main upgrade requires Go 1.25.10 or newer on PATH before installing anything", async (t) => {
	for (const [goVersion, onPath, expected] of [[undefined, false, /needs Go 1\.25\.10 or newer on PATH; install Go and rerun 'gslite upgrade --channel main'\. Nothing was changed\.$/], ["go1.25.9", true, /needs Go 1\.25\.10 or newer on PATH; found "go version go1\.25\.9 linux\/amd64" at .*\. Nothing was changed\.$/]] as const) {
		const f = await upgradeFixture(t);
		const { packageRoot, env } = await pnpmPackageRoot(f);
		const go = await fakeGo(f, { goVersion });
		const commands = fakeCommands(go.handler);
		await assert.rejects(upgradeGslite({ layout: f.layout, channel: "main", packageRoot, env: { ...env, PATH: onPath ? go.goDir : "" }, homeDir: f.userHome, fetchText: mainFetch().fetchText, runCommand: commands.runCommand, tempDir: f.tempDir }), expected);
		assert.equal(commands.lines().some((line) => line.startsWith("pnpm add")), false);
		assert.equal(await exists(f.channelFile), false);
	}
});

test("buildGentleAiMain removes only its own build directory", async (t) => {
	const f = await upgradeFixture(t);
	const go = await fakeGo(f);
	let sibling: string | undefined;
	const commands = fakeCommands(async (command, args, options) => {
		if (command === go.goPath && args[0] === "install") {
			sibling = join(f.home, "main", ".build", "other-invocation");
			await mkdir(sibling, { recursive: true });
			await writeFile(join(sibling, "keep"), "other work");
		}
		return go.handler(command, args, options);
	});
	await buildGentleAiMain({ home: f.home, commit: GENTLE_AI_SHA, goPath: go.goPath, platform: process.platform, env: {}, runCommand: commands.runCommand });
	assert.ok(sibling);
	assert.equal(await readFile(join(sibling, "keep"), "utf8"), "other work", "another invocation's build directory survives");
});

test("buildGentleAiMain rejects a binary that reports another version and publishes nothing", async (t) => {
	const f = await upgradeFixture(t);
	const go = await fakeGo(f);
	const commands = fakeCommands((command, args, options) => (path.basename(command) === EXE ? { stdout: "gentle-ai dev\n" } : go.handler(command, args, options)));
	await assert.rejects(buildGentleAiMain({ home: f.home, commit: GENTLE_AI_SHA, goPath: go.goPath, platform: process.platform, env: {}, runCommand: commands.runCommand }),
		/the built binary reported "gentle-ai dev"; expected "gentle-ai 5\.4\.0-0\.20261215000000-bbbbbbbbbbbb"/);
	assert.deepEqual(await readdir(join(f.home, "main", "gentle-ai")), []);
	assert.equal(await exists(join(f.home, "main", ".build")), false);
});
