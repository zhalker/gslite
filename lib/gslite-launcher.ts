import nodePath from "node:path";
import { constants } from "node:os";
import { CHILD_PACKAGE_INJECTION_ENV, childPackageExtensionArgs, encodeChildPackageInjection } from "./child-package-injection.ts";
import { OWNED_LAUNCHER_ARG, OWNED_LAUNCHER_ENV, migrationIsInteractive, runMigrationFlow, type MigrationFlowDeps, type MigrationFlowInput } from "./gslite-migration-flow.ts";
import { BundledLauncherError } from "./gslite-bundled-launcher.ts";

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

// `home` is the launcher state root (runtime in every mode, GSLite config in
// isolated and path mode); `agentDir` is the effective Pi agent home and
// `configDir` the Gentle AI config home (the linked Pi one in link mode). The
// launcher never creates or writes an agent or config dir it does not own (a
// linked Pi home and its config home).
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
// pi-rust 0.12.56 expand_tilde (config.rs): a leading `~` followed by nothing,
// `/` or `\` becomes <home> joined with the rest (leading separators dropped);
// anything else (`~user`, no `~`) is unchanged.
function expandTildePath(input: string, home: string, path: Pick<PathFlavor, "join"> = nodePath): string {
	const rest = input.startsWith("~") ? input.slice(1) : undefined;
	if (rest === undefined || (rest !== "" && !rest.startsWith("/") && !rest.startsWith("\\"))) return input;
	return path.join(home, rest.replace(/^[/\\]+/, ""));
}

export function resolveUserPiHome(env: Env, homeDir: string, path: PathFlavor = nodePath): string {
	const selected = env.GENTLE_SHELL_USER_PI_HOME || env.PI_CODING_AGENT_DIR || path.join(homeDir, ".pi", "agent");
	return expandTildePath(selected, env.HOME ?? env.USERPROFILE ?? homeDir, path);
}

// The linked Pi Gentle AI config home (issue #45): Pi/Gentle AI keep model
// profiles there, so a linked session must use it. An absolute
// GENTLE_PI_CONFIG_HOME wins; a relative or empty value falls back to
// ~/.pi/gentle-ai. Nested launches carry the resolved home in
// GENTLE_SHELL_USER_PI_CONFIG_HOME because GSLite drops GENTLE_PI_CONFIG_HOME
// for the process it starts.
export const USER_PI_CONFIG_HOME_ENV = "GENTLE_SHELL_USER_PI_CONFIG_HOME";

export function resolveLinkedPiConfigHome(env: Env, homeDir: string, path: PathFlavor = nodePath): string {
	for (const key of [USER_PI_CONFIG_HOME_ENV, "GENTLE_PI_CONFIG_HOME"]) {
		const value = env[key]?.trim();
		if (value && path.isAbsolute(value)) return value;
	}
	return path.join(homeDir, ".pi", "gentle-ai");
}

export function resolveGsliteLayout(choice: GsliteHomeChoice, env: Env, homeDir: string, path: PathFlavor = nodePath): GsliteLayout {
	const layout = gsliteLayout(resolveGsliteHome(env, homeDir, path), path);
	if (choice.mode === "link") return { ...layout, mode: "link", agentDir: resolveUserPiHome(env, homeDir, path), configDir: resolveLinkedPiConfigHome(env, homeDir, path), ownsAgentDir: false };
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

// pi-rust's project settings and project packages live in <cwd>/.pi, laid out
// like an agent home.
export function projectPiDir(cwd: string, path: Pick<PathFlavor, "join"> = nodePath): string {
	return path.join(cwd, ".pi");
}

// pi-rust 0.12.56 strips every consecutive leading UTF-8 BOM from
// settings.json and package.json (trim_start_matches on U+FEFF).
function parseLinkedJson(text: string | undefined): Record<string, unknown> | undefined {
	return text === undefined ? undefined : parseSettingsObject(text.replace(/^\uFEFF+/, ""));
}

// pi-rust 0.12.56 options that consume the next argument unconditionally,
// even `--` or `-ne` (`--name -- -ne` names the session `--` and disables
// extensions). `--session` also consumes it and is read separately.
const PI_RUST_VALUE_OPTIONS = new Set([
	"--provider", "--model", "--api-key", "--system-prompt", "--append-system-prompt",
	"--session-id", "--fork", "--session-dir", "--name", "-n", "--models", "--tools", "-t",
	"--exclude-tools", "-xt", "--thinking", "--extension", "-e", "--skill", "--prompt-template", "--theme",
	"--export", "--max-turns", "--max-cost",
	"--output-schema", "--output-retries",
]);
// pi-rust 0.12.56 options that consume the next argument only when it does
// not start with `-`: `--mode -ne`, `--mode --no-extensions` and `--mode --foo`
// leave the next token an option (pi then reports the missing mode), and
// `--mode -- -ne` ends the options before `-ne`.
const PI_RUST_VALUE_OPTIONS_CONDITIONAL = new Set(["--mode", "--use-theme", "--tui-mode", "--extension-runtime"]);

// `trust`: the last --approve/-a or --no-approve/-na, which decides project
// trust for the run. `session`: the last `--session <value>` (pi-rust reads
// `--session=<value>` as an unknown flag); `sessionId`: the last
// `--session-id <value>`; `sessionDir`: the last `--session-dir <value>`;
// `noSession`: --no-session, which makes pi-rust ignore --session and
// --resume and create a new session without looking --session-id up;
// `resume`: --resume/-r. Arguments after a bare `--` are messages.
export interface PiRunFlags {
	noExtensions: boolean;
	trust?: "approve" | "no-approve";
	mode?: string;
	session?: string;
	sessionId?: string;
	sessionDir?: string;
	noSession: boolean;
	resume: boolean;
}

export function piRunFlags(args: readonly string[]): PiRunFlags {
	const flags: PiRunFlags = { noExtensions: false, noSession: false, resume: false };
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index]!;
		if (arg === "--") break;
		if (arg === "--session") {
			if (index + 1 < args.length) flags.session = args[index + 1];
			index += 1;
		} else if (arg === "--session-id") {
			if (index + 1 < args.length) flags.sessionId = args[index + 1];
			index += 1;
		} else if (arg === "--session-dir") {
			if (index + 1 < args.length) flags.sessionDir = args[index + 1];
			index += 1;
		} else if (PI_RUST_VALUE_OPTIONS.has(arg)) {
			index += 1;
		} else if (arg === "--mode") {
			const next = args[index + 1];
			if (next !== undefined && !next.startsWith("-")) { flags.mode = next; index += 1; }
		} else if (PI_RUST_VALUE_OPTIONS_CONDITIONAL.has(arg)) {
			const next = args[index + 1];
			if (next !== undefined && !next.startsWith("-")) index += 1;
		} else if (arg === "--no-extensions" || arg === "-ne") flags.noExtensions = true;
		else if (arg === "--approve" || arg === "-a") flags.trust = "approve";
		else if (arg === "--no-approve" || arg === "-na") flags.trust = "no-approve";
		else if (arg === "--no-session") flags.noSession = true;
		else if (arg === "--resume" || arg === "-r") flags.resume = true;
	}
	return flags;
}

// pi-rust loads no settings package extensions under --no-extensions / -ne but
// still loads an explicit --extension.
export function disablesExtensionDiscovery(args: readonly string[]): boolean {
	return piRunFlags(args).noExtensions;
}

// ---- npm version specs, checked as pi-rust 0.12.56 checks an installed package ----

type SemVer = { major: number; minor: number; patch: number; pre: (string | bigint)[] };
type Comparator = { op: "<" | "<=" | ">" | ">=" | "="; version: SemVer };

const SEMVER_NUMBER = "0|[1-9]\\d*";
const SEMVER_PRE_ID = "(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)";
const SEMVER_PRE = `${SEMVER_PRE_ID}(?:\\.${SEMVER_PRE_ID})*`;
const SEMVER_BUILD = "(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?";
const SEMVER_X = `x|X|\\*|${SEMVER_NUMBER}`;
const INSTALLED_VERSION = new RegExp(`^v?(${SEMVER_NUMBER})\\.(${SEMVER_NUMBER})\\.(${SEMVER_NUMBER})(?:-(${SEMVER_PRE}))?${SEMVER_BUILD}$`);
const RANGE_TOKEN = new RegExp(`^(<=|>=|<|>|=|~>|~|\\^)?v?(${SEMVER_X})(?:\\.(${SEMVER_X})(?:\\.(${SEMVER_X})(?:-(${SEMVER_PRE}))?${SEMVER_BUILD})?)?$`);
// An npm dist-tag such as `latest` or `next`; pi-rust accepts any string version for it.
const NPM_DIST_TAG = /^[A-Za-z][A-Za-z0-9._-]*$/;

function semver(major: number, minor: number, patch: number, pre: (string | bigint)[] = []): SemVer {
	return { major, minor, patch, pre };
}

// nodejs-semver 7.0.0 (pi-rust's locked semver) stores a digit-only prerelease
// identifier as u64 when it fits, and as an alphanumeric string otherwise; both
// compare without JavaScript Number precision loss.
const SEMVER_U64_MAX = 18_446_744_073_709_551_615n;

function parsePre(text: string | undefined): (string | bigint)[] {
	return text ? text.split(".").map((id) => {
		if (!/^\d+$/.test(id)) return id;
		const value = BigInt(id);
		return value <= SEMVER_U64_MAX ? value : id;
	}) : [];
}

// pi-rust 0.12.56's locked nodejs-semver 7.0.0 rejects a version component
// above its MAX_SAFE_INTEGER (900719925474099, not JavaScript's).
const SEMVER_MAX_COMPONENT = 900_719_925_474_099;

// undefined: not semver; null: semver with a component nodejs-semver rejects.
function parseInstalledVersion(text: string): SemVer | null | undefined {
	const match = INSTALLED_VERSION.exec(text);
	if (!match) return undefined;
	const core = [Number(match[1]), Number(match[2]), Number(match[3])] as const;
	if (core.some((component) => component > SEMVER_MAX_COMPONENT)) return null;
	return semver(core[0], core[1], core[2], parsePre(match[4]));
}

function compareSemVer(a: SemVer, b: SemVer): number {
	for (const key of ["major", "minor", "patch"] as const) if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
	if (a.pre.length === 0 || b.pre.length === 0) return b.pre.length - a.pre.length;
	for (let index = 0; index < Math.max(a.pre.length, b.pre.length); index += 1) {
		const x = a.pre[index], y = b.pre[index];
		if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
		if (x === y) continue;
		const numeric = (value: string | bigint) => typeof value === "bigint";
		if (numeric(x) !== numeric(y)) return numeric(x) ? -1 : 1;
		return x < y ? -1 : 1;
	}
	return 0;
}

// One range token as npm desugars it into comparators; [] accepts any release.
function rangeTokenComparators(token: string): Comparator[] | undefined {
	const match = RANGE_TOKEN.exec(token);
	if (!match) return undefined;
	const op = match[1] ?? "";
	const isX = (part: string | undefined) => part === undefined || part === "x" || part === "X" || part === "*";
	if (isX(match[2])) return op === "<" || op === ">" ? [{ op: "<", version: semver(0, 0, 0, [0n]) }] : [];
	const major = Number(match[2]);
	const minor = isX(match[3]) ? undefined : Number(match[3]);
	const patch = minor === undefined || isX(match[4]) ? undefined : Number(match[4]);
	const pre = patch === undefined ? [] : parsePre(match[5]);
	const atLeast = (version: SemVer): Comparator => ({ op: ">=", version });
	const below = (version: SemVer): Comparator => ({ op: "<", version });
	const nextMajor = below(semver(major + 1, 0, 0, [0n]));
	if (op === "" || op === "=") {
		if (minor === undefined) return [atLeast(semver(major, 0, 0)), nextMajor];
		if (patch === undefined) return [atLeast(semver(major, minor, 0)), below(semver(major, minor + 1, 0, [0n]))];
		return [{ op: "=", version: semver(major, minor, patch, pre) }];
	}
	if (op === "~" || op === "~>") {
		if (minor === undefined) return [atLeast(semver(major, 0, 0)), nextMajor];
		return [atLeast(semver(major, minor, patch ?? 0, pre)), below(semver(major, minor + 1, 0, [0n]))];
	}
	if (op === "^") {
		if (minor === undefined) return [atLeast(semver(major, 0, 0)), nextMajor];
		if (major > 0) return [atLeast(semver(major, minor, patch ?? 0, pre)), nextMajor];
		if (patch === undefined || minor > 0) return [atLeast(semver(0, minor, patch ?? 0, pre)), below(semver(0, minor + 1, 0, [0n]))];
		return [atLeast(semver(0, 0, patch, pre)), below(semver(0, 0, patch + 1, [0n]))];
	}
	if (patch !== undefined) return [{ op: op as Comparator["op"], version: semver(major, minor!, patch, pre) }];
	if (op === ">") return [atLeast(minor === undefined ? semver(major + 1, 0, 0) : semver(major, minor + 1, 0))];
	if (op === ">=") return [atLeast(semver(major, minor ?? 0, 0))];
	if (op === "<=") return [minor === undefined ? nextMajor : below(semver(major, minor + 1, 0, [0n]))];
	return [below(semver(major, minor ?? 0, 0, [0n]))];
}

// An npm range: `||` alternatives of space-separated tokens or `a - b`.
function parseNpmRange(spec: string): Comparator[][] | undefined {
	const sets: Comparator[][] = [];
	for (const alternative of spec.split("||")) {
		const text = alternative.trim().replace(/(<=|>=|<|>|=|~>|~|\^)\s+/g, "$1");
		// An operator on either end of a hyphen range makes its token invalid.
		const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(text);
		const tokens = hyphen ? [`>=${hyphen[1]}`, `<=${hyphen[2]}`] : text.split(/\s+/).filter(Boolean);
		const set: Comparator[] = [];
		for (const token of tokens) {
			const comparators = rangeTokenComparators(token);
			if (!comparators) return undefined;
			set.push(...comparators);
		}
		sets.push(set);
	}
	return sets;
}

function satisfiesComparator(version: SemVer, { op, version: bound }: Comparator): boolean {
	const order = compareSemVer(version, bound);
	return op === "=" ? order === 0 : op === "<" ? order < 0 : op === "<=" ? order <= 0 : op === ">" ? order > 0 : order >= 0;
}

// A prerelease satisfies a set only when one of its bounds is a prerelease of
// the same major.minor.patch, as in npm.
function satisfiesNpmRange(version: SemVer, sets: readonly Comparator[][]): boolean {
	const samePatch = (bound: SemVer) => bound.pre.length > 0 && bound.major === version.major && bound.minor === version.minor && bound.patch === version.patch;
	return sets.some((set) => set.every((comparator) => satisfiesComparator(version, comparator)) && (version.pre.length === 0 || set.some((comparator) => samePatch(comparator.version))));
}

// `unknown-spec`: a spec that is neither an npm range nor a dist-tag;
// `unknown-version`: a range checked against a version that is not semver.
export type GentlePiVersionCheck = "accepted" | "rejected" | "unknown-spec" | "unknown-version";

export function checkGentlePiVersion(spec: string | undefined, installedVersion: string): GentlePiVersionCheck {
	if (spec === undefined) return "accepted";
	const range = parseNpmRange(spec);
	if (!range) return NPM_DIST_TAG.test(spec) ? "accepted" : "unknown-spec";
	// pi-rust 0.12.56's locked nodejs-semver rejects an installed version string
	// over 256 bytes before comparing it, so the package loads nothing. A no-spec
	// or dist-tag source never parses the version and accepts any string.
	if (Buffer.byteLength(installedVersion, "utf8") > 256) return "rejected";
	const version = parseInstalledVersion(installedVersion);
	if (version === null) return "rejected";
	if (!version) return "unknown-version";
	return satisfiesNpmRange(version, range) ? "accepted" : "rejected";
}

// ---- the gentle-pi declaration in a settings.json ----

// The version spec of an `npm:gentle-pi[@<spec>]` source; null when the source
// is not npm gentle-pi (an empty `@` spec loads nothing in pi-rust). pi-rust
// 0.12.56 trims the text after `npm:` before matching the package name, so
// `npm:gentle-pi `, `npm: gentle-pi` and `npm:gentle-pi@5.3.0 ` all load gentle-pi
// while a leading space before `npm:` does not.
function gentlePiSpec(source: string): { spec?: string } | null {
	if (!source.startsWith("npm:")) return null;
	const rest = source.slice("npm:".length).trim();
	if (rest === "gentle-pi") return {};
	if (!rest.startsWith("gentle-pi@")) return null;
	const spec = rest.slice("gentle-pi@".length).trim();
	return spec === "" ? null : { spec };
}

// `declared`: the settings load the whole npm gentle-pi package, from plain
// source strings or objects holding only `source` (listed in `sources`).
// `uncertain`: a gentle-pi entry carries options (resource filters or keys the
// launcher does not know) that may leave part of it unloaded, so nothing is
// assumed. `none`: no npm gentle-pi entry, or settings that are missing, not
// a JSON object, or whose `packages` key pi-rust drops as a whole because an
// entry fails its package-entry schema.
export interface GentlePiDeclaration {
	status: "declared" | "uncertain" | "none";
	sources: string[];
}

// pi-rust 0.12.56 (settings/schema.rs) accepts a `packages` entry as a source
// string, or a filter object with a required string `source`, an optional
// boolean `autoload`, and optional string-array `extensions`/`skills`/`prompts`/
// `themes`; unknown keys are ignored. The five optional fields are `Option<T>`
// with `#[serde(default)]`, so JSON null deserializes to `None` (absent): it is
// neither a schema failure nor a resource filter. Anything else fails the
// untagged enum and drops the whole `packages` key.
type GentlePiEntry = { source: string; filtered: boolean } | "invalid" | "unrelated";

function gentlePiEntry(entry: unknown): GentlePiEntry {
	if (typeof entry === "string") return gentlePiSpec(entry) ? { source: entry, filtered: false } : "unrelated";
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) return "invalid";
	const object = entry as Record<string, unknown>;
	if (typeof object.source !== "string") return "invalid";
	for (const key of ["extensions", "skills", "prompts", "themes"] as const) {
		const value = object[key];
		if (value !== undefined && value !== null && (!Array.isArray(value) || value.some((item) => typeof item !== "string"))) return "invalid";
	}
	if (object.autoload !== undefined && object.autoload !== null && typeof object.autoload !== "boolean") return "invalid";
	const spec = gentlePiSpec(object.source);
	if (!spec) return "unrelated";
	return { source: object.source, filtered: Object.entries(object).some(([key, value]) => key !== "source" && value !== undefined && value !== null) };
}

// pi-rust 0.12.56 dedupe (resolve.rs): within one scope the first duplicate
// wins for user settings, the last for project settings.
export type GentlePiScope = "user" | "project";

export function gentlePiDeclaration(settingsText: string | undefined, scope: GentlePiScope = "user"): GentlePiDeclaration {
	const packages = parseLinkedJson(settingsText)?.packages;
	if (!Array.isArray(packages)) return { status: "none", sources: [] };
	// Every gentle-pi entry shares pi-rust's identity `npm:gentle-pi`, so at
	// most one survives the dedupe: the first (user) or last (project).
	let selected: { source: string; filtered: boolean } | undefined;
	for (const entry of packages) {
		const parsed = gentlePiEntry(entry);
		if (parsed === "invalid") return { status: "none", sources: [] };
		if (parsed === "unrelated") continue;
		if (selected === undefined || scope === "project") selected = parsed;
	}
	if (selected === undefined) return { status: "none", sources: [] };
	if (selected.filtered) return { status: "uncertain", sources: [selected.source] };
	return { status: "declared", sources: [selected.source] };
}

// What a listed package resource path holds, following symlinks as pi-rust
// does: a regular file, a directory with the names of its immediate regular
// files and subdirectories, or anything else (missing, unreadable, special).
export type PackageResource = { kind: "file" } | { kind: "directory"; files: string[]; directories: string[] } | { kind: "missing" };

// The resource paths an installed package's `pi` manifest lists, by kind,
// when every one is a plain path inside the package; undefined when the
// manifest is missing or malformed or an entry is a glob, an exclusion or
// points outside the package.
const PI_RESOURCE_KEYS = ["extensions", "skills", "prompts", "themes"] as const;
type PiResourceKey = typeof PI_RESOURCE_KEYS[number];

function manifestResourcePaths(manifest: Record<string, unknown>): Record<PiResourceKey, string[]> | undefined {
	const pi = manifest.pi;
	if (!pi || typeof pi !== "object" || Array.isArray(pi)) return undefined;
	const resources: Record<PiResourceKey, string[]> = { extensions: [], skills: [], prompts: [], themes: [] };
	for (const key of PI_RESOURCE_KEYS) {
		const entries = (pi as Record<string, unknown>)[key];
		if (entries === undefined) continue;
		if (!Array.isArray(entries)) return undefined;
		for (const entry of entries) {
			// pi-rust treats a leading `-` or `+` (like `!`) as an override directive
			// on the listed paths, never as a literal path to load.
			if (typeof entry !== "string" || entry.trim() === "" || entry.startsWith("-") || entry.startsWith("+") || /[*?!{}[\]\\]/.test(entry)) return undefined;
			if (nodePath.posix.isAbsolute(entry) || nodePath.win32.isAbsolute(entry) || entry.split("/").includes("..")) return undefined;
			resources[key].push(entry);
		}
	}
	return resources;
}

// pi-rust 0.12.56 loads a listed extension file ending in .ts or .js. A
// listed directory resolves its own entries first (see
// resolveExtensionEntries); otherwise its top-level non-hidden .ts/.js files
// load, and each kept subdirectory's own entries. It skips .mjs, .cjs, .mts,
// .tsx, upper-case extensions and deeper files, and a .d.ts fails the
// launch. Presence is the evidence; a script that throws on load still fails
// the launch either way.
// Regexes, not string literals: the runtime build rewrites `.ts` before a
// quote to `.mjs`.
function isExtensionScript(name: string): boolean {
	return /^[^.].*\.(?:ts|js)$/.test(name) && !/\.d\.ts$/.test(name);
}

// pi-rust 0.12.56 skips hidden entries and node_modules in every directory walk.
function isHiddenEntry(name: string): boolean {
	return name.startsWith(".") || name === "node_modules";
}

// pi-rust 0.12.56 reads the ignore files (`.gitignore`, `.ignore`,
// `.fdignore`) of every directory a walk enters, drops a pattern's leading
// `/` and prefixes it with that directory's path relative to the walk root,
// so a root `/x` matches `x` at any depth while a nested `x` (now `dir/x`)
// matches only beside its ignore file; a path is checked on its own and the
// walk never enters an ignored directory. The launcher treats anything it
// cannot evaluate conservatively (as if ignored), including `**`, character
// classes, escapes and brace alternatives, which pi-rust's globset expands.
const DISCOVERY_IGNORE_FILES = [".gitignore", ".ignore", ".fdignore"] as const;

interface IgnoreRule { negate: boolean; dirOnly: boolean; pattern: string; test: RegExp }

function compileIgnoreGlob(pattern: string): RegExp | undefined {
	let out = "";
	for (let index = 0; index < pattern.length; index += 1) {
		const c = pattern[index]!;
		if (c === "*") {
			if (pattern[index + 1] === "*") return undefined; // `**` is not evaluated
			out += "[^/]*";
		} else if (c === "?") {
			out += "[^/]";
		} else if (c === "[" || c === "]" || c === "\\" || c === "{" || c === "}") {
			return undefined; // character classes, escapes and brace alternatives are not evaluated
		} else {
			out += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		}
	}
	return new RegExp(`^${out}$`);
}

// A gitignore-style rules list with every pattern prefixed by `prefix` (the
// directory of the ignore file relative to the walk root, ending in `/`, or
// empty at the root); undefined when a line uses syntax the launcher cannot
// evaluate (then nothing below that directory is assumed loadable).
function parseIgnoreRules(text: string, prefix: string): IgnoreRule[] | undefined {
	const rules: IgnoreRule[] = [];
	for (let line of text.split(/\r?\n/)) {
		line = line.replace(/[ \t]+$/, "");
		if (line.includes("\\")) return undefined;
		if (line === "" || line.startsWith("#")) continue;
		let negate = false;
		if (line.startsWith("!")) { negate = true; line = line.slice(1); }
		if (line === "") continue;
		let dirOnly = false;
		if (line.endsWith("/")) { dirOnly = true; line = line.slice(0, -1); }
		if (line.startsWith("/")) line = line.slice(1);
		if (line === "") continue;
		const pattern = `${prefix}${line}`;
		const test = compileIgnoreGlob(pattern);
		if (!test) return undefined;
		rules.push({ negate, dirOnly, pattern, test });
	}
	return rules;
}

// Gitignore matching of one path relative to the walk root: a pattern with a
// `/` matches the whole path, one without matches its last segment; the last
// matching rule wins.
function isIgnored(rules: readonly IgnoreRule[], relPath: string, isDir: boolean): boolean {
	let ignored = false;
	for (const rule of rules) {
		if (rule.dirOnly && !isDir) continue;
		const subject = rule.pattern.includes("/") ? relPath : relPath.slice(relPath.lastIndexOf("/") + 1);
		if (rule.test.test(subject)) ignored = !rule.negate;
	}
	return ignored;
}

// The rules of `dir`'s own ignore files, prefixed with `prefix`; undefined
// when one cannot be read or evaluated (then nothing below `dir` is assumed
// loadable). pi-rust 0.12.56 reads them with read_to_string and skips a file
// that is not valid UTF-8, so they are decoded strictly and such a file, like
// an unreadable one, counts as rules GSLite cannot evaluate.
async function readDiscoveryIgnoreRules(dir: string, prefix: string, deps: GsliteDeps): Promise<IgnoreRule[] | undefined> {
	const rules: IgnoreRule[] = [];
	for (const name of DISCOVERY_IGNORE_FILES) {
		let text: string | undefined;
		try {
			text = await deps.readTextFile(nodePath.join(dir, name), { strictUtf8: true });
		} catch {
			return undefined;
		}
		if (text === undefined) continue;
		const parsed = parseIgnoreRules(text, prefix);
		if (!parsed) return undefined;
		rules.push(...parsed);
	}
	return rules;
}

// pi-rust 0.12.56 resolve_extension_entries: a directory's own `package.json`
// `pi.extensions` entries that exist (resolved against the directory, any
// file type, without ignore rules), else the first of index.ts/index.js that
// exists. undefined when the directory resolves no entry (pi-rust then walks
// a listed directory and skips a subdirectory); otherwise whether a resolved
// entry is a regular .ts/.js script GSLite counts. A manifest that cannot be
// read counts as no loadable entry.
async function resolveExtensionEntries(dir: string, listing: { files: string[]; directories: string[] }, deps: GsliteDeps): Promise<boolean | undefined> {
	if (listing.files.includes("package.json")) {
		let manifest: Record<string, unknown> | undefined;
		try {
			// pi-rust 0.12.56 reads this manifest with read_to_string (strict UTF-8),
			// so an invalid byte rejects it before any `pi` entry is used.
			manifest = parseLinkedJson(await deps.readTextFile(nodePath.join(dir, "package.json"), { strictUtf8: true }));
		} catch {
			return false;
		}
		const pi = manifest?.pi;
		const fields = pi && typeof pi === "object" && !Array.isArray(pi) ? pi as Record<string, unknown> : undefined;
		// A list counts only when every item is a string, as in pi-rust, which
		// also adds the package.json itself for `pi.native` programs.
		const listed = fields?.extensions;
		let entries = Array.isArray(listed) && listed.every((entry) => typeof entry === "string") ? [...listed as string[]] : undefined;
		const native = fields?.native;
		if (Array.isArray(native) && native.some((program) => program && typeof program === "object" && typeof (program as { command?: unknown }).command === "string")) (entries ??= []).push("package.json");
		if (entries) {
			let resolved = false;
			for (const entry of entries) {
				const entryPath = nodePath.resolve(dir, entry);
				if (!(await deps.pathExists(entryPath))) continue;
				resolved = true;
				if (isExtensionScript(nodePath.basename(entryPath)) && (await deps.readPackageResource(entryPath)).kind === "file") return true;
			}
			if (resolved) return false;
		}
	}
	// Built from parts: the runtime build rewrites `.ts` before a quote to `.mjs`.
	const index = ["ts", "js"].map((extension) => `index.${extension}`).find((name) => listing.files.includes(name) || listing.directories.includes(name));
	return index === undefined ? undefined : listing.files.includes(index);
}

async function listsLoadableExtension(path: string, deps: GsliteDeps): Promise<boolean> {
	const resource = await deps.readPackageResource(path);
	if (resource.kind === "file") return isExtensionScript(nodePath.basename(path));
	if (resource.kind !== "directory") return false;
	const own = await resolveExtensionEntries(path, resource, deps);
	if (own !== undefined) return own;
	const rules = await readDiscoveryIgnoreRules(path, "", deps);
	if (!rules) return false;
	if (resource.files.some((name) => isExtensionScript(name) && !isIgnored(rules, name, false))) return true;
	for (const directory of resource.directories) {
		if (isHiddenEntry(directory) || isIgnored(rules, directory, true)) continue;
		const childPath = nodePath.join(path, directory);
		const child = await deps.readPackageResource(childPath);
		if (child.kind === "directory" && (await resolveExtensionEntries(childPath, child, deps))) return true;
	}
	return false;
}

// The walk stops this deep, so a symlink loop cannot hang the launch; a
// resource only found deeper is not counted.
const MAX_DISCOVERY_DEPTH = 32;

// pi-rust 0.12.56 discovery of a listed skills, prompts or themes directory
// (collect_skill_entries in pi mode, collect_files): skills are any SKILL.md
// below it (one ends the search in its directory) and its root .md files;
// prompts and themes are every .md or .json file below it. True when it finds
// at least one.
async function findsDiscoverableResource(kind: Exclude<PiResourceKey, "extensions">, dir: string, relPath: string, listing: { files: string[]; directories: string[] }, inherited: readonly IgnoreRule[], depth: number, deps: GsliteDeps): Promise<boolean> {
	const own = await readDiscoveryIgnoreRules(dir, relPath === "" ? "" : `${relPath}/`, deps);
	if (!own) return false;
	const rules = [...inherited, ...own];
	const rel = (name: string) => (relPath === "" ? name : `${relPath}/${name}`);
	if (kind === "skills" && listing.files.includes("SKILL.md") && !isIgnored(rules, rel("SKILL.md"), false)) return true;
	const suffix = kind === "themes" ? ".json" : ".md";
	const wanted = kind !== "skills" || relPath === "";
	if (wanted && listing.files.some((name) => !isHiddenEntry(name) && name.endsWith(suffix) && !isIgnored(rules, rel(name), false))) return true;
	if (depth >= MAX_DISCOVERY_DEPTH) return false;
	for (const directory of listing.directories) {
		if (isHiddenEntry(directory) || isIgnored(rules, rel(directory), true)) continue;
		const childPath = nodePath.join(dir, directory);
		const child = await deps.readPackageResource(childPath);
		if (child.kind === "directory" && (await findsDiscoverableResource(kind, childPath, rel(directory), child, rules, depth + 1, deps))) return true;
	}
	return false;
}

// A listed file counts whatever its name (pi-rust passes it on as listed); a
// listed directory counts when pi-rust discovers a resource of its kind in it.
async function listsDiscoverableResource(kind: Exclude<PiResourceKey, "extensions">, path: string, deps: GsliteDeps): Promise<boolean> {
	const resource = await deps.readPackageResource(path);
	if (resource.kind !== "directory") return resource.kind === "file";
	return findsDiscoverableResource(kind, path, "", resource, [], 0, deps);
}

// GSLite's harness is the package's extensions: at least one listed, each with
// a script pi-rust loads, and every other listed resource discoverable.
async function loadsPackageResources(manifest: Record<string, unknown>, packageDir: string, deps: GsliteDeps): Promise<boolean> {
	const resources = manifestResourcePaths(manifest);
	if (!resources || resources.extensions.length === 0) return false;
	for (const entry of resources.extensions) if (!(await listsLoadableExtension(nodePath.join(packageDir, entry), deps))) return false;
	for (const kind of ["skills", "prompts", "themes"] as const) {
		for (const entry of resources[kind]) if (!(await listsDiscoverableResource(kind, nodePath.join(packageDir, entry), deps))) return false;
	}
	return true;
}

// Directories the launcher may create before a launch. A linked layout owns
// only the state root: the linked Pi home and its config home are the user's.
export function gsliteOwnedDirs(layout: GsliteLayout): string[] {
	if (layout.mode === "link") return [layout.home];
	return layout.ownsAgentDir ? [layout.home, layout.agentDir, layout.configDir] : [layout.home, layout.configDir];
}

// How the launcher starts a session. `full`: the GSLite package root with
// `--extension`. `defer`: nothing injected, the linked home's own gentle-pi
// runs (the fail-closed fallback). `takeover` (issue #45): `--no-extensions`,
// then each of `extensionPaths` with `--extension`: GSLite's extensions
// directory, the linked home's other package directories, its local
// extensions directory and the enabled `builtin:<name>` extensions. The
// checked project directory travels with the child injection signal so a
// delegated child in another project does not inherit the takeover.
export type GsliteLaunch = { mode: "full" } | { mode: "defer" } | { mode: "takeover"; extensionPaths: string[]; projectCwd?: string };

// true/omitted is `full` and false is `defer`, as before takeovers existed.
function launchOf(value: boolean | GsliteLaunch | undefined): GsliteLaunch {
	if (value === undefined || value === true) return { mode: "full" };
	if (value === false) return { mode: "defer" };
	return value;
}

export interface GsliteEnvOptions {
	packageRoot: string;
	piRustBin: string;
	userHomeDir: string;
	path?: PathFlavor;
	// False when the agent home loads its own gentle-pi: no package is injected,
	// so no injection signal is recorded and an inherited one is dropped.
	injectPackage?: boolean;
	// The launch shape; overrides injectPackage. A takeover records its exact
	// extension list with noExtensions, so children start the same way.
	launch?: GsliteLaunch;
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
	env[USER_PI_CONFIG_HOME_ENV] = resolveLinkedPiConfigHome(baseEnv, options.userHomeDir, path);
	env.GENTLE_PI_AGENTS_PI = quotePiCommand(options.piRustBin);
	const launch = options.launch ?? launchOf(options.injectPackage);
	if (launch.mode === "defer") delete env[CHILD_PACKAGE_INJECTION_ENV];
	else if (launch.mode === "takeover") env[CHILD_PACKAGE_INJECTION_ENV] = encodeChildPackageInjection({
		noExtensions: true,
		extensionPaths: [...launch.extensionPaths],
		...(launch.projectCwd === undefined ? {} : { projectCwd: launch.projectCwd }),
	});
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

export function gsliteInvocation(packageRoot: string, piRustBin: string, args: readonly string[], injectPackage: boolean | GsliteLaunch = true): { command: string; args: string[] } {
	const launch = launchOf(injectPackage);
	if (launch.mode === "defer" || isPiRustSubcommand(args)) return { command: piRustBin, args: [...args] };
	if (launch.mode === "takeover") return { command: piRustBin, args: [...childPackageExtensionArgs({ noExtensions: true, extensionPaths: launch.extensionPaths }), ...args] };
	return { command: piRustBin, args: ["--extension", packageRoot, ...args] };
}

// `home` is present only when a leading home flag was given.
export type GsliteCommand = (
	| { kind: "help" }
	| { kind: "version" }
	| { kind: "setup" }
	| { kind: "update-pi-rust"; version?: string }
	| { kind: "upgrade-gslite"; channel: GsliteChannel }
	| { kind: "bundled-install" }
	| { kind: "update-deferred" }
	| { kind: "home-show" }
	| { kind: "run"; args: string[] }
) & { home?: GsliteHomeChoice } | { kind: "home-set"; mode: GslitePersistedHome } | { kind: "home-import-pi"; dryRun: boolean } | { kind: "usage-error"; message: string };

// `gslite upgrade` updates GSLite itself along a channel and `gslite
// bundled-install` is the one-time release-channel install; both run through the
// bundled composition (lib/gslite-bundled-command.ts) inside the bundled home.
export type GsliteChannel = "release" | "main";

export interface GsliteUpgradeResult {
	channel: GsliteChannel;
	// Printed one per line, each prefixed with `gslite: `.
	lines: string[];
}

// The outcome the bundled composition reports to the CLI. lib/gslite-launcher.ts
// never runs the composition itself; bin/gslite.mjs wires it and returns this
// shape, which is then rendered by bundledInstallReport.
export interface GsliteBundledInstallOutcome {
	channel: GsliteChannel;
	/** The exact pinned candidate spec the composition installed. */
	spec: string;
	/** The exact GSLite version installed. */
	version: string;
	/** The owned launcher directory (`<home>/bin`). */
	binDir: string;
	/** The owned launcher entry point for this platform. */
	launcherPath: string;
	/** Problems after the pointer switched (reported as warnings, never fatal). */
	cleanupIssues: string[];
	/** True when the composition created a previously absent bundled home. */
	createdHome: boolean;
	/** main only: the immutable GSLite commit the pointer records. */
	gsliteCommit?: string;
	/** main only: the immutable Gentle AI commit the built binary pins. */
	gentleAiCommit?: string;
}

const UPDATE_USAGE = "Usage: gslite update [version]";
const UPGRADE_USAGE = "Usage: gslite upgrade [--channel release|main]";
const BUNDLED_INSTALL_USAGE = "Usage: gslite bundled-install";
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

function parseBundledInstallCommand(rest: readonly string[]): GsliteCommand {
	if (rest.length === 0) return { kind: "bundled-install" };
	if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) return { kind: "help" };
	return { kind: "usage-error", message: BUNDLED_INSTALL_USAGE };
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
	if (first === "bundled-install") return parseBundledInstallCommand(argv.slice(1));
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
		"      the first session without a bundled install installs the latest",
		"      GSLite release into <home>, then starts it there; --link never does",
		"      when a bundle is selected, bootstrap sessions (including --link), help,",
		"      version and commands delegate to it; no PATH change or global uninstall",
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
		"  gslite bundled-install     explicitly (re)install the bundled launcher and the latest",
		"      GSLite release into <home> (a re-run or migration), then print the owned",
		"      launcher and how to put its bin directory before pnpm",
		"      first run and bundled-install offer guided migration only with stdin/stderr TTYs:",
		"      confirm PATH changes and npm global removal with [y/N] (EOF/Ctrl+C = No)",
		"      pnpm global removal waits for the next interactive owned-launcher run; a decline is asked once",
		"      bundled-install re-offers; RPC, JSON, -p/--print, CI and pipes never prompt or migrate",
		"  gslite upgrade [--channel release|main]",
		"      upgrade GSLite in the bundled home; release reinstalls the latest published",
		"      GSLite (npm, else the GitHub release); main installs GSLite main and builds",
		"      Gentle AI main from source (needs Go on PATH), failing closed on any failure",
		"  gslite --help | -h         show this help",
		"  gslite --version | -v      show the GSLite and pi-rust versions",
		"",
		"Home:",
		`  ${GSLITE_HOME_ENV}  state directory (absolute path); default ~/.gslite`,
		"    <home>/config.json       saved home mode (gslite home link|isolated)",
		"    <home>/agent             agent state (sessions, settings, auth)",
		"    <home>/gentle-ai         GSLite configuration (--link uses the linked Pi ~/.pi/gentle-ai)",
		"    <home>/runtime/pi-rust   pinned pi-rust binaries, downloaded on first use",
		"    <home>/bin               the owned gslite launcher (gslite bundled-install)",
		"    <home>/gslite/versions   GSLite versions installed by bundled-install/upgrade",
		"",
		"Environment:",
		"  GSLITE_PI_RUST_BIN  absolute path to an existing pi-rust binary; skips provisioning",
		"",
	].join("\n");
}

// A PowerShell single-quoted string: `'` becomes `''`; spaces, `$` and backslashes
// stay literal inside single quotes.
function powerShellQuoted(value: string): string {
	return value.replaceAll("'", "''");
}

// A POSIX double-quoted string: escape backslashes, double quotes, and the
// characters the shell still expands inside double quotes (`$`, backtick).
function posixQuoted(value: string): string {
	return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("$", "\\$").replaceAll("`", "\\`");
}

// The lines `gslite bundled-install` and `gslite upgrade` print after a successful
// bundled install or upgrade: what was installed, the owned launcher entry, and a
// PowerShell (win32) or POSIX instruction to put its bin directory before pnpm.
// The report never changes PATH or a shell profile and never removes or edits the
// legacy global install.
export function bundledInstallReport(outcome: GsliteBundledInstallOutcome, platform: string, guidedMigration = false): string[] {
	const lines = [
		`installed GSLite ${outcome.version} (${outcome.channel} channel, ${outcome.spec}) into the bundled home`,
	];
	if (outcome.channel === "main" && outcome.gentleAiCommit) lines.push(`built Gentle AI main at commit ${outcome.gentleAiCommit}`);
	if (outcome.createdHome) lines.push("created the bundled home (it did not exist before this command)");
	lines.push(`owned launcher: ${outcome.launcherPath}`);
	if (guidedMigration) {
		for (const issue of outcome.cleanupIssues) lines.push(`warning: ${issue}`);
		return lines; // The stderr flow reports PATH/removal, after verification.
	}
	lines.push("no PATH or shell profile was changed, and the previous global gslite was left unchanged");
	for (const issue of outcome.cleanupIssues) lines.push(`warning: ${issue}`);
	if (platform === "win32") {
		lines.push("to use it, put its bin directory before pnpm on PATH, then open a new terminal (PowerShell, current user):");
		lines.push(`  [Environment]::SetEnvironmentVariable('Path', '${powerShellQuoted(outcome.binDir)};' + [Environment]::GetEnvironmentVariable('Path', 'User'), 'User')`);
	} else {
		lines.push("to use it, put its bin directory before pnpm on PATH, then open a new shell:");
		lines.push(`  export PATH="${posixQuoted(outcome.binDir)}:$PATH"`);
	}
	lines.push("run 'gslite --version' to confirm the owned launcher is first on PATH");
	return lines;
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

export type PathKind = "file" | "directory" | "other" | "missing";

/** Node arguments produced only by the trusted bootstrap verifier, never by stored dispatcher code. */
export type GsliteBundledDispatcher = string | { path: string; nodeArgs: readonly string[] };

export interface GsliteDeps {
	/** Consumed by bin/gslite.mjs before any subprocess. Never inherited. */
	ownedLauncher?: boolean;
	/** Optional for older embedders; the production CLI always supplies adapters. */
	migration?: Omit<MigrationFlowDeps, "platform" | "env" | "homeDir" | "packageRoot" | "stderr" | "scratch"> & {
		withScratch<T>(run: (scratch: string) => Promise<T>): Promise<T>;
	};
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
	// regular file. Both readers also read a project's projectPiDir(cwd).
	readAgentPackageManifest(agentDir: string, name: string): string | undefined | Promise<string | undefined>;
	// What a resource path an installed package lists holds; read only to
	// confirm pi-rust loads the package's extensions and resources.
	readPackageResource(path: string): PackageResource | Promise<PackageResource>;
	// The text of an arbitrary regular file the launcher reads (a discovery
	// ignore file, an extension directory's package.json, a resumed session
	// file or Git worktree metadata); undefined when it is missing or not a
	// regular file, and it throws on other read errors so the caller can fail
	// safe. With `strictUtf8` (discovery ignore files) it also throws when the
	// file is not valid UTF-8 instead of replacing the invalid bytes.
	readTextFile(path: string, options?: { strictUtf8?: boolean }): string | undefined | Promise<string | undefined>;
	// Whether a path exists, following symlinks like pi-rust's Path::exists
	// (any error reads as missing); used for a resumed session's stored
	// working directory, project settings files, Git worktree metadata and
	// package manifest entries.
	pathExists(path: string): boolean | Promise<boolean>;
	// What a path is, following symlinks like pi-rust's fs::metadata (any
	// error reads as missing); used to find the `.git` of a working directory.
	pathKind(path: string): PathKind | Promise<PathKind>;
	// The working directory pi-rust starts in; its .pi holds the project
	// settings. Resolved lazily so --help/--version never need a live cwd.
	cwd(): string;
	prepareLayout(layout: GsliteLayout): void | Promise<void>;
	ensurePiRust(layout: GsliteLayout): Promise<string>;
	upgradePiRust(layout: GsliteLayout, version?: string): Promise<{ version: string; previousVersion?: string; binaryPath: string; changed: boolean }>;
	// `gslite bundled-install` and `gslite upgrade`: install or upgrade GSLite inside
	// the bundled home (`home` is the GSLite state root) through the bundled
	// composition (lib/gslite-bundled-command.ts). It never runs a global pnpm/npm
	// add/remove, never writes PATH or a shell profile and never touches a legacy
	// global GSLite. `channel` is "release" for bundled-install; `upgrade` passes the
	// requested channel. `home` need not exist yet: the composition creates only the
	// home leaf after a valid target. The main channel builds Gentle AI main from
	// source and fails closed (never silently falling back to the release Gentle AI).
	bundledInstall(home: string, channel: GsliteChannel): Promise<GsliteBundledInstallOutcome>;
	// True when the bundled home (`home` is the GSLite state root) already selects a
	// GSLite version through its store pointer; it throws when the pointer exists but
	// cannot be read or validated. A session run without one auto-provisions it.
	hasBundledInstall(home: string): Promise<boolean>;
	// Read-only trusted selection/identity check: a verified dispatcher when this
	// entry must delegate, undefined for no selection or the selected entry itself.
	// Malformed pointers and unverified launchers throw; no env recursion marker.
	resolveBundledHandoff(home: string): Promise<GsliteBundledDispatcher | undefined>;
	// Verify ownership/integrity after a first-run install too; differing owned
	// generations use trusted bootstrap routing instead of their stored code.
	verifyBundledDispatcher(home: string): Promise<GsliteBundledDispatcher>;
	// The Node executable for dispatcher hand-offs (process.execPath); no shell,
	// .cmd shim or .mjs file association is used.
	execPath: string;
	// Starts pi-rust, or the verified owned launcher dispatcher.
	spawn(command: string, args: string[], options: { env: Env; stdio: "inherit" }): ChildLike;
	stdout: Writer;
	stderr: Writer;
	// The current platform ("win32", "linux", "darwin", ...); used only to print the
	// right PATH instruction after a bundled install (PowerShell on win32).
	platform: string;
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function waitForChild(child: ChildLike, command: string, stderr: Writer, what = "pi-rust"): Promise<number> {
	return new Promise((resolve) => {
		let settled = false;
		const settle = (code: number) => {
			if (settled) return;
			settled = true;
			resolve(code);
		};
		child.on("error", (error: unknown) => {
			stderr.write(`gslite: failed to start ${what} (${command}): ${message(error)}\n`);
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

// The text of `dir`/settings.json (an agent home or a project's .pi), with
// `text` undefined when it is missing or not a regular file; undefined after
// reporting a read failure.
async function readSettingsText(dir: string, deps: GsliteDeps): Promise<{ text: string | undefined } | undefined> {
	try {
		return { text: await deps.readAgentSettings(dir) };
	} catch (error) {
		deps.stderr.write(`gslite: could not read ${agentSettingsPath(dir)} (${message(error)}); injecting the GSLite package\n`);
		return undefined;
	}
}

function warnUncertain(dir: string, deps: GsliteDeps): void {
	deps.stderr.write(`gslite: ${agentSettingsPath(dir)} declares npm:gentle-pi with package options GSLite cannot confirm load all of it; injecting the GSLite package, so Pi may report resource name collisions\n`);
}

// True when pi-rust loads the whole declared gentle-pi from `dir`: installed
// under its npm directory with a string version every declared spec accepts,
// and every resource its manifest lists present. Otherwise reports why.
async function confirmsGentlePi(dir: string, sources: readonly string[], deps: GsliteDeps): Promise<boolean> {
	const settingsPath = agentSettingsPath(dir);
	const manifestPath = agentNpmPackageManifestPath(dir, GENTLE_PI_PACKAGE);
	let manifest: Record<string, unknown> | undefined;
	try {
		manifest = parseLinkedJson(await deps.readAgentPackageManifest(dir, GENTLE_PI_PACKAGE));
	} catch (error) {
		deps.stderr.write(`gslite: could not read ${manifestPath} (${message(error)}); injecting the GSLite package\n`);
		return false;
	}
	const version = manifest?.version;
	if (!manifest || manifest.name !== GENTLE_PI_PACKAGE || typeof version !== "string") {
		deps.stderr.write(`gslite: ${settingsPath} declares npm:gentle-pi, but ${manifestPath} is not an installed gentle-pi package; injecting the GSLite package\n`);
		return false;
	}
	for (const source of sources) {
		const check = checkGentlePiVersion(gentlePiSpec(source)?.spec, version);
		if (check === "accepted") continue;
		if (check === "rejected") deps.stderr.write(`gslite: ${settingsPath} declares ${source}, but the installed gentle-pi ${version} (${manifestPath}) does not satisfy it; injecting the GSLite package\n`);
		else if (check === "unknown-spec") deps.stderr.write(`gslite: ${settingsPath} declares ${source}, a version spec GSLite cannot check; injecting the GSLite package, so Pi may report resource name collisions\n`);
		else deps.stderr.write(`gslite: ${settingsPath} declares ${source}, but GSLite cannot check the installed gentle-pi version ${JSON.stringify(version)} (${manifestPath}) against it; injecting the GSLite package, so Pi may report resource name collisions\n`);
		return false;
	}
	const usable = await loadsPackageResources(manifest, nodePath.dirname(manifestPath), deps);
	if (!usable) deps.stderr.write(`gslite: ${manifestPath} lists no gentle-pi extension pi-rust would load, or resources GSLite cannot find in the installed package; injecting the GSLite package\n`);
	return usable;
}

// pi-rust 0.12.56 opens `--session <path>` in the session file's stored
// working directory, so a resumed session may run a different project than
// the launch cwd; the launcher must check that project, not the launch cwd.
// An operand containing `/` or `\` or ending in `.jsonl` is a path, resolved
// lexically against the launch cwd; anything else is a session id (see
// sessionIdStaysInLaunchProject).
function isSessionPath(operand: string): boolean {
	return operand.includes("/") || operand.includes("\\") || operand.endsWith(".jsonl");
}

function sessionHeaderCwd(header: string): string | undefined {
	const line = header.split(/\r?\n/, 1)[0] ?? "";
	let value: unknown;
	try {
		value = JSON.parse(line);
	} catch {
		return undefined;
	}
	const cwd = value && typeof value === "object" && !Array.isArray(value) ? (value as { cwd?: unknown }).cwd : undefined;
	return typeof cwd === "string" && cwd.trim() !== "" ? cwd : undefined;
}

function launchCwd(deps: GsliteDeps): string | undefined {
	try {
		return deps.cwd();
	} catch (error) {
		deps.stderr.write(`gslite: could not resolve the working directory (${message(error)}); injecting the GSLite package\n`);
		return undefined;
	}
}

// A session id pi-rust looks up before it opens a session: the last
// `--session` when it is an id, else the last `--session-id` (an exact id
// pi-rust opens when a session in the session directory has it, else creates).
// --no-session ignores --session and creates a new session with the
// --session-id without a lookup.
interface SessionIdLookup { option: "--session" | "--session-id"; id: string }

function sessionIdLookup(flags: PiRunFlags): SessionIdLookup | undefined {
	if (flags.noSession) return undefined;
	if (flags.session !== undefined && !isSessionPath(flags.session)) return { option: "--session", id: flags.session };
	return flags.sessionId === undefined ? undefined : { option: "--session-id", id: flags.sessionId };
}

// The working directory whose project settings pi-rust reads: a resumed
// session's stored cwd when the last `--session <path>` names a session file,
// else the launch cwd (--no-session ignores --session and --resume), with
// `lookup` set when Pi looks a session id up (see sessionIdLookup). A missing
// session file starts a new session in the launch cwd. undefined when it
// cannot be established, which keeps the GSLite injection: an unreadable
// session, one without a stored cwd, a stored cwd that no longer exists (Pi
// then fails or continues in the launch cwd after a prompt), or --resume,
// whose picker can open another project's session after the launch.
async function effectiveProject(flags: PiRunFlags, deps: GsliteDeps): Promise<{ cwd: string; lookup?: SessionIdLookup } | undefined> {
	const session = flags.noSession ? undefined : flags.session;
	const lookup = sessionIdLookup(flags);
	if (session !== undefined && isSessionPath(session)) {
		let path: string;
		if (nodePath.isAbsolute(session)) path = nodePath.resolve(session);
		else {
			const base = launchCwd(deps);
			if (base === undefined) return undefined;
			path = nodePath.resolve(base, session);
		}
		let header: string | undefined;
		try {
			header = await deps.readTextFile(path);
		} catch (error) {
			deps.stderr.write(`gslite: could not read the resumed session ${path} (${message(error)}); injecting the GSLite package\n`);
			return undefined;
		}
		if (header !== undefined) {
			const cwd = sessionHeaderCwd(header);
			if (!cwd) {
				deps.stderr.write(`gslite: could not establish the resumed session's project from ${path}; injecting the GSLite package\n`);
				return undefined;
			}
			if (!(await deps.pathExists(cwd))) {
				deps.stderr.write(`gslite: the resumed session ${path} records the working directory ${cwd}, which does not exist, so Pi may continue it in the launch directory; injecting the GSLite package, so Pi may report resource name collisions\n`);
				return undefined;
			}
			return lookup ? { cwd, lookup } : { cwd };
		}
	} else if (!flags.noSession && session === undefined && flags.resume) {
		deps.stderr.write("gslite: --resume lets Pi open a session from another project, whose settings GSLite cannot check before the launch; injecting the GSLite package, so Pi may report resource name collisions\n");
		return undefined;
	}
	const cwd = launchCwd(deps);
	if (cwd === undefined) return undefined;
	return lookup ? { cwd, lookup } : { cwd };
}

// Paths as pi-rust compares them; Windows paths compare without case, as
// the directories they name do.
function samePath(a: string, b: string): boolean {
	const left = nodePath.resolve(a);
	const right = nodePath.resolve(b);
	return nodePath.sep === "\\" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

// pi-rust 0.12.56 linked_worktree_roots and main_checkout_dir: the nearest
// `.git` above `cwd` is a file whose `gitdir: <dir>` names a git dir with a
// HEAD, whose `commondir` names a directory called `.git` and whose `gitdir`
// file links back to that `.git` file; then `cwd` maps to the same relative
// directory of the main checkout (the parent of that `.git`). null when
// `cwd` is not in a linked worktree. undefined after reporting what GSLite
// cannot establish: an unreadable file, or a back-link that does not match
// lexically (pi-rust compares canonical paths, which symlinks can make equal).
async function mainCheckoutDir(cwd: string, deps: GsliteDeps): Promise<string | null | undefined> {
	const start = nodePath.resolve(cwd);
	const unknown = (reason = "") => {
		deps.stderr.write(`gslite: could not establish whether ${start} is a linked Git worktree whose project settings Pi reads from its main checkout${reason}; injecting the GSLite package\n`);
		return undefined;
	};
	const read = async (path: string): Promise<{ text: string | undefined } | undefined> => {
		try {
			return { text: await deps.readTextFile(path) };
		} catch (error) {
			return unknown(` (${message(error)})`);
		}
	};
	for (let dir = start; ; dir = nodePath.dirname(dir)) {
		const dotGit = nodePath.join(dir, ".git");
		const kind = await deps.pathKind(dotGit);
		if (kind === "directory") return null;
		if (kind === "file") {
			const link = await read(dotGit);
			if (!link) return undefined;
			if (link.text === undefined) return unknown();
			const target = link.text.trim();
			if (target.startsWith("gitdir: ")) {
				const gitDir = nodePath.resolve(dir, target.slice("gitdir: ".length).trim());
				if (!(await deps.pathExists(nodePath.join(gitDir, "HEAD")))) return null;
				const common = await read(nodePath.join(gitDir, "commondir"));
				if (!common) return undefined;
				if (common.text === undefined) return null;
				const commonDir = nodePath.resolve(gitDir, common.text.trim());
				if (nodePath.basename(commonDir) !== ".git") return null;
				const backLink = await read(nodePath.join(gitDir, "gitdir"));
				if (!backLink) return undefined;
				if (backLink.text === undefined) return null;
				if (!samePath(nodePath.dirname(gitDir), nodePath.join(commonDir, "worktrees")) || !samePath(nodePath.resolve(gitDir, backLink.text.trim()), dotGit)) return unknown();
				const mainRoot = nodePath.dirname(commonDir);
				if (mainRoot === dir) return null;
				return nodePath.join(mainRoot, nodePath.relative(dir, start));
			}
		}
		if (nodePath.dirname(dir) === dir) return null;
	}
}

// pi-rust 0.12.56 project_config_path: the project settings of `cwd` are its
// own `.pi/settings.json` when that path exists, else, in a linked Git
// worktree, the main checkout's at the same relative directory when that
// exists; project packages install beside the file that applies. `text` is
// undefined when no settings file applies. undefined after reporting what
// cannot be read or established. A local settings path that exists after it
// read as missing (created in between, or not a regular file) is read again,
// so the decision never rests on the stale missing text.
async function readProjectSettings(cwd: string, deps: GsliteDeps): Promise<{ dir: string; text: string | undefined } | undefined> {
	const local = projectPiDir(cwd);
	const own = await readSettingsText(local, deps);
	if (!own) return undefined;
	if (own.text !== undefined) return { dir: local, text: own.text };
	if (await deps.pathExists(agentSettingsPath(local))) {
		const reloaded = await readSettingsText(local, deps);
		if (!reloaded) return undefined;
		if (reloaded.text !== undefined) return { dir: local, text: reloaded.text };
		// The path reads as no text. A still-present non-regular path (a
		// directory) is no settings and pi-rust keeps it, so the home's package
		// still wins; a path removed since the existence check makes pi-rust
		// read the main checkout's settings instead, which GSLite cannot confirm.
		if (!(await deps.pathExists(agentSettingsPath(local)))) return undefined;
		return { dir: local, text: undefined };
	}
	const main = await mainCheckoutDir(cwd, deps);
	if (main === undefined) return undefined;
	if (main === null) return { dir: local, text: undefined };
	const inherited = projectPiDir(main);
	if (!(await deps.pathExists(agentSettingsPath(inherited)))) return { dir: local, text: undefined };
	const text = await readSettingsText(inherited, deps);
	return text && { dir: inherited, text: text.text };
}

// pi-rust 0.12.56 resolves a bare or partial `--session <id>`, and an exact
// `--session-id <id>`, in the session directory: --session-dir, else
// PI_CODING_AGENT_SESSION_DIR when
// not empty, else the sessionDir setting (the project's replacing the
// home's) when it is a non-empty string, with a leading `~` expanded, else
// <agent>/sessions/--<cwd with `/`, `\` and `:` replaced by `-`>--. In that
// default directory it opens a matching session without checking its stored
// cwd, and working directories such as `/work/a-b` and `/work/a/b` share it,
// so the id may run another project. In any other directory only sessions
// of the launch cwd resolve directly, and Pi offers to fork another
// project's into the launch cwd or aborts (--session), or creates a new
// session with the id there (--session-id).
const SESSION_DIR_ENV = "PI_CODING_AGENT_SESSION_DIR";

function expandTilde(path: string, deps: GsliteDeps): string {
	return expandTildePath(path, deps.env.HOME ?? deps.env.USERPROFILE ?? deps.homeDir);
}

function sessionIdStaysInLaunchProject(flags: PiRunFlags, cwd: string, agentDir: string, homeText: string | undefined, projectText: string | undefined, deps: GsliteDeps): boolean {
	let dir = flags.sessionDir;
	if (dir === undefined && deps.env[SESSION_DIR_ENV]) dir = deps.env[SESSION_DIR_ENV];
	if (dir === undefined) {
		const project = parseLinkedJson(projectText);
		const setting = project && Object.prototype.hasOwnProperty.call(project, "sessionDir") ? project.sessionDir : parseLinkedJson(homeText)?.sessionDir;
		if (typeof setting !== "string" || setting === "") return false;
		dir = setting;
	}
	const resolvedCwd = nodePath.resolve(cwd);
	const key = resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-");
	const defaultDir = nodePath.join(nodePath.resolve(agentDir), "sessions", `--${key}--`);
	return !samePath(nodePath.resolve(resolvedCwd, expandTilde(dir, deps)), defaultDir);
}

// A linked Pi home whose settings declare npm gentle-pi loads that package
// itself; injecting GSLite too would register every shared skill, prompt and
// theme twice (issue #24), so the launch does not inject the package root.
// Any doubt keeps the injection (true), so a session is never left without
// the package: an explicit --no-extensions, options on the entry, a declared
// package that pi-rust would not load (not installed, a version the spec
// rejects, listed resources missing), a project entry that may replace the
// home's (including one a linked Git worktree inherits from its main
// checkout), or a session id that may open another project's session. False
// defers to the home's package; a candidate is a launch whose project adds
// no gentle-pi, which may take over (see takeoverExtensionPaths).
async function injectsPackage(layout: GsliteLayout, args: readonly string[], deps: GsliteDeps): Promise<boolean | TakeoverCandidate> {
	if (layout.mode !== "link" || isPiRustSubcommand(args)) return true;
	const flags = piRunFlags(args);
	if (flags.noExtensions) return true;
	const homeSettings = await readSettingsText(layout.agentDir, deps);
	if (!homeSettings) return true;
	const home = gentlePiDeclaration(homeSettings.text, "user");
	if (home.status === "uncertain") warnUncertain(layout.agentDir, deps);
	if (home.status !== "declared" || !(await confirmsGentlePi(layout.agentDir, home.sources, deps))) return true;
	// An untrusted project's settings are ignored; a trusted project's
	// npm:gentle-pi entry replaces the home's, whatever its spec or filters.
	if (flags.trust === "no-approve") return false;
	// An ACP server serves sessions for projects its clients choose, so the
	// launch directory does not identify the project settings that will apply.
	if (flags.mode === "acp") {
		deps.stderr.write("gslite: --mode acp lets a client open a session in another project, whose settings GSLite cannot check before the launch; injecting the GSLite package, so Pi may report resource name collisions\n");
		return true;
	}
	const target = await effectiveProject(flags, deps);
	if (!target) return true;
	const settings = await readProjectSettings(target.cwd, deps);
	if (!settings) return true;
	if (target.lookup && !sessionIdStaysInLaunchProject(flags, target.cwd, layout.agentDir, homeSettings.text, settings.text, deps)) {
		deps.stderr.write(`gslite: ${target.lookup.option} ${target.lookup.id} is a session id Pi looks up in its default session directory without checking the session's project, so it may open another project's session whose settings GSLite cannot check before the launch; injecting the GSLite package, so Pi may report resource name collisions\n`);
		return true;
	}
	const projectDir = settings.dir;
	const project = gentlePiDeclaration(settings.text, "project");
	if (project.status === "none") return { homeText: homeSettings.text, cwd: target.cwd, projectDir, projectText: settings.text };
	if (flags.trust !== "approve") {
		deps.stderr.write(`gslite: ${agentSettingsPath(projectDir)} declares npm:gentle-pi, which replaces the linked home's package when Pi trusts this project; injecting the GSLite package, so Pi may report resource name collisions\n`);
		return true;
	}
	if (project.status === "uncertain") {
		warnUncertain(projectDir, deps);
		return true;
	}
	return !(await confirmsGentlePi(projectDir, project.sources, deps));
}

// ---- a linked gentle-pi takeover (issue #45) ----

// The linked home's gentle-pi (for example an upstream release whose sidebar
// needs a host API pi-rust does not expose) replaces GSLite's harness when the
// launch defers to it. A takeover instead starts pi-rust with
// --no-extensions, which turns off settings package extensions and built-ins
// but still resolves settings package skills, prompts and themes, and passes
// back with --extension every extension the home would have loaded except
// gentle-pi's, plus GSLite's extensions directory (never the package root, so
// GSLite's resources do not collide with the home's gentle-pi resources).

export const GSLITE_PACKAGE = "@zhalker/gslite";

// pi-rust built-in extensions, which --no-extensions turns off.
export const PI_RUST_BUILTIN_EXTENSIONS = ["llama.cpp", "codemode", "tool-search", "mcp"] as const;

interface TakeoverCandidate {
	homeText: string | undefined;
	// The project working directory and the `.pi` directory of the project
	// settings that apply (a linked worktree may inherit its main checkout's).
	cwd: string;
	projectDir: string;
	projectText: string | undefined;
}

const NPM_PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;

// `npm:<name>[@<spec>]` as pi-rust reads it: the text after `npm:` is trimmed
// and a scoped name keeps its leading `@`; undefined for a name GSLite does
// not accept.
function npmSource(source: string): { name: string; spec?: string } | undefined {
	const rest = source.slice("npm:".length).trim();
	const at = rest.indexOf("@", rest.startsWith("@") ? 1 : 0);
	const name = at < 0 ? rest : rest.slice(0, at);
	if (!NPM_PACKAGE_NAME.test(name)) return undefined;
	return at < 0 ? { name } : { name, spec: rest.slice(at + 1).trim() };
}

// A source pi-rust resolves as a local path: no source type or URL scheme
// (`git:`, `github:`, `https://`, `ssh://`, `marketplace:`, `file:` ...), no
// `git@` remote, no `~` and no surrounding whitespace. A Windows drive path
// is local.
function isLocalSource(source: string): boolean {
	if (source === "" || source.trim() !== source || source.startsWith("~") || source.startsWith("git@")) return false;
	if (/^[A-Za-z]:[\\/]/.test(source)) return true;
	return !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(source);
}

// The local directory pi-rust loads a linked home `packages` entry from; null
// for the entries a takeover replaces (gentle-pi and GSLite itself);
// undefined when `--extension <dir>` cannot reproduce the entry: an object
// with a real option (a null field is absent), a source that is not npm or a
// local path, a local path that does not exist, or an npm package that is not
// installed under <agent>/npm/node_modules, names another package or has a
// version the spec does not accept.
async function linkedPackagePath(agentDir: string, entry: unknown, deps: GsliteDeps): Promise<string | null | undefined> {
	let source: unknown = entry;
	if (entry && typeof entry === "object" && !Array.isArray(entry)) {
		const object = entry as Record<string, unknown>;
		if (Object.entries(object).some(([key, value]) => key !== "source" && value !== undefined && value !== null)) return undefined;
		source = object.source;
	}
	if (typeof source !== "string") return undefined;
	if (source.startsWith("npm:")) {
		const npm = npmSource(source);
		if (!npm) return undefined;
		if (npm.name === GENTLE_PI_PACKAGE || npm.name === GSLITE_PACKAGE) return null;
		if (npm.spec === "") return undefined;
		const dir = nodePath.dirname(agentNpmPackageManifestPath(agentDir, npm.name));
		if (!(await deps.pathExists(dir))) return undefined;
		const manifest = parseLinkedJson(await deps.readAgentPackageManifest(agentDir, npm.name));
		if (!manifest || manifest.name !== npm.name || typeof manifest.version !== "string") return undefined;
		return checkGentlePiVersion(npm.spec, manifest.version) === "accepted" ? dir : undefined;
	}
	if (!isLocalSource(source)) return undefined;
	const resolved = nodePath.resolve(agentDir, source);
	return (await deps.pathExists(resolved)) ? resolved : undefined;
}

const BUILTIN_GLOB = /^builtin:([A-Za-z0-9._*?-]+)$/;
const BUILTIN_EXACT = /^builtin:([A-Za-z0-9][A-Za-z0-9._-]*)$/;

// pi-rust's top-level `extensions` setting as it applies to built-in
// extensions (discovery.rs is_enabled_by_overrides / autoload_override):
// enabled by default, a `!<glob>` matching `builtin:<name>` disables it, an
// exact `+builtin:<name>` enables it again and an exact `-builtin:<name>`
// disables it last. undefined when the setting holds anything the launcher
// cannot reproduce: not a string array, a local extension path or override,
// a glob beyond `*` and `?`, or an unknown built-in.
function enabledBuiltinExtensions(setting: unknown): string[] | undefined {
	if (setting === undefined || setting === null) return PI_RUST_BUILTIN_EXTENSIONS.map((name) => `builtin:${name}`);
	if (!Array.isArray(setting)) return undefined;
	const known = (name: string | undefined): name is string => name !== undefined && (PI_RUST_BUILTIN_EXTENSIONS as readonly string[]).includes(name);
	const excluded: RegExp[] = [];
	const included = new Set<string>();
	const removed = new Set<string>();
	for (const pattern of setting) {
		if (typeof pattern !== "string") return undefined;
		const directive = pattern.slice(0, 1);
		const target = pattern.slice(1);
		if (directive === "!") {
			const glob = BUILTIN_GLOB.exec(target)?.[1];
			if (glob === undefined || glob.includes("**")) return undefined;
			excluded.push(new RegExp(`^builtin:${glob.replace(/\./g, "\\.").replace(/\*/g, ".*").replace(/\?/g, ".")}$`));
		} else if (directive === "+" || directive === "-") {
			const name = BUILTIN_EXACT.exec(target)?.[1];
			if (!known(name)) return undefined;
			(directive === "+" ? included : removed).add(name);
		} else return undefined;
	}
	return PI_RUST_BUILTIN_EXTENSIONS
		.filter((name) => !removed.has(name) && (included.has(name) || !excluded.some((test) => test.test(`builtin:${name}`))))
		.map((name) => `builtin:${name}`);
}

// A list setting that adds nothing: absent, null (None in pi-rust) or empty.
function addsNothing(value: unknown): boolean {
	return value === undefined || value === null || (Array.isArray(value) && value.length === 0);
}

// The takeover's `--extension` list, in order: GSLite's extensions directory,
// the linked home's other packages (deduplicated), its local `extensions`
// directory when it exists, then the enabled built-ins. undefined (defer, as
// before) whenever the launcher cannot reconstruct what pi-rust would load:
// project packages or extensions (in its settings or a `.pi/extensions`
// directory), project settings that are not a JSON object, a package entry
// linkedPackagePath cannot reproduce, an `extensions` setting
// enabledBuiltinExtensions cannot evaluate, or any read failure. It only
// reads; nothing is written.
async function takeoverExtensionPaths(layout: GsliteLayout, candidate: TakeoverCandidate, deps: GsliteDeps): Promise<string[] | undefined> {
	try {
		if (candidate.projectText !== undefined) {
			const project = parseLinkedJson(candidate.projectText);
			if (!project || !addsNothing(project.packages) || !addsNothing(project.extensions)) return undefined;
		}
		for (const dir of new Set([projectPiDir(candidate.cwd), candidate.projectDir])) {
			if (await deps.pathExists(nodePath.join(dir, "extensions"))) return undefined;
		}
		const home = parseLinkedJson(candidate.homeText);
		if (!home || !Array.isArray(home.packages)) return undefined;
		const builtins = enabledBuiltinExtensions(home.extensions);
		if (!builtins) return undefined;
		const paths = [nodePath.join(deps.packageRoot, "extensions")];
		for (const entry of home.packages) {
			const resolved = await linkedPackagePath(layout.agentDir, entry, deps);
			if (resolved === undefined) return undefined;
			if (resolved !== null) paths.push(resolved);
		}
		const localExtensions = nodePath.join(layout.agentDir, "extensions");
		if (await deps.pathExists(localExtensions)) paths.push(localExtensions);
		return [...new Set([...paths, ...builtins])];
	} catch {
		return undefined;
	}
}

async function gsliteLaunch(layout: GsliteLayout, args: readonly string[], deps: GsliteDeps): Promise<GsliteLaunch> {
	const decision = await injectsPackage(layout, args, deps);
	if (decision === true) return { mode: "full" };
	if (decision === false) return { mode: "defer" };
	const extensionPaths = await takeoverExtensionPaths(layout, decision, deps);
	return extensionPaths ? { mode: "takeover", extensionPaths, projectCwd: nodePath.resolve(decision.cwd) } : { mode: "defer" };
}

// The owned launcher dispatcher `gslite bundled-install` writes into `<home>/bin`
// (the DISPATCHER file of lib/gslite-bundled-launcher.ts); the first-run hand-off
// runs it with Node exactly as the owned launcher wrappers do.
export const GSLITE_BUNDLED_DISPATCHER = "gslite-dispatch.mjs";

const BUNDLED_LAUNCHER = "the bundled GSLite launcher";

// First-run auto-provision stays session-only. Existing selections are delegated
// before parsing any command; only the selected entry itself continues locally.
// A failed check, install or hand-off never falls through to bootstrap pi-rust.
// Every first-run notice goes to stderr (stdout belongs to RPC/JSON sessions).
async function provisionBundledSession(stateRoot: string, argv: readonly string[], deps: GsliteDeps): Promise<number | undefined> {
	try {
		if (await deps.hasBundledInstall(stateRoot)) {
			// A selection may have appeared since the initial preflight. Only the
			// selected entry itself may keep running locally, not the bootstrap.
			const dispatcher = await deps.resolveBundledHandoff(stateRoot);
			return dispatcher === undefined ? undefined : runBundledDispatcher(dispatcher, argv, deps);
		}
	} catch (error) {
		deps.stderr.write(`gslite: could not check the bundled GSLite install in ${stateRoot} (${message(error)}); nothing was installed or started\n`);
		return 1;
	}
	deps.stderr.write(`gslite: no bundled GSLite install found in ${stateRoot}; installing the latest GSLite release there now (this can take a few minutes on Windows)\n`);
	let outcome: GsliteBundledInstallOutcome;
	try {
		outcome = await deps.bundledInstall(stateRoot, "release");
	} catch (error) {
		deps.stderr.write(`gslite: ${message(error)}\n`);
		return 1;
	}
	for (const line of bundledInstallReport(outcome, deps.platform, Boolean(deps.migration))) deps.stderr.write(`gslite: ${line}\n`);
	let dispatcher: GsliteBundledDispatcher;
	try {
		dispatcher = await deps.verifyBundledDispatcher(stateRoot);
	} catch (error) {
		deps.stderr.write(`gslite: ${message(error)}; the bundled session was not started\n`);
		return 1;
	}
	if (!await migrate({ kind: "first-run", argv, binDir: outcome.binDir, verifyLauncher: async () => dispatcher }, deps)) {
		deps.stderr.write("gslite: warning: migration was not completed; continuing with the verified bundled session\n");
	}
	deps.stderr.write("gslite: starting the bundled GSLite session\n");
	return runBundledDispatcher(dispatcher, argv, deps);
}

// Preserve session argv/environment, except the private wrapper protocol: a
// user-typed sentinel via a global shim must never become owned-run evidence.
// The production spawn adapter supplies shell:false and signal forwarding.
function runBundledDispatcher(target: GsliteBundledDispatcher, argv: readonly string[], deps: GsliteDeps): Promise<number> | number {
	const dispatcher = typeof target === "string" ? target : target.path;
	const nodeArgs = typeof target === "string" ? [target] : target.nodeArgs;
	let child: ChildLike;
	try {
		const env = { ...deps.env };
		delete env[OWNED_LAUNCHER_ENV];
		// Only leading sentinels can be protocol. Later occurrences are user
		// arguments (for example the value of -p), not wrapper provenance.
		let start = 0;
		while (argv[start] === OWNED_LAUNCHER_ARG) start++;
		child = deps.spawn(deps.execPath, [...nodeArgs, ...argv.slice(start)], { env, stdio: "inherit" });
	} catch (error) {
		deps.stderr.write(`gslite: failed to start ${BUNDLED_LAUNCHER} (${dispatcher}): ${message(error)}\n`);
		return 1;
	}
	return waitForChild(child, dispatcher, deps.stderr, BUNDLED_LAUNCHER);
}

async function migrate(input: MigrationFlowInput, deps: GsliteDeps): Promise<boolean> {
	if (!deps.migration) return true;
	if (input.kind === "owned-run" && (!input.ownedLauncher || !migrationIsInteractive(input.argv, { ...deps.migration, env: deps.env }))) return true;
	try {
		return await deps.migration.withScratch(scratch => runMigrationFlow(input, {
			...deps.migration!, scratch, platform: deps.platform, env: deps.env,
			homeDir: deps.homeDir, stateHome: resolveGsliteHome(deps.env, deps.homeDir), packageRoot: deps.packageRoot, stderr: deps.stderr,
		}));
	} catch (error) {
		deps.stderr.write(`gslite: could not prepare migration (${message(error)}); no global removal was requested\n`);
		return false;
	}
}

export async function runGslite(argv: readonly string[], deps: GsliteDeps): Promise<number> {
	// Never forward wrapper/dispatcher provenance through a bootstrap or to pi.
	const cleanEnv = { ...deps.env };
	delete cleanEnv[OWNED_LAUNCHER_ENV];
	deps = { ...deps, env: cleanEnv };
	// The selected package owns command semantics too, even options this bootstrap
	// does not know yet. Never read linked settings, prepare a layout, or prompt
	// before this read-only check. No selection means the previous local behavior.
	let home: string | undefined;
	try {
		home = resolveGsliteHome(deps.env, deps.homeDir);
	} catch {
		// An invalid override cannot identify a bundle. Preserve local help/version
		// and parser errors; commands needing the home report its error below.
		// Never inspect the filesystem relative to an invalid home.
	}
	if (home !== undefined) {
		let dispatcher: GsliteBundledDispatcher | undefined;
		try {
			dispatcher = await deps.resolveBundledHandoff(home);
		} catch (error) {
			// Explicit repair may recreate an absent owned dispatcher, but must
			// never bypass selection validation or a foreign/edited file refusal.
			if (!(error instanceof BundledLauncherError && error.code === "missing-dispatcher" && parseGsliteArgs(argv).kind === "bundled-install")) {
				deps.stderr.write(`gslite: could not check the bundled GSLite install in ${home} (${message(error)}); nothing was installed or started\n`);
				return 1;
			}
		}
		if (dispatcher !== undefined) return runBundledDispatcher(dispatcher, argv, deps);
	}
	const command = parseGsliteArgs(argv);
	if (home !== undefined && deps.ownedLauncher && command.kind !== "bundled-install") {
		// Only the selected entry can reach here; a delegating bootstrap returned
		// above and its child receives no owned-launcher evidence.
		if (!await migrate({ kind: "owned-run", argv, ownedLauncher: true, binDir: nodePath.join(home, "bin"), verifyLauncher: () => deps.verifyBundledDispatcher(home!) }, deps)) return 1;
	}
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
	if (command.kind === "bundled-install" || command.kind === "upgrade-gslite") {
		const channel: GsliteChannel = command.kind === "bundled-install" ? "release" : command.channel;
		try {
			// The bundled home is always the GSLite state root; --link/--isolated/--home
			// select only the agent home and are irrelevant here. Nothing is prepared
			// before resolution, so a main/incomplete refusal (or any other failure)
			// leaves no home, agent or config directory behind.
			const home = resolveGsliteHome(deps.env, deps.homeDir);
			const outcome = await deps.bundledInstall(home, channel);
			for (const line of bundledInstallReport(outcome, deps.platform, command.kind === "bundled-install" && Boolean(deps.migration))) deps.stdout.write(`gslite: ${line}\n`);
			if (command.kind === "bundled-install" && !await migrate({ kind: "bundled-install", argv, binDir: outcome.binDir, ownedLauncher: deps.ownedLauncher, verifyLauncher: () => deps.verifyBundledDispatcher(home) }, deps)) return 1;
			return 0;
		} catch (error) {
			deps.stderr.write(`gslite: ${message(error)}\n`);
			return 1;
		}
	}
	let layout: GsliteLayout;
	let stateRoot: string;
	try {
		stateRoot = resolveGsliteHome(deps.env, deps.homeDir);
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
	} catch (error) {
		deps.stderr.write(`gslite: ${message(error)}\n`);
		return 1;
	}
	// Only a session run on a GSLite-owned agent home auto-provisions: a linked Pi
	// home (--link or a persisted link) and pi-rust management subcommands
	// (extensions, install, update --extensions, ...) never do. It runs before the
	// layout is prepared, so the composition still sees a previously absent home.
	if (command.kind === "run" && layout.mode !== "link" && !isPiRustSubcommand(command.args)) {
		const handedOff = await provisionBundledSession(stateRoot, argv, deps);
		if (handedOff !== undefined) return handedOff;
	}
	try {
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
	const launch = await gsliteLaunch(layout, command.args, deps);
	const env = buildGsliteEnv(deps.env, layout, { packageRoot: deps.packageRoot, piRustBin, userHomeDir: deps.homeDir, launch });
	const invocation = gsliteInvocation(deps.packageRoot, piRustBin, command.args, launch);
	let child: ChildLike;
	try {
		child = deps.spawn(invocation.command, invocation.args, { env, stdio: "inherit" });
	} catch (error) {
		deps.stderr.write(`gslite: failed to start pi-rust (${invocation.command}): ${message(error)}\n`);
		return 1;
	}
	return waitForChild(child, invocation.command, deps.stderr);
}
