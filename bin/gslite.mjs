#!/usr/bin/env node
// GSLite owned-launcher evidence consumer v1.
// The standalone `gslite` command: GSLite on a pinned pi-rust with its own
// `.gslite` home. All logic lives in runtime/gslite-launcher.mjs; this file only
// wires the real filesystem, provisioning and process spawn into it.

import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, constants as fsConstants, fchmodSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createInterface } from "node:readline";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agentNpmPackageManifestPath, agentSettingsPath, gsliteConfigPath, gsliteConfigText, gsliteLayout, gsliteOwnedDirs, parseGsliteConfig, resolveGsliteHome, resolvePiRustOverride, resolveUserPiHome, runGslite, spawnPiRustChild } from "../runtime/gslite-launcher.mjs";
import { ensureActivePiRust, PI_RUST_VERSION, selectPiRustRuntime, upgradePiRust } from "../runtime/gslite-pi-rust.mjs";
import { createExecFileRunner } from "../runtime/gslite-bundled-adapter.mjs";
import { runBundledInstall } from "../runtime/gslite-bundled-command.mjs";
import { resolveBundledVersion } from "../runtime/gslite-bundled-store.mjs";
import { resolveBundledHandoff, verifyBundledDispatcher } from "../runtime/gslite-bundled-launcher.mjs";
import { consumeOwnedLauncherEvidence, OWNED_LAUNCHER_ENV } from "../runtime/gslite-migration-flow.mjs";
import { locateGlobalGslite, ownerOfPackageRoot, removeGlobalGslite, readMigrationState, writeMigrationState } from "../runtime/gslite-global-removal.mjs";
import { planPathEntry, applyPathEntry, predictShadow } from "../runtime/gslite-path-entry.mjs";

const invokedEntry = fileURLToPath(import.meta.url);
const packageRoot = dirname(dirname(invokedEntry));
// Consume before activePiRustVersion, probes, installers or any other child.
let ownedLauncher = false;
try { ownedLauncher = consumeOwnedLauncherEvidence(globalThis, resolveGsliteHome(process.env, homedir())); }
catch { /* Invalid homes retain the normal parser/help error handling. */ }
finally {
	Reflect.deleteProperty(globalThis, Symbol.for("gslite.owned-launcher/v1"));
	delete process.env[OWNED_LAUNCHER_ENV];
}

function promptMigration(question) {
	// A second readline on an already-ended stdin never receives another EOF.
	// Fail closed immediately instead of leaving startup's top-level await pending.
	if (process.stdin.readableEnded || process.stdin.destroyed) return Promise.resolve(undefined);
	return new Promise((resolveAnswer, rejectAnswer) => {
		const line = createInterface({ input: process.stdin, output: process.stderr, terminal: Boolean(process.stdin.isTTY) });
		let settled = false;
		const finish = (answer, error) => {
			if (settled) return;
			settled = true;
			process.off("SIGINT", interrupt);
			line.close();
			process.stdin.pause();
			if (error !== undefined) rejectAnswer(error);
			else {
				if (answer === undefined) process.stderr.write("\n");
				resolveAnswer(answer);
			}
		};
		const interrupt = () => finish(undefined);
		line.once("line", finish);
		line.once("error", error => finish(undefined, error));
		line.once("close", () => finish(undefined));
		line.once("SIGINT", interrupt);
		process.once("SIGINT", interrupt);
		process.stderr.write(`${question} `);
	});
}

async function withMigrationScratch(run) {
	const scratch = await mkdtemp(join(tmpdir(), "gslite-migration-"));
	try { return await run(scratch); }
	finally {
		await rm(scratch, { recursive: true, force: true }).catch(error => {
			process.stderr.write(`gslite: warning: migration scratch cleanup failed (${scratch}): ${error.message}\n`);
		});
	}
}

async function readMachinePath() {
	const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT;
	if (!systemRoot || !/^[a-z]:\\/i.test(systemRoot) || /[\x00-\x1f]/.test(systemRoot)) throw new Error("an absolute SystemRoot is required");
	const executable = win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	const script = "$ErrorActionPreference='Stop'; $key=[Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'); try { @{path=[string]$key.GetValue('Path','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)} | ConvertTo-Json -Compress } finally { $key.Close() }";
	const result = await mainRunCommand(executable, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], { cwd: win32.parse(systemRoot).root, env: { SystemRoot: systemRoot }, shell: false, timeoutMs: 15000 });
	if (result.code !== 0) throw new Error("could not read the machine PATH snapshot");
	const snapshot = JSON.parse(result.stdout);
	if (typeof snapshot.path !== "string") throw new Error("invalid machine PATH snapshot");
	return snapshot.path;
}

function packageVersion() {
	return JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")).version;
}

// Only launcher-owned directories: a linked Pi home (--link) is never created.
function prepareLayout(layout) {
	for (const dir of gsliteOwnedDirs(layout)) mkdirSync(dir, { recursive: true, mode: 0o700 });
}

const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fsConstants.O_NONBLOCK ?? 0;

// Missing, non-regular or malformed config.json is no preference; genuine I/O
// errors propagate so the runner can warn before falling back to isolated.
function readHomePreference(home) {
	const path = gsliteConfigPath(home);
	let stats;
	try {
		stats = lstatSync(path);
	} catch (error) {
		if (error?.code === "ENOENT") return undefined;
		throw error;
	}
	if (!stats.isFile()) return undefined;
	let fd;
	try {
		fd = openSync(path, fsConstants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
	} catch (error) {
		if (error?.code === "ENOENT" || error?.code === "ELOOP") return undefined;
		throw error;
	}
	try {
		if (!fstatSync(fd).isFile()) return undefined;
		return parseGsliteConfig(readFileSync(fd, "utf8"));
	} finally {
		closeSync(fd);
	}
}

// Atomic replace: a temp file beside the target, then rename.
function writeFileAtomic(target, text, mode) {
	const temp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	let fd;
	try {
		fd = openSync(temp, "wx", mode);
		writeFileSync(fd, text);
		if (process.platform !== "win32") fchmodSync(fd, mode);
		closeSync(fd);
		fd = undefined;
		renameSync(temp, target);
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

// A private config.json in the state root.
function writeHomePreference(home, mode) {
	mkdirSync(home, { recursive: true, mode: 0o700 });
	writeFileAtomic(gsliteConfigPath(home), gsliteConfigText(mode), 0o600);
}

// Linked Pi home and project <cwd>/.pi files, only read: a symlink is followed
// as Pi follows it, and a missing or non-regular file reads as undefined.
function readAgentSettings(agentDir) {
	return readOptionalAgentFile(agentSettingsPath(agentDir));
}

// Installed package manifests are decoded as strict UTF-8, like pi-rust's
// read_to_string (an invalid byte rejects the manifest before version checks).
function readAgentPackageManifest(agentDir, name) {
	return readOptionalAgentFile(agentNpmPackageManifestPath(agentDir, name), true);
}

// pi-rust reads discovery ignore files with read_to_string, which fails on
// invalid UTF-8; a fatal decoder throws there instead of replacing the bytes.
// ignoreBOM keeps a leading BOM in the text, as the default reader does.
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function readOptionalAgentFile(path, strict = false) {
	let fd;
	try {
		fd = openSync(path, fsConstants.O_RDONLY | O_NONBLOCK);
	} catch (error) {
		if (error?.code === "ENOENT" || error?.code === "ENOTDIR" || error?.code === "EISDIR") return undefined;
		throw error;
	}
	try {
		if (!fstatSync(fd).isFile()) return undefined;
		return strict ? strictUtf8.decode(readFileSync(fd)) : readFileSync(fd, "utf8");
	} finally {
		closeSync(fd);
	}
}

// An arbitrary regular file the launcher reads (a discovery ignore file, an
// extension directory's package.json, a resumed session file or Git worktree
// metadata); undefined when missing or not a regular file. With strictUtf8
// (discovery ignore files) invalid UTF-8 throws.
function readTextFile(path, options) {
	return readOptionalAgentFile(path, options?.strictUtf8 === true);
}

// Whether a path exists, following symlinks like pi-rust's Path::exists: any
// error (missing, dangling symlink, no access) reads as missing.
function pathExists(path) {
	try {
		statSync(path);
		return true;
	} catch {
		return false;
	}
}

// What a path is, following symlinks like pi-rust's fs::metadata: any error
// (missing, dangling symlink, no access) reads as missing.
function pathKind(path) {
	try {
		const stats = statSync(path);
		return stats.isFile() ? "file" : stats.isDirectory() ? "directory" : "other";
	} catch {
		return "missing";
	}
}

// A listed package resource, following symlinks as pi-rust does: a regular
// file, or a directory with its immediate regular files and subdirectories.
// Anything missing, unreadable or special reads as missing.
function readPackageResource(path) {
	try {
		const stats = statSync(path);
		if (stats.isFile()) return { kind: "file" };
		if (!stats.isDirectory()) return { kind: "missing" };
		const files = [];
		const directories = [];
		for (const entry of readdirSync(path, { withFileTypes: true })) {
			let kind = entry;
			if (entry.isSymbolicLink()) {
				try {
					kind = statSync(join(path, entry.name));
				} catch {
					continue;
				}
			}
			if (kind.isFile()) files.push(entry.name);
			else if (kind.isDirectory()) directories.push(entry.name);
		}
		return { kind: "directory", files, directories };
	} catch {
		return { kind: "missing" };
	}
}

// ---- home import-pi: source reads never follow a symlink, copies never overwrite ----

function importRoots() {
	const home = resolveGsliteHome(process.env, homedir());
	return [resolve(join(home, "agent")), resolve(resolveUserPiHome(process.env, homedir()))];
}

// O_NOFOLLOW guards only the final component; reject symlinks from the
// configured import root down so reads and writes stay inside the source and
// target trees, while ancestors above them (for example a symlinked home or
// /var -> /private/var) stay usable.
function rejectSymlinkComponents(path) {
	const absolute = resolve(path);
	const root = importRoots().find((candidate) => absolute === candidate || absolute.startsWith(candidate + sep));
	if (!root) throw new Error(`${path} is outside the import source and target`);
	let current = root;
	const parts = relative(root, absolute).split(sep).filter(Boolean);
	const check = (candidate) => {
		let stats;
		try {
			stats = lstatSync(candidate);
		} catch (error) {
			if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return false;
			throw error;
		}
		if (stats.isSymbolicLink()) throw new Error(`${path}: symlink components are not allowed`);
		return true;
	};
	if (!check(current)) return;
	for (const part of parts) {
		current = join(current, part);
		if (!check(current)) return;
	}
}

function entryKind(path) {
	try {
		return lstatSync(path).isFile() ? "file" : "other";
	} catch (error) {
		if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return "missing";
		throw error;
	}
}

function readRegularFile(path) {
	rejectSymlinkComponents(path);
	const fd = openSync(path, fsConstants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
	try {
		const stats = fstatSync(fd);
		if (!stats.isFile()) throw new Error(`${path} is not a regular file`);
		return { data: readFileSync(fd), mode: stats.mode & 0o777 };
	} finally {
		closeSync(fd);
	}
}

function checkRegularFile(path) {
	rejectSymlinkComponents(path);
	const fd = openSync(path, fsConstants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
	try {
		if (!fstatSync(fd).isFile()) throw new Error(`${path} is not a regular file`);
	} finally {
		closeSync(fd);
	}
}

function copyImportFile(source, target, mode) {
	const { data, mode: sourceMode } = readRegularFile(source);
	const fileMode = mode === "private" ? 0o600 : sourceMode;
	rejectSymlinkComponents(target);
	mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
	const temp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	let fd;
	try {
		fd = openSync(temp, "wx", fileMode);
		writeFileSync(fd, data);
		if (process.platform !== "win32") fchmodSync(fd, fileMode);
		closeSync(fd);
		fd = undefined;
		// Fails with EEXIST instead of replacing a target that appeared concurrently.
		linkSync(temp, target);
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {}
		}
		try {
			unlinkSync(temp);
		} catch {}
	}
}

// Keeps the mode of an existing settings file; a new one is private.
function writeImportFileAtomic(target, text) {
	rejectSymlinkComponents(target);
	mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
	let mode = 0o600;
	try {
		mode = statSync(target).mode & 0o777;
	} catch (error) {
		if (error?.code !== "ENOENT") throw error;
	}
	writeFileAtomic(target, text, mode);
}

// Resolves symlinks in the existing part of the path; case-insensitive on Windows.
function canonicalPath(path) {
	let current = resolve(path);
	const tail = [];
	for (;;) {
		let real;
		try {
			real = join(realpathSync.native(current), ...tail);
		} catch {
			const parent = dirname(current);
			if (parent === current) real = join(current, ...tail);
			else {
				tail.unshift(basename(current));
				current = parent;
				continue;
			}
		}
		return process.platform === "win32" ? real.toLowerCase() : real;
	}
}

const importFs = {
	canonicalPath,
	entryKind,
	readFile: (path) => readRegularFile(path).data.toString("utf8"),
	checkReadable: checkRegularFile,
	copyFile: copyImportFile,
	writeFileAtomic: writeImportFileAtomic,
};

function isRegularFile(path) {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

// GSLITE_PI_RUST_BIN pins an existing pi-rust binary and skips provisioning.
async function resolvePiRust(layout) {
	const override = resolvePiRustOverride(process.env.GSLITE_PI_RUST_BIN, { isAbsolute, isRegularFile });
	if (override) return override;
	return ensureActivePiRust({ runtimeDir: layout.runtimeDir, log: (message) => process.stderr.write(`gslite: ${message}\n`) });
}

function logProgress(message) {
	process.stderr.write(`gslite: ${message}\n`);
}

// ---- gslite bundled-install / gslite upgrade: the owned-home bundled composition ----

const FETCH_TIMEOUT_MS = 30_000;
const MAX_BODY_CHARS = 1024 * 1024;

// Bounded HTTPS fetch for the bundled resolver: redirects are never followed and
// the whole request is bounded by FETCH_TIMEOUT_MS and the body by MAX_BODY_CHARS.
// The resolver itself rejects a non-200, redirected or oversized answer; this
// adapter only shapes the envelope.
async function bundledFetch(url, headers) {
	const response = await fetch(url, { headers, redirect: "manual", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
	let body = "";
	if (response.body) {
		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				body += decoder.decode(value, { stream: true });
				if (body.length > MAX_BODY_CHARS) {
					await reader.cancel().catch(() => {});
					break;
				}
			}
		} finally {
			reader.releaseLock();
		}
	}
	return { url: response.url, status: response.status, redirected: response.redirected, body };
}

// A headless runner over promisified execFile: shell: false (never a .cmd/.mjs
// shim through a file association), windowsHide, bounded output and a per-command
// timeout enforced by execFile.
const bundledRunner = createExecFileRunner(promisify(execFile));

// The main channel's Go build needs a stdout/stderr-capturing runner (the bundled
// runner discards output): resolves { code, stdout, stderr } for a completed run and
// rejects only when the process could not be spawned.
function mainRunCommand(command, args, options) {
	return promisify(execFile)(command, [...args], {
		cwd: options.cwd,
		env: options.env,
		// Only the removal primitives request shell:true for fixed npm/pnpm argv.
		shell: options.shell === true,
		windowsHide: true,
		timeout: options.timeoutMs,
		maxBuffer: 64 * 1024 * 1024,
	}).then(
		({ stdout, stderr }) => ({ code: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") }),
		(error) => {
			if (typeof error.code === "number") return { code: error.code, stdout: String(error.stdout ?? ""), stderr: String(error.stderr ?? "") };
			throw error;
		},
	);
}

// npm runs as `node <npm-cli.js>`. It is looked up next to the running Node;
// when it is absent the install fails closed with a precise message rather than
// inferring some other npm on the machine.
function resolveNpmCliJs() {
	const nodeDir = dirname(process.execPath);
	const candidates = [join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js")];
	if (process.platform !== "win32") candidates.push(join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"));
	for (const candidate of candidates) {
		if (isRegularFile(candidate)) return candidate;
	}
	throw new Error(
		`npm-cli.js was not found next to the running Node (checked ${candidates.join(", ")}); ` +
			"gslite bundled-install and gslite upgrade need npm bundled with Node to fetch the GSLite candidate. " +
			"Install a Node distribution that ships npm, then retry. Nothing was installed or changed.",
	);
}

// Install or upgrade GSLite inside the bundled home (`home` is the GSLite state
// root) through the bundled composition. It never runs a global pnpm/npm add or
// remove, never writes PATH or a shell profile and never touches a legacy global
// GSLite. The composition creates only the home leaf after a valid release target.
async function bundledInstall(home, channel) {
	const result = await runBundledInstall({
		home,
		channel,
		fetch: bundledFetch,
		runner: bundledRunner,
		npm: { file: process.execPath, args: [resolveNpmCliJs()] },
		scratchRoot: tmpdir(),
		env: process.env,
		platform: process.platform,
		runCommand: mainRunCommand,
		log: logProgress,
	});
	const launcher = result.launcher;
	const target = result.target;
	return {
		channel: target.channel,
		spec: target.spec,
		version: target.expectedVersion,
		binDir: launcher.binDir,
		launcherPath: process.platform === "win32" ? launcher.windowsWrapper : launcher.posixWrapper,
		cleanupIssues: result.cleanupIssues,
		createdHome: result.createdHome,
		...(target.channel === "main" ? { gsliteCommit: target.gsliteCommit, gentleAiCommit: target.gentleAiCommit } : {}),
	};
}

// The first-run check: the bundled home already selects a version through its
// store pointer. A missing pointer is no install; an invalid one throws, and the
// launcher then fails closed instead of reinstalling over it.
async function hasBundledInstall(home) {
	return (await resolveBundledVersion(home)) !== undefined;
}

async function activePiRustVersion() {
	try {
		const layout = gsliteLayout(resolveGsliteHome(process.env, homedir()));
		return (await selectPiRustRuntime(layout.runtimeDir)).version;
	} catch {
		return PI_RUST_VERSION;
	}
}

try {
	process.exitCode = await runGslite(process.argv.slice(2), {
		version: packageVersion(),
		piRustVersion: await activePiRustVersion(),
		packageRoot,
		ownedLauncher,
		migration: {
			stdinIsTTY: Boolean(process.stdin.isTTY), stderrIsTTY: Boolean(process.stderr.isTTY),
			prompt: promptMigration, withScratch: withMigrationScratch, runCommand: mainRunCommand,
			planPathEntry, applyPathEntry, predictShadow, readMachinePath,
			locateGlobalGslite, ownerOfPackageRoot, removeGlobalGslite, readMigrationState, writeMigrationState,
		},
		env: process.env,
		homeDir: homedir(),
		readHomePreference,
		writeHomePreference,
		importFs,
		readAgentSettings,
		readAgentPackageManifest,
		readPackageResource,
		readTextFile,
		pathExists,
		pathKind,
		cwd: () => process.cwd(),
		prepareLayout,
		ensurePiRust: resolvePiRust,
		upgradePiRust: (layout, version) => upgradePiRust({ runtimeDir: layout.runtimeDir, version, log: logProgress }),
		bundledInstall,
		hasBundledInstall,
		resolveBundledHandoff: (home) => resolveBundledHandoff(home, invokedEntry),
		verifyBundledDispatcher,
		execPath: process.execPath,
		spawn: (command, args, options) => spawnPiRustChild(spawn, command, args, options),
		stdout: process.stdout,
		stderr: process.stderr,
		platform: process.platform,
	});
} catch (error) {
	process.stderr.write(`gslite: ${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 1;
}
