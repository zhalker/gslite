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

// Directories the launcher may create before a launch.
export function gsliteOwnedDirs(layout: GsliteLayout): string[] {
	return layout.ownsAgentDir ? [layout.home, layout.agentDir, layout.configDir] : [layout.home, layout.configDir];
}

export interface GsliteEnvOptions {
	packageRoot: string;
	piRustBin: string;
	userHomeDir: string;
	path?: PathFlavor;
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
	env[CHILD_PACKAGE_INJECTION_ENV] = encodeChildPackageInjection({ noExtensions: false, extensionPaths: [options.packageRoot] });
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

export function gsliteInvocation(packageRoot: string, piRustBin: string, args: readonly string[]): { command: string; args: string[] } {
	if (isPiRustSubcommand(args)) return { command: piRustBin, args: [...args] };
	return { command: piRustBin, args: ["--extension", packageRoot, ...args] };
}

// `home` is present only when a leading home flag was given.
export type GsliteCommand = (
	| { kind: "help" }
	| { kind: "version" }
	| { kind: "setup" }
	| { kind: "upgrade"; version?: string }
	| { kind: "update-deferred" }
	| { kind: "home-show" }
	| { kind: "run"; args: string[] }
) & { home?: GsliteHomeChoice } | { kind: "home-set"; mode: GslitePersistedHome } | { kind: "usage-error"; message: string };

const HOME_USAGE = "Usage: gslite home [link|isolated]";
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
			const dir = (arg === "--home" ? argv[++index] : arg.slice("--home=".length))?.trim();
			if (!dir) return { error: HOME_FLAG_MISSING };
			if (!path.isAbsolute(dir)) return { error: `--home must be an absolute path (got ${JSON.stringify(dir)})` };
			home = { mode: "path", dir };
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
	return { ...command, home: parsed.home };
}

function parseHomeCommand(argv: readonly string[]): GsliteCommand {
	if (argv.length === 1) return { kind: "home-show" };
	const action = argv[1];
	if (argv.length === 2 && (action === "--help" || action === "-h")) return { kind: "help" };
	if (argv.length === 2 && (action === "link" || action === "isolated")) return { kind: "home-set", mode: action };
	return { kind: "usage-error", message: HOME_USAGE };
}

function parseLauncherCommand(argv: readonly string[]): GsliteCommand {
	const first = argv[0];
	if (first === "--help" || first === "-h") return { kind: "help" };
	if (first === "--version" || first === "-v") return { kind: "version" };
	if (argv.length === 1 && first === "setup") return { kind: "setup" };
	if (first === "home") return parseHomeCommand(argv);
	if (first === "upgrade" && argv[1] === "--help") return { kind: "help" };
	if (first === "upgrade") {
		if (argv.length > 2) return { kind: "usage-error", message: "Usage: gslite upgrade [version]" };
		return argv[1] === undefined ? { kind: "upgrade" } : { kind: "upgrade", version: argv[1] };
	}
	if (first === "update" && !isExtensionUpdate(argv)) return { kind: "update-deferred" };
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
		"  gslite --mode rpc          run pi-rust in RPC mode",
		"  gslite setup               provision the pinned pi-rust binary and exit",
		"  gslite upgrade [version]   install the latest (or chosen) pi-rust release",
		"  gslite extensions ...      list/install/remove/enable/disable extensions",
		"  gslite update --extensions update installed extensions",
		"  gslite --help | -h         show this help",
		"  gslite --version | -v      show the GSLite and pi-rust versions",
		"",
		"Home:",
		`  ${GSLITE_HOME_ENV}  state directory (absolute path); default ~/.gslite`,
		"    <home>/config.json       saved home mode (gslite home link|isolated)",
		"    <home>/agent             agent state (sessions, settings, auth)",
		"    <home>/gentle-ai         GSLite configuration",
		"    <home>/runtime/pi-rust   pinned pi-rust binaries, downloaded on first use",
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
	prepareLayout(layout: GsliteLayout): void | Promise<void>;
	ensurePiRust(layout: GsliteLayout): Promise<string>;
	upgradePiRust(layout: GsliteLayout, version?: string): Promise<{ version: string; previousVersion?: string; binaryPath: string; changed: boolean }>;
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
		deps.stderr.write("gslite: updating the GSLite package is not available yet; reinstall it with pnpm. Use 'gslite upgrade' for pi-rust and 'gslite update --extensions' for extensions.\n");
		return 1;
	}
	if (command.kind === "usage-error") {
		deps.stderr.write(`gslite: ${command.message}\n`);
		return 1;
	}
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
		const persisted = command.home ? undefined : await deps.readHomePreference(resolveGsliteHome(deps.env, deps.homeDir));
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
	if (command.kind === "upgrade") {
		try {
			const result = await deps.upgradePiRust(layout, command.version);
			deps.stdout.write(`gslite: pi-rust ${result.version} is now active at ${result.binaryPath}\n`);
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
	const env = buildGsliteEnv(deps.env, layout, { packageRoot: deps.packageRoot, piRustBin, userHomeDir: deps.homeDir });
	const invocation = gsliteInvocation(deps.packageRoot, piRustBin, command.args);
	let child: ChildLike;
	try {
		child = deps.spawn(invocation.command, invocation.args, { env, stdio: "inherit" });
	} catch (error) {
		deps.stderr.write(`gslite: failed to start pi-rust (${invocation.command}): ${message(error)}\n`);
		return 1;
	}
	return waitForChild(child, invocation.command, deps.stderr);
}
