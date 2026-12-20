import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, copyFileSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import {
	GENTLE_AI_WINDOWS_MINIMUM_GO_VERSION,
	GENTLE_AI_WINDOWS_SOURCE_MODULE,
	GENTLE_AI_WINDOWS_SOURCE_PACKAGE_PATH,
	isGentleAiWindowsGoVersionSupported,
} from "../scripts/gentle-ai-installer.mjs";
import { gentleAiDevBinaryRegistrationPath, registerGentleAiDevBinary, resolveGentleAiDevBinaryOverride, unregisterGentleAiDevBinary, type GentleAiDevBinaryEnvironment } from "./gentle-ai-binary.ts";
import type { GsliteChannel, GsliteLayout, GsliteUpgradeResult } from "./gslite-launcher.ts";

// `gslite upgrade [--channel release|main]` (see docs/standalone.md): updates the
// GSLite package itself. The release channel reinstalls the latest published
// GSLite (npm first, then the GitHub release tag, then the latest main commit)
// with the package manager that owns the global install; its postinstall
// provisions the pinned Gentle AI. The main channel installs GSLite main and
// builds Gentle AI main through the Go SumDB, registered as the GSLite-isolated
// dev binary. Network and process access are injected so the logic stays
// testable; bin/gslite.mjs wires the real ones.

export const GSLITE_PACKAGE_NAME = "@zhalker/gslite";
export const GSLITE_REPOSITORY = "zhalker/gslite";
export const GENTLE_AI_REPOSITORY = "Gentleman-Programming/gentle-ai";
export const GSLITE_NPM_LATEST_URL = "https://registry.npmjs.org/@zhalker%2Fgslite/latest";
export const GSLITE_GITHUB_RELEASE_URL = `https://api.github.com/repos/${GSLITE_REPOSITORY}/releases/latest`;
export const GSLITE_CHANNEL_FILE = "channel.json";
export const GSLITE_CHANNEL_SCHEMA = "gslite.channel/v1";
export const GENTLE_AI_MAIN_MODULE: string = GENTLE_AI_WINDOWS_SOURCE_MODULE;
export const GENTLE_AI_MAIN_PACKAGE: string = GENTLE_AI_WINDOWS_SOURCE_PACKAGE_PATH;
export const GENTLE_AI_MAIN_MINIMUM_GO_VERSION: string = GENTLE_AI_WINDOWS_MINIMUM_GO_VERSION;

export function githubMainCommitUrl(repository: string): string {
	return `https://api.github.com/repos/${repository}/commits/main`;
}

const USER_AGENT = "gslite-upgrade";
const NPM_HEADERS = Object.freeze({ Accept: "application/json", "User-Agent": USER_AGENT });
const GITHUB_JSON_HEADERS = Object.freeze({ Accept: "application/vnd.github+json", "User-Agent": USER_AGENT });
const GITHUB_SHA_HEADERS = Object.freeze({ Accept: "application/vnd.github.sha", "User-Agent": USER_AGENT });
const COMMIT = /^[0-9a-f]{40}$/;
const STABLE_VERSION = /^\d+\.\d+\.\d+$/;
// A tag goes into a package spec and a command line, so only plain tag characters.
const RELEASE_TAG = /^[0-9A-Za-z][0-9A-Za-z._+-]*$/;
const INSTALL_TIMEOUT_MS = 20 * 60_000;
const GO_BUILD_TIMEOUT_MS = 45 * 60_000;
const PROBE_TIMEOUT_MS = 2 * 60_000;
const OUTPUT_TAIL_LINES = 15;
const OUTPUT_TAIL_CHARS = 2000;

type Env = Record<string, string | undefined>;
type PathFlavor = typeof nodePath.posix;

export interface UpgradeCommandOptions {
	cwd: string;
	env: Env;
	timeoutMs: number;
	// npm and pnpm are .cmd shims on Windows and need a shell there.
	shell: boolean;
}

export interface UpgradeCommandResult {
	code: number | null;
	stdout: string;
	stderr: string;
}

export type UpgradeRunCommand = (command: string, args: readonly string[], options: UpgradeCommandOptions) => Promise<UpgradeCommandResult>;
// Resolves the response body of a 2xx response; anything else rejects.
export type UpgradeFetchText = (url: string, headers: Readonly<Record<string, string>>) => Promise<string>;

export interface GsliteUpgradeOptions {
	layout: GsliteLayout;
	channel: GsliteChannel;
	packageRoot: string;
	env: Env;
	homeDir: string;
	platform?: string;
	fetchText: UpgradeFetchText;
	runCommand: UpgradeRunCommand;
	tempDir?: string;
	log?: (message: string) => void;
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function pathFor(platform: string): PathFlavor {
	return platform === "win32" ? nodePath.win32 : nodePath.posix;
}

function shortCommit(commit: string): string {
	return commit.slice(0, 12);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonRecord(text: string, origin: string): Record<string, unknown> {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new Error(`${origin} did not return valid JSON`);
	}
	if (!isRecord(value)) throw new Error(`${origin} did not return a JSON object`);
	return value;
}

function errorCode(error: unknown): string | undefined {
	return isRecord(error) && typeof error.code === "string" ? error.code : undefined;
}

// ---- channel state: <GSLITE_HOME>/channel.json ----

export type GsliteChannelState = { channel: "release" } | { channel: "main"; gsliteCommit: string; gentleAiCommit: string };

export function gsliteChannelPath(home: string): string {
	return nodePath.join(home, GSLITE_CHANNEL_FILE);
}

export function gsliteChannelText(state: GsliteChannelState): string {
	const record = state.channel === "main"
		? { schema: GSLITE_CHANNEL_SCHEMA, channel: "main", gsliteCommit: state.gsliteCommit, gentleAiCommit: state.gentleAiCommit }
		: { schema: GSLITE_CHANNEL_SCHEMA, channel: "release" };
	return `${JSON.stringify(record)}\n`;
}

// A missing file is the release channel; anything malformed fails closed.
export function parseGsliteChannelState(text: string | undefined, origin: string): GsliteChannelState {
	if (text === undefined) return { channel: "release" };
	const malformed = (reason: string) => new Error(`${origin} ${reason}; fix or delete it (a missing file means the release channel), then rerun 'gslite upgrade'`);
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw malformed("is not valid JSON");
	}
	if (!isRecord(value)) throw malformed("must be a JSON object");
	if (value.schema !== GSLITE_CHANNEL_SCHEMA) throw malformed(`must declare schema ${GSLITE_CHANNEL_SCHEMA}`);
	const keys = Object.keys(value).sort().join(",");
	if (value.channel === "release" && keys === "channel,schema") return { channel: "release" };
	if (value.channel === "main" && keys === "channel,gentleAiCommit,gsliteCommit,schema" && typeof value.gsliteCommit === "string" && COMMIT.test(value.gsliteCommit) && typeof value.gentleAiCommit === "string" && COMMIT.test(value.gentleAiCommit)) {
		return { channel: "main", gsliteCommit: value.gsliteCommit, gentleAiCommit: value.gentleAiCommit };
	}
	throw malformed(`must record channel "release", or channel "main" with 40-hex gsliteCommit and gentleAiCommit`);
}

export function readGsliteChannelState(home: string): GsliteChannelState {
	const path = gsliteChannelPath(home);
	let text: string | undefined;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if (errorCode(error) !== "ENOENT") throw new Error(`could not read ${path}: ${message(error)}`);
		text = undefined;
	}
	return parseGsliteChannelState(text, path);
}

// Temp file beside the target, then rename.
export function writeFileAtomic(path: string, text: string): void {
	mkdirSync(nodePath.dirname(path), { recursive: true, mode: 0o700 });
	const temp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	let fd: number | undefined;
	try {
		fd = openSync(temp, "wx", 0o600);
		writeFileSync(fd, text);
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		renameSync(temp, path);
	} catch (error) {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {}
		}
		try {
			unlinkSync(temp);
		} catch {}
		throw error;
	}
}

export function writeGsliteChannelState(home: string, state: GsliteChannelState): void {
	writeFileAtomic(gsliteChannelPath(home), gsliteChannelText(state));
}

// ---- release and commit resolution ----

export interface GsliteReleaseTarget {
	source: "npm" | "github-release" | "github-commit";
	ref: string;
	spec: string;
}

export async function resolveGithubMainCommit(fetchText: UpgradeFetchText, repository: string): Promise<string> {
	const url = githubMainCommitUrl(repository);
	const commit = (await fetchText(url, GITHUB_SHA_HEADERS)).trim().toLowerCase();
	if (!COMMIT.test(commit)) throw new Error(`${url} did not return a 40-hex commit SHA`);
	return commit;
}

// npm registry, then the GitHub latest release tag, then the latest main
// commit. Each answer is validated before it becomes a package spec.
export async function resolveLatestGsliteRelease(fetchText: UpgradeFetchText): Promise<GsliteReleaseTarget> {
	const failures: string[] = [];
	try {
		const version = parseJsonRecord(await fetchText(GSLITE_NPM_LATEST_URL, NPM_HEADERS), "the npm registry").version;
		if (typeof version === "string" && STABLE_VERSION.test(version)) return { source: "npm", ref: version, spec: `${GSLITE_PACKAGE_NAME}@${version}` };
		failures.push(`npm registry: no stable version (got ${JSON.stringify(version ?? null)})`);
	} catch (error) {
		failures.push(`npm registry: ${message(error)}`);
	}
	try {
		const tag = parseJsonRecord(await fetchText(GSLITE_GITHUB_RELEASE_URL, GITHUB_JSON_HEADERS), "the GitHub latest release").tag_name;
		if (typeof tag === "string" && RELEASE_TAG.test(tag)) return { source: "github-release", ref: tag, spec: `github:${GSLITE_REPOSITORY}#${tag}` };
		failures.push(`GitHub latest release: no usable tag_name (got ${JSON.stringify(tag ?? null)})`);
	} catch (error) {
		failures.push(`GitHub latest release: ${message(error)}`);
	}
	try {
		const commit = await resolveGithubMainCommit(fetchText, GSLITE_REPOSITORY);
		return { source: "github-commit", ref: commit, spec: `github:${GSLITE_REPOSITORY}#${commit}` };
	} catch (error) {
		failures.push(`GitHub main commit: ${message(error)}`);
	}
	throw new Error(`could not resolve the latest GSLite release; nothing was installed (${failures.join("; ")})`);
}

// ---- install owner ----

export type GsliteInstallOwner = "pnpm" | "npm";

export interface GsliteInstallOwnerInput {
	// The real (symlink-resolved) package root of the running GSLite.
	packageRoot: string;
	platform: string;
	env: Env;
	homeDir: string;
	// The real `npm root -g`, when known.
	npmGlobalRoot?: string;
}

// PNPM_HOME when absolute, else pnpm's platform default.
export function pnpmHomeDir(env: Env, homeDir: string, platform: string): string {
	const path = pathFor(platform);
	const configured = env.PNPM_HOME?.trim();
	if (configured && path.isAbsolute(configured)) return configured;
	if (platform === "win32") {
		const localAppData = env.LOCALAPPDATA?.trim();
		return path.join(localAppData && path.isAbsolute(localAppData) ? localAppData : path.join(homeDir, "AppData", "Local"), "pnpm");
	}
	if (platform === "darwin") return path.join(homeDir, "Library", "pnpm");
	const dataHome = env.XDG_DATA_HOME?.trim();
	return path.join(dataHome && path.isAbsolute(dataHome) ? dataHome : path.join(homeDir, ".local", "share"), "pnpm");
}

function comparable(path: PathFlavor, value: string, platform: string): string {
	const resolved = path.resolve(value);
	return platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isInside(path: PathFlavor, parent: string, child: string, platform: string): boolean {
	const relative = path.relative(comparable(path, parent, platform), comparable(path, child, platform));
	return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

// Which package manager owns this global GSLite install, or undefined (for
// example a linked source checkout). Pure: callers pass resolved paths.
export function installOwner(input: GsliteInstallOwnerInput): GsliteInstallOwner | undefined {
	const path = pathFor(input.platform);
	if (input.npmGlobalRoot && comparable(path, input.packageRoot, input.platform) === comparable(path, path.join(input.npmGlobalRoot, ...GSLITE_PACKAGE_NAME.split("/")), input.platform)) return "npm";
	if (isInside(path, pnpmHomeDir(input.env, input.homeDir, input.platform), input.packageRoot, input.platform)) return "pnpm";
	return undefined;
}

export function gsliteInstallCommand(owner: GsliteInstallOwner, spec: string): { command: string; args: string[] } {
	if (owner === "pnpm") return { command: "pnpm", args: ["add", "-g", spec, `--allow-build=${GSLITE_PACKAGE_NAME}`] };
	return { command: "npm", args: ["install", "-g", spec] };
}

function realpathOr(path: string): string {
	try {
		return realpathSync.native(path);
	} catch {
		return path;
	}
}

function outputTail(result: UpgradeCommandResult): string {
	const text = (result.stderr.trim() || result.stdout.trim() || "no output").split(/\r?\n/).slice(-OUTPUT_TAIL_LINES).join("\n");
	return text.length > OUTPUT_TAIL_CHARS ? text.slice(-OUTPUT_TAIL_CHARS) : text;
}

async function runChecked(run: UpgradeRunCommand, command: string, args: readonly string[], options: UpgradeCommandOptions, label: string): Promise<UpgradeCommandResult> {
	let result: UpgradeCommandResult;
	try {
		result = await run(command, args, options);
	} catch (error) {
		throw new Error(`${label} could not run: ${message(error)}`);
	}
	if (result.code !== 0) throw new Error(`${label} failed (${result.code === null ? "terminated" : `exit ${result.code}`}):\n${outputTail(result)}`);
	return result;
}

interface UpgradeContext {
	options: GsliteUpgradeOptions;
	platform: string;
	// A private scratch directory in the system temp dir: package managers run
	// there so a project's packageManager pin never applies.
	scratch: string;
}

function managerOptions(context: UpgradeContext, timeoutMs: number): UpgradeCommandOptions {
	return { cwd: context.scratch, env: context.options.env, timeoutMs, shell: context.platform === "win32" };
}

async function npmGlobalRoot(context: UpgradeContext): Promise<string | undefined> {
	try {
		const result = await context.options.runCommand("npm", ["root", "-g"], managerOptions(context, PROBE_TIMEOUT_MS));
		const root = result.code === 0 ? result.stdout.trim().split(/\r?\n/).pop()?.trim() : undefined;
		return root && pathFor(context.platform).isAbsolute(root) ? realpathOr(root) : undefined;
	} catch {
		return undefined;
	}
}

async function detectInstallOwner(context: UpgradeContext): Promise<GsliteInstallOwner> {
	const { options, platform } = context;
	const base = { packageRoot: realpathOr(options.packageRoot), platform, env: options.env, homeDir: options.homeDir };
	let owner = installOwner(base) ?? installOwner({ ...base, env: { ...options.env, PNPM_HOME: realpathOr(pnpmHomeDir(options.env, options.homeDir, platform)) } });
	if (!owner) {
		const npmRoot = await npmGlobalRoot(context);
		if (npmRoot) owner = installOwner({ ...base, npmGlobalRoot: npmRoot });
	}
	if (!owner) {
		throw new Error(`cannot upgrade GSLite: ${base.packageRoot} is not a global pnpm or npm installation of ${GSLITE_PACKAGE_NAME} (for example a linked source checkout). Update a checkout with git, or install GSLite globally ('pnpm add -g ${GSLITE_PACKAGE_NAME}') and run 'gslite upgrade' from that install. Nothing was changed.`);
	}
	try {
		await runChecked(options.runCommand, owner, ["--version"], managerOptions(context, PROBE_TIMEOUT_MS), `${owner} --version`);
	} catch (error) {
		throw new Error(`cannot upgrade GSLite: it is installed with ${owner}, but ${owner} is not available on PATH (${message(error)}). Nothing was changed.`);
	}
	return owner;
}

async function installGslitePackage(context: UpgradeContext, owner: GsliteInstallOwner, spec: string): Promise<void> {
	const { command, args } = gsliteInstallCommand(owner, spec);
	context.options.log?.(`installing ${spec} with ${owner}`);
	await runChecked(context.options.runCommand, command, args, managerOptions(context, INSTALL_TIMEOUT_MS), `${command} ${args.join(" ")}`);
}

function isRegularFile(path: string): boolean {
	try {
		const details = lstatSync(path);
		return details.isFile() && !details.isSymbolicLink();
	} catch {
		return false;
	}
}

// PATH entries commonly hold symlinks (for example /usr/bin/go -> /opt/go).
// Generated artifacts still use isRegularFile so a symlink is never published.
function isDiscoverableFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

// Best effort: npm (and a node_modules-style pnpm global root) put the package
// at <root -g>/@zhalker/gslite. Where it is not found the postinstall result is
// reported as unverified; where it is found the pinned binary must be there.
async function verifyPostinstall(context: UpgradeContext, owner: GsliteInstallOwner): Promise<string> {
	const unverified = (reason: string) => `the package postinstall provisions its pinned Gentle AI (not verified: ${reason})`;
	let root: string | undefined;
	try {
		const result = await context.options.runCommand(owner, ["root", "-g"], managerOptions(context, PROBE_TIMEOUT_MS));
		root = result.code === 0 ? result.stdout.trim().split(/\r?\n/).pop()?.trim() : undefined;
	} catch {
		root = undefined;
	}
	if (!root) return unverified(`'${owner} root -g' failed`);
	const path = pathFor(context.platform);
	const installed = path.join(root, ...GSLITE_PACKAGE_NAME.split("/"));
	let installerSource: string;
	try {
		installerSource = readFileSync(path.join(installed, "scripts", "gentle-ai-installer.mjs"), "utf8");
	} catch {
		return unverified(`the installed package was not found under ${root}`);
	}
	const version = /export const INSTALLER_VERSION = "([0-9A-Za-z.+-]+)"/.exec(installerSource)?.[1];
	if (!version) return unverified("the installed package does not declare its Gentle AI pin");
	const binary = path.join(installed, ".gentle-ai", `v${version}`, context.platform === "win32" ? "gentle-ai.exe" : "gentle-ai");
	if (!isRegularFile(binary)) {
		const goNote = context.platform === "win32" ? ` (on Windows it builds from source and needs Go ${GENTLE_AI_MAIN_MINIMUM_GO_VERSION} or newer)` : "";
		throw new Error(`GSLite was installed, but its postinstall did not provision Gentle AI v${version} at ${binary}. Unset GENTLE_PI_SKIP_GENTLE_AI_INSTALL if it is set, then run 'node scripts/install-gentle-ai.mjs' from ${installed}${goNote}.`);
	}
	return `Gentle AI v${version} provisioned by the package postinstall at ${binary}`;
}

// ---- GSLite-isolated dev-binary registration ----

// GSLITE_HOME plus its config folder select <GSLITE_HOME>/gentle-ai/dev-binary.json
// (gentleAiDevBinaryRegistrationPath), never the user's Pi registration.
export function gsliteDevBinaryEnvironment(layout: GsliteLayout, env: Env, homeDir: string): GentleAiDevBinaryEnvironment {
	return { env: { ...env, GSLITE_HOME: layout.home, GENTLE_SHELL_CONFIG_HOME: layout.configDir }, home: homeDir };
}

export function gsliteMainBinariesDir(home: string): string {
	return nodePath.join(home, "main", "gentle-ai");
}

// Removes the registration only when it names a binary the main channel built
// under <GSLITE_HOME>/main/gentle-ai; any other registration is the user's.
export function removeOwnedMainOverride(layout: GsliteLayout, env: Env, homeDir: string, platform: string = process.platform): "removed" | "kept" | "none" {
	const environment = gsliteDevBinaryEnvironment(layout, env, homeDir);
	const registrationPath = gentleAiDevBinaryRegistrationPath(environment);
	let text: string;
	try {
		text = readFileSync(registrationPath, "utf8");
	} catch (error) {
		if (errorCode(error) === "ENOENT") return "none";
		throw new Error(`could not read ${registrationPath}: ${message(error)}`);
	}
	let registered: unknown;
	try {
		const parsed: unknown = JSON.parse(text);
		registered = isRecord(parsed) ? parsed.path : undefined;
	} catch {
		return "kept";
	}
	if (typeof registered !== "string" || !isInside(pathFor(platform), gsliteMainBinariesDir(layout.home), registered, platform)) return "kept";
	unregisterGentleAiDevBinary(environment);
	return "removed";
}

// ---- release channel ----

const SOURCE_LABEL: Record<GsliteReleaseTarget["source"], string> = {
	npm: "the npm registry",
	"github-release": "the GitHub latest release",
	"github-commit": "the latest GitHub main commit (no release published)",
};

async function upgradeRelease(context: UpgradeContext): Promise<GsliteUpgradeResult> {
	const { options, platform } = context;
	const owner = await detectInstallOwner(context);
	options.log?.("resolving the latest GSLite release");
	const target = await resolveLatestGsliteRelease(options.fetchText);
	await installGslitePackage(context, owner, target.spec);
	const lines = [`GSLite upgraded to ${target.spec} with ${owner} (release channel, from ${SOURCE_LABEL[target.source]})`];
	const override = removeOwnedMainOverride(options.layout, options.env, options.homeDir, platform);
	if (override === "removed") lines.push("removed the main-channel Gentle AI override; the pinned Gentle AI is active again");
	else if (override === "kept") lines.push(`kept the dev-binary registration at ${gentleAiDevBinaryRegistrationPath(gsliteDevBinaryEnvironment(options.layout, options.env, options.homeDir))}: it was not created by the main channel`);
	writeGsliteChannelState(options.layout.home, { channel: "release" });
	lines.push(await verifyPostinstall(context, owner));
	return { channel: "release", lines };
}

// ---- main channel: Gentle AI from source through the Go SumDB ----

export function findExecutableOnPath(name: string, env: Env, platform: string, isFile: (path: string) => boolean = isDiscoverableFile): string | undefined {
	const path = pathFor(platform);
	const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === "PATH");
	const file = platform === "win32" ? `${name}.exe` : name;
	for (const directory of (key ? env[key] ?? "" : "").split(path.delimiter)) {
		if (!directory || !path.isAbsolute(directory)) continue;
		const candidate = path.join(directory, file);
		if (isFile(candidate)) return candidate;
	}
	return undefined;
}

// "go version go1.25.10 linux/amd64" -> "go1.25.10"; prereleases are rejected.
export function parseGoVersionOutput(output: string): string | undefined {
	return /^go version (go\d+\.\d+\.\d+)(?:\s|$)/.exec(output.trim())?.[1];
}

const PASSTHROUGH_NETWORK_ENV = ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR"];

// Only Go's own pinned settings, private build directories and a minimal PATH
// (plus network proxy settings): no user GOFLAGS, GOPROXY, GONOSUMDB, toolchain
// switching or cgo.
export function sealedGoEnvironment(goPath: string, buildDirectory: string, platform: string, env: Env = {}): Env {
	const path = pathFor(platform);
	const temp = path.join(buildDirectory, "tmp");
	const network: Env = {};
	for (const name of PASSTHROUGH_NETWORK_ENV) if (env[name]) network[name] = env[name];
	const sealed: Env = {
		...network,
		GOENV: "off", GOFLAGS: "", GOWORK: "off", GOTOOLCHAIN: "local", GOSUMDB: "sum.golang.org",
		GONOSUMDB: "", GOPRIVATE: "", GONOPROXY: "", GOINSECURE: "", GOPROXY: "https://proxy.golang.org", CGO_ENABLED: "0",
		GOBIN: path.join(buildDirectory, "gobin"), GOPATH: path.join(buildDirectory, "gopath"),
		GOMODCACHE: path.join(buildDirectory, "gomodcache"), GOCACHE: path.join(buildDirectory, "gocache"),
		TEMP: temp, TMP: temp, TMPDIR: temp, HOME: buildDirectory,
	};
	if (platform === "win32") {
		const configured = env.SystemRoot || env.SYSTEMROOT;
		const systemRoot = configured && path.isAbsolute(configured) ? configured : "C:\\Windows";
		return {
			...sealed,
			USERPROFILE: buildDirectory,
			SystemRoot: systemRoot, WINDIR: systemRoot, ComSpec: path.join(systemRoot, "System32", "cmd.exe"), PATHEXT: ".COM;.EXE;.BAT;.CMD",
			PATH: [path.dirname(goPath), path.join(systemRoot, "System32"), systemRoot].join(";"),
		};
	}
	return { ...sealed, PATH: [path.dirname(goPath), "/usr/local/bin", "/usr/bin", "/bin"].join(":") };
}

async function resolveGoToolchain(context: UpgradeContext): Promise<string> {
	const { options, platform } = context;
	const requirement = `the main channel builds Gentle AI from source and needs Go ${GENTLE_AI_MAIN_MINIMUM_GO_VERSION} or newer on PATH`;
	const goPath = findExecutableOnPath("go", options.env, platform);
	if (!goPath) throw new Error(`${requirement}; install Go and rerun 'gslite upgrade --channel main'. Nothing was changed.`);
	let output: string;
	try {
		const result = await runChecked(options.runCommand, goPath, ["version"], { cwd: context.scratch, env: sealedGoEnvironment(goPath, context.scratch, platform, options.env), timeoutMs: PROBE_TIMEOUT_MS, shell: false }, `${goPath} version`);
		output = result.stdout.trim();
	} catch (error) {
		throw new Error(`${requirement}; ${message(error)}. Nothing was changed.`);
	}
	const version = parseGoVersionOutput(output);
	if (!version || !isGentleAiWindowsGoVersionSupported(version)) throw new Error(`${requirement}; found ${JSON.stringify(output || "no version")} at ${goPath}. Nothing was changed.`);
	return goPath;
}

// `go version -m` must embed the main package and the module at the resolved version.
function assertGoBuildMetadata(output: string, version: string): void {
	let path: string | undefined;
	let module: string[] | undefined;
	for (const line of output.split(/\r?\n/)) {
		const fields = line.trim().split(/\s+/);
		if (fields[0] === "path") path = fields[1];
		else if (fields[0] === "mod") module = fields.slice(1);
	}
	if (path !== GENTLE_AI_MAIN_PACKAGE || module?.[0] !== GENTLE_AI_MAIN_MODULE || module?.[1] !== version) {
		throw new Error(`the built binary does not embed ${GENTLE_AI_MAIN_MODULE} ${version} (go version -m reported path ${JSON.stringify(path ?? null)}, module ${JSON.stringify(module?.slice(0, 2).join(" ") ?? null)})`);
	}
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export interface GentleAiMainBuildInput {
	home: string;
	commit: string;
	goPath: string;
	platform: string;
	env: Env;
	runCommand: UpgradeRunCommand;
	log?: (message: string) => void;
}

export interface GentleAiMainBuild {
	binaryPath: string;
	version: string;
}

// Builds Gentle AI at `commit` in <home>/main/.build, verifies the module
// origin, embedded build metadata and reported version on a staged copy, then
// publishes it to <home>/main/gentle-ai/<commit>/. Nothing unverified is
// published and the build directory never survives.
export async function buildGentleAiMain(input: GentleAiMainBuildInput): Promise<GentleAiMainBuild> {
	const { commit, goPath, platform } = input;
	if (!COMMIT.test(commit)) throw new Error(`invalid Gentle AI commit ${JSON.stringify(commit)}`);
	const executable = platform === "win32" ? "gentle-ai.exe" : "gentle-ai";
	const buildRoot = nodePath.join(input.home, "main", ".build");
	const binariesRoot = gsliteMainBinariesDir(input.home);
	mkdirSync(buildRoot, { recursive: true, mode: 0o700 });
	mkdirSync(binariesRoot, { recursive: true, mode: 0o700 });
	let staging: string | undefined;
	let buildDirectory: string | undefined;
	try {
		buildDirectory = mkdtempSync(nodePath.join(buildRoot, "b-"));
		const environment = sealedGoEnvironment(goPath, buildDirectory, platform, input.env);
		for (const name of ["GOBIN", "GOPATH", "GOMODCACHE", "GOCACHE", "TEMP"]) mkdirSync(environment[name]!, { recursive: true, mode: 0o700 });
		const go = (args: string[], timeoutMs: number) => runChecked(input.runCommand, goPath, args, { cwd: buildDirectory, env: environment, timeoutMs, shell: false }, `go ${args.join(" ")}`);
		const target = `${GENTLE_AI_MAIN_PACKAGE}@${commit}`;
		input.log?.(`building Gentle AI main ${shortCommit(commit)} with Go (this can take several minutes)`);
		await go(["install", target], GO_BUILD_TIMEOUT_MS);
		const listed = parseJsonRecord((await go(["list", "-m", "-json", `${GENTLE_AI_MAIN_MODULE}@${commit}`], PROBE_TIMEOUT_MS)).stdout, "go list -m -json");
		const version = listed.Version;
		if (typeof version !== "string" || !/^v\d+\.\d+\.\d+\S*$/.test(version)) throw new Error(`go list resolved no module version for ${GENTLE_AI_MAIN_MODULE}@${commit}`);
		const origin = isRecord(listed.Origin) ? listed.Origin.Hash : undefined;
		if (origin !== commit) throw new Error(`go list resolved ${GENTLE_AI_MAIN_MODULE}@${commit} to origin ${JSON.stringify(origin ?? null)}, not ${commit}`);
		const built = nodePath.join(environment.GOBIN!, executable);
		if (!isRegularFile(built)) throw new Error(`go install did not produce a regular ${executable}`);
		staging = mkdtempSync(nodePath.join(binariesRoot, `.${commit}.staging-`));
		const staged = nodePath.join(staging, executable);
		copyFileSync(built, staged);
		chmodSync(staged, 0o755);
		assertGoBuildMetadata((await go(["version", "-m", staged], PROBE_TIMEOUT_MS)).stdout, version);
		const expected = `gentle-ai ${version.replace(/^v/, "")}`;
		const reported = (await runChecked(input.runCommand, staged, ["version"], { cwd: buildDirectory, env: environment, timeoutMs: PROBE_TIMEOUT_MS, shell: false }, `${executable} version`)).stdout;
		if (!new RegExp(`^${escapeRegExp(expected)}\\r?\\n?$`).test(reported)) throw new Error(`the built binary reported ${JSON.stringify(reported.trim())}; expected ${JSON.stringify(expected)}`);
		const published = nodePath.join(binariesRoot, commit);
		// Never delete a published binary before its replacement is in place: move any
		// previous build aside, rename the verified staging into place, then drop the aside.
		const aside = nodePath.join(binariesRoot, `.${commit}.aside-${process.pid}-${randomBytes(8).toString("hex")}`);
		let previousMoved = false;
		try {
			renameSync(published, aside);
			previousMoved = true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		try {
			renameSync(staging, published);
			staging = undefined;
		} catch (error) {
			if (previousMoved) {
				try {
					renameSync(aside, published);
				} catch {
					// Best effort: leave the aside; the build failed closed.
				}
			}
			throw error;
		}
		if (previousMoved) {
			try {
				rmSync(aside, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
			} catch (error) {
				// The replacement is already published and verified; a leftover aside is
				// unselected and harmless, never a build failure.
				input.log?.(`left an unselected previous build at ${aside} (${error instanceof Error ? error.message : String(error)}); it does not affect the active build`);
			}
		}
		return { binaryPath: nodePath.join(published, executable), version };
	} finally {
		if (staging !== undefined) rmSync(staging, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
		if (buildDirectory !== undefined) rmSync(buildDirectory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
		try {
			rmdirSync(buildRoot);
		} catch {
			// Another invocation still has its own build directory in buildRoot.
		}
	}
}

// Only a registration pointing at this home's existing main binary for the
// resolved Gentle AI commit counts as current; stale or foreign paths rebuild.
function mainOverrideCurrent(layout: GsliteLayout, env: Env, homeDir: string, commit: string, platform: string): boolean {
	const expected = nodePath.join(gsliteMainBinariesDir(layout.home), commit, platform === "win32" ? "gentle-ai.exe" : "gentle-ai");
	const environment = gsliteDevBinaryEnvironment(layout, env, homeDir);
	try {
		// Same validation the native consumer performs: schema, regular non-symlink
		// file, readable, and POSIX executable when required.
		const override = resolveGentleAiDevBinaryOverride(environment, platform as NodeJS.Platform);
		return override !== undefined
			&& comparable(pathFor(platform), override.path, platform) === comparable(pathFor(platform), expected, platform);
	} catch {
		return false;
	}
}

async function upgradeMain(context: UpgradeContext): Promise<GsliteUpgradeResult> {
	const { options, platform } = context;
	const state = readGsliteChannelState(options.layout.home);
	options.log?.("resolving the latest GSLite and Gentle AI main commits");
	const gsliteCommit = await resolveGithubMainCommit(options.fetchText, GSLITE_REPOSITORY);
	const gentleAiCommit = await resolveGithubMainCommit(options.fetchText, GENTLE_AI_REPOSITORY);
	// channel.json is per-home while the GSLite package install is global, so the
	// saved state is never proof that GSLite main is the installed package: always
	// reinstall it. Gentle AI is skipped only when this home's registration
	// already points at the existing binary for the resolved commit.
	const aiCurrent = state.channel === "main" && state.gentleAiCommit === gentleAiCommit
		&& mainOverrideCurrent(options.layout, options.env, options.homeDir, gentleAiCommit, platform);
	const owner = await detectInstallOwner(context);
	const goPath = aiCurrent ? undefined : await resolveGoToolchain(context);
	const lines: string[] = [];
	await installGslitePackage(context, owner, `github:${GSLITE_REPOSITORY}#${gsliteCommit}`);
	lines.push(`GSLite main ${shortCommit(gsliteCommit)} installed with ${owner}`);
	if (aiCurrent) {
		lines.push(`Gentle AI main ${shortCommit(gentleAiCommit)} is already current`);
	} else {
		let built: GentleAiMainBuild;
		try {
			built = await buildGentleAiMain({ home: options.layout.home, commit: gentleAiCommit, goPath: goPath!, platform, env: options.env, runCommand: options.runCommand, log: options.log });
			registerGentleAiDevBinary(built.binaryPath, gsliteDevBinaryEnvironment(options.layout, options.env, options.homeDir), platform as NodeJS.Platform);
		} catch (error) {
			throw new Error(`GSLite was updated to main ${shortCommit(gsliteCommit)} but Gentle AI was not: ${message(error)}. Rerun 'gslite upgrade --channel main' to retry the Gentle AI build.`);
		}
		lines.push(`Gentle AI main ${shortCommit(gentleAiCommit)} (${built.version}) built and registered at ${built.binaryPath}`);
	}
	writeGsliteChannelState(options.layout.home, { channel: "main", gsliteCommit, gentleAiCommit });
	return { channel: "main", lines };
}

export async function upgradeGslite(options: GsliteUpgradeOptions): Promise<GsliteUpgradeResult> {
	const platform = options.platform ?? process.platform;
	const scratch = mkdtempSync(nodePath.join(options.tempDir ?? tmpdir(), "gslite-upgrade-"));
	try {
		const context: UpgradeContext = { options, platform, scratch };
		return options.channel === "main" ? await upgradeMain(context) : await upgradeRelease(context);
	} finally {
		rmSync(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
	}
}
