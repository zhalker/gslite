import nodePath from "node:path";
import { constants } from "node:os";
import { CHILD_PACKAGE_INJECTION_ENV, encodeChildPackageInjection } from "./child-package-injection.ts";

// The standalone `gslite` command (see docs/standalone.md): an isolated
// `.gslite` home, a pinned pi-rust host and the GSLite package injected as its
// only extension set. Pure logic only; bin/gslite.mjs supplies the filesystem,
// provisioning and spawn.

export const GSLITE_HOME_ENV = "GSLITE_HOME";

type Env = Record<string, string | undefined>;
type PathFlavor = Pick<typeof nodePath, "isAbsolute" | "join">;

// isolated: <home>/agent; link: the user's Pi agent home; path: `--home <dir>`.
export type GsliteHomeMode = "isolated" | "link" | "path";

export type GsliteHomeChoice = { mode: "isolated" } | { mode: "link" } | { mode: "path"; dir: string };

// The home mode `gslite home link|isolated` persists in <home>/config.json.
// Only the mode is stored, never a user Pi path.
export type GslitePersistedHome = "link" | "isolated";

export const GSLITE_CONFIG_FILE = "config.json";

// `home` is the launcher state root (runtime and GSLite config in every mode);
// `agentDir` is the effective Pi agent home. The launcher never creates or
// writes an agent dir it does not own (a linked Pi home).
export interface GsliteLayout {
	mode: GsliteHomeMode;
	home: string;
	agentDir: string;
	configDir: string;
	runtimeDir: string;
	ownsAgentDir: boolean;
}

export function resolveGsliteHome(env: Env, homeDir: string, path: PathFlavor = nodePath): string {
	const override = env[GSLITE_HOME_ENV]?.trim();
	if (!override) return path.join(homeDir, ".gslite");
	if (!path.isAbsolute(override)) throw new Error(`${GSLITE_HOME_ENV} must be an absolute path (got ${JSON.stringify(override)})`);
	return override;
}

export function gsliteConfigPath(home: string, path: Pick<PathFlavor, "join"> = nodePath): string {
	return path.join(home, GSLITE_CONFIG_FILE);
}

export function gsliteConfigText(mode: GslitePersistedHome): string {
	return `${JSON.stringify({ home: mode })}\n`;
}

// A missing, malformed or unknown config is no preference (isolated default).
export function parseGsliteConfig(text: string | undefined): GslitePersistedHome | undefined {
	if (text === undefined) return undefined;
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const home = (value as { home?: unknown }).home;
	return home === "link" || home === "isolated" ? home : undefined;
}

// Precedence: a leading home flag (this invocation only), then the persisted
// mode, then isolated.
export function resolveHomeChoice(explicit: GsliteHomeChoice | undefined, persisted: GslitePersistedHome | undefined): GsliteHomeChoice {
	return explicit ?? { mode: persisted ?? "isolated" };
}

export function gsliteLayout(home: string, path: PathFlavor = nodePath): GsliteLayout {
	return {
		mode: "isolated",
		home,
		agentDir: path.join(home, "agent"),
		configDir: path.join(home, "gentle-ai"),
		runtimeDir: path.join(home, "runtime", "pi-rust"),
		ownsAgentDir: true,
	};
}

// The user's own Pi agent home, read from the base env before GSLite
// overwrites PI_CODING_AGENT_DIR (nested launches carry it in
// GENTLE_SHELL_USER_PI_HOME).
export function resolveUserPiHome(env: Env, homeDir: string, path: PathFlavor = nodePath): string {
	return env.GENTLE_SHELL_USER_PI_HOME || env.PI_CODING_AGENT_DIR || path.join(homeDir, ".pi", "agent");
}

export function resolveGsliteLayout(choice: GsliteHomeChoice, env: Env, homeDir: string, path: PathFlavor = nodePath): GsliteLayout {
	const layout = gsliteLayout(resolveGsliteHome(env, homeDir, path), path);
	if (choice.mode === "link") return { ...layout, mode: "link", agentDir: resolveUserPiHome(env, homeDir, path), ownsAgentDir: false };
	if (choice.mode === "path") return { ...layout, mode: "path", agentDir: choice.dir, ownsAgentDir: true };
	return layout;
}

// ---- home import-pi ----

// `gslite home import-pi` copies only these from the user's Pi agent home into
// the isolated agent home, never overwriting what the target already has.
export const PI_IMPORT_CREDENTIALS_FILE = "auth.json";
export const PI_IMPORT_MCP_FILE = "mcp.json";
export const PI_IMPORT_SETTINGS_FILE = "settings.json";
export const PI_IMPORT_SETTINGS_KEYS = ["defaultProvider", "defaultModel", "defaultThinkingLevel"] as const;

// `missing` is ENOENT; `other` is anything that is not a regular file,
// including a symlink (entries are inspected with lstat, never followed).
export type GsliteEntryKind = "file" | "missing" | "other";

// Filesystem callbacks for `home import-pi`, implemented by bin/gslite.mjs.
// Reads never follow a symlink; copies never overwrite an existing target;
// writes create the target directory only when they write.
export interface GsliteImportFs {
	// A comparison key for a directory, resolving symlinks of its existing part.
	canonicalPath(path: string): string;
	entryKind(path: string): GsliteEntryKind;
	readFile(path: string): string;
	// Opens the source without following symlinks and verifies it is a regular file.
	checkReadable(path: string): void;
	// `private` creates the copy with mode 0600; `preserve` keeps the source mode.
	copyFile(source: string, target: string, mode: "private" | "preserve"): void;
	// Temp file plus rename.
	writeFileAtomic(path: string, text: string): void;
}

export type PiImportStatus = "copied" | "kept" | "not-found" | "skipped" | "failed";

export interface PiImportItem {
	name: string;
	status: PiImportStatus;
	detail?: string;
}

function importFile(name: string, mode: "private" | "preserve", source: string, target: string, fs: GsliteImportFs, dryRun: boolean, path: PathFlavor): PiImportItem {
	const from = path.join(source, name);
	const to = path.join(target, name);
	try {
		if (fs.entryKind(to) !== "missing") return { name, status: "kept" };
		const kind = fs.entryKind(from);
		if (kind === "missing") return { name, status: "not-found" };
		if (kind !== "file") return { name, status: "skipped", detail: "source is not a regular file" };
		if (dryRun) fs.checkReadable(from);
		else fs.copyFile(from, to, mode);
		return { name, status: "copied" };
	} catch (error) {
		return { name, status: "failed", detail: message(error) };
	}
}

function parseSettingsObject(text: string): Record<string, unknown> | undefined {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return undefined;
	}
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

// Only the missing default provider/model/thinking keys are added; every other
// target key is preserved and the file is rewritten only when a key is added.
function importSettings(source: string, target: string, fs: GsliteImportFs, dryRun: boolean, path: PathFlavor): PiImportItem {
	const name = PI_IMPORT_SETTINGS_FILE;
	const from = path.join(source, name);
	const to = path.join(target, name);
	try {
		const sourceKind = fs.entryKind(from);
		if (sourceKind === "missing") return { name, status: "not-found" };
		if (sourceKind !== "file") return { name, status: "skipped", detail: "source is not a regular file" };
		const sourceSettings = parseSettingsObject(fs.readFile(from));
		if (!sourceSettings) return { name, status: "skipped", detail: "source is not a JSON object" };
		const targetKind = fs.entryKind(to);
		if (targetKind === "other") return { name, status: "skipped", detail: "target is not a regular file, left unchanged" };
		const targetSettings = targetKind === "file" ? parseSettingsObject(fs.readFile(to)) : {};
		if (!targetSettings) return { name, status: "skipped", detail: "target is not a JSON object, left unchanged" };
		const available = PI_IMPORT_SETTINGS_KEYS.filter((key) => typeof sourceSettings[key] === "string" && sourceSettings[key] !== "");
		if (available.length === 0) return { name, status: "not-found", detail: "no defaultProvider, defaultModel or defaultThinkingLevel" };
		const added = available.filter((key) => !Object.prototype.hasOwnProperty.call(targetSettings, key));
		if (added.length === 0) return { name, status: "kept" };
		const merged: Record<string, unknown> = { ...targetSettings };
		for (const key of added) merged[key] = sourceSettings[key];
		if (!dryRun) fs.writeFileAtomic(to, `${JSON.stringify(merged, null, 2)}\n`);
		return { name, status: "copied", detail: added.join(", ") };
	} catch (error) {
		return { name, status: "failed", detail: message(error) };
	}
}

// Each item runs independently: a failure is reported and earlier copies stay.
export function importPiHome(source: string, target: string, fs: GsliteImportFs, dryRun: boolean, path: PathFlavor = nodePath): PiImportItem[] {
	return [
		importFile(PI_IMPORT_CREDENTIALS_FILE, "private", source, target, fs, dryRun, path),
		importFile(PI_IMPORT_MCP_FILE, "preserve", source, target, fs, dryRun, path),
		importSettings(source, target, fs, dryRun, path),
	];
}

export function piImportItemLine(item: PiImportItem, dryRun: boolean): string {
	let status: string;
	if (item.status === "copied") status = `${dryRun ? "would copy" : "copied"}${item.detail ? ` ${item.detail}` : ""}`;
	else if (item.status === "kept") status = "already present, kept";
	else if (item.status === "not-found") status = `not found${item.detail ? ` (${item.detail})` : ""}`;
	else status = `${item.status}: ${item.detail}`;
	return `  ${item.name}: ${status}\n`;
}

export function piImportReport(source: string, target: string, items: readonly PiImportItem[], dryRun: boolean): string {
	const count = (status: PiImportStatus) => items.filter((item) => item.status === status).length;
	const header = dryRun ? `Dry run: would import from ${source} into ${target}\n` : `Importing from ${source} into ${target}\n`;
	const copied = dryRun ? `${count("copied")} would copy` : `${count("copied")} copied`;
	const summary = `Summary: ${copied}, ${count("kept")} kept, ${count("not-found")} not found, ${count("skipped")} skipped, ${count("failed")} failed${dryRun ? "; nothing was written" : ""}\n`;
	return header + items.map((item) => piImportItemLine(item, dryRun)).join("") + summary;
}

// ---- a linked Pi home that declares gentle-pi (issue #24) ----

// The agent home's Pi settings. The launcher only reads it, never writes it.
export function agentSettingsPath(agentDir: string, path: Pick<PathFlavor, "join"> = nodePath): string {
	return path.join(agentDir, PI_IMPORT_SETTINGS_FILE);
}

export const GENTLE_PI_PACKAGE = "gentle-pi";

// pi-rust 0.12.56 installs a user npm package (and loads it from) here.
export function agentNpmPackageManifestPath(agentDir: string, name: string, path: Pick<PathFlavor, "join"> = nodePath): string {
	return path.join(agentDir, "npm", "node_modules", name, "package.json");
}

function isInstalledManifest(text: string | undefined, name: string): boolean {
	return text !== undefined && parseSettingsObject(text)?.name === name;
}

// pi-rust skips settings packages under --no-extensions / -ne but still loads
// an explicit --extension; arguments after `--` are messages.
export function disablesExtensionDiscovery(args: readonly string[]): boolean {
	for (const arg of args) {
		if (arg === "--") return false;
		if (arg === "--no-extensions" || arg === "-ne") return true;
	}
	return false;
}

// `npm:gentle-pi` with an optional version or range, exactly as Pi writes it.
const GENTLE_PI_NPM_SOURCE = /^npm:gentle-pi(?:@\S+)?$/;

// `declared`: the settings load the whole npm gentle-pi package, from a plain
// source string or an object holding only `source`. `uncertain`: a gentle-pi
// entry carries options (resource filters or keys the launcher does not
// know) that may leave part of it unloaded, so nothing is assumed. `none`: no
// npm gentle-pi entry, or settings that are missing or not a JSON object.
export type GentlePiDeclaration = "declared" | "uncertain" | "none";

export function gentlePiDeclaration(settingsText: string | undefined): GentlePiDeclaration {
	if (settingsText === undefined) return "none";
	const packages = parseSettingsObject(settingsText)?.packages;
	if (!Array.isArray(packages)) return "none";
	let declared = false;
	for (const entry of packages) {
		if (typeof entry === "string") {
			if (GENTLE_PI_NPM_SOURCE.test(entry)) declared = true;
			continue;
		}
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const source = (entry as { source?: unknown }).source;
		if (typeof source !== "string" || !GENTLE_PI_NPM_SOURCE.test(source)) continue;
		if (Object.keys(entry).length !== 1) return "uncertain";
		declared = true;
	}
	return declared ? "declared" : "none";
}

// Directories the launcher may create before a launch.
export function gsliteOwnedDirs(layout: GsliteLayout): string[] {
	return layout.ownsAgentDir ? [layout.home, layout.agentDir, layout.configDir] : [layout.home, layout.configDir];
}

export interface GsliteEnvOptions {
	packageRoot: string;
	piRustBin: string;
	userHomeDir: string;
	path?: PathFlavor;
	// False when the agent home loads its own gentle-pi: no package is injected,
	// so no injection signal is recorded and an inherited one is dropped.
	injectPackage?: boolean;
}

// Child runners split GENTLE_PI_AGENTS_PI on whitespace unless it is quoted.
export function quotePiCommand(command: string): string {
	return /\s/.test(command) ? `"${command}"` : command;
}

export function buildGsliteEnv(baseEnv: Env, layout: GsliteLayout, options: GsliteEnvOptions): Env {
	const path = options.path ?? nodePath;
	const env: Env = { ...baseEnv };
	// A user's Gentle Pi config home or bundled prefix must never become GSLite's.
	delete env.GENTLE_PI_CONFIG_HOME;
	delete env.GENTLE_SHELL_PREFIX;
	const userPiHome = resolveUserPiHome(baseEnv, options.userHomeDir, path);
	env[GSLITE_HOME_ENV] = layout.home;
	env.PI_CODING_AGENT_DIR = layout.agentDir;
	env.GENTLE_PI_AGENT_HOME = layout.agentDir;
	env.GENTLE_SHELL_CONFIG_HOME = layout.configDir;
	env.GENTLE_SHELL_USER_PI_HOME = userPiHome;
	env.GENTLE_PI_AGENTS_PI = quotePiCommand(options.piRustBin);
	if (options.injectPackage === false) delete env[CHILD_PACKAGE_INJECTION_ENV];
	else env[CHILD_PACKAGE_INJECTION_ENV] = encodeChildPackageInjection({ noExtensions: false, extensionPaths: [options.packageRoot] });
	// GSLite's extensions import Node modules, so pi-rust must host them on Node.
	if (!env.PI_EXTENSION_RUNTIME) env.PI_EXTENSION_RUNTIME = "node";
	env.PI_PROGRAM_STATUS_APP = "gslite";
	env.PI_SKIP_VERSION_CHECK = "1";
	return env;
}

// pi-rust dispatches these subcommands on argv[0] before flag parsing, so the
// launcher must not prepend `--extension` to them.
export const PI_RUST_SUBCOMMANDS = [
	"install", "remove", "uninstall", "update", "list", "config", "extensions",
	"auth", "mcp", "completion", "doctor", "sessions", "usage", "stats",
] as const;

const PI_RUST_SUBCOMMAND_SET = new Set<string>(PI_RUST_SUBCOMMANDS);

export function isPiRustSubcommand(args: readonly string[]): boolean {
	return args.length > 0 && PI_RUST_SUBCOMMAND_SET.has(args[0]!);
}

export function gsliteInvocation(packageRoot: string, piRustBin: string, args: readonly string[], injectPackage = true): { command: string; args: string[] } {
	if (!injectPackage || isPiRustSubcommand(args)) return { command: piRustBin, args: [...args] };
	return { command: piRustBin, args: ["--extension", packageRoot, ...args] };
}

// `home` is present only when a leading home flag was given.
export type GsliteCommand = (
	| { kind: "help" }
	| { kind: "version" }
	| { kind: "setup" }
	| { kind: "update-pi-rust"; version?: string }
	| { kind: "upgrade-gslite"; channel: GsliteChannel }
	| { kind: "update-deferred" }
	| { kind: "home-show" }
	| { kind: "run"; args: string[] }
) & { home?: GsliteHomeChoice } | { kind: "home-set"; mode: GslitePersistedHome } | { kind: "home-import-pi"; dryRun: boolean } | { kind: "usage-error"; message: string };

// `gslite upgrade` updates GSLite itself along a channel (lib/gslite-upgrade.ts).
export type GsliteChannel = "release" | "main";

export interface GsliteUpgradeResult {
	channel: GsliteChannel;
	// Printed one per line, each prefixed with `gslite: `.
	lines: string[];
}

const UPDATE_USAGE = "Usage: gslite update [version]";
const UPGRADE_USAGE = "Usage: gslite upgrade [--channel release|main]";
const HOME_USAGE = "Usage: gslite home [link|isolated] or gslite home import-pi [--dry-run]";
const IMPORT_PI_USAGE = "Usage: gslite home import-pi [--dry-run]";
const IMPORT_PI_WITH_FLAG = "gslite home import-pi always imports into the isolated GSLite home and does not take --link or --home";
const HOME_SET_WITH_FLAG = "gslite home link|isolated does not take --link, --isolated or --home";
const HOME_FLAG_CONFLICT = "use only one of --link, --isolated or --home <dir>";
const HOME_FLAG_MISSING = "--home requires an absolute directory: gslite --home <dir> [pi arguments...]";

// Consumes leading `--link`, `--isolated`, `--home <dir>` / `--home=<dir>`.
function parseHomeFlags(argv: readonly string[], path: Pick<PathFlavor, "isAbsolute">): { home?: GsliteHomeChoice; rest: string[] } | { error: string } {
	let home: GsliteHomeChoice | undefined;
	let index = 0;
	while (index < argv.length) {
		const arg = argv[index]!;
		const isPath = arg === "--home" || arg.startsWith("--home=");
		if (arg !== "--link" && arg !== "--isolated" && !isPath) break;
		if (home) return { error: HOME_FLAG_CONFLICT };
		if (isPath) {
			const raw = arg === "--home" ? argv[++index] : arg.slice("--home=".length);
			if (!raw || raw.trim() === "") return { error: HOME_FLAG_MISSING };
			if (!path.isAbsolute(raw)) return { error: `--home must be an absolute path (got ${JSON.stringify(raw)})` };
			home = { mode: "path", dir: raw };
		} else home = arg === "--link" ? { mode: "link" } : { mode: "isolated" };
		index += 1;
	}
	return { home, rest: argv.slice(index) };
}

function isExtensionUpdate(argv: readonly string[]): boolean {
	const rest = argv.slice(1);
	if (rest.length === 0) return false;
	if (rest.some((arg) => arg === "--help" || arg === "-h")) return true;
	if (rest.some((arg) => arg === "--self" || arg === "--all" || arg === "--models" || arg === "self" || arg === "pi")) return false;
	if (rest.includes("--extensions") || rest.includes("--extension")) return true;
	return rest.some((arg) => !arg.startsWith("-"));
}

export function parseGsliteArgs(argv: readonly string[], path: Pick<PathFlavor, "isAbsolute"> = nodePath): GsliteCommand {
	const parsed = parseHomeFlags(argv, path);
	if ("error" in parsed) return { kind: "usage-error", message: parsed.error };
	const command = parseLauncherCommand(parsed.rest);
	if (!parsed.home || command.kind === "usage-error") return command;
	if (command.kind === "home-set") return { kind: "usage-error", message: HOME_SET_WITH_FLAG };
	// The import target is always the isolated home, so --isolated is a no-op.
	if (command.kind === "home-import-pi") return parsed.home.mode === "isolated" ? command : { kind: "usage-error", message: IMPORT_PI_WITH_FLAG };
	return { ...command, home: parsed.home };
}

function parseImportPiCommand(rest: readonly string[]): GsliteCommand {
	const isHelp = (arg: string) => arg === "--help" || arg === "-h";
	if (rest.some(isHelp) && rest.every((arg) => isHelp(arg) || arg === "--dry-run")) return { kind: "help" };
	if (rest.length === 0) return { kind: "home-import-pi", dryRun: false };
	if (rest.length === 1 && rest[0] === "--dry-run") return { kind: "home-import-pi", dryRun: true };
	return { kind: "usage-error", message: IMPORT_PI_USAGE };
}

function parseHomeCommand(argv: readonly string[]): GsliteCommand {
	if (argv.length === 1) return { kind: "home-show" };
	const action = argv[1];
	if (action === "import-pi") return parseImportPiCommand(argv.slice(2));
	if (argv.length === 2 && (action === "--help" || action === "-h")) return { kind: "help" };
	if (argv.length === 2 && (action === "link" || action === "isolated")) return { kind: "home-set", mode: action };
	return { kind: "usage-error", message: HOME_USAGE };
}

function isPiRustVersionArg(value: string | undefined): boolean {
	return typeof value === "string" && /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z._+-]+)?$/.test(value);
}

function parseUpgradeCommand(rest: readonly string[]): GsliteCommand {
	if (rest.length === 0) return { kind: "upgrade-gslite", channel: "release" };
	if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) return { kind: "help" };
	let channel: string | undefined;
	if (rest.length === 2 && rest[0] === "--channel") channel = rest[1];
	else if (rest.length === 1 && rest[0]!.startsWith("--channel=")) channel = rest[0]!.slice("--channel=".length);
	if (channel === "release" || channel === "main") return { kind: "upgrade-gslite", channel };
	return { kind: "usage-error", message: UPGRADE_USAGE };
}

function parseLauncherCommand(argv: readonly string[]): GsliteCommand {
	const first = argv[0];
	if (first === "--help" || first === "-h") return { kind: "help" };
	if (first === "--version" || first === "-v") return { kind: "version" };
	if (argv.length === 1 && first === "setup") return { kind: "setup" };
	if (first === "home") return parseHomeCommand(argv);
	if (first === "update" && argv.length === 2 && (argv[1] === "--help" || argv[1] === "-h")) return { kind: "help" };
	if (first === "update" && argv.slice(1).some((arg) => arg === "--self" || arg === "--all" || arg === "pi" || arg === "self")) return { kind: "update-deferred" };
	if (first === "update" && argv.length === 1) return { kind: "update-pi-rust" };
	if (first === "update" && isPiRustVersionArg(argv[1])) return argv.length > 2
		? { kind: "usage-error", message: UPDATE_USAGE }
		: { kind: "update-pi-rust", version: argv[1] };
	if (first === "update" && !isExtensionUpdate(argv)) return { kind: "usage-error", message: UPDATE_USAGE };
	if (first === "upgrade") return parseUpgradeCommand(argv.slice(1));
	return { kind: "run", args: [...argv] };
}

export function versionText(version: string, piRustVersion: string): string {
	return `gslite ${version} (pi-rust ${piRustVersion})\n`;
}

export function helpText(version: string, piRustVersion: string): string {
	return [
		`gslite ${version} - GSLite on pi-rust ${piRustVersion}`,
		"",
		"Usage:",
		"  gslite [pi arguments...]   start a session; every argument passes through to pi-rust",
		"  gslite --link [pi arguments...]        use your Pi agent home (~/.pi/agent), e.g. --link --session <id-or-path>",
		"  gslite --isolated [pi arguments...]    use the GSLite agent home <home>/agent (default)",
		"  gslite --home <dir> [pi arguments...]  use an absolute agent home directory",
		"  gslite home                show the effective home mode and agent directory",
		"  gslite home link|isolated  save the default home mode; a leading --link, --isolated or --home overrides it once",
		"  gslite home import-pi [--dry-run]",
		"      copy Pi credentials, MCP config and missing default model keys into the isolated home",
		"  gslite --mode rpc          run pi-rust in RPC mode",
		"  gslite setup               provision the pinned pi-rust binary and exit",
		"  gslite update [version]    install the latest (or chosen) pi-rust release",
		"  gslite extensions ...      list/install/remove/enable/disable extensions",
		"  gslite update --extensions update installed extensions",
		"  gslite upgrade [--channel release|main]",
		"      upgrade GSLite itself; release (default) reinstalls the latest published GSLite",
		"      (npm, else GitHub) with its pinned Gentle AI; main installs GSLite main and builds",
		"      Gentle AI main from source (needs Go 1.25.10 or newer on PATH)",
		"  gslite --help | -h         show this help",
		"  gslite --version | -v      show the GSLite and pi-rust versions",
		"",
		"Home:",
		`  ${GSLITE_HOME_ENV}  state directory (absolute path); default ~/.gslite`,
		"    <home>/config.json       saved home mode (gslite home link|isolated)",
		"    <home>/agent             agent state (sessions, settings, auth)",
		"    <home>/gentle-ai         GSLite configuration",
		"    <home>/runtime/pi-rust   pinned pi-rust binaries, downloaded on first use",
		"    <home>/channel.json      GSLite upgrade channel (gslite upgrade)",
		"    <home>/main/gentle-ai    Gentle AI builds of the main channel",
		"",
		"Environment:",
		"  GSLITE_PI_RUST_BIN  absolute path to an existing pi-rust binary; skips provisioning",
		"",
	].join("\n");
}

interface ChildLike {
	on(event: string, listener: (...args: any[]) => void): unknown;
}

interface SignalChild extends ChildLike {
	exitCode: number | null;
	signalCode?: string | null;
	kill(signal: string): unknown;
}

interface SignalProcess {
	stdin?: { isTTY?: boolean };
	on(event: string, listener: (...args: any[]) => void): unknown;
	off(event: string, listener: (...args: any[]) => void): unknown;
}

export interface PiRustOverrideChecks {
	isAbsolute(path: string): boolean;
	isRegularFile(path: string): boolean;
}

export function resolvePiRustOverride(override: string | undefined, checks: PiRustOverrideChecks): string | undefined {
	const value = override?.trim();
	if (!value) return undefined;
	if (!checks.isAbsolute(value) || !checks.isRegularFile(value)) {
		throw new Error(`GSLITE_PI_RUST_BIN must be an absolute path to an existing pi-rust binary (got ${JSON.stringify(value)})`);
	}
	return value;
}

// On a terminal Ctrl+C already reaches pi-rust through the process group, so
// the launcher only stays alive for it; other signals aimed at the launcher
// (and SIGINT without a terminal, e.g. an RPC host) are forwarded.
export function attachChildSignalForwarding(child: SignalChild, proc: SignalProcess = process as unknown as SignalProcess): () => void {
	const forward = (signal: string) => () => {
		if (child.exitCode === null && (child.signalCode === undefined || child.signalCode === null)) child.kill(signal);
	};
	const sigint = proc.stdin?.isTTY ? () => {} : forward("SIGINT");
	const sigterm = forward("SIGTERM");
	const sighup = forward("SIGHUP");
	proc.on("SIGINT", sigint);
	proc.on("SIGTERM", sigterm);
	proc.on("SIGHUP", sighup);
	const detach = () => {
		proc.off("SIGINT", sigint);
		proc.off("SIGTERM", sigterm);
		proc.off("SIGHUP", sighup);
	};
	child.on("exit", detach);
	child.on("error", detach);
	return detach;
}

export function spawnPiRustChild(
	spawn: (command: string, args: string[], options: { env: Env; stdio: "inherit"; shell: false }) => SignalChild,
	command: string,
	args: string[],
	options: { env: Env; stdio: "inherit" },
	proc: SignalProcess = process as unknown as SignalProcess,
): SignalChild {
	const child = spawn(command, args, { env: options.env, stdio: options.stdio, shell: false });
	attachChildSignalForwarding(child, proc);
	return child;
}

interface Writer {
	write(text: string): unknown;
}

export interface GsliteDeps {
	version: string;
	piRustVersion: string;
	packageRoot: string;
	env: Env;
	homeDir: string;
	// Read/write <home>/config.json; `home` is the GSLite state root. A missing,
	// malformed or unknown file reads as undefined.
	readHomePreference(home: string): GslitePersistedHome | undefined | Promise<GslitePersistedHome | undefined>;
	writeHomePreference(home: string, mode: GslitePersistedHome): void | Promise<void>;
	// Filesystem used only by `home import-pi`.
	importFs: GsliteImportFs;
	// The text of agentSettingsPath(agentDir), read only for a linked session;
	// undefined when it is missing or not a regular file.
	readAgentSettings(agentDir: string): string | undefined | Promise<string | undefined>;
	// The text of agentNpmPackageManifestPath(agentDir, name), read only to
	// confirm a declared package is installed; undefined when missing or not a
	// regular file.
	readAgentPackageManifest(agentDir: string, name: string): string | undefined | Promise<string | undefined>;
	prepareLayout(layout: GsliteLayout): void | Promise<void>;
	ensurePiRust(layout: GsliteLayout): Promise<string>;
	upgradePiRust(layout: GsliteLayout, version?: string): Promise<{ version: string; previousVersion?: string; binaryPath: string; changed: boolean }>;
	// `gslite upgrade`: reinstalls GSLite along the channel (lib/gslite-upgrade.ts).
	upgradeGslite(layout: GsliteLayout, channel: GsliteChannel): Promise<GsliteUpgradeResult>;
	spawn(command: string, args: string[], options: { env: Env; stdio: "inherit" }): ChildLike;
	stdout: Writer;
	stderr: Writer;
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function waitForChild(child: ChildLike, command: string, stderr: Writer): Promise<number> {
	return new Promise((resolve) => {
		let settled = false;
		const settle = (code: number) => {
			if (settled) return;
			settled = true;
			resolve(code);
		};
		child.on("error", (error: unknown) => {
			stderr.write(`gslite: failed to start pi-rust (${command}): ${message(error)}\n`);
			settle(1);
		});
		child.on("exit", (code: number | null, signal: string | null) => {
			if (typeof code === "number") return settle(code);
			const number = signal ? (constants.signals as Record<string, number | undefined>)[signal] : undefined;
			settle(number === undefined ? 1 : 128 + number);
		});
	});
}

function pathsOverlap(source: string, target: string, sep: string = nodePath.sep): boolean {
	if (source === target) return true;
	const sourcePrefix = source.endsWith(sep) ? source : `${source}${sep}`;
	const targetPrefix = target.endsWith(sep) ? target : `${target}${sep}`;
	return target.startsWith(sourcePrefix) || source.startsWith(targetPrefix);
}

// Source: the user's Pi agent home; target: the isolated <home>/agent. The
// persisted home mode does not matter and nothing else is prepared.
function runImportPi(dryRun: boolean, deps: GsliteDeps): number {
	let source: string;
	let target: string;
	try {
		source = resolveUserPiHome(deps.env, deps.homeDir);
		target = gsliteLayout(resolveGsliteHome(deps.env, deps.homeDir)).agentDir;
		const canonicalSource = deps.importFs.canonicalPath(source);
		const canonicalTarget = deps.importFs.canonicalPath(target);
		if (canonicalSource === canonicalTarget) {
			deps.stderr.write(`gslite: home import-pi source and target are the same directory (${target}); nothing was imported\n`);
			return 1;
		}
		if (pathsOverlap(canonicalSource, canonicalTarget)) {
			deps.stderr.write(`gslite: home import-pi source and target overlap (${source} and ${target}); nothing was imported\n`);
			return 1;
		}
	} catch (error) {
		deps.stderr.write(`gslite: ${message(error)}\n`);
		return 1;
	}
	const items = importPiHome(source, target, deps.importFs, dryRun);
	deps.stdout.write(piImportReport(source, target, items, dryRun));
	const failed = items.filter((item) => item.status === "failed").length;
	if (failed === 0) return 0;
	deps.stderr.write(`gslite: home import-pi failed for ${failed} item(s); items already copied were kept\n`);
	return 1;
}

// A linked Pi home whose settings declare npm gentle-pi loads that package
// itself; injecting GSLite too would register every shared skill, prompt and
// theme twice (issue #24), so the launch defers to the home's package. Any
// doubt keeps the injection, so a session is never left without the package:
// an explicit --no-extensions, options on the entry, or a declared package
// that is not installed where pi-rust loads it from.
async function injectsPackage(layout: GsliteLayout, args: readonly string[], deps: GsliteDeps): Promise<boolean> {
	if (layout.mode !== "link" || isPiRustSubcommand(args) || disablesExtensionDiscovery(args)) return true;
	const settingsPath = agentSettingsPath(layout.agentDir);
	let text: string | undefined;
	try {
		text = await deps.readAgentSettings(layout.agentDir);
	} catch (error) {
		deps.stderr.write(`gslite: could not read ${settingsPath} (${message(error)}); injecting the GSLite package\n`);
		return true;
	}
	const declaration = gentlePiDeclaration(text);
	if (declaration === "uncertain") {
		deps.stderr.write(`gslite: ${settingsPath} declares npm:gentle-pi with package options GSLite cannot confirm load all of it; injecting the GSLite package, so Pi may report resource name collisions\n`);
	}
	if (declaration !== "declared") return true;
	const manifestPath = agentNpmPackageManifestPath(layout.agentDir, GENTLE_PI_PACKAGE);
	let manifest: string | undefined;
	try {
		manifest = await deps.readAgentPackageManifest(layout.agentDir, GENTLE_PI_PACKAGE);
	} catch (error) {
		deps.stderr.write(`gslite: could not read ${manifestPath} (${message(error)}); injecting the GSLite package\n`);
		return true;
	}
	if (isInstalledManifest(manifest, GENTLE_PI_PACKAGE)) return false;
	deps.stderr.write(`gslite: ${settingsPath} declares npm:gentle-pi, but ${manifestPath} is not an installed gentle-pi package; injecting the GSLite package\n`);
	return true;
}

export async function runGslite(argv: readonly string[], deps: GsliteDeps): Promise<number> {
	const command = parseGsliteArgs(argv);
	if (command.kind === "help") {
		deps.stdout.write(helpText(deps.version, deps.piRustVersion));
		return 0;
	}
	if (command.kind === "version") {
		deps.stdout.write(versionText(deps.version, deps.piRustVersion));
		return 0;
	}
	if (command.kind === "update-deferred") {
		deps.stderr.write("gslite: unsupported update request. Use 'gslite update [version]' for pi-rust, 'gslite update --extensions' for extensions, or 'gslite upgrade' for GSLite.\n");
		return 1;
	}
	if (command.kind === "usage-error") {
		deps.stderr.write(`gslite: ${command.message}\n`);
		return 1;
	}
	if (command.kind === "home-import-pi") return runImportPi(command.dryRun, deps);
	if (command.kind === "home-set") {
		try {
			const home = resolveGsliteHome(deps.env, deps.homeDir);
			await deps.writeHomePreference(home, command.mode);
			const selected = resolveGsliteLayout({ mode: command.mode }, deps.env, deps.homeDir);
			deps.stdout.write(`${selected.mode} ${selected.agentDir}\n`);
			return 0;
		} catch (error) {
			deps.stderr.write(`gslite: ${message(error)}\n`);
			return 1;
		}
	}
	let layout: GsliteLayout;
	try {
		const stateRoot = resolveGsliteHome(deps.env, deps.homeDir);
		let persisted: GslitePersistedHome | undefined;
		if (!command.home) {
			try {
				persisted = await deps.readHomePreference(stateRoot);
			} catch (error) {
				// A missing or unreadable config is no preference; never block a launch.
				deps.stderr.write(`gslite: could not read saved home preference (${message(error)}); using isolated home\n`);
				persisted = undefined;
			}
		}
		layout = resolveGsliteLayout(resolveHomeChoice(command.home, persisted), deps.env, deps.homeDir);
		if (command.kind === "home-show") {
			deps.stdout.write(`${layout.mode} ${layout.agentDir}\n`);
			return 0;
		}
		await deps.prepareLayout(layout);
	} catch (error) {
		deps.stderr.write(`gslite: ${message(error)}\n`);
		return 1;
	}
	if (command.kind === "update-pi-rust") {
		try {
			const result = await deps.upgradePiRust(layout, command.version);
			deps.stdout.write(`gslite: pi-rust ${result.version} is now active at ${result.binaryPath}\n`);
			return 0;
		} catch (error) {
			deps.stderr.write(`gslite: ${message(error)}\n`);
			return 1;
		}
	}
	if (command.kind === "upgrade-gslite") {
		try {
			const result = await deps.upgradeGslite(layout, command.channel);
			for (const line of result.lines) deps.stdout.write(`gslite: ${line}\n`);
			return 0;
		} catch (error) {
			deps.stderr.write(`gslite: ${message(error)}\n`);
			return 1;
		}
	}
	let piRustBin: string;
	try {
		piRustBin = await deps.ensurePiRust(layout);
	} catch (error) {
		deps.stderr.write(`gslite: ${message(error)}\n`);
		return 1;
	}
	if (command.kind === "setup") {
		deps.stdout.write(`gslite: pi-rust ${deps.piRustVersion} ready at ${piRustBin}\n`);
		return 0;
	}
	const injectPackage = await injectsPackage(layout, command.args, deps);
	const env = buildGsliteEnv(deps.env, layout, { packageRoot: deps.packageRoot, piRustBin, userHomeDir: deps.homeDir, injectPackage });
	const invocation = gsliteInvocation(deps.packageRoot, piRustBin, command.args, injectPackage);
	let child: ChildLike;
	try {
		child = deps.spawn(invocation.command, invocation.args, { env, stdio: "inherit" });
	} catch (error) {
		deps.stderr.write(`gslite: failed to start pi-rust (${invocation.command}): ${message(error)}\n`);
		return 1;
	}
	return waitForChild(child, invocation.command, deps.stderr);
}
