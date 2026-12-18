#!/usr/bin/env node
// The standalone `gslite` command: GSLite on a pinned pi-rust with its own
// `.gslite` home. All logic lives in runtime/gslite-launcher.mjs; this file only
// wires the real filesystem, provisioning and process spawn into it.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, constants as fsConstants, fchmodSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { agentNpmPackageManifestPath, agentSettingsPath, gsliteConfigPath, gsliteConfigText, gsliteLayout, gsliteOwnedDirs, parseGsliteConfig, resolveGsliteHome, resolvePiRustOverride, resolveUserPiHome, runGslite, spawnPiRustChild } from "../runtime/gslite-launcher.mjs";
import { ensureActivePiRust, PI_RUST_VERSION, selectPiRustRuntime, upgradePiRust } from "../runtime/gslite-pi-rust.mjs";

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));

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

// ---- gslite upgrade: real network and processes for runtime/gslite-upgrade.mjs ----

const FETCH_TIMEOUT_MS = 30_000;
const OUTPUT_LIMIT = 1024 * 1024;

async function fetchText(url, headers) {
	const response = await fetch(url, { headers, redirect: "follow", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
	if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`);
	return response.text();
}

// cmd.exe quoting for the npm/pnpm shims; the specs are validated plain tokens.
function shellCommandLine(command, args) {
	return [command, ...args].map((part) => (/^[A-Za-z0-9_@%+=:,./#-]+$/.test(part) ? part : `"${part.replace(/"/g, '\\"')}"`)).join(" ");
}

function runCommand(command, args, options) {
	return new Promise((resolvePromise, reject) => {
		const spawnOptions = { cwd: options.cwd, env: options.env, windowsHide: true, timeout: options.timeoutMs, stdio: ["ignore", "pipe", "pipe"] };
		let child;
		try {
			child = options.shell ? spawn(shellCommandLine(command, args), { ...spawnOptions, shell: true }) : spawn(command, args, { ...spawnOptions, shell: false });
		} catch (error) {
			reject(error);
			return;
		}
		const output = { stdout: "", stderr: "" };
		for (const name of ["stdout", "stderr"]) {
			child[name].setEncoding("utf8");
			child[name].on("data", (chunk) => {
				output[name] = (output[name] + chunk).slice(-OUTPUT_LIMIT);
			});
		}
		child.on("error", reject);
		child.on("close", (code) => resolvePromise({ code, stdout: output.stdout, stderr: output.stderr }));
	});
}

async function upgradeGslite(layout, channel) {
	const { upgradeGslite: upgrade } = await import("../runtime/gslite-upgrade.mjs");
	return upgrade({ layout, channel, packageRoot, env: process.env, homeDir: homedir(), platform: process.platform, fetchText, runCommand, log: logProgress });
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
		upgradeGslite,
		spawn: (command, args, options) => spawnPiRustChild(spawn, command, args, options),
		stdout: process.stdout,
		stderr: process.stderr,
	});
} catch (error) {
	process.stderr.write(`gslite: ${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 1;
}
