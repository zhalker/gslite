import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BundledLauncherError, bundledDispatcherSource, installBundledLauncher, resolveBundledHandoff, verifyBundledDispatcher, windowsWrapperSource, posixWrapperSource, type BundledLauncherErrorCode } from "../lib/gslite-bundled-launcher.ts";
import { activateBundledVersion, resolveBundledVersion } from "../lib/gslite-bundled-store.ts";
import { bundledInstallReport, GSLITE_BUNDLED_DISPATCHER, runGslite, type GsliteDeps, type PathKind } from "../lib/gslite-launcher.ts";

// Private wrapper protocol, deliberately pinned independently of the generator.
const OWNED_SENTINEL = "--gslite-owned-launcher-v1";

test("owned wrappers mark only their dispatcher invocation", () => {
	const dispatcher = "/owned/bin/gslite-dispatch.mjs";
	assert.equal(posixWrapperSource(dispatcher), `#!/bin/sh\nexec node '${dispatcher}' ${OWNED_SENTINEL} "$@"\n`);
	assert.equal(windowsWrapperSource(), ["@ECHO OFF", "SETLOCAL DisableDelayedExpansion", `node "%~dp0gslite-dispatch.mjs" ${OWNED_SENTINEL} %*`, "EXIT /B", ""].join("\r\n"));
});

test("dispatcher consumes wrapper evidence; process-local home evidence cannot leak to children", async t => {
	const root = await scratch(); t.after(() => rm(root, { recursive: true, force: true }));
	const home = await fixtureHome(root);
	await activateBundledVersion(home, "v1", async () => {});
	await installBundledLauncher({ home });
	await writeFile(join(home, "gslite", "versions", "v1", ...ENTRY), `// GSLite owned-launcher evidence consumer v1.
import { spawnSync } from "node:child_process";
if (process.env.GSLITE_OWNED_LAUNCHER !== undefined) throw new Error("leaked environment marker");
if (process.execArgv.length !== 0) throw new Error("inheritable Node prelude");
const child = spawnSync(process.execPath, ["--input-type=module", "--eval", 'process.stdout.write(String(globalThis[Symbol.for("gslite.owned-launcher/v1")] ?? process.env.GSLITE_OWNED_LAUNCHER ?? "absent"))'], { encoding: "utf8" });
if (child.status !== 0 || child.stdout !== "absent") throw new Error("leaked child evidence");
process.stdout.write(JSON.stringify({ evidence: globalThis[Symbol.for("gslite.owned-launcher/v1")] ?? "absent", args: process.argv.slice(2) }));`);
	for (const [marker, sentinel, expected] of [[undefined, false, "absent"], ["v1", false, "absent"], [join(home, "bin", "gslite-dispatch.mjs"), false, "absent"], [join(home, "bin", "gslite-dispatch.mjs"), true, home]] as const) {
		const env = isolatedEnv(root); if (marker) env.GSLITE_OWNED_LAUNCHER = marker;
		const result = spawnSync(process.execPath, [join(home, "bin", "gslite-dispatch.mjs"), ...(sentinel ? [OWNED_SENTINEL] : []), "--mode", "json", "-p", "a message"], { cwd: root, env, encoding: "utf8", timeout: 20_000, windowsHide: true });
		assert.equal(result.status, 0, result.stderr); assert.equal(result.stderr, "");
		assert.deepEqual(JSON.parse(result.stdout), { evidence: expected, args: ["--mode", "json", "-p", "a message"] });
	}
});

test("older selected entries opt out of owned evidence without inheriting the wrapper marker", async t => {
	const root = await scratch(); t.after(() => rm(root, { recursive: true, force: true }));
	const home = await fixtureHome(root);
	await activateBundledVersion(home, "v1", async () => {}); await installBundledLauncher({ home });
	await writeFile(join(home, "gslite", "versions", "v1", ...ENTRY), 'process.stdout.write(String(globalThis[Symbol.for("gslite.owned-launcher/v1")] ?? process.env.GSLITE_OWNED_LAUNCHER ?? "absent"));');
	const env = { ...isolatedEnv(root), GSLITE_OWNED_LAUNCHER: join(home, "bin", "gslite-dispatch.mjs") };
	const result = spawnSync(process.execPath, [join(home, "bin", "gslite-dispatch.mjs"), OWNED_SENTINEL], { cwd: root, env, encoding: "utf8", timeout: 20_000, windowsHide: true });
	assert.equal(result.status, 0, result.stderr); assert.equal(result.stderr, ""); assert.equal(result.stdout, "absent");
});

test("real owned-launcher CLI non-TTY run leaves pending state and user configuration byte-identical", async t => {
	const root = await scratch(); t.after(() => rm(root, { recursive: true, force: true }));
	const home = await fixtureHome(root);
	const pkg = join(home, "gslite", "versions", "v2", "payload", "node_modules", "@zhalker", "gslite");
	await bootstrapFixture(root, pkg, "9.9.9");
	await activateBundledVersion(home, "v2", async () => {}); await installBundledLauncher({ home });
	await writeFile(join(home, "gslite", "migration.json"), JSON.stringify({ schema: "gslite.migration/v1", pendingRemoval: { owner: "pnpm", packageRoot: join(root, "global") } }) + "\n");
	await writeFile(join(root, "user", ".profile"), "# user profile\n");
	const before = await ledger(root);
	const env = { ...isolatedEnv(root), GSLITE_HOME: home, GSLITE_OWNED_LAUNCHER: join(home, "bin", "gslite-dispatch.mjs") };
	const result = spawnSync(process.execPath, [join(home, "bin", "gslite-dispatch.mjs"), OWNED_SENTINEL, "--version"], { cwd: root, env, encoding: "utf8", timeout: 20_000, windowsHide: true });
	assert.equal(result.status, 0, result.stderr); assert.equal(result.stderr, ""); assert.equal(result.stdout, "gslite 9.9.9 (pi-rust 0.12.56)\n");
	assert.deepEqual(await ledger(root), before);
});

const ENTRY = ["payload", "node_modules", "@zhalker", "gslite", "bin", "gslite.mjs"];
const REPOSITORY = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** A synthetic gslite entry: reports what it received, then exits with `--exit <code>` or signals itself with `--signal <name>`. */
function fixtureEntry(label: string): string {
	return `let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
	const args = process.argv.slice(2);
	process.stdout.write(JSON.stringify({ label: ${JSON.stringify(label)}, args, input, sentinel: process.env.GSLITE_TEST_SENTINEL ?? null }));
	process.stderr.write("stderr-" + ${JSON.stringify(label)});
	if (args[0] === "--signal") process.kill(process.pid, args[1]);
	process.exitCode = args[0] === "--exit" ? Number(args[1]) : 0;
});
`;
}

async function writeEntry(versionDir: string, label: string): Promise<void> {
	const entry = join(versionDir, ...ENTRY);
	await mkdir(dirname(entry), { recursive: true });
	await writeFile(entry, fixtureEntry(label));
}

async function scratch(): Promise<string> {
	return mkdtemp(join(tmpdir(), "gslite-launcher-test-"));
}

/** A caller-owned home with versions `v1` and `v2` and an isolated user directory for child environments. */
async function fixtureHome(root: string): Promise<string> {
	const home = join(root, "home");
	for (const label of ["v1", "v2"]) await writeEntry(join(home, "gslite", "versions", label), label);
	await mkdir(join(root, "user"), { recursive: true });
	await mkdir(join(root, "tmp"), { recursive: true });
	return home;
}

/** Child environment limited to the fixture: no real PATH, home, config or package-manager variables. */
function isolatedEnv(root: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {
		GSLITE_TEST_SENTINEL: "forwarded",
		// An omitted PATH can inherit host lookup on Windows; use a fixture-only path.
		PATH: join(root, "empty-path"),
		HOME: join(root, "user"),
		USERPROFILE: join(root, "user"),
		APPDATA: join(root, "user", "AppData", "Roaming"),
		LOCALAPPDATA: join(root, "user", "AppData", "Local"),
		NPM_CONFIG_USERCONFIG: join(root, "user", "isolated.npmrc"),
		NPM_CONFIG_GLOBALCONFIG: join(root, "user", "isolated-global.npmrc"),
		NPM_CONFIG_CACHE: join(root, "tmp", "npm-cache"),
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: join(root, "user", "isolated.gitconfig"),
		TEMP: join(root, "tmp"),
		TMP: join(root, "tmp"),
		TMPDIR: join(root, "tmp"),
	};
	for (const key of ["SystemRoot", "SYSTEMROOT", "windir"]) if (process.env[key]) env[key] = process.env[key];
	return env;
}

function dispatch(root: string, home: string, args: string[] = [], input?: string) {
	return spawnSync(process.execPath, [join(home, "bin", "gslite-dispatch.mjs"), ...args], {
		cwd: root,
		env: isolatedEnv(root),
		input,
		encoding: "utf8",
		timeout: 20_000,
		windowsHide: true,
	});
}

function assertRefused(result: ReturnType<typeof dispatch>, pattern: RegExp): void {
	assert.equal(result.error, undefined);
	assert.equal(result.status, 1, result.stderr);
	assert.equal(result.stdout, "");
	assert.match(result.stderr, /^gslite launcher: /);
	assert.match(result.stderr, pattern);
	assert.doesNotMatch(result.stderr, /stderr-/);
}

/** Recursive ledger of entries below `root` without following links: type plus content digest. */
async function ledger(root: string): Promise<Record<string, string>> {
	const entries: Record<string, string> = {};
	const pending = [""];
	for (let relative = pending.pop(); relative !== undefined; relative = pending.pop()) {
		for (const name of await readdir(join(root, relative))) {
			const path = join(relative, name);
			const details = await lstat(join(root, path));
			if (details.isSymbolicLink()) entries[path] = "link";
			else if (details.isDirectory()) {
				entries[path] = "dir";
				pending.push(path);
			} else entries[path] = `file:${createHash("sha256").update(await readFile(join(root, path))).digest("hex")}`;
		}
	}
	return entries;
}

async function rejectsWith(promise: Promise<unknown>, code: BundledLauncherErrorCode, pattern?: RegExp): Promise<void> {
	await assert.rejects(promise, (error: unknown) => {
		assert.ok(error instanceof BundledLauncherError, String(error));
		assert.equal(error.code, code, error.message);
		if (pattern) assert.match(error.message, pattern);
		return true;
	});
}

async function linkOrSkip(t: TestContext, target: string, path: string, type: "file" | "dir" | "junction"): Promise<boolean> {
	try {
		await symlink(target, path, type);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
		t.skip("creating this link needs a privilege this platform did not grant");
		return false;
	}
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

test("install writes only owned launcher files under <home>/bin and the wrappers invoke Node explicitly", async () => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		const before = await ledger(home);
		const path = process.env.PATH;
		const result = await installBundledLauncher({ home });
		assert.equal(process.env.PATH, path);
		const bin = join(home, "bin");
		assert.deepEqual(result, {
			binDir: bin,
			dispatcher: join(bin, "gslite-dispatch.mjs"),
			posixWrapper: join(bin, "gslite"),
			windowsWrapper: join(bin, "gslite.cmd"),
			marker: join(bin, ".gslite-launcher.json"),
			changed: ["gslite-dispatch.mjs", "gslite", "gslite.cmd"],
			cleanupIssues: [],
		});
		const after = await ledger(home);
		for (const [path, kind] of Object.entries(before)) assert.equal(after[path], kind, path);
		assert.deepEqual(Object.keys(after).filter((path) => !(path in before)).sort(), ["bin", join("bin", ".gslite-launcher.json"), join("bin", "gslite"), join("bin", "gslite-dispatch.mjs"), join("bin", "gslite.cmd")].sort());

		const posix = await readFile(result.posixWrapper, "utf8");
		assert.equal(posix, posixWrapperSource(result.dispatcher));
		const windows = await readFile(result.windowsWrapper, "utf8");
		assert.equal(windows, windowsWrapperSource());
		assert.equal(await readFile(result.dispatcher, "utf8"), bundledDispatcherSource(home));
		const marker = JSON.parse(await readFile(result.marker, "utf8"));
		assert.deepEqual(marker, {
			schema: "gslite.bundled-launcher/v1",
			files: { "gslite-dispatch.mjs": [sha256(bundledDispatcherSource(home))], gslite: [sha256(posix)], "gslite.cmd": [sha256(windows)] },
		});
		if (process.platform !== "win32") {
			assert.equal((await stat(result.posixWrapper)).mode & 0o777, 0o755);
			assert.equal((await stat(result.dispatcher)).mode & 0o777, 0o755);
		}

		const again = await installBundledLauncher({ home });
		assert.deepEqual(again.changed, []);
		assert.deepEqual(again.cleanupIssues, []);
		assert.deepEqual(await ledger(home), after);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("the dispatcher runs the version the store pointer selects and follows a pointer switch", async () => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		await installBundledLauncher({ home });
		await activateBundledVersion(home, "v1", async () => {});
		const first = dispatch(root, home);
		assert.equal(first.status, 0, first.stderr);
		assert.equal(JSON.parse(first.stdout).label, "v1");
		await activateBundledVersion(home, "v2", async () => {});
		const second = dispatch(root, home);
		assert.equal(second.status, 0, second.stderr);
		assert.equal(JSON.parse(second.stdout).label, "v2");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("the dispatcher forwards arguments, stdin, stdout, stderr, environment and exit status", async () => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		await installBundledLauncher({ home });
		await activateBundledVersion(home, "v1", async () => {});
		const args = ["--exit", "7", "with space", "", "quote\"d", "back\\slash\\", "percent%PATH%", "ünïcode", "a&b|c"];
		const result = dispatch(root, home, args, "from stdin\n");
		assert.equal(result.error, undefined);
		assert.equal(result.status, 7, result.stderr);
		assert.deepEqual(JSON.parse(result.stdout), { label: "v1", args, input: "from stdin\n", sentinel: "forwarded" });
		assert.equal(result.stderr, "stderr-v1");
		const success = dispatch(root, home, ["--exit", "0"]);
		assert.equal(success.status, 0, success.stderr);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

// The first-run hand-off end to end: runGslite, with no bundled pointer, runs a
// local stand-in for the bundled composition (the real launcher install plus a
// fixture version activation, no network), then starts the real dispatcher with
// Node, which runs the selected version with the original arguments and
// environment; the next run finds the pointer and never provisions again.
test("a first gslite run hands off to the installed dispatcher, which runs the selected version", async () => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		const env = { ...isolatedEnv(root), GSLITE_HOME: home };
		const installs: string[] = [];
		const err: string[] = [];
		const out: string[] = [];
		let output: Promise<string> = Promise.resolve("");
		const stop = (what: string) => async (): Promise<never> => { throw new Error(`stop: ${what}`); };
		const deps: GsliteDeps = {
			version: "0.1.0",
			piRustVersion: "0.12.56",
			packageRoot: REPOSITORY,
			env,
			homeDir: join(root, "user"),
			platform: process.platform,
			readHomePreference: async () => undefined,
			writeHomePreference: stop("writeHomePreference"),
			importFs: { canonicalPath: (p) => p, entryKind: () => "missing", readFile: () => "", checkReadable: () => {}, copyFile: () => {}, writeFileAtomic: () => {} },
			readAgentSettings: async () => undefined,
			readAgentPackageManifest: async () => undefined,
			readPackageResource: async () => ({ kind: "missing" }),
			readTextFile: async () => undefined,
			pathExists: async () => false,
			pathKind: async (): Promise<PathKind> => "missing",
			cwd: () => root,
			prepareLayout: async () => {},
			ensurePiRust: stop("ensurePiRust"),
			upgradePiRust: stop("upgradePiRust"),
			hasBundledInstall: async (state) => (await resolveBundledVersion(state)) !== undefined,
			resolveBundledHandoff: (state) => resolveBundledHandoff(state, join(REPOSITORY, "bin", "gslite.mjs")),
			verifyBundledDispatcher,
			bundledInstall: async (state, channel) => {
				installs.push(`${state}:${channel}`);
				const launcher = await installBundledLauncher({ home: state });
				await activateBundledVersion(state, "v2", async () => {});
				return { channel, spec: "@zhalker/gslite@0.1.0", version: "v2", binDir: launcher.binDir, launcherPath: launcher.posixWrapper, cleanupIssues: [], createdHome: false };
			},
			execPath: process.execPath,
			// The real hand-off spawns with inherited stdio; the test pipes it to read the fixture's report.
			spawn: (command, args, options) => {
				const child = spawn(command, args, { env: options.env, cwd: root, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
				child.stdin.end();
				let text = "";
				child.stdout.setEncoding("utf8").on("data", (chunk: string) => { text += chunk; });
				output = new Promise((settle) => child.on("close", () => settle(text)));
				return child;
			},
			stdout: { write: (text) => { out.push(text); } },
			stderr: { write: (text) => { err.push(text); } },
		};
		const args = ["--exit", "5", "with space", "quote\"d"];
		assert.equal(await runGslite(args, deps), 5, err.join(""));
		assert.deepEqual(installs, [`${home}:release`]);
		assert.deepEqual(JSON.parse(await output), { label: "v2", args, input: "", sentinel: "forwarded" });
		assert.deepEqual(out, []);
		assert.match(err.join(""), /^gslite: no bundled GSLite install found in .*; installing the latest GSLite release there now/);
		assert.match(err.join(""), /gslite: starting the bundled GSLite session\n$/);

		err.length = 0;
		assert.equal(await runGslite(["-p", "hi"], deps), 0);
		assert.deepEqual(installs, [`${home}:release`], "the second run never provisions again");
		assert.deepEqual(JSON.parse(await output).args, ["-p", "hi"], "the second run delegates to the selected bundled version");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

/** Real CLI/runtime wiring, but provisioning adapters fail locally instead of touching the network. */
async function bootstrapFixture(root: string, name = "bootstrap", version = "0.1.0"): Promise<string> {
	const pkg = resolve(root, name);
	await mkdir(join(pkg, "bin"), { recursive: true });
	await cp(join(REPOSITORY, "bin", "gslite.mjs"), join(pkg, "bin", "gslite.mjs"));
	await cp(join(REPOSITORY, "runtime"), join(pkg, "runtime"), { recursive: true });
	// Migration reuses upgrade primitives; include their inert installer imports.
	await mkdir(join(pkg, "scripts"), { recursive: true });
	for (const file of ["gentle-ai-installer.mjs", "gentle-ai-proxy.mjs", "installer-downloads.mjs"]) await cp(join(REPOSITORY, "scripts", file), join(pkg, "scripts", file));
	// Never even probe a real manager or apply PATH in these CLI fixtures.
	await cp(join(pkg, "runtime", "gslite-global-removal.mjs"), join(pkg, "runtime", "fixture-global-removal.mjs"));
	await writeFile(join(pkg, "runtime", "gslite-global-removal.mjs"), `export * from "./fixture-global-removal.mjs";
export async function locateGlobalGslite() { return { status: "absent" }; }
export async function ownerOfPackageRoot() { return { status: "absent" }; }
export async function removeGlobalGslite() { throw new Error("unexpected fixture global removal"); }
`);
	await cp(join(pkg, "runtime", "gslite-path-entry.mjs"), join(pkg, "runtime", "fixture-path-entry.mjs"));
	await writeFile(join(pkg, "runtime", "gslite-path-entry.mjs"), `export * from "./fixture-path-entry.mjs";
export function applyPathEntry() { throw new Error("unexpected fixture PATH change"); }
`);
	await writeFile(join(pkg, "package.json"), JSON.stringify({ type: "module", version }));
	await writeFile(join(pkg, "runtime", "gslite-bundled-command.mjs"), `export async function runBundledInstall() { throw new Error("unexpected bootstrap install"); }\n`);
	await writeFile(join(pkg, "runtime", "gslite-bundled-adapter.mjs"), `export function createExecFileRunner() { return async () => { throw new Error("unexpected bootstrap command"); }; }\n`);
	await writeFile(join(pkg, "runtime", "gslite-pi-rust.mjs"), `export const PI_RUST_VERSION = "0.12.56";
export async function selectPiRustRuntime() { throw new Error("no fixture runtime"); }
export async function ensureActivePiRust() { throw new Error("unexpected bootstrap provisioning"); }
export async function upgradePiRust() { throw new Error("unexpected bootstrap upgrade"); }
`);
	return pkg;
}

function bootstrap(root: string, home: string, pkg: string, args: string[], input = "", extraEnv: NodeJS.ProcessEnv = {}, nodeArgs: string[] = []) {
	return spawnSync(process.execPath, [...nodeArgs, join(pkg, "bin", "gslite.mjs"), ...args], {
		cwd: root,
		env: { ...isolatedEnv(root), GSLITE_HOME: home, GSLITE_PI_RUST_BIN: process.execPath, ...extraEnv },
		input,
		encoding: "utf8",
		timeout: 5_000,
		windowsHide: true,
	});
}

function fixtureReport(args: string[], input = ""): string {
	return JSON.stringify({ label: "v2", args, input, sentinel: "forwarded" });
}

test("bootstrap hand-offs strip user-typed wrapper sentinels, including trusted eval routing", async t => {
	const root = await scratch(); t.after(() => rm(root, { recursive: true, force: true }));
	const home = await fixtureHome(root);
	const pkg = await bootstrapFixture(root);
	const launcher = await installBundledLauncher({ home });
	await activateBundledVersion(home, "v2", async () => {});
	await writeFile(join(home, "gslite", "versions", "v2", ...ENTRY), `// GSLite owned-launcher evidence consumer v1.
process.stdout.write(JSON.stringify({ evidence: globalThis[Symbol.for("gslite.owned-launcher/v1")] ?? "absent", args: process.argv.slice(2), marker: process.env.GSLITE_OWNED_LAUNCHER ?? "absent" }));`);
	for (const generation of ["current", "earlier owned"]) {
		if (generation === "earlier owned") {
			const earlier = bundledDispatcherSource(home) + "// earlier owned dispatcher\n";
			await writeFile(launcher.dispatcher, earlier);
			const marker = JSON.parse(await readFile(launcher.marker, "utf8"));
			marker.files["gslite-dispatch.mjs"] = [sha256(earlier)];
			await writeFile(launcher.marker, JSON.stringify(marker));
		}
		const before = await ledger(root);
		for (const args of [[OWNED_SENTINEL], [OWNED_SENTINEL, OWNED_SENTINEL, "--link", "-p", "message"], ["--link", OWNED_SENTINEL, "-p", "message"], ["-p", OWNED_SENTINEL]]) {
			const result = bootstrap(root, home, pkg, args, "", { GSLITE_OWNED_LAUNCHER: launcher.dispatcher });
			assert.equal(result.status, 0, result.stderr);
			assert.equal(result.stderr, "");
			const firstUserArg = args.findIndex(arg => arg !== OWNED_SENTINEL);
			assert.deepEqual(JSON.parse(result.stdout), { evidence: "absent", args: firstUserArg < 0 ? [] : args.slice(firstUserArg), marker: "absent" }, generation);
		}
		if (generation === "earlier owned") {
			// Also exercise the verifier's trusted eval target without the runGslite adapter.
			const verified = await verifyBundledDispatcher(home);
			assert.notEqual(typeof verified, "string");
			if (typeof verified === "string") assert.fail("expected trusted eval routing");
			const result = spawnSync(process.execPath, [...verified.nodeArgs, OWNED_SENTINEL, "-p", OWNED_SENTINEL], { cwd: root, env: isolatedEnv(root), encoding: "utf8", timeout: 20_000 });
			assert.equal(result.status, 0, result.stderr);
			assert.equal(result.stderr, "");
			assert.deepEqual(JSON.parse(result.stdout), { evidence: "absent", args: ["-p", OWNED_SENTINEL], marker: "absent" });
		}
		assert.deepEqual(await ledger(root), before);
	}
});

test("bootstrap delegation forwards linked sessions, help, version and commands to the selected bundle", async (t) => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		const pkg = await bootstrapFixture(root);
		await installBundledLauncher({ home });
		await activateBundledVersion(home, "v2", async () => {});
		await writeFile(join(home, "config.json"), '{"home":"link"}\n');
		const before = await ledger(root);
		const cases = [
			[], ["--link", "--session", "linked session"], ["--home", join(root, "chosen"), "-p", "hi"],
			["--help"], ["-h"], ["--version"], ["-v"], ["--link", "--help"], ["--link", "--version"],
			["setup"], ["update", "v0.12.57"], ["extensions", "list"], ["update", "--extensions"],
			["home"], ["home", "link"], ["bundled-install"], ["upgrade", "--channel", "main"],
			["selected-version-command", "--new-option"],
		];
		for (const args of cases) await t.test(JSON.stringify(args), () => {
			// Environment flags cannot suppress delegation, even when inherited from a caller.
			const result = bootstrap(root, home, pkg, args, "", { GSLITE_BUNDLED: "1", GSLITE_BUNDLED_LAUNCHER: "1" });
			assert.equal(result.error, undefined);
			assert.equal(result.status, 0, result.stderr);
			assert.equal(result.stdout, fixtureReport(args));
			assert.equal(result.stderr, "stderr-v2");
		});
		assert.deepEqual(await ledger(root), before, "no home, PATH/profile or global-install writes");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("bootstrap delegation preserves RPC streams, arguments, environment and exit status", async () => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		const pkg = await bootstrapFixture(root);
		await installBundledLauncher({ home });
		await activateBundledVersion(home, "v2", async () => {});
		const before = await ledger(root);
		const args = ["--exit", "7", "--mode", "rpc", "with space", "", "quote\"d", "back\\slash\\", "percent%PATH%", "ünïcode", "a&b|c"];
		const result = bootstrap(root, home, pkg, args, '{"id":"rpc","type":"get_state"}\n', { CI: "true" });
		assert.equal(result.error, undefined);
		assert.equal(result.status, 7, result.stderr);
		assert.equal(result.stdout, fixtureReport(args, '{"id":"rpc","type":"get_state"}\n'));
		assert.equal(result.stderr, "stderr-v2", "no prompt or migration instructions contaminate RPC");
		assert.deepEqual(await ledger(root), before);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("bootstrap delegation refuses malformed pointers without side effects for every invocation kind", async (t) => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		const pkg = await bootstrapFixture(root);
		await installBundledLauncher({ home });
		await writeFile(join(home, "gslite", "current.json"), "not json");
		const before = await ledger(root);
		for (const args of [["--help"], ["--version"], ["--link", "-p", "hi"], ["--mode", "rpc"], ["extensions", "list"]]) await t.test(JSON.stringify(args), () => {
			const result = bootstrap(root, home, pkg, args);
			assert.equal(result.error, undefined);
			assert.equal(result.status, 1);
			assert.equal(result.stdout, "");
			assert.equal(result.stderr, `gslite: could not check the bundled GSLite install in ${home} (invalid bundled current pointer); nothing was installed or started\n`);
		});
		assert.deepEqual(await ledger(root), before);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("bootstrap delegation refuses unowned or changed dispatchers without running them", async (t) => {
	for (const scenario of ["missing marker", "invalid marker", "changed dispatcher", "forged marker", "missing dispatcher"]) await t.test(scenario, async () => {
		const root = await scratch();
		try {
			const home = await fixtureHome(root);
			const pkg = await bootstrapFixture(root);
			const launcher = await installBundledLauncher({ home });
			await activateBundledVersion(home, "v2", async () => {});
			if (scenario === "missing marker") await rm(launcher.marker);
			if (scenario === "invalid marker") await writeFile(launcher.marker, "{}");
			if (scenario === "changed dispatcher" || scenario === "forged marker") {
				const foreign = 'process.stdout.write("UNTRUSTED DISPATCHER");\n';
				await writeFile(launcher.dispatcher, foreign);
				if (scenario === "forged marker") {
					const marker = JSON.parse(await readFile(launcher.marker, "utf8"));
					marker.files["gslite-dispatch.mjs"] = [sha256(foreign)];
					await writeFile(launcher.marker, JSON.stringify(marker));
				}
			}
			if (scenario === "missing dispatcher") await rm(launcher.dispatcher);
			const before = await ledger(root);
			const result = bootstrap(root, home, pkg, ["--version"]);
			assert.equal(result.error, undefined);
			assert.equal(result.status, 1);
			assert.equal(result.stdout, "");
			const reason = scenario.includes("marker") && scenario !== "forged marker"
				? `launcher marker is not valid: ${launcher.marker}`
				: `launcher dispatcher is not verified: ${launcher.dispatcher}`;
			assert.equal(result.stderr, `gslite: could not check the bundled GSLite install in ${home} (${reason}); nothing was installed or started\n`);
			assert.deepEqual(await ledger(root), before);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});

test("bootstrap delegation recognizes the selected entry without an environment recursion marker", async () => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		const pkg = join(home, "gslite", "versions", "v2", "payload", "node_modules", "@zhalker", "gslite");
		await bootstrapFixture(root, pkg, "9.9.9");
		await installBundledLauncher({ home });
		await activateBundledVersion(home, "v2", async () => {});
		const before = await ledger(root);
		for (const args of [["--version"], ["--link", "--version"], ["--help"]]) {
			const result = bootstrap(root, home, pkg, args);
			assert.equal(result.error, undefined);
			assert.equal(result.status, 0, result.stderr);
			assert.equal(result.stderr, "");
			if (args.includes("--version")) assert.equal(result.stdout, "gslite 9.9.9 (pi-rust 0.12.56)\n");
			else assert.match(result.stdout, /^gslite 9\.9\.9 - GSLite on pi-rust/);
		}
		assert.deepEqual(await ledger(root), before);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("bootstrap delegation compares canonical entry identity through an invocation directory alias", async (t) => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		const pkg = join(home, "gslite", "versions", "v2", "payload", "node_modules", "@zhalker", "gslite");
		await bootstrapFixture(root, pkg, "9.9.9");
		await installBundledLauncher({ home });
		await activateBundledVersion(home, "v2", async () => {});
		const alias = join(root, "selected-alias");
		if (!await linkOrSkip(t, pkg, alias, process.platform === "win32" ? "junction" : "dir")) return;
		const before = await ledger(root);
		const result = bootstrap(root, home, alias, ["--version"], "", {}, ["--preserve-symlinks-main"]);
		assert.equal(result.error, undefined);
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.stdout, "gslite 9.9.9 (pi-rust 0.12.56)\n");
		assert.equal(result.stderr, "");
		assert.deepEqual(await ledger(root), before);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("bootstrap delegation keeps no-bundle help, version and linked setup local and ignores an unowned dispatcher", async () => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		const pkg = await bootstrapFixture(root);
		await mkdir(join(home, "bin"));
		await writeFile(join(home, "bin", "gslite-dispatch.mjs"), 'process.stdout.write("UNTRUSTED DISPATCHER");\n');
		const before = await ledger(root);
		for (const args of [["--version"], ["--help"]]) {
			const result = bootstrap(root, home, pkg, args);
			assert.equal(result.error, undefined);
			assert.equal(result.status, 0, result.stderr);
			assert.equal(result.stderr, "");
			if (args.includes("--version")) assert.equal(result.stdout, "gslite 0.1.0 (pi-rust 0.12.56)\n");
			else assert.match(result.stdout, /^gslite 0\.1\.0 - GSLite on pi-rust/);
		}
		assert.deepEqual(await ledger(root), before);
		const linked = bootstrap(root, home, pkg, ["--link", "setup"]);
		assert.equal(linked.error, undefined);
		assert.equal(linked.status, 0, linked.stderr);
		assert.equal(linked.stdout, `gslite: pi-rust 0.12.56 ready at ${process.execPath}\n`);
		assert.equal(linked.stderr, "");
		assert.deepEqual(await readdir(join(root, "user")), [], "never creates the linked Pi home");
		await assert.rejects(stat(join(home, "gslite", "current.json")));
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

/** Local composition using the actual installer/store APIs; no network or package manager. */
async function fixtureComposition(pkg: string): Promise<void> {
	await writeFile(join(pkg, "runtime", "gslite-bundled-command.mjs"), `import { installBundledLauncher } from "./gslite-bundled-launcher.mjs";
import { activateBundledVersion } from "./gslite-bundled-store.mjs";
export async function runBundledInstall({ home, channel }) {
	const launcher = await installBundledLauncher({ home });
	await activateBundledVersion(home, "v2", async () => {});
	return { launcher, target: { channel, spec: "@zhalker/gslite@2.0.0", expectedVersion: "2.0.0" }, cleanupIssues: [], createdHome: false };
}
`);
}

function fixtureInstallReport(home: string, guided = false): string {
	const binDir = join(home, "bin");
	return bundledInstallReport({ channel: "release", spec: "@zhalker/gslite@2.0.0", version: "2.0.0", binDir,
		launcherPath: join(binDir, process.platform === "win32" ? "gslite.cmd" : "gslite"), cleanupIssues: [], createdHome: false }, process.platform, guided)
		.map((line) => `gslite: ${line}\n`).join("");
}

function fixtureMigrationInstructions(root: string, home: string): string {
	const bin = join(home, "bin");
	return process.platform === "win32"
		? `gslite: Add the owned launcher to your user PATH, then open a new terminal (PowerShell): [Environment]::SetEnvironmentVariable('Path', '${bin};' + [Environment]::GetEnvironmentVariable('Path', 'User'), 'User')\n`
		: `gslite: Add this line to ${join(root, "user", ".profile")}, then open a new terminal: export PATH="${bin}:$PATH" # gslite bundled install\n`;
}

/** A previous generation installs and records its own differing dispatcher via its real CLI. */
async function olderOwnedDispatcher(root: string, home: string): Promise<void> {
	const older = await bootstrapFixture(root, "older-bootstrap");
	const module = join(older, "runtime", "gslite-bundled-launcher.mjs");
	const source = await readFile(module, "utf8");
	const previous = source.replace("// Standalone: imports Node built-ins only", "// Previous release dispatcher generation.\n// Standalone: imports Node built-ins only");
	assert.notEqual(previous, source);
	await writeFile(module, previous);
	await fixtureComposition(older);
	const result = bootstrap(root, home, older, ["bundled-install"]);
	assert.equal(result.error, undefined);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stdout, fixtureInstallReport(home, true));
	assert.equal(result.stderr, fixtureMigrationInstructions(root, home));
	const dispatcher = await readFile(join(home, "bin", "gslite-dispatch.mjs"), "utf8");
	assert.notEqual(dispatcher, bundledDispatcherSource(home));
	assert.ok(dispatcher.includes("// Previous release dispatcher generation."));
	const marker = JSON.parse(await readFile(join(home, "bin", ".gslite-launcher.json"), "utf8"));
	assert.deepEqual(marker.files["gslite-dispatch.mjs"], [sha256(dispatcher)], "the real installer recorded the older bytes");
}

test("real CLI prompt treats EOF as No, including the second question after stdin has ended", async t => {
	const root = await scratch(); t.after(() => rm(root, { recursive: true, force: true }));
	const home = await fixtureHome(root);
	const pkg = await bootstrapFixture(root); await fixtureComposition(pkg);
	const preload = join(root, "tty.mjs");
	await writeFile(preload, 'Object.defineProperty(process.stdin, "isTTY", { value: true }); Object.defineProperty(process.stderr, "isTTY", { value: true });');
	const profile = join(root, "user", ".profile");
	await writeFile(join(pkg, "runtime", "gslite-path-entry.mjs"), `export * from "./fixture-path-entry.mjs";
export function planPathEntry() { return ${JSON.stringify({ kind: "profile", path: profile, line: "# fixture PATH line", create: true })}; }
export function applyPathEntry() { throw new Error("EOF must not change PATH"); }
`);
	await writeFile(join(pkg, "runtime", "gslite-global-removal.mjs"), `export * from "./fixture-global-removal.mjs";
export async function ownerOfPackageRoot() { return ${JSON.stringify({ status: "found", owner: "npm", packageRoot: pkg })}; }
export async function removeGlobalGslite() { throw new Error("EOF must not remove anything"); }
`);
	const result = bootstrap(root, home, pkg, ["bundled-install"], "", {}, ["--import", pathToFileURL(preload).href]);
	assert.equal(result.error, undefined); assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stdout, fixtureInstallReport(home, true));
	assert.equal(result.stderr, "gslite: Complete the migration to the verified bundled GSLite launcher\n"
		+ `Add ${join(home, "bin")} to your PATH (${profile})? [y/N] \n`
		+ `gslite: Add this line to ${profile}, then open a new terminal: # fixture PATH line\n`);
	assert.equal(await readFile(join(home, "gslite", "migration.json"), "utf8"), '{"schema":"gslite.migration/v1","removalDeclined":true}\n');
	await assert.rejects(lstat(profile));
});

test("bundled-install repairs only a missing owned dispatcher after selection", async t => {
	for (const scenario of ["missing", "foreign", "invalid marker"]) await t.test(scenario, async () => {
		const root = await scratch(); t.after(() => rm(root, { recursive: true, force: true }));
		const home = await fixtureHome(root), pkg = await bootstrapFixture(root);
		await fixtureComposition(pkg);
		const launcher = await installBundledLauncher({ home });
		await activateBundledVersion(home, "v2", async () => {});
		if (scenario === "foreign") await writeFile(launcher.dispatcher, "throw new Error('must not execute');\n");
		else await rm(launcher.dispatcher);
		if (scenario === "invalid marker") await writeFile(launcher.marker, "{}");
		const before = await ledger(root);
		const result = bootstrap(root, home, pkg, ["bundled-install"]);
		assert.equal(result.error, undefined);
		assert.equal(result.status, scenario === "missing" ? 0 : 1, result.stderr);
		if (scenario === "missing") {
			assert.equal(result.stdout, fixtureInstallReport(home, true));
			assert.equal(result.stderr, fixtureMigrationInstructions(root, home));
			assert.equal(await readFile(launcher.dispatcher, "utf8"), bundledDispatcherSource(home));
			assert.equal(await verifyBundledDispatcher(home), launcher.dispatcher);
		} else {
			assert.equal(result.stdout, "");
			assert.match(result.stderr, /nothing was installed or started/);
			assert.deepEqual(await ledger(root), before);
		}
	});
});

test("real CLI prompt read error reaches migration failure handling without storing decline", async t => {
	const root = await scratch(); t.after(() => rm(root, { recursive: true, force: true }));
	const home = await fixtureHome(root), pkg = await bootstrapFixture(root); await fixtureComposition(pkg);
	const preload = join(root, "read-error.mjs");
	await writeFile(preload, `import { syncBuiltinESMExports } from 'node:module';
import readline from 'node:readline';
const createInterface = readline.createInterface;
Object.defineProperty(process.stdin, 'isTTY', { value: true });
Object.defineProperty(process.stderr, 'isTTY', { value: true });
readline.createInterface = (...args) => { const line = createInterface(...args); queueMicrotask(() => line.emit('error', new Error('fixture read failure'))); return line; };
syncBuiltinESMExports();`);
	const profile = join(root, "user", ".profile");
	await writeFile(join(pkg, "runtime", "gslite-path-entry.mjs"), `export * from './fixture-path-entry.mjs';
export function planPathEntry() { return ${JSON.stringify({ kind: "profile", path: profile, line: "# fixture PATH line", create: true })}; }
export function applyPathEntry() { throw new Error('must not write'); }`);
	const result = bootstrap(root, home, pkg, ["bundled-install"], "", {}, ["--import", pathToFileURL(preload).href]);
	assert.equal(result.error, undefined);
	assert.equal(result.status, 1);
	assert.equal(result.stdout, fixtureInstallReport(home, true));
	assert.equal(result.stderr, "gslite: Complete the migration to the verified bundled GSLite launcher\n"
		+ `Add ${join(home, "bin")} to your PATH (${profile})? [y/N] `
		+ "gslite: Migration was not completed: fixture read failure; the bundled launcher stays installed. The old global installation was not removed\n");
	await assert.rejects(lstat(profile));
	await assert.rejects(lstat(join(home, "gslite", "migration.json")));
});

test("bootstrap compatibility delegates RPC through an owned older dispatcher without changing streams", async () => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		const pkg = await bootstrapFixture(root);
		await olderOwnedDispatcher(root, home);
		const before = await ledger(root);
		const args = ["--exit", "7", "--mode", "rpc", "with space", "", "quote\"d", "back\\slash\\", "percent%PATH%", "ünïcode", "a&b|c", "--help"];
		const input = '{"id":"probe","type":"get_state"}\n';
		const result = bootstrap(root, home, pkg, args, input, { CI: "true" });
		assert.equal(result.error, undefined);
		assert.equal(result.status, 7, result.stderr);
		assert.equal(result.stdout, fixtureReport(args, input));
		assert.equal(result.stderr, "stderr-v2");
		assert.deepEqual(await ledger(root), before, "compatibility routing is read-only");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("bootstrap compatibility lets upgrade and bundled-install recover an owned older dispatcher", async (t) => {
	for (const command of ["upgrade", "bundled-install"]) await t.test(command, async () => {
		const root = await scratch();
		try {
			const home = await fixtureHome(root);
			const pkg = await bootstrapFixture(root);
			const selected = join(home, "gslite", "versions", "v2", "payload", "node_modules", "@zhalker", "gslite");
			await bootstrapFixture(root, selected, "2.0.0");
			await fixtureComposition(selected);
			await olderOwnedDispatcher(root, home);
			const userBefore = await ledger(join(root, "user"));
			const result = bootstrap(root, home, pkg, [command], "", { CI: "true" });
			assert.equal(result.error, undefined);
			assert.equal(result.status, 0, result.stderr);
			assert.equal(result.stdout, fixtureInstallReport(home, command === "bundled-install"));
			assert.equal(result.stderr, command === "bundled-install" ? fixtureMigrationInstructions(root, home) : "");
			assert.equal(await readFile(join(home, "bin", "gslite-dispatch.mjs"), "utf8"), bundledDispatcherSource(home));
			assert.deepEqual(await ledger(join(root, "user")), userBefore);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});

test("bootstrap compatibility never executes differing stored dispatcher code and still requires its recorded digest", async (t) => {
	for (const recorded of [true, false]) await t.test(recorded ? "recorded differing bytes" : "digest mismatch", async () => {
		const root = await scratch();
		try {
			const home = await fixtureHome(root);
			const pkg = await bootstrapFixture(root);
			const launcher = await installBundledLauncher({ home });
			await activateBundledVersion(home, "v2", async () => {});
			const header = bundledDispatcherSource(home).split("\n")[0] + "\n";
			const foreign = header + 'process.stdout.write("UNTRUSTED DISPATCHER CODE"); process.exitCode = 23;\n';
			await writeFile(launcher.dispatcher, foreign);
			if (recorded) {
				const marker = JSON.parse(await readFile(launcher.marker, "utf8"));
				marker.files["gslite-dispatch.mjs"] = [sha256(foreign)];
				await writeFile(launcher.marker, JSON.stringify(marker));
			}
			const before = await ledger(root);
			const args = ["--mode", "rpc"];
			const input = '{"type":"get_state"}\n';
			const result = bootstrap(root, home, pkg, args, input, { CI: "true" });
			assert.equal(result.error, undefined);
			assert.equal(result.status, recorded ? 0 : 1, result.stderr);
			assert.equal(result.stdout, recorded ? fixtureReport(args, input) : "");
			assert.equal(result.stderr, recorded ? "stderr-v2" : `gslite: could not check the bundled GSLite install in ${home} (launcher dispatcher is not verified: ${launcher.dispatcher}); nothing was installed or started\n`);
			assert.deepEqual(await ledger(root), before);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});

test("bootstrap selection changes during entry startup fail closed after one selected launch", async (t) => {
	for (const generation of ["current", "older"]) await t.test(generation, async () => {
		const root = await scratch();
		try {
			const home = await fixtureHome(root);
			const pkg = await bootstrapFixture(root);
			const entries: Record<string, string> = {};
			for (const id of ["v1", "v2"]) {
				const selected = join(home, "gslite", "versions", id, "payload", "node_modules", "@zhalker", "gslite");
				await bootstrapFixture(root, selected, id === "v1" ? "1.0.0" : "2.0.0");
				entries[id] = join(selected, "bin", "gslite.mjs");
			}
			if (generation === "older") await olderOwnedDispatcher(root, home);
			else await installBundledLauncher({ home });
			await activateBundledVersion(home, "v1", async () => {});
			const trace = join(root, "launches.json");
			const pointer = join(home, "gslite", "current.json");
			const hook = join(root, "switch-selection.mjs");
			// Mutate exactly at spawn(entry), after the dispatcher's selection/checks.
			// The fixture budget stops the old recursive behavior deterministically;
			// even a RED run cannot leave an unbounded descendant process tree.
			await writeFile(hook, `import childProcess from "node:child_process";
	import { existsSync, readFileSync, writeFileSync } from "node:fs";
	import { syncBuiltinESMExports } from "node:module";
	const entries = ${JSON.stringify(entries)};
	const trace = ${JSON.stringify(trace)};
	const pointer = ${JSON.stringify(pointer)};
	const original = childProcess.spawn;
	childProcess.spawn = function(command, args, options) {
		const id = Object.keys(entries).find((key) => entries[key] === args?.[0]);
		if (command === process.execPath && id) {
			const launches = existsSync(trace) ? JSON.parse(readFileSync(trace, "utf8")) : [];
			launches.push(id);
			writeFileSync(trace, JSON.stringify(launches));
			if (launches.length > 3) throw new Error("fixture selected-launch budget exceeded");
			writeFileSync(pointer, JSON.stringify({ schema: "gslite.bundled-current/v1", version: id === "v1" ? "v2" : "v1" }) + "\\n");
		}
		return original.call(this, command, args, options);
	};
	syncBuiltinESMExports();
	`);
			const before = await ledger(root);
			const result = bootstrap(root, home, pkg, ["--mode", "rpc"], '{"type":"get_state"}\n', { CI: "true", NODE_OPTIONS: `--import=${pathToFileURL(hook).href}` });
			assert.equal(result.error, undefined);
			assert.equal(result.status, 1, result.stderr);
			assert.deepEqual(JSON.parse(await readFile(trace, "utf8")), ["v1"], result.stderr);
			assert.equal(result.stdout, "");
			assert.equal(result.stderr, `gslite: could not check the bundled GSLite install in ${home} (the bundled GSLite selection changed before startup; retry gslite); nothing was installed or started\n`);
			const after = await ledger(root);
			delete after["launches.json"];
			after[join("home", "gslite", "current.json")] = before[join("home", "gslite", "current.json")];
			assert.deepEqual(after, before, "only the test hook changed its pointer and trace");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});

test("bootstrap runtime mirrors match their TypeScript sources", async () => {
	for (const name of ["gslite-launcher", "gslite-bundled-launcher"]) {
		const source = await readFile(join(REPOSITORY, "lib", `${name}.ts`), "utf8");
		const expected = "// Generated by scripts/build-runtime-modules.mjs. Do not edit.\n" + stripTypeScriptTypes(source, { mode: "strip" })
			.replace(/\.ts(["'])/g, ".mjs$1")
			.replace(/[ \t]+$/gm, "")
			.replace(/\s+$/u, "") + "\n";
		assert.equal(await readFile(join(REPOSITORY, "runtime", `${name}.mjs`), "utf8"), expected, name);
	}
});

test("the first-run hand-off targets the dispatcher file the launcher install writes", async () => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		const result = await installBundledLauncher({ home });
		assert.equal(join(result.binDir, GSLITE_BUNDLED_DISPATCHER), result.dispatcher);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("the dispatcher re-raises the signal that ended the selected version", { skip: process.platform === "win32" ? "POSIX signals only" : false }, async () => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		await installBundledLauncher({ home });
		await activateBundledVersion(home, "v1", async () => {});
		const result = dispatch(root, home, ["--signal", "SIGTERM"]);
		assert.equal(result.status, null);
		assert.equal(result.signal, "SIGTERM");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("a missing pointer or store fails closed without running anything", async () => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		await installBundledLauncher({ home });
		assertRefused(dispatch(root, home), /no GSLite version is selected/);
		await rm(join(home, "gslite"), { recursive: true, force: true });
		assertRefused(dispatch(root, home), /no GSLite version is selected/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("malformed pointers fail closed without running anything", async () => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		await installBundledLauncher({ home });
		const pointer = join(home, "gslite", "current.json");
		const schema = "gslite.bundled-current/v1";
		const cases: Array<[string, string]> = [
			["not json", "{"],
			["array", "[]"],
			["null", "null"],
			["wrong schema", JSON.stringify({ schema: "gslite.bundled-current/v2", version: "v1" })],
			["extra key", JSON.stringify({ schema, version: "v1", path: "elsewhere" })],
			["missing version", JSON.stringify({ schema })],
			["non-string version", JSON.stringify({ schema, version: 1 })],
			["parent traversal", JSON.stringify({ schema, version: "../v1" })],
			["nested path", JSON.stringify({ schema, version: "v1/../v2" })],
			["absolute path", JSON.stringify({ schema, version: join(home, "gslite", "versions", "v1") })],
			["dot", JSON.stringify({ schema, version: "." })],
			["oversized", JSON.stringify({ schema, version: "v1" }) + " ".repeat(8192)],
		];
		for (const [name, text] of cases) {
			await writeFile(pointer, text);
			const result = dispatch(root, home);
			assert.equal(result.status, 1, `${name}: ${result.stderr}`);
			assertRefused(result, /invalid (current pointer|version selected)/);
		}
		await rm(pointer);
		await mkdir(pointer);
		assertRefused(dispatch(root, home), /invalid current pointer/);
		await rm(pointer, { recursive: true });
		await writeFile(pointer, JSON.stringify({ schema, version: "missing" }));
		assertRefused(dispatch(root, home), /not confined/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("a pointer that is a link fails closed", async (t) => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		await installBundledLauncher({ home });
		const real = join(root, "outside-current.json");
		await writeFile(real, JSON.stringify({ schema: "gslite.bundled-current/v1", version: "v1" }));
		if (!await linkOrSkip(t, real, join(home, "gslite", "current.json"), "file")) return;
		assertRefused(dispatch(root, home), /invalid current pointer/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("a selection reached through links or without a regular entry fails closed", async () => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		await installBundledLauncher({ home });
		const outside = join(root, "outside");
		await writeEntry(outside, "outside");
		const versions = join(home, "gslite", "versions");
		const select = (id: string) => writeFile(join(home, "gslite", "current.json"), `${JSON.stringify({ schema: "gslite.bundled-current/v1", version: id })}\n`);

		// The version directory itself is a junction to a complete version outside the store.
		await symlink(outside, join(versions, "linked-version"), "junction");
		await select("linked-version");
		assertRefused(dispatch(root, home), /not confined/);

		// The payload is a junction.
		await mkdir(join(versions, "linked-payload"));
		await symlink(join(outside, "payload"), join(versions, "linked-payload", "payload"), "junction");
		await select("linked-payload");
		assertRefused(dispatch(root, home), /not confined/);

		// A package-manager style linked package directory (as pnpm lays it out) is not followed.
		await mkdir(join(versions, "linked-package", "payload", "node_modules", "@zhalker"), { recursive: true });
		await symlink(join(outside, "payload", "node_modules", "@zhalker", "gslite"), join(versions, "linked-package", "payload", "node_modules", "@zhalker", "gslite"), "junction");
		await select("linked-package");
		assertRefused(dispatch(root, home), /not confined/);

		// The entry is missing or is a directory.
		await mkdir(join(versions, "no-entry", ...ENTRY.slice(0, -1)), { recursive: true });
		await select("no-entry");
		assertRefused(dispatch(root, home), /not confined/);
		await mkdir(join(versions, "dir-entry", ...ENTRY), { recursive: true });
		await select("dir-entry");
		assertRefused(dispatch(root, home), /not confined/);

		// The store directory itself is a junction to another store holding a valid selection.
		const store = join(root, "other-store");
		await writeEntry(join(store, "versions", "v1"), "other");
		await writeFile(join(store, "current.json"), JSON.stringify({ schema: "gslite.bundled-current/v1", version: "v1" }));
		await rm(join(home, "gslite"), { recursive: true });
		await symlink(store, join(home, "gslite"), "junction");
		assertRefused(dispatch(root, home), /invalid current pointer|not confined/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("the dispatcher is standalone: Node built-ins only, no repository path, runs outside the repository", async () => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		const source = bundledDispatcherSource(home);
		// The optional owned-evidence prelude dynamically imports ONLY the selected
		// confined entry in a separate Node child; dispatcher imports stay built-in.
		assert.ok(source.includes("JSON.stringify(pathToFileURL(entry).href)"));
		const specifiers = [...source.matchAll(/^import .*?from\s+(["'])([^"']+)\1/gm)].map(match => match[2]);
		assert.ok(specifiers.length > 0);
		for (const specifier of specifiers) assert.match(specifier, /^node:/);
		assert.doesNotMatch(source, /\brequire\s*\(/);
		// The embedded HOME literal is expected in the generated source; the repository-path
		// check must exclude it so a temp home under the repository does not false-positive.
		const withoutHome = source.split(JSON.stringify(home)).join("");
		assert.equal(withoutHome.includes(REPOSITORY), false);
		assert.equal(withoutHome.includes(REPOSITORY.replaceAll("\\", "\\\\")), false);
		assert.ok(source.includes(JSON.stringify(home)));
		await installBundledLauncher({ home });
		await activateBundledVersion(home, "v2", async () => {});
		const result = dispatch(root, home, ["--exit", "3"]);
		assert.equal(result.status, 3, result.stderr);
		assert.equal(JSON.parse(result.stdout).label, "v2");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("an unknown existing launcher directory is preserved and nothing is written", async () => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		await mkdir(join(home, "bin"));
		await writeFile(join(home, "bin", "gslite"), "#!/bin/sh\necho someone else's launcher\n");
		const before = await ledger(home);
		await rejectsWith(installBundledLauncher({ home }), "foreign-directory", /not owned/);
		assert.deepEqual(await ledger(home), before);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("an empty unmarked bin left by an interrupted first install is adopted on retry", async () => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		await mkdir(join(home, "bin"));
		const adopted = await installBundledLauncher({ home });
		assert.deepEqual(adopted.changed, ["gslite-dispatch.mjs", "gslite", "gslite.cmd"]);
		assert.equal(await readFile(join(home, "bin", "gslite-dispatch.mjs"), "utf8"), bundledDispatcherSource(home));
		assert.deepEqual((await readdir(join(home, "bin"))).sort(), [".gslite-launcher.json", "gslite", "gslite-dispatch.mjs", "gslite.cmd"]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("an owned launcher with a changed or unexpected file is preserved and nothing is written", async () => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		const installed = await installBundledLauncher({ home });
		const oldDispatcher = "// an earlier owned dispatcher\n";
		await writeFile(installed.dispatcher, oldDispatcher);
		const marker = JSON.parse(await readFile(installed.marker, "utf8"));
		marker.files["gslite-dispatch.mjs"] = [sha256(oldDispatcher)];
		await writeFile(installed.marker, JSON.stringify(marker));
		const windows = await readFile(installed.windowsWrapper, "utf8");
		await writeFile(installed.windowsWrapper, "@ECHO user edit\r\n");
		const before = await ledger(home);
		await rejectsWith(installBundledLauncher({ home }), "foreign-file", /gslite\.cmd/);
		assert.deepEqual(await ledger(home), before);
		assert.equal(await readFile(installed.dispatcher, "utf8"), oldDispatcher);

		await writeFile(installed.windowsWrapper, windows);
		await rm(installed.posixWrapper);
		await mkdir(installed.posixWrapper);
		const withDirectory = await ledger(home);
		await rejectsWith(installBundledLauncher({ home }), "foreign-file", /gslite/);
		assert.deepEqual(await ledger(home), withDirectory);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("an owned earlier dispatcher is upgraded and the final marker lists only the new files", async () => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		const installed = await installBundledLauncher({ home });
		const oldDispatcher = "// an earlier owned dispatcher\n";
		await writeFile(installed.dispatcher, oldDispatcher);
		const marker = JSON.parse(await readFile(installed.marker, "utf8"));
		marker.files["gslite-dispatch.mjs"] = [sha256(oldDispatcher)];
		await writeFile(installed.marker, JSON.stringify(marker));
		const posixBefore = await lstat(installed.posixWrapper);

		const upgraded = await installBundledLauncher({ home });
		assert.deepEqual(upgraded.changed, ["gslite-dispatch.mjs"]);
		assert.deepEqual(upgraded.cleanupIssues, []);
		assert.equal(await readFile(installed.dispatcher, "utf8"), bundledDispatcherSource(home));
		assert.equal((await lstat(installed.posixWrapper)).ino, posixBefore.ino);
		const final = JSON.parse(await readFile(installed.marker, "utf8"));
		assert.deepEqual(final.files["gslite-dispatch.mjs"], [sha256(bundledDispatcherSource(home))]);
		assert.deepEqual((await readdir(join(home, "bin"))).sort(), [".gslite-launcher.json", "gslite", "gslite-dispatch.mjs", "gslite.cmd"]);
		await activateBundledVersion(home, "v1", async () => {});
		assert.equal(dispatch(root, home).status, 0);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

/** An owned launcher whose dispatcher and POSIX wrapper are working earlier versions, so an install must replace two files. */
async function earlierOwnedLauncher(home: string) {
	const installed = await installBundledLauncher({ home });
	const dispatcher = `${bundledDispatcherSource(home)}// earlier dispatcher\n`;
	const posix = `${await readFile(installed.posixWrapper, "utf8")}# earlier wrapper\n`;
	await writeFile(installed.dispatcher, dispatcher);
	await writeFile(installed.posixWrapper, posix);
	const marker = JSON.parse(await readFile(installed.marker, "utf8"));
	marker.files["gslite-dispatch.mjs"] = [sha256(dispatcher)];
	marker.files.gslite = [sha256(posix)];
	await writeFile(installed.marker, `${JSON.stringify(marker)}\n`);
	return installed;
}

test("a failure at any publication step rolls back and leaves the existing launcher byte-for-byte intact", async () => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		await earlierOwnedLauncher(home);
		await activateBundledVersion(home, "v1", async () => {});
		const before = await ledger(home);
		const steps = ["write:gslite-dispatch.mjs", "write:gslite", "marker:transitional", "publish:gslite-dispatch.mjs", "publish:gslite", "marker:final"];
		for (const failing of steps) {
			const seen: string[] = [];
			await rejectsWith(installBundledLauncher({ home, hooks: { beforeStep: (step) => {
				seen.push(step);
				if (step === failing) throw new Error(`injected failure at ${step}`);
			} } }), "publish-failed", new RegExp(`injected failure at ${failing}.*rolled back`));
			assert.ok(seen.includes(failing), `${failing} was never reached: ${seen.join(", ")}`);
			assert.deepEqual(await ledger(home), before, failing);
			const result = dispatch(root, home, ["--exit", "4"]);
			assert.equal(result.status, 4, `${failing}: ${result.stderr}`);
		}
		const steps2: string[] = [];
		const upgraded = await installBundledLauncher({ home, hooks: { beforeStep: (step) => { steps2.push(step); } } });
		assert.deepEqual(upgraded.changed, ["gslite-dispatch.mjs", "gslite"]);
		assert.deepEqual(steps2, ["write:gslite-dispatch.mjs", "write:gslite", "marker:transitional", "publish:gslite-dispatch.mjs", "publish:gslite", "marker:final"]);
		assert.deepEqual((await readdir(join(home, "bin"))).sort(), [".gslite-launcher.json", "gslite", "gslite-dispatch.mjs", "gslite.cmd"]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("a failed first install removes everything it created", async () => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		const before = await ledger(home);
		for (const failing of ["write:gslite.cmd", "marker:transitional", "publish:gslite", "publish:gslite.cmd", "marker:final"]) {
			await rejectsWith(installBundledLauncher({ home, hooks: { beforeStep: (step) => {
				if (step === failing) throw new Error(`injected failure at ${step}`);
			} } }), "publish-failed", /rolled back/);
			assert.deepEqual(await ledger(home), before, failing);
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("a rollback that cannot complete is reported with the preserved backups, never as a clean failure", async () => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		const installed = await earlierOwnedLauncher(home);
		const earlier = await readFile(installed.dispatcher, "utf8");
		await assert.rejects(installBundledLauncher({ home, hooks: { beforeStep: (step) => {
			if (step === "publish:gslite") throw new Error("injected publish failure");
			if (step === "rollback:gslite-dispatch.mjs") throw new Error("injected rollback failure");
		} } }), (error: unknown) => {
			assert.ok(error instanceof BundledLauncherError);
			assert.equal(error.code, "rollback-failed");
			assert.match(error.message, /injected publish failure/);
			assert.match(error.message, /injected rollback failure/);
			assert.ok(error.leftovers.length > 0);
			return true;
		});
		const names = await readdir(join(home, "bin"));
		const backups = names.filter((name) => name.startsWith(".gslite-launcher-"));
		const contents = await Promise.all(backups.map((name) => readFile(join(home, "bin", name), "utf8")));
		assert.ok(contents.includes(earlier), "the earlier dispatcher is kept in a backup for the operator");
		// The marker still accepts what is on disk, so a later install can proceed.
		await installBundledLauncher({ home });
		assert.equal(await readFile(installed.dispatcher, "utf8"), bundledDispatcherSource(home));
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("invalid homes, linked or non-directory bin entries and invalid markers are rejected without writes", async () => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		await rejectsWith(installBundledLauncher({ home: "relative/home" }), "invalid-request", /absolute/);
		await rejectsWith(installBundledLauncher({ home: join(root, "missing") }), "invalid-request");
		await rejectsWith(installBundledLauncher({ home: `${home}\nx` }), "invalid-request");
		const linkedHome = join(root, "linked-home");
		await symlink(home, linkedHome, "junction");
		await rejectsWith(installBundledLauncher({ home: linkedHome }), "invalid-request", /real directory/);

		const outside = join(root, "outside-bin");
		await mkdir(outside);
		await symlink(outside, join(home, "bin"), "junction");
		await rejectsWith(installBundledLauncher({ home }), "foreign-directory", /real directory/);
		assert.deepEqual(await readdir(outside), []);
		await rm(join(home, "bin"), { recursive: true });

		await writeFile(join(home, "bin"), "a file");
		await rejectsWith(installBundledLauncher({ home }), "foreign-directory", /real directory/);
		assert.equal(await readFile(join(home, "bin"), "utf8"), "a file");
		await rm(join(home, "bin"));

		const installed = await installBundledLauncher({ home });
		for (const text of ["{", JSON.stringify({ schema: "other/v1", files: {} }), JSON.stringify({ schema: "gslite.bundled-launcher/v1", files: { "other.exe": [sha256("x")] } }), JSON.stringify({ schema: "gslite.bundled-launcher/v1", files: { gslite: ["not-a-digest"] } })]) {
			await writeFile(installed.marker, text);
			const before = await ledger(home);
			await rejectsWith(installBundledLauncher({ home }), "invalid-marker");
			assert.deepEqual(await ledger(home), before);
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("the Windows wrapper returns the child exit code without expanding a literal ERRORLEVEL variable", () => {
	const wrapper = windowsWrapperSource();
	assert.ok(!wrapper.includes("%ERRORLEVEL%"), "the wrapper must not expand a literal ERRORLEVEL environment variable");
	assert.match(wrapper, /EXIT \/B\r\n$/);
	assert.match(wrapper, /node "%~dp0gslite-dispatch\.mjs" --gslite-owned-launcher-v1 %\*/);
});

test("an unchanged POSIX wrapper that lost its execute bit is repaired, not silently accepted", { skip: process.platform === "win32" ? "POSIX modes only" : false }, async () => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		const installed = await installBundledLauncher({ home });
		const dispatcherIno = (await lstat(installed.dispatcher)).ino;
		const windowsIno = (await lstat(installed.windowsWrapper)).ino;
		await chmod(installed.posixWrapper, 0o644);
		const again = await installBundledLauncher({ home });
		assert.deepEqual(again.changed, [], "mode repair rewrites no bytes");
		assert.equal((await stat(installed.posixWrapper)).mode & 0o777, 0o755);
		assert.equal((await lstat(installed.dispatcher)).ino, dispatcherIno);
		assert.equal((await lstat(installed.windowsWrapper)).ino, windowsIno);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("a held or stale install lock fails closed with operator guidance and writes nothing", async () => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		const lock = join(home, ".gslite-launcher.lock");
		await writeFile(lock, `${JSON.stringify({ schema: "gslite.bundled-launcher-lock/v1", pid: 424242, token: "stale" })}\n`);
		const before = await ledger(home);
		await assert.rejects(installBundledLauncher({ home }), (error: unknown) => {
			assert.ok(error instanceof BundledLauncherError, String(error));
			assert.equal(error.code, "install-lock-held");
			assert.match(error.message, /lock is held/);
			assert.match(error.message, /Remove that file manually/);
			return true;
		});
		assert.deepEqual(await ledger(home), before);
		assert.equal(await readFile(lock, "utf8"), `${JSON.stringify({ schema: "gslite.bundled-launcher-lock/v1", pid: 424242, token: "stale" })}\n`);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("the install lock is removed after success and after a rolled-back failure", async () => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		const lock = join(home, ".gslite-launcher.lock");
		await installBundledLauncher({ home });
		await assert.rejects(lstat(lock), { code: "ENOENT" });
		await earlierOwnedLauncher(home);
		await rejectsWith(installBundledLauncher({ home, hooks: { beforeStep: (step) => { if (step === "publish:gslite") throw new Error("injected"); } } }), "publish-failed", /rolled back/);
		await assert.rejects(lstat(lock), { code: "ENOENT" });
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("an install lock replaced during the install is reported, never silently removed", async () => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		const lock = join(home, ".gslite-launcher.lock");
		const result = await installBundledLauncher({ home, hooks: { beforeStep: async (step) => { if (step === "marker:transitional") await writeFile(lock, "replaced by someone else"); } } });
		assert.equal(result.cleanupIssues.length, 1);
		assert.match(result.cleanupIssues[0], /lock was not released/);
		assert.equal(await readFile(lock, "utf8"), "replaced by someone else");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("the dispatcher forwards SIGINT/SIGBREAK only without a terminal, so terminal Ctrl+C is never double-delivered", () => {
	const source = bundledDispatcherSource("/home/example");
	assert.match(source, /process\.stdin\s*&&\s*process\.stdin\.isTTY/);
	assert.match(source, /child\.kill\(signal\)/);
});

test("a SIGINT sent to the launcher without a terminal is forwarded to the child", { skip: process.platform === "win32" ? "POSIX signals only" : false }, async () => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		await installBundledLauncher({ home });
		const entry = join(home, "gslite", "versions", "v1", ...ENTRY);
		await writeFile(entry, "process.stdout.write(\"ready\");\nsetInterval(() => {}, 1000);\n");
		await activateBundledVersion(home, "v1", async () => {});
		const dispatcher = spawn(process.execPath, [join(home, "bin", "gslite-dispatch.mjs")], { stdio: ["pipe", "pipe", "pipe"], env: isolatedEnv(root) });
		const outcome = await new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
			let sent = false;
			let stdout = "";
			const timer = setTimeout(() => {
				dispatcher.kill("SIGKILL");
				reject(new Error("dispatcher did not exit after SIGINT"));
			}, 10_000);
			dispatcher.stdout!.setEncoding("utf8");
			dispatcher.stdout!.on("data", (chunk: string) => {
				stdout += chunk;
				if (!sent && stdout.includes("ready")) {
					sent = true;
					dispatcher.kill("SIGINT");
				}
			});
			dispatcher.on("error", (error) => { clearTimeout(timer); reject(error); });
			dispatcher.on("exit", (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
		});
		assert.equal(outcome.signal, "SIGINT", "the dispatcher re-raises the child's SIGINT");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

const GSLITE_MAIN_COMMIT = "e".repeat(40);
const GENTLE_AI_MAIN_COMMIT = "f".repeat(40);

async function mainBinary(home: string, commit: string): Promise<string> {
	const binary = join(home, "main", "gentle-ai", commit, process.platform === "win32" ? "gentle-ai.exe" : "gentle-ai");
	await mkdir(dirname(binary), { recursive: true });
	await writeFile(binary, "main binary");
	if (process.platform !== "win32") await chmod(binary, 0o755);
	return binary;
}

function selectMain(home: string): Promise<void> {
	return writeFile(join(home, "gslite", "current.json"), `${JSON.stringify({ schema: "gslite.bundled-current/v2", version: "v1", channel: "main", gsliteCommit: GSLITE_MAIN_COMMIT, gentleAiCommit: GENTLE_AI_MAIN_COMMIT })}\n`);
}

test("the dispatcher repairs the main dev-binary registration before launching", async () => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		await installBundledLauncher({ home });
		const binary = await mainBinary(home, GENTLE_AI_MAIN_COMMIT);
		await selectMain(home);
		const result = dispatch(root, home, ["--exit", "0"]);
		assert.equal(result.status, 0, result.stderr);
		assert.equal(JSON.parse(result.stdout).label, "v1");
		const registration = JSON.parse(await readFile(join(home, "gentle-ai", "dev-binary.json"), "utf8"));
		assert.deepEqual(registration, { schema: "gentle-pi.dev-binary/v1", path: binary });
		await assert.rejects(lstat(join(home, "gslite", "activation.lock")), { code: "ENOENT" });
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("a main selection whose binary is missing refuses to start without a release fallback", async () => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		await installBundledLauncher({ home });
		await selectMain(home);
		assertRefused(dispatch(root, home), /main Gentle AI binary is missing or invalid/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("a main selection with a foreign dev-binary registration refuses to start and never overwrites it", async () => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		await installBundledLauncher({ home });
		await mainBinary(home, GENTLE_AI_MAIN_COMMIT);
		await mkdir(join(home, "gentle-ai"), { recursive: true });
		const foreign = `${JSON.stringify({ schema: "gentle-pi.dev-binary/v1", path: join(home, "user", "gentle-ai") })}\n`;
		await writeFile(join(home, "gentle-ai", "dev-binary.json"), foreign);
		await selectMain(home);
		assertRefused(dispatch(root, home), /not owned by the main channel/);
		assert.equal(await readFile(join(home, "gentle-ai", "dev-binary.json"), "utf8"), foreign);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("a main selection with a malformed dev-binary registration refuses to start and never overwrites it", async () => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		await installBundledLauncher({ home });
		await mainBinary(home, GENTLE_AI_MAIN_COMMIT);
		await mkdir(join(home, "gentle-ai"), { recursive: true });
		const malformed = "not json\n";
		await writeFile(join(home, "gentle-ai", "dev-binary.json"), malformed);
		await selectMain(home);
		assertRefused(dispatch(root, home), /not a valid main-channel registration/);
		assert.equal(await readFile(join(home, "gentle-ai", "dev-binary.json"), "utf8"), malformed);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("a main reconcile fails closed while the activation lock is held", async () => {
	const root = await scratch();
	try {
		const home = await fixtureHome(root);
		await installBundledLauncher({ home });
		await mainBinary(home, GENTLE_AI_MAIN_COMMIT);
		await selectMain(home);
		await writeFile(join(home, "gslite", "activation.lock"), "held by another activation");
		assertRefused(dispatch(root, home), /activation lock is held/);
		assert.equal(await readFile(join(home, "gslite", "activation.lock"), "utf8"), "held by another activation");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
