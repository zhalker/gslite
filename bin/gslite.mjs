#!/usr/bin/env node
// The standalone `gslite` command: GSLite on a pinned pi-rust with its own
// `.gslite` home. All logic lives in runtime/gslite-launcher.mjs; this file only
// wires the real filesystem, provisioning and process spawn into it.

import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gsliteLayout, resolveGsliteHome, resolvePiRustOverride, runGslite, spawnPiRustChild } from "../runtime/gslite-launcher.mjs";
import { ensureActivePiRust, PI_RUST_VERSION, readActivePiRustVersion, upgradePiRust } from "../runtime/gslite-pi-rust.mjs";

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));

function packageVersion() {
	return JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")).version;
}

function prepareLayout(layout) {
	for (const dir of [layout.home, layout.agentDir, layout.configDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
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
		return (await readActivePiRustVersion(layout.runtimeDir)) ?? PI_RUST_VERSION;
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
