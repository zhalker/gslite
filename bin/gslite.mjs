#!/usr/bin/env node
// The standalone `gslite` command: GSLite on a pinned pi-rust with its own
// `.gslite` home. All logic lives in runtime/gslite-launcher.mjs; this file only
// wires the real filesystem, provisioning and process spawn into it.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gsliteConfigPath, gsliteConfigText, gsliteLayout, gsliteOwnedDirs, parseGsliteConfig, resolveGsliteHome, resolvePiRustOverride, runGslite, spawnPiRustChild } from "../runtime/gslite-launcher.mjs";
import { ensureActivePiRust, PI_RUST_VERSION, selectPiRustRuntime, upgradePiRust } from "../runtime/gslite-pi-rust.mjs";

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));

function packageVersion() {
	return JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")).version;
}

// Only launcher-owned directories: a linked Pi home (--link) is never created.
function prepareLayout(layout) {
	for (const dir of gsliteOwnedDirs(layout)) mkdirSync(dir, { recursive: true, mode: 0o700 });
}

// A missing or unreadable config.json is no preference.
function readHomePreference(home) {
	let text;
	try {
		text = readFileSync(gsliteConfigPath(home), "utf8");
	} catch {
		return undefined;
	}
	return parseGsliteConfig(text);
}

// Atomic replace: a private temp file in the state root, then rename.
function writeHomePreference(home, mode) {
	mkdirSync(home, { recursive: true, mode: 0o700 });
	const target = gsliteConfigPath(home);
	const temp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		writeFileSync(temp, gsliteConfigText(mode), { mode: 0o600, flag: "wx" });
		renameSync(temp, target);
	} catch (error) {
		try {
			unlinkSync(temp);
		} catch {}
		throw error;
	}
}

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
		prepareLayout,
		ensurePiRust: resolvePiRust,
		upgradePiRust: (layout, version) => upgradePiRust({ runtimeDir: layout.runtimeDir, version, log: logProgress }),
		spawn: (command, args, options) => spawnPiRustChild(spawn, command, args, options),
		stdout: process.stdout,
		stderr: process.stderr,
	});
} catch (error) {
	process.stderr.write(`gslite: ${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 1;
}
