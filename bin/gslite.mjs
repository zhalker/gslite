#!/usr/bin/env node
// The standalone `gslite` command: GSLite on a pinned pi-rust with its own
// `.gslite` home. All logic lives in runtime/gslite-launcher.mjs; this file only
// wires the real filesystem, provisioning and process spawn into it.

import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runGslite } from "../runtime/gslite-launcher.mjs";
import { ensurePiRust, PI_RUST_VERSION } from "../runtime/gslite-pi-rust.mjs";

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));

function packageVersion() {
	return JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")).version;
}

function prepareLayout(layout) {
	for (const dir of [layout.home, layout.agentDir, layout.configDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
}

// GSLITE_PI_RUST_BIN pins an existing pi-rust binary and skips provisioning.
async function resolvePiRust(layout) {
	const override = process.env.GSLITE_PI_RUST_BIN?.trim();
	if (override) {
		let regular = false;
		try {
			regular = isAbsolute(override) && statSync(override).isFile();
		} catch { /* reported below */ }
		if (!regular) throw new Error(`GSLITE_PI_RUST_BIN must be an absolute path to an existing pi-rust binary (got ${JSON.stringify(override)})`);
		return override;
	}
	return ensurePiRust({ runtimeDir: layout.runtimeDir, log: (message) => process.stderr.write(`gslite: ${message}\n`) });
}

// On a terminal Ctrl+C already reaches pi-rust through the process group, so
// the launcher only stays alive for it; other signals aimed at the launcher
// (and SIGINT without a terminal, e.g. an RPC host) are forwarded.
function spawnPiRust(command, args, options) {
	const child = spawn(command, args, { env: options.env, stdio: options.stdio, shell: false });
	const forward = (signal) => {
		if (child.exitCode === null && child.signalCode === null) child.kill(signal);
	};
	const ignore = process.stdin.isTTY ? () => {} : forward;
	process.on("SIGINT", ignore);
	process.on("SIGTERM", forward);
	process.on("SIGHUP", forward);
	const detach = () => {
		process.off("SIGINT", ignore);
		process.off("SIGTERM", forward);
		process.off("SIGHUP", forward);
	};
	child.on("exit", detach);
	child.on("error", detach);
	return child;
}

try {
	process.exitCode = await runGslite(process.argv.slice(2), {
		version: packageVersion(),
		piRustVersion: PI_RUST_VERSION,
		packageRoot,
		env: process.env,
		homeDir: homedir(),
		prepareLayout,
		ensurePiRust: resolvePiRust,
		spawn: spawnPiRust,
		stdout: process.stdout,
		stderr: process.stderr,
	});
} catch (error) {
	process.stderr.write(`gslite: ${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 1;
}
