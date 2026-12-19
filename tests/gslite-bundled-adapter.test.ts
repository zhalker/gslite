import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { test } from "node:test";
import { GENTLE_AI_VERSION } from "../lib/gentle-ai-binary.ts";
import {
	BUNDLED_SCRATCH_PREFIX,
	BundledAdapterError,
	createExecFileRunner,
	validateCandidateSpec,
	withBundledStageOperations,
	type BundledAdapterErrorCode,
	type BundledCommand,
	type BundledCommandRunner,
	type BundledStageOperationsInput,
} from "../lib/gslite-bundled-adapter.ts";
import { BundledStageError, prepareBundledCandidate, type BundledStageErrorCode, type PreparedBundledCandidate } from "../lib/gslite-bundled-install.ts";
import { GENTLE_AI_WINDOWS_SOURCE_MODULE_CHECKSUM } from "../scripts/gentle-ai-installer.mjs";

// Offline only: every command goes to a fake runner that writes fixtures. No
// npm, pnpm, Go, network, shim or GUI association is ever started.

const PIN = "0.2.0";
const SPEC = `@zhalker/gslite@${PIN}`;
const COMMIT = "82c530a01d4d79f863db67cc2f61f9294b04d189";
const NPM = { file: process.execPath, args: [join(tmpdir(), "fake-npm", "bin", "npm-cli.js")] };
const RUNTIME = `v${GENTLE_AI_VERSION}`;
// The established resolver accepts a fixture-built binary only through the
// Windows Go SumDB source manifest; elsewhere it demands the pinned release digest.
const resolverAcceptsFixture = process.platform === "win32" && (process.arch === "x64" || process.arch === "arm64");

const SOURCE_ENV: Record<string, string> = {
	Path: "C:\\Windows\\System32;C:\\Program Files\\Go\\bin",
	PATHEXT: ".COM;.EXE",
	SystemRoot: "C:\\Windows",
	ComSpec: "C:\\Windows\\System32\\cmd.exe",
	LANG: "en_US.UTF-8",
	HOME: "C:\\Users\\real",
	USERPROFILE: "C:\\Users\\real",
	APPDATA: "C:\\Users\\real\\AppData\\Roaming",
	LOCALAPPDATA: "C:\\Users\\real\\AppData\\Local",
	TEMP: "C:\\Users\\real\\AppData\\Local\\Temp",
	XDG_CONFIG_HOME: "/home/real/.config",
	GENTLE_PI_SKIP_GENTLE_AI_INSTALL: "1",
	GENTLE_PI_GENTLE_AI_DEV_BINARY: "C:\\dev\\gentle-ai.exe",
	GENTLE_PI_CONFIG_HOME: "C:\\Users\\real\\.pi\\gentle-ai",
	PI_CODING_AGENT_DIR: "C:\\Users\\real\\.pi\\agent",
	GSLITE_HOME: "C:\\Users\\real\\.gslite",
	NPM_TOKEN: "npm-secret",
	NODE_AUTH_TOKEN: "node-secret",
	GITHUB_TOKEN: "gh-secret",
	HTTPS_PROXY: "http://user:proxy-secret@proxy:8080",
	NODE_EXTRA_CA_CERTS: "C:\\corp\\ca.pem",
	NODE_OPTIONS: "--require C:\\evil.js",
	npm_config_global: "true",
	NPM_CONFIG_PREFIX: "C:\\Users\\real\\AppData\\Roaming\\npm",
	npm_config_userconfig: "C:\\Users\\real\\.npmrc",
	// Inherited Git overrides that could point Git at real config, credentials or rewrites.
	GIT_CONFIG_GLOBAL: "C:\\Users\\real\\.gitconfig",
	GIT_CONFIG_SYSTEM: "C:\\Program Files\\Git\\etc\\gitconfig",
	GIT_CONFIG_NOSYSTEM: "0",
	GIT_CONFIG_COUNT: "1",
	GIT_CONFIG_KEY_0: "url.https://token@mirror.invalid/.insteadOf",
	GIT_CONFIG_VALUE_0: "https://github.com/",
	GIT_CONFIG_PARAMETERS: "'credential.helper'='store'",
	GIT_TERMINAL_PROMPT: "1",
	GIT_ASKPASS: "C:\\askpass.exe",
	GIT_SSH_COMMAND: "ssh -i C:\\Users\\real\\.ssh\\id",
	GIT_DIR: "C:\\Users\\real\\repo\\.git",
	GIT_EXEC_PATH: "C:\\evil\\git-core",
	git_config_global: "C:\\Users\\real\\lower.gitconfig",
	SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
	GCM_INTERACTIVE: "always",
};

const CANDIDATE = { name: "@zhalker/gslite", version: PIN, bin: { gslite: "bin/gslite.mjs" } };

interface GitSealState {
	global: string | undefined;
	system: string | undefined;
	/** Both exist as distinct, empty, regular files. */
	sealed: boolean;
}

interface Recorded extends BundledCommand {
	configs?: { user: string; global: string; userIno: number; globalIno: number };
	/** The sealed Git config files when the child starts and when it is about to exit. */
	gitAtStart?: GitSealState;
	gitAtExit?: GitSealState;
}

async function gitSealState(env: Record<string, string>): Promise<GitSealState> {
	const global = env.GIT_CONFIG_GLOBAL, system = env.GIT_CONFIG_SYSTEM;
	try {
		if (global === undefined || system === undefined || global === system) return { global, system, sealed: false };
		const [first, second] = await Promise.all([lstat(global), lstat(system)]);
		const sealed = first.isFile() && second.isFile() && !first.isSymbolicLink() && !second.isSymbolicLink() && first.size === 0 && second.size === 0 && first.ino !== second.ino;
		return { global, system, sealed };
	} catch {
		return { global, system, sealed: false };
	}
}

interface Paths {
	root: string;
	stage: string;
	realHome: string;
	scratchRoot: string;
}

function argument(args: readonly string[], flag: string): string {
	const index = args.indexOf(flag);
	assert.ok(index >= 0 && index + 1 < args.length, `missing ${flag}`);
	return args[index + 1]!;
}

async function writeFixture(path: string, contents: string): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, contents);
}

/** What a package manager leaves with lifecycle scripts skipped: the package, no native binary. */
async function installCandidate(prefix: string, manifest: Record<string, unknown> = CANDIDATE, installer = true): Promise<void> {
	const root = join(prefix, "node_modules", "@zhalker", "gslite");
	await writeFixture(join(root, "package.json"), `${JSON.stringify(manifest)}\n`);
	await writeFixture(join(root, "bin", "gslite.mjs"), "export {};\n");
	if (installer) await writeFixture(join(root, "scripts", "install-gentle-ai.mjs"), "throw new Error('fixture: never executed');\n");
}

/** A runtime the established resolver verifies on Windows (Go SumDB source manifest). */
async function provisionVerifiable(packageRoot: string): Promise<string> {
	const binary = "fixture Windows source build";
	const directory = join(packageRoot, ".gentle-ai", RUNTIME);
	await writeFixture(join(directory, "gentle-ai.exe"), binary);
	await writeFile(join(directory, "integrity.json"), `${JSON.stringify({
		version: GENTLE_AI_VERSION,
		method: "go-sumdb-source-build",
		package: "github.com/gentleman-programming/gentle-ai/v5/cmd/gentle-ai",
		module: "github.com/gentleman-programming/gentle-ai/v5",
		tag: RUNTIME,
		architecture: process.arch === "x64" ? "x64" : "arm64",
		binarySha256: createHash("sha256").update(binary).digest("hex"),
		moduleChecksum: GENTLE_AI_WINDOWS_SOURCE_MODULE_CHECKSUM,
		goVersion: "go1.25.10",
		goos: "windows",
		goarch: process.arch === "x64" ? "amd64" : "arm64",
		buildMode: "exe",
		compiler: "gc",
		cgoEnabled: "0",
	})}\n`);
	return join(directory, "gentle-ai.exe");
}

type Step = (command: Recorded) => Promise<void>;

/** A fake runner: npm writes the fixture into its --prefix, the installer provisions. */
function fakeRunner(calls: Recorded[], steps: { npm?: Step; installer?: Step } = {}): BundledCommandRunner {
	return async (command) => {
		const recorded: Recorded = { ...command, args: [...command.args], env: { ...command.env } };
		calls.push(recorded);
		recorded.gitAtStart = await gitSealState(command.env);
		try {
			await runStep(recorded, command, steps);
		} finally {
			// Still inside the "child": the sealed files must not have been removed yet.
			await new Promise((resolve) => setImmediate(resolve));
			recorded.gitAtExit = await gitSealState(command.env);
		}
	};
}

async function runStep(recorded: Recorded, command: BundledCommand, steps: { npm?: Step; installer?: Step }): Promise<void> {
		if (command.args.includes("install") && command.args.includes("--prefix")) {
			const user = argument(command.args, "--userconfig"), global = argument(command.args, "--globalconfig");
			const [userStat, globalStat] = await Promise.all([lstat(user), lstat(global)]);
			assert.ok(userStat.isFile() && globalStat.isFile(), "npm configs must exist as regular files before npm runs");
			assert.equal(userStat.size + globalStat.size, 0, "npm configs must be empty");
			recorded.configs = { user, global, userIno: Number(userStat.ino), globalIno: Number(globalStat.ino) };
			await (steps.npm ?? ((step) => installCandidate(argument(step.args, "--prefix"))))(recorded);
			return;
		}
		await (steps.installer ?? (async (step) => { await provisionVerifiable(step.cwd); }))(recorded);
}

async function withHome(run: (paths: Paths) => Promise<void>): Promise<void> {
	const root = await realpath(await mkdtemp(join(tmpdir(), "gslite-bundled-adapter-")));
	try {
		const paths = { root, stage: join(root, "stage"), realHome: join(root, "real-home"), scratchRoot: join(root, "scratch") };
		await mkdir(paths.stage);
		await mkdir(paths.scratchRoot);
		await writeFixture(join(paths.realHome, ".npmrc"), "prefix=should-never-change\n");
		await writeFixture(join(paths.realHome, ".pi", "agent", "settings.json"), "{\"theme\":\"user\"}\n");
		await run(paths);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

function input(calls: Recorded[], scratchRoot: string, steps: { npm?: Step; installer?: Step } = {}, overrides: Partial<BundledStageOperationsInput> = {}): BundledStageOperationsInput {
	return { spec: SPEC, expectedVersion: PIN, npm: NPM, runner: fakeRunner(calls, steps), env: SOURCE_ENV, scratchRoot, ...overrides };
}

function prepare(stage: string, adapterInput: BundledStageOperationsInput): Promise<PreparedBundledCandidate> {
	return withBundledStageOperations(adapterInput, (operations) => prepareBundledCandidate({ stage, expectedVersion: PIN, operations }));
}

function scratchOf(call: Recorded): string {
	return dirname(call.env.HOME!);
}

function stageError(code: BundledStageErrorCode, adapterCode?: BundledAdapterErrorCode) {
	return (error: unknown) => {
		assert.ok(error instanceof BundledStageError, `expected BundledStageError, got ${String(error)}`);
		assert.equal(error.code, code, error.message);
		if (adapterCode !== undefined) {
			assert.ok(error.cause instanceof BundledAdapterError, `expected adapter cause, got ${String(error.cause)}`);
			assert.equal(error.cause.code, adapterCode, error.cause.message);
		}
		return true;
	};
}

function adapterError(code: BundledAdapterErrorCode) {
	return (error: unknown) => {
		assert.ok(error instanceof BundledAdapterError, `expected BundledAdapterError, got ${String(error)}`);
		assert.equal(error.code, code, error.message);
		return true;
	};
}

async function snapshot(directory: string): Promise<Record<string, string>> {
	const files: Record<string, string> = {};
	for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
		if (entry.isFile()) {
			const path = join(entry.parentPath, entry.name);
			files[relative(directory, path)] = await readFile(path, "utf8");
		}
	}
	return files;
}

(resolverAcceptsFixture ? test : test.skip)("installs stage-locally with lifecycle scripts skipped, then explicitly provisions with node and verifies with the running resolver", async () => {
	await withHome(async ({ root, stage, realHome, scratchRoot }) => {
		const before = await snapshot(realHome);
		const calls: Recorded[] = [];
		const prepared = await prepare(stage, input(calls, scratchRoot));
		const realStage = await realpath(stage);
		const packageRoot = join(realStage, "node_modules", "@zhalker", "gslite");
		assert.deepEqual(prepared, {
			stage: realStage,
			packageRoot,
			version: PIN,
			gentleAiBinary: join(packageRoot, ".gentle-ai", RUNTIME, "gentle-ai.exe"),
			gentleAiKind: "package-local",
			gentleAiBinarySha256: createHash("sha256").update("fixture Windows source build").digest("hex"),
		});
		assert.equal(calls.length, 2);
		const [npm, installer] = calls as [Recorded, Recorded];
		const scratch = scratchOf(npm);
		assert.equal(dirname(scratch), scratchRoot, "the scratch lives under the caller's root, outside the stage");
		assert.ok(basename(scratch).startsWith(BUNDLED_SCRATCH_PREFIX));
		assert.equal(npm.file, process.execPath);
		assert.deepEqual(npm.args, [
			...NPM.args, "install",
			"--prefix", realStage,
			"--userconfig", join(scratch, "npm-userconfig"),
			"--globalconfig", join(scratch, "npm-globalconfig"),
			"--cache", join(scratch, "npm-cache"),
			"--ignore-scripts", "--no-audit", "--no-fund", "--no-update-notifier",
			SPEC,
		]);
		assert.ok(!npm.args.some((value) => /^(?:-g|--global|--location|--prefix-global)(?:=|$)/.test(value)), "no global flag");
		assert.equal(npm.cwd, realStage);
		assert.notEqual(npm.configs!.user, npm.configs!.global);
		assert.notEqual(npm.configs!.userIno, npm.configs!.globalIno, "user and global npm config are distinct files");
		assert.equal(installer.file, process.execPath, "the installer runs under explicit node, never as a shell-launched .mjs");
		assert.deepEqual(installer.args, [join(packageRoot, "scripts", "install-gentle-ai.mjs")]);
		assert.equal(installer.cwd, packageRoot);
		assert.equal(scratchOf(installer), scratch);
		assert.ok(calls.every((call) => call.timeoutMs > 0));
		assert.deepEqual(await readdir(realStage), ["node_modules"], "the stage holds only the package tree");
		assert.deepEqual(await readdir(scratchRoot), [], "the scratch is removed");
		assert.deepEqual(await snapshot(realHome), before, "real home, npm and Pi config untouched");
		assert.deepEqual((await readdir(root)).sort(), ["real-home", "scratch", "stage"], "nothing written beside the stage");
	});
});

test("the scratch is removed before verification, so before any publication or activation", async () => {
	await withHome(async ({ stage, scratchRoot }) => {
		const calls: Recorded[] = [];
		let atVerification: string[] | undefined;
		const outcome = withBundledStageOperations(input(calls, scratchRoot), (operations) => prepareBundledCandidate({
			stage,
			expectedVersion: PIN,
			operations: { ...operations, verifyGentleAi: async (context) => { atVerification = await readdir(scratchRoot); return operations.verifyGentleAi(context); } },
		}));
		// Only Windows can verify the fixture binary; elsewhere the running resolver rejects it.
		if (resolverAcceptsFixture) await outcome;
		else await assert.rejects(outcome, stageError("gentle-ai-invalid", "gentle-ai-unverified"));
		assert.deepEqual(atVerification, [], "no scratch remains when verification starts");
		assert.equal(calls.length, 2);
	});
});

test("commands get a sealed environment: scratch homes, sealed Git, no skip flag, credentials, proxies, CA, Git or npm config overrides", async () => {
	await withHome(async ({ stage, scratchRoot }) => {
		const calls: Recorded[] = [];
		const seen: string[] = [];
		const sentinel = Object.assign(new Error("fixture stop"), { code: 1 });
		const installer: Step = async (step) => {
			for (const directory of [step.env.HOME!, step.env.APPDATA!, step.env.LOCALAPPDATA!, step.env.TEMP!, join(scratchOf(step), "npm-cache")]) {
				if ((await stat(directory)).isDirectory()) seen.push(directory);
			}
			await assert.rejects(lstat(step.env.PI_CODING_AGENT_DIR!), { code: "ENOENT" }, "the Pi agent home is never created, so no settings are written");
			throw sentinel;
		};
		await assert.rejects(prepare(stage, input(calls, scratchRoot, { installer })), (error: unknown) => {
			assert.ok(stageError("gentle-ai-provision-failed", "installer-failed")(error));
			assert.equal(((error as BundledStageError).cause as BundledAdapterError).cause, sentinel, "the deliberate installer failure must be the nested cause");
			return true;
		});
		assert.equal(calls.length, 2);
		const scratch = scratchOf(calls[0]!);
		const home = join(scratch, "home");
		const expected = {
			Path: SOURCE_ENV.Path,
			PATHEXT: SOURCE_ENV.PATHEXT,
			SystemRoot: SOURCE_ENV.SystemRoot,
			ComSpec: SOURCE_ENV.ComSpec,
			LANG: SOURCE_ENV.LANG,
			HOME: home,
			USERPROFILE: home,
			APPDATA: join(scratch, "appdata", "Roaming"),
			LOCALAPPDATA: join(scratch, "appdata", "Local"),
			XDG_CONFIG_HOME: join(home, ".config"),
			XDG_CACHE_HOME: join(home, ".cache"),
			XDG_DATA_HOME: join(home, ".local", "share"),
			XDG_STATE_HOME: join(home, ".local", "state"),
			PI_CODING_AGENT_DIR: join(scratch, "pi-agent"),
			GENTLE_PI_AGENT_HOME: join(scratch, "pi-agent"),
			TEMP: join(scratch, "tmp"),
			TMP: join(scratch, "tmp"),
			TMPDIR: join(scratch, "tmp"),
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_ATTR_NOSYSTEM: "1",
			GIT_TERMINAL_PROMPT: "0",
			GCM_INTERACTIVE: "never",
		};
		for (const call of calls) {
			const git = dirname(call.env.GIT_CONFIG_GLOBAL ?? "");
			assert.equal(dirname(git), scratch, "each command's Git config lives in its own directory in the scratch");
			assert.ok(basename(git).startsWith("git-"), git);
			assert.ok(!Object.keys(call.env).some((name) => /^GIT_(?:CONFIG_(?:COUNT|KEY_|VALUE_|PARAMETERS)|DIR|EXEC_PATH|ASKPASS|SSH)/i.test(name)), "no inherited Git override");
			assert.ok(!Object.keys(call.env).some((name) => name !== name.toUpperCase() && name.toUpperCase().startsWith("GIT_")), "no case-variant Git override");
			assert.equal(call.env.SSH_AUTH_SOCK, undefined);
			assert.deepEqual(call.env, { ...expected, GIT_CONFIG_GLOBAL: join(git, "global.gitconfig"), GIT_CONFIG_SYSTEM: join(git, "system.gitconfig") });
		}
		assert.equal(seen.length, 5, "scratch directories exist while the installer runs");
		assert.deepEqual(await readdir(scratchRoot), [], "the scratch is removed after a failure");
	});
});

test("each command gets its own distinct empty Git config files, kept until it exits and removed afterwards", async () => {
	await withHome(async ({ stage, scratchRoot }) => {
		const calls: Recorded[] = [];
		let installGitAtProvisioning: boolean | undefined;
		const installer: Step = async (step) => {
			const install = calls[0]!.env.GIT_CONFIG_GLOBAL;
			installGitAtProvisioning = install !== undefined && await lstat(dirname(install)).then(() => true, () => false);
			await provisionVerifiable(step.cwd);
		};
		const outcome = prepare(stage, input(calls, scratchRoot, { installer }));
		if (resolverAcceptsFixture) await outcome;
		else await assert.rejects(outcome, stageError("gentle-ai-invalid", "gentle-ai-unverified"));
		assert.equal(calls.length, 2);
		for (const call of calls) {
			assert.equal(call.gitAtStart?.sealed, true, `sealed Git config present when ${call.args.at(-1)} starts`);
			assert.equal(call.gitAtExit?.sealed, true, `sealed Git config still present when ${call.args.at(-1)} exits`);
			assert.equal(call.env.GIT_CONFIG_NOSYSTEM, "1");
			assert.equal(call.env.GIT_TERMINAL_PROMPT, "0");
		}
		const [install, provision] = calls as [Recorded, Recorded];
		assert.notEqual(dirname(install.env.GIT_CONFIG_GLOBAL!), dirname(provision.env.GIT_CONFIG_GLOBAL!), "per-operation Git config");
		assert.equal(installGitAtProvisioning, false, "the install's Git config is removed after npm exits, before provisioning");
		assert.deepEqual(await readdir(scratchRoot), []);
	});
});

test("a per-command Git config directory swapped during the command fails it explicitly without following the link", async () => {
	await withHome(async ({ root, stage, scratchRoot }) => {
		const outside = join(root, "outside-git");
		await writeFixture(join(outside, "global.gitconfig"), "[credential]\n\thelper = store\n");
		const calls: Recorded[] = [];
		const npm: Step = async (step) => {
			await installCandidate(argument(step.args, "--prefix"));
			const git = dirname(step.env.GIT_CONFIG_GLOBAL!);
			await rm(git, { recursive: true });
			await symlink(outside, git, "junction");
		};
		await assert.rejects(prepare(stage, input(calls, scratchRoot, { npm })), (error: unknown) => {
			assert.ok(stageError("install-failed", "scratch-cleanup-failed")(error));
			assert.match(((error as BundledStageError).cause as Error).message, /not verified, published or activated/);
			return true;
		});
		assert.equal(calls.length, 1, "provisioning never starts");
		assert.equal(await readFile(join(outside, "global.gitconfig"), "utf8"), "[credential]\n\thelper = store\n");
		assert.deepEqual(await readdir(scratchRoot), [], "the scratch is still removed, unlinking (not following) the swapped link");
	});
});

test("a failing package manager propagates with its cause, stops before provisioning and removes the scratch", async () => {
	await withHome(async ({ stage, realHome, scratchRoot }) => {
		const before = await snapshot(realHome);
		const calls: Recorded[] = [];
		const failure = Object.assign(new Error("npm exited 1"), { stderr: "npm ERR! 404" });
		await assert.rejects(prepare(stage, input(calls, scratchRoot, { npm: async () => { throw failure; } })), (error: unknown) => {
			assert.ok(stageError("install-failed", "package-manager-failed")(error));
			const adapter = (error as BundledStageError).cause as BundledAdapterError;
			assert.equal(adapter.cause, failure, "the package-manager error is the cause");
			assert.match(adapter.message, /@zhalker\/gslite@0\.2\.0/);
			assert.doesNotMatch(adapter.message, /secret/);
			return true;
		});
		assert.equal(calls.length, 1);
		assert.deepEqual(await readdir(scratchRoot), []);
		assert.deepEqual(await snapshot(realHome), before);
	});
});

test("a failing Gentle AI installer propagates with its cause and the candidate is never verified", async () => {
	await withHome(async ({ stage, scratchRoot }) => {
		const calls: Recorded[] = [];
		const failure = Object.assign(new Error("Command failed"), { code: 1, stderr: "go: not found" });
		await assert.rejects(prepare(stage, input(calls, scratchRoot, { installer: async () => { throw failure; } })), (error: unknown) => {
			assert.ok(stageError("gentle-ai-provision-failed", "installer-failed")(error));
			assert.equal(((error as BundledStageError).cause as BundledAdapterError).cause, failure);
			return true;
		});
		assert.equal(calls.length, 2);
		assert.deepEqual(await readdir(scratchRoot), []);
	});
});

test("a scratch that cannot be removed safely fails provisioning before verification and is not followed", async () => {
	await withHome(async ({ root, stage, scratchRoot }) => {
		const outside = join(root, "outside");
		await writeFixture(join(outside, "keep.txt"), "must survive");
		const calls: Recorded[] = [];
		let verified = false;
		const installer: Step = async (step) => {
			await provisionVerifiable(step.cwd);
			// The scratch is swapped for a link: removal must refuse rather than follow it.
			const scratch = scratchOf(step);
			await rm(scratch, { recursive: true });
			await symlink(outside, scratch, "junction");
		};
		await assert.rejects(withBundledStageOperations(input(calls, scratchRoot, { installer }), (operations) => prepareBundledCandidate({
			stage,
			expectedVersion: PIN,
			operations: { ...operations, verifyGentleAi: async (context) => { verified = true; return operations.verifyGentleAi(context); } },
		})), (error: unknown) => {
			assert.ok(stageError("gentle-ai-provision-failed", "scratch-cleanup-failed")(error));
			assert.match(((error as BundledStageError).cause as Error).message, /not verified, published or activated/);
			return true;
		});
		assert.equal(verified, false);
		assert.equal(await readFile(join(outside, "keep.txt"), "utf8"), "must survive");
	});
});

test("a scratch renamed away and replaced by a new directory is not removed (identity is checked, not just the path)", async () => {
	await withHome(async ({ root, stage, scratchRoot }) => {
		const calls: Recorded[] = [];
		let scratchPath = "";
		const installer: Step = async (step) => {
			await provisionVerifiable(step.cwd);
			// The command moves the real scratch aside and plants a fresh directory at the
			// same path; cleanup must refuse to remove the substituted directory.
			scratchPath = scratchOf(step);
			await rename(scratchPath, join(root, "moved-scratch"));
			await mkdir(scratchPath);
			await writeFile(join(scratchPath, "precious.txt"), "new data");
		};
		await assert.rejects(prepare(stage, input(calls, scratchRoot, { installer })), (error: unknown) => {
			assert.ok(stageError("gentle-ai-provision-failed", "scratch-cleanup-failed")(error));
			assert.match(((error as BundledStageError).cause as Error).message, /not verified, published or activated/);
			return true;
		});
		assert.equal(await readFile(join(scratchPath, "precious.txt"), "utf8"), "new data");
		assert.deepEqual(await readdir(scratchPath), ["precious.txt"], "the substituted directory is left untouched");
		assert.ok((await readdir(join(root, "moved-scratch"))).includes("home"), "the moved original scratch is left in place");
	});
});

test("a candidate without a regular in-package installer script is never executed", async () => {
	await withHome(async ({ root, scratchRoot }) => {
		for (const [label, npm] of [
			["missing installer", (step: Recorded) => installCandidate(argument(step.args, "--prefix"), CANDIDATE, false)],
			["installer is a directory", async (step: Recorded) => {
				await installCandidate(argument(step.args, "--prefix"), CANDIDATE, false);
				await mkdir(join(argument(step.args, "--prefix"), "node_modules", "@zhalker", "gslite", "scripts", "install-gentle-ai.mjs"), { recursive: true });
			}],
		] as const) {
			const stage = join(root, `stage-${label.replace(/\W+/g, "-")}`);
			await mkdir(stage);
			const calls: Recorded[] = [];
			await assert.rejects(prepare(stage, input(calls, scratchRoot, { npm })), stageError("gentle-ai-provision-failed", "installer-missing"), label);
			assert.equal(calls.length, 1, label);
			assert.deepEqual(await readdir(scratchRoot), [], label);
		}
	});
});

test("a candidate pinned to a different Gentle AI release fails closed as version skew", async () => {
	await withHome(async ({ stage, scratchRoot }) => {
		const calls: Recorded[] = [];
		const installer: Step = async (step) => { await writeFixture(join(step.cwd, ".gentle-ai", "v99.0.0", "gentle-ai.exe"), "other release"); };
		await assert.rejects(prepare(stage, input(calls, scratchRoot, { installer })), (error: unknown) => {
			assert.ok(stageError("gentle-ai-invalid", "gentle-ai-version-skew")(error));
			const message = ((error as BundledStageError).cause as Error).message;
			assert.match(message, /v99\.0\.0/);
			assert.ok(message.includes(`only verifies its own pinned Gentle AI v${GENTLE_AI_VERSION}`), message);
			assert.match(message, /integrity is not bypassed/);
			return true;
		});
	});
});

test("a dev-binary override planted by the candidate or the caller environment is never honored", async () => {
	await withHome(async ({ stage, scratchRoot }) => {
		const calls: Recorded[] = [];
		const installer: Step = async (step) => {
			// An unverified binary where the resolver looks, plus a registration in the installer's home.
			const binary = join(step.cwd, ".gentle-ai", RUNTIME, process.platform === "win32" ? "gentle-ai.exe" : "gentle-ai");
			await writeFixture(binary, "unverified");
			await writeFixture(join(step.env.HOME!, ".pi", "gentle-ai", "dev-binary.json"), `${JSON.stringify({ schema: "gentle-pi.dev-binary/v1", path: binary })}\n`);
		};
		await assert.rejects(prepare(stage, input(calls, scratchRoot, { installer })), stageError("gentle-ai-invalid", "gentle-ai-unverified"));
	});
});

test("candidate specs must be an exact registry version or a zhalker/gslite commit; nothing runs for a rejected spec", async () => {
	for (const spec of [SPEC, `github:zhalker/gslite#${COMMIT}`]) assert.equal(validateCandidateSpec(spec, PIN), spec);
	const rejected: unknown[] = [
		undefined, 2, "", " ", ` ${SPEC}`, "-g", "--global", `--prefix=${SPEC}`,
		"@zhalker/gslite", "@zhalker/gslite@latest", "@zhalker/gslite@^0.2.0", "@zhalker/gslite@0.3.0", "@other/gslite@0.2.0",
		"gslite@npm:@zhalker/gslite@0.2.0", "github:zhalker/gslite", "github:zhalker/gslite#", "github:zhalker/gslite#v0.2.0",
		"github:zhalker/gslite#main", `github:other/gslite#${COMMIT}`, `github:zhalker/other#${COMMIT}`, `github:ZHALKER/gslite#${COMMIT}`,
		`github:zhalker/gslite#${COMMIT.toUpperCase()}`, `github:zhalker/gslite#${COMMIT.slice(1)}`, `github:zhalker/gslite#${COMMIT} --global`,
		`github:zhalker/gslite#semver:^0.2.0`, `${SPEC}\n--global`, "file:../gslite", "https://example.invalid/gslite.tgz", "C:\\gslite.tgz",
	];
	await withHome(async ({ scratchRoot }) => {
		for (const spec of rejected) {
			const calls: Recorded[] = [];
			let used = false;
			await assert.rejects(withBundledStageOperations(input(calls, scratchRoot, {}, { spec: spec as string }), async () => { used = true; }), adapterError("invalid-candidate-spec"), String(spec));
			assert.equal(used, false, String(spec));
			assert.deepEqual(calls, [], String(spec));
		}
		assert.deepEqual(await readdir(scratchRoot), []);
	});
});

test("the package-manager command must be an absolute executable without shims, scripts or extra options", async () => {
	await withHome(async ({ root, scratchRoot }) => {
		for (const npm of [
			{ file: "npm", args: [] },
			{ file: join(tmpdir(), "npm.cmd"), args: [] },
			{ file: join(tmpdir(), "npm.bat"), args: [] },
			{ file: join(tmpdir(), "npm-cli.mjs"), args: [] },
			{ file: join(tmpdir(), "npm-cli.ts"), args: [] },
			{ file: join(tmpdir(), "npm-cli.mts"), args: [] },
			{ file: join(tmpdir(), "npm-cli.cts"), args: [] },
			{ file: join(tmpdir(), "npm.ps1"), args: [] },
			{ file: process.execPath, args: ["--require", "x"] },
			{ file: process.execPath, args: ["relative/npm-cli.js"] },
			{ file: process.execPath, args: [`${NPM.args[0]}\0`] },
		]) {
			await assert.rejects(withBundledStageOperations(input([], scratchRoot, {}, { npm }), async () => {}), adapterError("invalid-command"), JSON.stringify(npm));
		}
		const linked = join(root, "linked-scratch");
		await symlink(scratchRoot, linked, "junction");
		for (const candidate of ["relative", join(root, "missing"), linked]) {
			await assert.rejects(withBundledStageOperations(input([], scratchRoot, {}, { scratchRoot: candidate }), async () => {}), adapterError("invalid-configuration"), candidate);
		}
		assert.deepEqual(await readdir(scratchRoot), []);
	});
});

test("the execFile runner never uses a shell and forwards the exact command, bounds and failure", async () => {
	const seen: unknown[] = [];
	const failure = new Error("exit 1");
	const runner = createExecFileRunner(async (file, args, options) => {
		seen.push({ file, args, options });
		if (args[0] === "fail") throw failure;
		return { stdout: "", stderr: "" };
	});
	const command: BundledCommand = { file: process.execPath, args: ["ok"], cwd: tmpdir(), env: { PATH: "x" }, timeoutMs: 1234 };
	await runner(command);
	await assert.rejects(runner({ ...command, args: ["fail"] }), (error: unknown) => error === failure);
	const [first] = seen as Array<{ file: string; args: string[]; options: Record<string, unknown> }>;
	assert.equal(first!.file, process.execPath);
	assert.deepEqual(first!.args, ["ok"]);
	assert.equal(first!.options.shell, false);
	assert.equal(first!.options.windowsHide, true);
	assert.equal(first!.options.cwd, command.cwd);
	assert.deepEqual(first!.options.env, command.env);
	assert.equal(first!.options.timeout, 1234);
	assert.ok(typeof first!.options.maxBuffer === "number" && first!.options.maxBuffer > 0);
	assert.ok(isAbsolute(first!.file));
});

test("the generated runtime still rejects a .ts npm file (the build-script rewrite must not drop the .ts check)", async () => {
	const runtime = await import("../runtime/gslite-bundled-adapter.mjs");
	await withHome(async ({ scratchRoot }) => {
		for (const file of [join(tmpdir(), "npm.ts"), join(tmpdir(), "npm.mts"), join(tmpdir(), "npm.cts")]) {
			await assert.rejects(runtime.withBundledStageOperations({ spec: SPEC, expectedVersion: PIN, npm: { file, args: [] }, runner: fakeRunner([]), env: SOURCE_ENV, scratchRoot }, async () => {}), (error: unknown) => {
				assert.equal((error as { code?: string }).code, "invalid-command", `${file}: ${(error as Error).message}`);
				assert.match((error as Error).message, /shim or script/);
				return true;
			});
		}
		assert.deepEqual(await readdir(scratchRoot), []);
	});
});

const MAIN_COMMIT = "a".repeat(40);

function mainInput(calls: Recorded[], scratchRoot: string, home: string, runCommand: (command: string, args: readonly string[], options: { cwd: string; env: Record<string, string | undefined>; timeoutMs: number; shell: boolean }) => Promise<{ code: number | null; stdout: string; stderr: string }>, extra: Record<string, unknown> = {}): BundledStageOperationsInput {
	return { ...input(calls, scratchRoot), kind: "main", home, gentleAiCommit: MAIN_COMMIT, platform: process.platform, runCommand, ...extra };
}

test("main reuses an existing valid built binary without invoking Go", async () => {
	await withHome(async ({ root, stage, scratchRoot }) => {
		const home = join(root, "main-home");
		await mkdir(home, { recursive: true });
		const binary = join(home, "main", "gentle-ai", MAIN_COMMIT, process.platform === "win32" ? "gentle-ai.exe" : "gentle-ai");
		await writeFixture(binary, "main binary");
		if (process.platform !== "win32") await chmod(binary, 0o755);
		// A content-bound sidecar is required for reuse: record the exact bytes.
		await writeFile(binary + ".sha256", createHash("sha256").update("main binary").digest("hex") + "\n");
		const calls: Recorded[] = [];
		let ranGo = false;
		const runCommand = async () => { ranGo = true; return { code: 0, stdout: "", stderr: "" }; };
		const prepared = await withBundledStageOperations(mainInput(calls, scratchRoot, home, runCommand), (operations) => prepareBundledCandidate({ stage, expectedVersion: PIN, operations }));
		assert.equal(prepared.gentleAiKind, "main-build");
		assert.equal(prepared.gentleAiBinary, binary);
		assert.equal(ranGo, false, "the Go toolchain was probed instead of reusing the valid binary");
	});
});

test("main rebuilds instead of reusing a binary whose bytes differ from its recorded sha256", async () => {
	await withHome(async ({ root, stage, scratchRoot }) => {
		const noGo = join(root, "no-go");
		await mkdir(noGo);
		const home = join(root, "main-home");
		await mkdir(home, { recursive: true });
		const binary = join(home, "main", "gentle-ai", MAIN_COMMIT, process.platform === "win32" ? "gentle-ai.exe" : "gentle-ai");
		await writeFixture(binary, "main binary");
		if (process.platform !== "win32") await chmod(binary, 0o755);
		await writeFile(binary + ".sha256", "0".repeat(64) + "\n");
		const calls: Recorded[] = [];
		const runCommand = async () => ({ code: 0, stdout: "", stderr: "" });
		// A mismatched sidecar must not be reused: the build path runs and fails on Go.
		await assert.rejects(
			withBundledStageOperations(mainInput(calls, scratchRoot, home, runCommand, { env: { Path: noGo, PATHEXT: ".EXE" } }), (operations) => prepareBundledCandidate({ stage, expectedVersion: PIN, operations })),
			stageError("gentle-ai-build-failed", "go-toolchain-unavailable"),
		);
	});
});

test("main rebuilds instead of reusing a cached binary that lost its POSIX execute bits", { skip: process.platform === "win32" ? "POSIX modes only" : false }, async () => {
	await withHome(async ({ root, stage, scratchRoot }) => {
		const noGo = join(root, "no-go");
		await mkdir(noGo);
		const home = join(root, "main-home");
		await mkdir(home, { recursive: true });
		const binary = join(home, "main", "gentle-ai", MAIN_COMMIT, "gentle-ai");
		await writeFixture(binary, "main binary");
		// A correct digest, but no execute bits: reuse must fall through to the build.
		await writeFile(binary + ".sha256", createHash("sha256").update("main binary").digest("hex") + "\n");
		const calls: Recorded[] = [];
		const runCommand = async () => ({ code: 0, stdout: "", stderr: "" });
		await assert.rejects(
			withBundledStageOperations(mainInput(calls, scratchRoot, home, runCommand, { env: { Path: noGo, PATHEXT: ".EXE" } }), (operations) => prepareBundledCandidate({ stage, expectedVersion: PIN, operations })),
			stageError("gentle-ai-build-failed", "go-toolchain-unavailable"),
		);
	});
});

test("main fails closed when Go is missing from PATH", async () => {
	await withHome(async ({ root, stage, scratchRoot }) => {
		const noGo = join(root, "no-go");
		await mkdir(noGo);
		const home = join(root, "main-home");
		await mkdir(home, { recursive: true });
		const calls: Recorded[] = [];
		const runCommand = async () => ({ code: 0, stdout: "", stderr: "" });
		await assert.rejects(
			withBundledStageOperations(mainInput(calls, scratchRoot, home, runCommand, { env: { Path: noGo, PATHEXT: ".EXE" } }), (operations) => prepareBundledCandidate({ stage, expectedVersion: PIN, operations })),
			stageError("gentle-ai-build-failed", "go-toolchain-unavailable"),
		);
	});
});
