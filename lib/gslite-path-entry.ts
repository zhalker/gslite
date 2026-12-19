import * as nodeFs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";

/** No CLI, prompts, process.env reads, launcher execution, or work on import.
 * Callers must verify the owned launcher and obtain interactive consent BEFORE apply.
 * Planning and prediction are read-only; neither is evidence of launcher verification.
 */
export const PATH_ENTRY_SCHEMA = "gslite.path-entry/v1" as const;
export const PATH_ENTRY_CHANGED_MESSAGE = "Open a new terminal so it finds the owned `gslite` launcher.";
export const PATH_ENTRY_MANUAL_MESSAGE = "Add this line to <file>, then open a new terminal: <line>";

/** Data travels only through the child environment, never PowerShell source text.
 * Remove uses ordinal EXACT spelling, not add's case/trailing-slash equivalence:
 * a user-edited spelling is not this transaction's property.
 */
export const PATH_ENTRY_POWERSHELL_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$entry = $env:GSLITE_PATH_ENTRY
$mode = $env:GSLITE_PATH_MODE
$subkey = $env:GSLITE_PATH_SUBKEY
if ([string]::IsNullOrEmpty($entry) -or $entry.Contains(';') -or $entry.Contains([char]0) -or ($mode -ne 'add' -and $mode -ne 'remove')) { throw 'Invalid PATH operation' }
if ($subkey -ne 'Environment' -and $subkey -notmatch '^Software\\gslite-test-[a-zA-Z0-9-]+$') { throw 'Invalid registry subkey' }
$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($subkey, $true)
if ($null -eq $key) { throw 'Registry subkey is missing' }
try {
  $options = [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames
  $exists = @($key.GetValueNames()) -contains 'Path'
  $raw = $key.GetValue('Path', $null, $options)
  $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
  if ($exists) {
    $kind = $key.GetValueKind('Path')
    if ($kind -ne [Microsoft.Win32.RegistryValueKind]::String -and $kind -ne [Microsoft.Win32.RegistryValueKind]::ExpandString) { throw 'Unsupported Path registry kind' }
  }
  $parts = @()
  if ($null -ne $raw) { $parts = @(([string]$raw).Split(';') | Where-Object { $_.Length -gt 0 }) }
  $equivalent = @($parts | Where-Object { [string]::Equals($_.TrimEnd([char]92), $entry.TrimEnd([char]92), [StringComparison]::OrdinalIgnoreCase) })
  $exact = @($parts | Where-Object { [string]::Equals($_, $entry, [StringComparison]::Ordinal) })
  if ($mode -eq 'add' -and $equivalent.Count -gt 0) { [Console]::Write('{"status":"unchanged"}'); return }
  if ($mode -eq 'remove' -and $exact.Count -ne 1) { [Console]::Write('{"status":"kept"}'); return }
  if ($mode -eq 'add') { $next = (@($entry) + $parts) -join ';' }
  else { $next = @($parts | Where-Object { -not [string]::Equals($_, $entry, [StringComparison]::Ordinal) }) -join ';' }
  # Re-read raw value AND kind immediately before mutation; never restore a snapshot.
  $stillExists = @($key.GetValueNames()) -contains 'Path'
  $stillKind = $kind
  if ($stillExists) { $stillKind = $key.GetValueKind('Path') }
  $current = $key.GetValue('Path', $null, $options)
  if ($exists -ne $stillExists -or $kind -ne $stillKind -or -not [object]::Equals($raw, $current)) { throw 'Concurrent Path edit; no write performed' }
  $key.SetValue('Path', $next, $kind)
  # SetEnvironmentVariable is ONLY a notification mechanism, NEVER the Path writer.
  # A throwaway test key is NOT the user environment: never touch Environment then.
  if ($subkey -eq 'Environment') {
    $dummy = 'GSLITE_PATH_NOTIFY_' + [Guid]::NewGuid().ToString('N')
    try {
      try { [Environment]::SetEnvironmentVariable($dummy, '1', 'User') }
      finally { [Environment]::SetEnvironmentVariable($dummy, $null, 'User') }
    } catch { [Console]::Error.WriteLine('PATH updated; refresh notification failed') }
  }
  if ($mode -eq 'add') { [Console]::Write('{"status":"added"}') }
  else { [Console]::Write('{"status":"removed"}') }
} finally { $key.Close() }
`.trim();

type Env = Readonly<Record<string, string | undefined>>;
/** Only the synchronous operations/options this adapter uses, not every Node overload. */
export interface PathEntryFs {
	lstatSync(file: string): nodeFs.Stats;
	statSync(file: string): Pick<nodeFs.Stats, "isFile">;
	openSync(file: string, flags: nodeFs.OpenMode, mode?: nodeFs.Mode): number;
	fstatSync(fd: number): nodeFs.Stats;
	closeSync(fd: number): void;
	readFileSync(fd: number, encoding: "utf8"): string;
	writeFileSync(fd: number, bytes: string): void;
	mkdirSync(dir: string, options?: { recursive?: boolean; mode?: nodeFs.Mode }): string | undefined | void;
	renameSync(from: string, to: string): void;
	unlinkSync(file: string): void;
	chmodSync(file: string, mode: number): void;
	readdirSync(dir: string): string[];
	accessSync(file: string, mode: number): void;
}
export type PathEntryPlan =
	| { kind: "none"; reason: string }
	| { kind: "registry"; key: string; name: "Path"; entry: string; systemRoot: string }
	| { kind: "profile"; path: string; line: string; create: boolean }
	| { kind: "manual"; path?: string; line: string; reason: string };
type RegistryPlan = Extract<PathEntryPlan, { kind: "registry" }>;
type ProfilePlan = Extract<PathEntryPlan, { kind: "profile" }>;
export interface PathEntryInput {
	platform: string;
	env: Env;
	homeDir: string;
	binDir: string;
	fs?: PathEntryFs;
}
export interface PowerShellOptions {
	encoding: "utf8";
	shell: false;
	cwd: string;
	timeout: number;
	maxBuffer: number;
	windowsHide: true;
	env: Record<string, string>;
}
export type PowerShellRunner = (exe: string, args: string[], options: PowerShellOptions) => {
	status: number | null; stdout: string; stderr: string; error?: Error;
};
export interface PathEntryDeps {
	fs?: PathEntryFs;
	runPowerShell?: PowerShellRunner;
}
export type PathEntryReceipt = { schema: typeof PATH_ENTRY_SCHEMA } & (
	| { kind: "registry"; key: string; name: "Path"; entry: string; systemRoot: string }
	// Older v1 receipts have no separator metadata: never guess ownership of a newline.
	| { kind: "profile"; path: string; line: string; created: boolean; separator?: "" | "\n"; identity: { dev: number; ino: number } }
);
export type PathEntryResult =
	| { status: "unchanged" }
	| { status: "manual"; message: string }
	| { status: "changed"; message: typeof PATH_ENTRY_CHANGED_MESSAGE; receipt: PathEntryReceipt };
export type PathEntryRevertResult = { status: "removed" } | { status: "kept"; reason: string };

function envValue(env: Env, name: string, windows: boolean): string {
	const key = windows ? Object.keys(env).find(key => key.toLowerCase() === name.toLowerCase()) : name;
	return (key && env[key]) || "";
}
function equivalent(a: string, b: string, windows: boolean): boolean {
	return windows ? a.replace(/\\+$/, "").toLowerCase() === b.replace(/\\+$/, "").toLowerCase() : a === b;
}
function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException)?.code === "ENOENT"; }
function lstat(io: PathEntryFs, file: string): nodeFs.Stats | undefined {
	try { return io.lstatSync(file); } catch (error) { if (missing(error)) return undefined; throw error; }
}
function regular(stat: nodeFs.Stats | undefined): stat is nodeFs.Stats { return !!stat && !stat.isSymbolicLink() && stat.isFile(); }
function identity(stat: nodeFs.Stats): { dev: number; ino: number } { return { dev: stat.dev, ino: stat.ino }; }
function sameFile(a: { dev: number; ino: number }, b: { dev: number; ino: number }): boolean { return a.dev === b.dev && a.ino === b.ino; }
function exactLines(text: string, line: string): number {
	return text.split(/\r?\n/).filter(part => part === line).length;
}
function unsafeBin(bin: string): boolean { return !path.posix.isAbsolute(bin) || /[\x00-\x1f\x7f"'`$\\:]/.test(bin); }
function validRoot(root: string): boolean { return /^[a-z]:\\/i.test(root) && path.win32.isAbsolute(root) && !/[\x00-\x1f]/.test(root); }
function manual(file: string | undefined, line: string, reason: string): PathEntryPlan { return { kind: "manual", ...(file ? { path: file } : {}), line, reason }; }

export function planPathEntry(input: PathEntryInput): PathEntryPlan {
	const { platform, env, homeDir, binDir } = input;
	const io = input.fs ?? nodeFs;
	const windows = platform === "win32";
	if (windows) {
		if (!path.win32.isAbsolute(binDir) || /[;\x00-\x1f]/.test(binDir)) return manual(undefined, binDir, "Unsafe Windows PATH entry");
		if (envValue(env, "PATH", true).split(";").some(entry => equivalent(entry, binDir, true))) return { kind: "none", reason: "bin-already-on-path" };
		const systemRoot = envValue(env, "SystemRoot", true);
		if (!validRoot(systemRoot)) return manual(undefined, binDir, "An absolute SystemRoot is required");
		return { kind: "registry", key: "Environment", name: "Path", entry: binDir, systemRoot };
	}
	const shell = path.posix.basename(env.SHELL ?? "");
	let file: string;
	if (shell === "zsh") file = path.join(env.ZDOTDIR && path.isAbsolute(env.ZDOTDIR) ? env.ZDOTDIR : homeDir, ".zshrc");
	else if (shell === "fish") file = path.join(env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.join(homeDir, ".config"), "fish", "conf.d", "gslite.fish");
	else if (shell === "bash" && platform === "darwin") file = [".bash_profile", ".bash_login", ".profile"].map(name => path.join(homeDir, name)).find(file => !!lstat(io, file)) ?? path.join(homeDir, ".bash_profile");
	else file = path.join(homeDir, shell === "bash" ? ".bashrc" : ".profile");
	const line = shell === "fish" ? `set -gx PATH '${binDir}' $PATH # gslite bundled install` : `export PATH="${binDir}:$PATH" # gslite bundled install`;
	if (unsafeBin(binDir)) return manual(file, line, "The bin path cannot be safely quoted; choose a quoting-safe owned launcher path");
	if (envValue(env, "PATH", false).split(":").includes(binDir)) return { kind: "none", reason: "bin-already-on-path" };
	try {
		assertParents(io, file);
		const stat = lstat(io, file);
		if (stat && !regular(stat)) return manual(file, line, "Profile is a link or non-regular file");
		if (stat && exactLines(readRegular(io, file, stat), line)) return { kind: "none", reason: "line-already-present" };
		return { kind: "profile", path: file, line, create: !stat };
	} catch { return manual(file, line, "Profile cannot be safely inspected"); }
}

/** Check ancestors as well: O_NOFOLLOW protects only the final component. */
function assertParents(io: PathEntryFs, file: string): void {
	let dir = path.dirname(file);
	for (;;) {
		const stat = lstat(io, dir);
		if (stat && (stat.isSymbolicLink() || !stat.isDirectory())) throw new Error("Unsafe profile/receipt parent");
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
}
function readRegular(io: PathEntryFs, file: string, expected: nodeFs.Stats): string {
	const fd = io.openSync(file, nodeFs.constants.O_RDONLY | (nodeFs.constants.O_NOFOLLOW ?? 0));
	try {
		const actual = io.fstatSync(fd);
		if (!actual.isFile() || !sameFile(expected, actual)) throw new Error("Profile changed during inspection");
		return io.readFileSync(fd, "utf8");
	} finally { io.closeSync(fd); }
}
function validateRegistry(plan: RegistryPlan): void {
	if (plan.name !== "Path" || (plan.key !== "Environment" && !/^Software\\gslite-test-[a-zA-Z0-9-]+$/.test(plan.key))
		|| !validRoot(plan.systemRoot) || !path.win32.isAbsolute(plan.entry) || /[;\x00-\x1f]/.test(plan.entry)) throw new Error("Invalid registry plan");
}
function runRegistry(plan: RegistryPlan, mode: "add" | "remove", deps: PathEntryDeps): string {
	validateRegistry(plan);
	const exe = path.win32.join(plan.systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	const options: PowerShellOptions = {
		encoding: "utf8", shell: false, windowsHide: true, cwd: path.win32.parse(plan.systemRoot).root,
		timeout: 15000, maxBuffer: 65536,
		env: { SystemRoot: plan.systemRoot, GSLITE_PATH_ENTRY: plan.entry, GSLITE_PATH_MODE: mode, GSLITE_PATH_SUBKEY: plan.key },
	};
	const run: PowerShellRunner = deps.runPowerShell ?? ((file, args, settings) => spawnSync(file, args, settings));
	const result = run(exe, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", PATH_ENTRY_POWERSHELL_SCRIPT], options);
	if (result.error || result.status !== 0 || result.stdout.length > options.maxBuffer || result.stderr.length > options.maxBuffer) throw new Error("Registry PATH operation failed", { cause: result.error });
	const status = JSON.parse(result.stdout).status;
	if (!(mode === "add" ? ["added", "unchanged"] : ["removed", "kept"]).includes(status)) throw new Error("Invalid registry PATH response");
	return status;
}

/** Exclusive sibling temp + exactly one rename on successful publication. */
function atomicWrite(io: PathEntryFs, target: string, bytes: string, mode: number, beforeRename?: () => void): void {
	assertParents(io, target);
	const temp = path.join(path.dirname(target), `.gslite-path-${randomUUID()}.tmp`);
	let created = false;
	try {
		const fd = io.openSync(temp, "wx", mode);
		created = true;
		try { io.writeFileSync(fd, bytes); } finally { io.closeSync(fd); }
		// umask must not strip an existing profile's mode during rollback.
		io.chmodSync(temp, mode);
		beforeRename?.();
		io.renameSync(temp, target);
		created = false;
	} finally { if (created) io.unlinkSync(temp); }
}
function persistReceipt(receipt: PathEntryReceipt, home: string, io: PathEntryFs): void {
	if (!path.isAbsolute(home)) throw new Error("Receipt home must be absolute");
	const file = path.join(home, "gslite", "path-entry.json");
	assertParents(io, file);
	io.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	assertParents(io, file);
	const existing = lstat(io, file);
	if (existing && !regular(existing)) throw new Error("Unsafe receipt file");
	atomicWrite(io, file, JSON.stringify(receipt, null, 2) + "\n", 0o600);
}

export function applyPathEntry(plan: PathEntryPlan, deps: PathEntryDeps & { home: string }): PathEntryResult {
	if (plan.kind === "none") return { status: "unchanged" };
	if (plan.kind === "manual") return { status: "manual", message: PATH_ENTRY_MANUAL_MESSAGE.replace("<file>", plan.path ?? "your user PATH configuration").replace("<line>", plan.line) };
	const io = deps.fs ?? nodeFs;
	let receipt: PathEntryReceipt;
	if (plan.kind === "registry") {
		if (runRegistry(plan, "add", deps) === "unchanged") return { status: "unchanged" };
		receipt = { schema: PATH_ENTRY_SCHEMA, ...plan };
	} else {
		validateProfile(plan);
		assertParents(io, plan.path);
		const before = lstat(io, plan.path);
		if (before && !regular(before)) throw new Error("Unsafe non-regular profile or link");
		if (plan.create !== !before) throw new Error("Profile changed since planning");
		if (before && exactLines(readRegular(io, plan.path, before), plan.line)) return { status: "unchanged" };
		if (plan.create) {
			io.mkdirSync(path.dirname(plan.path), { recursive: true });
			assertParents(io, plan.path);
		}
		const flags = plan.create ? "wx" : nodeFs.constants.O_WRONLY | nodeFs.constants.O_APPEND | (nodeFs.constants.O_NOFOLLOW ?? 0);
		const fd = io.openSync(plan.path, flags, 0o644);
		try {
			const stat = io.fstatSync(fd);
			if (!stat.isFile() || (before && !sameFile(stat, before))) throw new Error("Profile changed before append");
			const previous = before ? readRegular(io, plan.path, stat) : "";
			const separator = previous && !previous.endsWith("\n") ? "\n" : "";
			receipt = { schema: PATH_ENTRY_SCHEMA, kind: "profile", path: plan.path, line: plan.line, created: plan.create, separator, identity: identity(stat) };
			io.writeFileSync(fd, separator + plan.line + "\n");
		} finally { io.closeSync(fd); }
	}
	try { persistReceipt(receipt, deps.home, io); }
	catch (error) {
		try {
			const rollback = revertPathEntry(receipt, deps);
			if (rollback.status !== "removed") throw new Error(rollback.reason);
		} catch (rollbackError) { throw new AggregateError([error, rollbackError], "PATH receipt failed and rollback could not be verified"); }
		throw error;
	}
	return { status: "changed", message: PATH_ENTRY_CHANGED_MESSAGE, receipt };
}

function validateProfile(plan: { path: string; line: string }): void {
	if (!path.isAbsolute(plan.path) || /[\x00\r\n]/.test(plan.path) || /[\x00\r\n]/.test(plan.line)) throw new Error("Invalid profile plan");
	const shell = /^export PATH="([^"\n]*):\$PATH" # gslite bundled install$/.exec(plan.line)
		?? /^set -gx PATH '([^'\n]*)' \$PATH # gslite bundled install$/.exec(plan.line);
	if (!shell || unsafeBin(shell[1])) throw new Error("Unsafe profile line");
}

/** Receipt is a rollback capability, not a full PATH/profile snapshot. Keep ambiguous
 * duplicates, replacement files, missing entries, links, and edited spellings intact.
 * Never remove the receipt itself: the caller decides its transaction lifecycle.
 */
export function revertPathEntry(receipt: PathEntryReceipt, deps: PathEntryDeps): PathEntryRevertResult {
	if (receipt.schema !== PATH_ENTRY_SCHEMA) throw new Error("Invalid PATH receipt schema");
	if (receipt.kind === "registry") {
		const status = runRegistry(receipt, "remove", deps);
		return status === "removed" ? { status } : { status: "kept", reason: "Exact registry entry missing, edited, or ambiguous" };
	}
	if (receipt.kind !== "profile") throw new Error("Invalid PATH receipt kind");
	validateProfile(receipt);
	const io = deps.fs ?? nodeFs;
	assertParents(io, receipt.path);
	const stat = lstat(io, receipt.path);
	if (!regular(stat) || !sameFile(stat, receipt.identity)) return { status: "kept", reason: "Profile missing, linked, or replaced" };
	const before = readRegular(io, receipt.path, stat);
	if (exactLines(before, receipt.line) !== 1) return { status: "kept", reason: "Exact profile line missing, edited, or ambiguous" };
	if (receipt.separator !== undefined && receipt.separator !== "" && receipt.separator !== "\n") throw new Error("Invalid profile receipt separator");
	// Remove only the exact line and the separator this apply owned. In particular,
	// a pre-existing final CR belongs to the original file, not to our added LF.
	const parts: string[] = before.match(/[^\n]*\n|[^\n]+$/g) ?? [];
	const index = parts.findIndex(part => part.replace(/\r?\n$/, "") === receipt.line);
	let prefix = parts.slice(0, index).join("");
	// The separator is ours to remove only while our line is still the last one:
	// content appended after it (a concurrent user edit) needs that separator.
	if (receipt.separator && index === parts.length - 1) {
		if (!prefix.endsWith(receipt.separator)) return { status: "kept", reason: "Profile separator missing or edited" };
		prefix = prefix.slice(0, -receipt.separator.length);
	}
	const after = prefix + parts.slice(index + 1).join("");
	const check = () => {
		const current = lstat(io, receipt.path);
		if (!regular(current) || !sameFile(current, stat) || readRegular(io, receipt.path, current) !== before) throw new Error("Concurrent profile edit; rollback refused");
	};
	if (receipt.created && !after) { check(); io.unlinkSync(receipt.path); }
	else atomicWrite(io, receipt.path, after, stat.mode & 0o7777, check);
	return { status: "removed" };
}

/** Predicts PATH file lookup, not shell functions/aliases. Relative/empty components
 * are never probed (no implicit cwd execution). Windows machine PATH precedes user
 * PATH: registry plans REQUIRE machinePath from a trusted fresh-session snapshot
 * (an empty string is valid). A flattened process PATH cannot reveal that boundary;
 * silently guessing would misidentify pnpm's old user bin as a future competitor.
 */
export function predictShadow(input: PathEntryInput & { plan: PathEntryPlan; machinePath?: string }): string | null {
	const { platform, env, binDir, plan } = input;
	const io = input.fs ?? nodeFs;
	const windows = platform === "win32";
	const flavor = windows ? path.win32 : path;
	let prefix = envValue(env, "PATH", windows);
	if (plan.kind === "profile") return null; // Its exact prepend wins over inherited PATH.
	if (plan.kind === "registry") {
		if (typeof input.machinePath !== "string") throw new Error("machinePath snapshot is required for registry shadow prediction");
		prefix = input.machinePath;
	}
	for (let entry of prefix.split(windows ? ";" : ":")) {
		if (windows) entry = entry.replace(/%([^%]+)%/g, (original, key) => envValue(env, key, true) || original);
		if (equivalent(entry, binDir, windows)) break;
		if (!flavor.isAbsolute(entry)) continue;
		try {
			if (windows) {
				const names = io.readdirSync(entry) as string[];
				for (const ext of ["exe", "cmd", "bat", "ps1"]) {
					const name = names.find(name => name.toLowerCase() === `gslite.${ext}`);
					if (name) { const file = flavor.join(entry, name); if (io.statSync(file).isFile()) return file; }
				}
			} else {
				const file = flavor.join(entry, "gslite");
				if (io.statSync(file).isFile()) { io.accessSync(file, nodeFs.constants.X_OK); return file; }
			}
		} catch { /* Missing/unreadable candidates cannot be established as competitors. */ }
	}
	return null;
}
