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

export interface GsliteLayout {
	home: string;
	agentDir: string;
	configDir: string;
	runtimeDir: string;
}

export function resolveGsliteHome(env: Env, homeDir: string, path: PathFlavor = nodePath): string {
	const override = env[GSLITE_HOME_ENV]?.trim();
	if (!override) return path.join(homeDir, ".gslite");
	if (!path.isAbsolute(override)) throw new Error(`${GSLITE_HOME_ENV} must be an absolute path (got ${JSON.stringify(override)})`);
	return override;
}

export function gsliteLayout(home: string, path: PathFlavor = nodePath): GsliteLayout {
	return {
		home,
		agentDir: path.join(home, "agent"),
		configDir: path.join(home, "gentle-ai"),
		runtimeDir: path.join(home, "runtime", "pi-rust"),
	};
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
	const userPiHome = baseEnv.GENTLE_SHELL_USER_PI_HOME || baseEnv.PI_CODING_AGENT_DIR || path.join(options.userHomeDir, ".pi", "agent");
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

export type GsliteCommand =
	| { kind: "help" }
	| { kind: "version" }
	| { kind: "setup" }
	| { kind: "upgrade"; version?: string }
	| { kind: "update-deferred" }
	| { kind: "usage-error"; message: string }
	| { kind: "run"; args: string[] };

function isExtensionUpdate(argv: readonly string[]): boolean {
	const rest = argv.slice(1);
	if (rest.length === 0) return false;
	if (rest.some((arg) => arg === "--help" || arg === "-h")) return true;
	if (rest.some((arg) => arg === "--self" || arg === "--all" || arg === "--models" || arg === "self" || arg === "pi")) return false;
	if (rest.includes("--extensions") || rest.includes("--extension")) return true;
	return rest.some((arg) => !arg.startsWith("-"));
}

export function parseGsliteArgs(argv: readonly string[]): GsliteCommand {
	const first = argv[0];
	if (first === "--help" || first === "-h") return { kind: "help" };
	if (first === "--version" || first === "-v") return { kind: "version" };
	if (argv.length === 1 && first === "setup") return { kind: "setup" };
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
	let layout: GsliteLayout;
	try {
		layout = gsliteLayout(resolveGsliteHome(deps.env, deps.homeDir));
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
