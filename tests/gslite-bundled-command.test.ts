import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { gentleAiBinaryPath } from "../lib/gentle-ai-binary.ts";
import { withBundledStageOperations, type BundledCommand, type BundledCommandRunner, type BundledStageOperationsInput } from "../lib/gslite-bundled-adapter.ts";
import {
	BundledCommandError,
	runBundledInstall,
	type BundledCommandDependencies,
	type BundledCommandErrorCode,
	type BundledInstallInput,
} from "../lib/gslite-bundled-command.ts";
import type { BundledStageOperations } from "../lib/gslite-bundled-install.ts";
import { bundledDispatcherSource, installBundledLauncher } from "../lib/gslite-bundled-launcher.ts";
import { resolveBundledTarget, type BundledFetch, type BundledFetchResponse, type BundledTarget } from "../lib/gslite-bundled-resolve.ts";
import { resolveBundledVersion } from "../lib/gslite-bundled-store.ts";
import { installBundledVersion } from "../lib/gslite-bundled-transaction.ts";

// Offline and confined: every request goes to an in-memory fetch, every command
// to an in-memory runner that writes fixture files into the stage it is given.
// Homes and scratch roots are fresh temp directories removed in teardown. No
// network, npm, pnpm, Go, PATH, real home, global prefix or user config is used,
// and no .cmd, shim or file association is executed.

const OLD = "0.1.0";
const PIN = "0.2.0";
const NPM_LATEST = "https://registry.npmjs.org/@zhalker%2Fgslite/latest";
const npmVersionUrl = (version: string) => `https://registry.npmjs.org/@zhalker%2Fgslite/${version}`;
const RELEASE_LATEST = "https://api.github.com/repos/zhalker/gslite/releases/latest";
const GSLITE_MAIN = "https://api.github.com/repos/zhalker/gslite/commits/main";
const GENTLE_AI_MAIN = "https://api.github.com/repos/Gentleman-Programming/gentle-ai/commits/main";
const contentsUrl = (sha: string) => `https://api.github.com/repos/zhalker/gslite/contents/package.json?ref=${sha}`;
const MAIN_COMMIT = "1111111111111111111111111111111111111111";
const GENTLE_COMMIT = "2222222222222222222222222222222222222222";

type Reply = { body: string; status?: number } | Error;

function fakeFetch(routes: Record<string, Reply>, calls: string[] = []): BundledFetch {
	return async (url) => {
		calls.push(url);
		const reply = routes[url];
		if (reply === undefined || reply instanceof Error) throw reply ?? new Error(`fake: no route for ${url}`);
		return { url, status: reply.status ?? 200, redirected: false, body: reply.body } satisfies BundledFetchResponse;
	};
}

const json = (value: unknown): Reply => ({ body: JSON.stringify(value) });
const releaseRoutes = (version = PIN): Record<string, Reply> => ({
	[NPM_LATEST]: json({ name: "@zhalker/gslite", version }),
	[npmVersionUrl(version)]: json({ name: "@zhalker/gslite", version }),
});

function manifestContents(sha: string, version: string): Reply {
	const raw = JSON.stringify({ name: "@zhalker/gslite", version });
	return json({
		type: "file",
		encoding: "base64",
		size: Buffer.byteLength(raw),
		name: "package.json",
		path: "package.json",
		content: Buffer.from(raw, "utf8").toString("base64"),
		download_url: `https://raw.githubusercontent.com/zhalker/gslite/${sha}/package.json`,
	});
}

const mainRoutes = (): Record<string, Reply> => ({
	[GSLITE_MAIN]: { body: MAIN_COMMIT },
	[GENTLE_AI_MAIN]: { body: GENTLE_COMMIT },
	[contentsUrl(MAIN_COMMIT)]: manifestContents(MAIN_COMMIT, PIN),
});

/** The upstream release resolver's latest-main fallback: npm and the release tag are unavailable, so it answers the main commit. */
const githubCommitFallbackRoutes = (): Record<string, Reply> => ({
	[NPM_LATEST]: new Error("npm offline"),
	[RELEASE_LATEST]: new Error("github offline"),
	[GSLITE_MAIN]: { body: MAIN_COMMIT },
	[contentsUrl(MAIN_COMMIT)]: manifestContents(MAIN_COMMIT, PIN),
});

async function writeJson(path: string, value: unknown): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, `${JSON.stringify(value)}\n`);
}

/** A synthetic gslite entry: reports its label and arguments on both streams, then exits with `--exit <code>`. */
function fixtureEntry(label: string): string {
	return `const args = process.argv.slice(2);
process.stdout.write(JSON.stringify({ label: ${JSON.stringify(label)}, args }));
process.stderr.write("stderr-" + ${JSON.stringify(label)});
process.exitCode = args[0] === "--exit" ? Number(args[1]) : 0;
`;
}

/** What a package-manager install of the candidate leaves in the stage. */
async function packageFixture(stage: string, version: string): Promise<void> {
	const root = join(stage, "node_modules", "@zhalker", "gslite");
	await writeJson(join(root, "package.json"), { name: "@zhalker/gslite", version, bin: { gslite: "bin/gslite.mjs" } });
	await mkdir(join(root, "bin"), { recursive: true });
	await writeFile(join(root, "bin", "gslite.mjs"), fixtureEntry(`gslite ${version}`));
	await mkdir(join(root, "scripts"), { recursive: true });
	await writeFile(join(root, "scripts", "install-gentle-ai.mjs"), "// fixture installer, never executed\n");
}

interface RunnerOptions {
	version?: string;
	failProvision?: boolean;
	/** Provision a Gentle AI release other than the running GSLite's pin. */
	skewRelease?: string;
}

/** An in-memory command runner: records each command and writes fixtures instead of running anything. */
function fakeRunner(commands: BundledCommand[], options: RunnerOptions = {}): BundledCommandRunner {
	return async (command) => {
		commands.push(command);
		if (command.args.includes("install")) {
			const stage = command.args[command.args.indexOf("--prefix") + 1];
			await packageFixture(stage, options.version ?? PIN);
			return;
		}
		if (command.file === process.execPath && command.args.length === 1 && command.args[0].endsWith("install-gentle-ai.mjs")) {
			if (options.failProvision) throw new Error("fixture installer exited 1");
			const binary = options.skewRelease
				? join(command.cwd, ".gentle-ai", options.skewRelease, process.platform === "win32" ? "gentle-ai.exe" : "gentle-ai")
				: gentleAiBinaryPath(command.cwd, process.platform);
			await mkdir(dirname(binary), { recursive: true });
			await writeFile(binary, "fixture binary");
			return;
		}
		throw new Error(`fake runner: unexpected command ${command.file} ${command.args.join(" ")}`);
	};
}

/**
 * Real adapter operations whose verifyGentleAi is replaced by a trusted fixture
 * verifier (the real one checks the pinned release digest, which a fixture binary
 * cannot match). Only used where a test needs a successful verification.
 */
function fixtureVerifier(operations: BundledStageOperations, calls: string[]): BundledStageOperations {
	return {
		installPackage: async (context) => { calls.push("installPackage"); await operations.installPackage(context); },
		provisionGentleAi: async (context) => { calls.push("provisionGentleAi"); await operations.provisionGentleAi(context); },
		verifyGentleAi: async ({ packageRoot }) => {
			calls.push("verifyGentleAi");
			const binary = gentleAiBinaryPath(packageRoot, process.platform);
			await lstat(binary);
			return binary;
		},
	};
}

interface Trace {
	order: string[];
	adapterInputs: BundledStageOperationsInput[];
	transactionInputs: { home: string; expectedVersion: string; kind?: string; gsliteCommit?: string; gentleAiCommit?: string }[];
	operationCalls: string[];
}

/** Real dependencies wrapped to record call order and inputs. */
function traced(trace: Trace, options: { realVerify?: boolean; overrides?: Partial<BundledCommandDependencies> } = {}): BundledCommandDependencies {
	return {
		resolveTarget: async (input) => { trace.order.push("resolve"); return resolveBundledTarget(input); },
		installLauncher: async (input) => { trace.order.push("launcher"); return installBundledLauncher(input); },
		withStageOperations: async (input, use) => {
			trace.order.push("stage");
			trace.adapterInputs.push(input);
			return withBundledStageOperations(input, (operations) => use(options.realVerify ? operations : fixtureVerifier(operations, trace.operationCalls)));
		},
		installVersion: async (input) => {
			trace.order.push("transaction");
			trace.transactionInputs.push({ home: input.home, expectedVersion: input.expectedVersion, kind: input.kind, gsliteCommit: input.gsliteCommit, gentleAiCommit: input.gentleAiCommit });
			return installBundledVersion(input);
		},
		...options.overrides,
	};
}

const newTrace = (): Trace => ({ order: [], adapterInputs: [], transactionInputs: [], operationCalls: [] });

/** Fixture operations used only to seed an "old" active version through the real transaction. */
function seedOperations(version: string): BundledStageOperations {
	return {
		installPackage: async ({ stage }) => packageFixture(stage, version),
		provisionGentleAi: async ({ packageRoot }) => {
			const binary = gentleAiBinaryPath(packageRoot, process.platform);
			await mkdir(dirname(binary), { recursive: true });
			await writeFile(binary, "old binary");
		},
		verifyGentleAi: async ({ packageRoot }) => gentleAiBinaryPath(packageRoot, process.platform),
	};
}

interface Fixture {
	home: string;
	scratchRoot: string;
	oldDirectory?: string;
}

async function withHome(options: { old: boolean }, run: (fixture: Fixture) => Promise<void>): Promise<void> {
	const home = await realpath(await mkdtemp(join(tmpdir(), "gslite-command-")));
	const scratchRoot = await realpath(await mkdtemp(join(tmpdir(), "gslite-cmdscr-")));
	try {
		let oldDirectory: string | undefined;
		if (options.old) {
			await installBundledLauncher({ home });
			oldDirectory = (await installBundledVersion({ home, expectedVersion: OLD, operations: seedOperations(OLD) })).directory;
			await mkdir(join(home, "other-app"));
			await writeFile(join(home, "other-app", "settings.json"), "{}\n");
		}
		await run({ home, scratchRoot, oldDirectory });
	} finally {
		await rm(home, { recursive: true, force: true });
		await rm(scratchRoot, { recursive: true, force: true });
	}
}

/** A home that does not exist yet (fresh standalone user): the parent is a real temp dir, `home` is absent. */
async function withAbsentHome(run: (fixture: Fixture) => Promise<void>): Promise<void> {
	const parent = await realpath(await mkdtemp(join(tmpdir(), "gslite-command-")));
	const scratchRoot = await realpath(await mkdtemp(join(tmpdir(), "gslite-cmdscr-")));
	const home = join(parent, "absent-home");
	try {
		await run({ home, scratchRoot });
	} finally {
		await rm(parent, { recursive: true, force: true });
		await rm(scratchRoot, { recursive: true, force: true });
	}
}

function baseInput(fixture: Fixture, fetch: BundledFetch, runner: BundledCommandRunner, dependencies: BundledCommandDependencies, channel: "release" | "main" = "release"): BundledInstallInput {
	return {
		home: fixture.home,
		channel,
		fetch,
		npm: { file: process.execPath, args: [join(fixture.scratchRoot, "npm-cli.js")] },
		runner,
		scratchRoot: fixture.scratchRoot,
		env: { PATH: "fixture-path", NPM_CONFIG_PREFIX: "must-not-leak", HOME: "must-not-leak" },
		dependencies,
	};
}

/** Every entry under `root` with file bytes, so a later snapshot proves nothing changed. */
async function snapshot(root: string): Promise<Map<string, string>> {
	const entries = new Map<string, string>();
	async function walk(directory: string): Promise<void> {
		for (const name of await readdir(directory)) {
			const path = join(directory, name);
			const details = await lstat(path);
			if (details.isSymbolicLink()) entries.set(relative(root, path), "<link>");
			else if (details.isDirectory()) {
				entries.set(relative(root, path), "<dir>");
				await walk(path);
			} else entries.set(relative(root, path), await readFile(path, "utf8"));
		}
	}
	await walk(root);
	return entries;
}

function rejectsWith(code: BundledCommandErrorCode, check: (error: BundledCommandError) => void = () => {}) {
	return (error: unknown) => {
		assert.ok(error instanceof BundledCommandError, `expected BundledCommandError, got ${String(error)}`);
		assert.equal(error.code, code, error.message);
		check(error);
		return true;
	};
}

function causeChain(error: unknown): unknown[] {
	const chain: unknown[] = [];
	const pending = [error];
	while (pending.length > 0) {
		const next = pending.shift();
		if (next === undefined || chain.includes(next)) continue;
		chain.push(next);
		if (next instanceof AggregateError) pending.push(...next.errors);
		if (next instanceof Error && next.cause !== undefined) pending.push(next.cause);
	}
	return chain;
}

const pointerPath = (home: string) => join(home, "gslite", "current.json");

/** Child environment limited to the fixture: no PATH, real home, config or package-manager variables. */
function isolatedEnv(scratchRoot: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { HOME: scratchRoot, USERPROFILE: scratchRoot, TEMP: scratchRoot, TMP: scratchRoot, TMPDIR: scratchRoot };
	for (const key of ["SystemRoot", "SYSTEMROOT", "windir"]) if (process.env[key]) env[key] = process.env[key];
	return env;
}

/** The stable dispatcher, run explicitly with this Node; never a wrapper, shim or association. */
function dispatch(fixture: Fixture, args: string[] = ["--exit", "7"]): { status: number | null; stdout: string; stderr: string } {
	const result = spawnSync(process.execPath, [join(fixture.home, "bin", "gslite-dispatch.mjs"), ...args], { encoding: "utf8", env: isolatedEnv(fixture.scratchRoot), timeout: 20_000, windowsHide: true });
	if (result.error) throw result.error;
	return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** Replace the owned dispatcher with a working earlier variant the marker recognizes, so the next install must rewrite it. */
async function earlierOwnedDispatcher(home: string): Promise<string> {
	const dispatcher = join(home, "bin", "gslite-dispatch.mjs");
	const marker = join(home, "bin", ".gslite-launcher.json");
	const earlier = `${bundledDispatcherSource(home)}// earlier dispatcher\n`;
	await writeFile(dispatcher, earlier);
	const record = JSON.parse(await readFile(marker, "utf8"));
	record.files["gslite-dispatch.mjs"] = [sha256(earlier)];
	await writeFile(marker, `${JSON.stringify(record)}\n`);
	return earlier;
}

test("release: resolves first, installs the launcher, then stages and activates the exact pinned candidate", async () => {
	await withHome({ old: true }, async (fixture) => {
		const before = await snapshot(fixture.home);
		const trace = newTrace();
		const commands: BundledCommand[] = [];
		const result = await runBundledInstall(baseInput(fixture, fakeFetch(releaseRoutes()), fakeRunner(commands), traced(trace)));

		assert.deepEqual(trace.order, ["resolve", "launcher", "stage", "transaction"]);
		assert.deepEqual(result.target, { channel: "release", source: "npm", spec: `@zhalker/gslite@${PIN}`, expectedVersion: PIN, fallbacks: [] });
		// The same immutable spec and pin reach the adapter and the transaction.
		assert.equal(trace.adapterInputs.length, 1);
		assert.equal(trace.adapterInputs[0].spec, `@zhalker/gslite@${PIN}`);
		assert.equal(trace.adapterInputs[0].expectedVersion, PIN);
		assert.deepEqual(trace.transactionInputs, [{ home: fixture.home, expectedVersion: PIN, kind: "release", gsliteCommit: undefined, gentleAiCommit: undefined }]);
		assert.deepEqual(trace.operationCalls, ["installPackage", "provisionGentleAi", "verifyGentleAi", "verifyGentleAi"]);

		// The new version is selected; the launcher was already current, so it was not rewritten.
		assert.equal(result.version.version, PIN);
		assert.equal(await resolveBundledVersion(fixture.home), result.version.directory);
		assert.notEqual(result.version.directory, fixture.oldDirectory);
		assert.deepEqual(result.launcher.changed, []);
		assert.deepEqual(result.cleanupIssues, []);
		const ran = dispatch(fixture);
		assert.equal(ran.status, 7, ran.stderr);
		assert.deepEqual(JSON.parse(ran.stdout), { label: `gslite ${PIN}`, args: ["--exit", "7"] });

		// npm ran in local-prefix mode with the exact spec; nothing global, and no caller variable leaked.
		assert.equal(commands.length, 2);
		const [install, provision] = commands;
		assert.equal(install.args.at(-1), `@zhalker/gslite@${PIN}`);
		for (const command of commands) {
			assert.ok(!command.args.some((arg) => arg === "-g" || arg === "--global" || arg.startsWith("--location")), `global flag in ${command.args.join(" ")}`);
			assert.equal(command.env.NPM_CONFIG_PREFIX, undefined);
			assert.notEqual(command.env.HOME, "must-not-leak");
			assert.ok(command.env.HOME.startsWith(fixture.scratchRoot), command.env.HOME);
		}
		assert.equal(provision.file, process.execPath);

		// Everything that existed before is byte-identical except the pointer.
		const after = await snapshot(fixture.home);
		for (const [path, contents] of before) {
			if (path !== relative(fixture.home, pointerPath(fixture.home))) assert.equal(after.get(path), contents, `pre-existing ${path} changed`);
		}
		assert.deepEqual(await readdir(fixture.scratchRoot), [], "the private scratch was removed");
	});
});

test("release first install: an empty home gets the launcher before the version, and the dispatcher selects it", async () => {
	await withHome({ old: false }, async (fixture) => {
		const trace = newTrace();
		const result = await runBundledInstall(baseInput(fixture, fakeFetch(releaseRoutes()), fakeRunner([]), traced(trace)));
		assert.deepEqual(trace.order, ["resolve", "launcher", "stage", "transaction"]);
		assert.deepEqual(result.launcher.changed, ["gslite-dispatch.mjs", "gslite", "gslite.cmd"]);
		assert.equal(result.createdHome, false);
		assert.equal(await resolveBundledVersion(fixture.home), result.version.directory);
		assert.deepEqual((await readdir(join(fixture.home, "bin"))).sort(), [".gslite-launcher.json", "gslite", "gslite-dispatch.mjs", "gslite.cmd"]);
	});
});

test("an absent home is created and installed into only after a valid release target", async () => {
	await withAbsentHome(async (fixture) => {
		await assert.rejects(lstat(fixture.home), { code: "ENOENT" });
		const trace = newTrace();
		const result = await runBundledInstall(baseInput(fixture, fakeFetch(releaseRoutes()), fakeRunner([]), traced(trace)));
		assert.equal(result.createdHome, true);
		assert.deepEqual(trace.order, ["resolve", "launcher", "stage", "transaction"]);
		const home = await lstat(fixture.home);
		assert.ok(home.isDirectory() && !home.isSymbolicLink());
		assert.deepEqual((await readdir(fixture.home)).sort(), ["bin", "gslite"]);
		assert.equal(await resolveBundledVersion(fixture.home), result.version.directory);
		const ran = dispatch(fixture);
		assert.equal(ran.status, 7, ran.stderr);
	});
});

test("an absent home is not created when the main channel lacks a runCommand", async () => {
	await withAbsentHome(async (fixture) => {
		const trace = newTrace();
		const commands: BundledCommand[] = [];
		await assert.rejects(runBundledInstall(baseInput(fixture, fakeFetch(mainRoutes()), fakeRunner(commands), traced(trace), "main")), rejectsWith("invalid-request", (error) => {
			assert.equal(error.createdHome, undefined);
			assert.deepEqual(error.leftovers, []);
		}));
		assert.deepEqual(trace.order, []);
		assert.deepEqual(commands, []);
		await assert.rejects(lstat(fixture.home), { code: "ENOENT" });
	});
});

test("an absent home is not created when release resolution fails", async () => {
	await withAbsentHome(async (fixture) => {
		const routes = { [NPM_LATEST]: new Error("offline"), [RELEASE_LATEST]: new Error("offline"), [GSLITE_MAIN]: new Error("offline") };
		const trace = newTrace();
		await assert.rejects(runBundledInstall(baseInput(fixture, fakeFetch(routes), fakeRunner([]), traced(trace))), rejectsWith("resolve-failed", (error) => {
			assert.equal(error.createdHome, undefined);
			assert.deepEqual(error.leftovers, []);
		}));
		assert.deepEqual(trace.order, ["resolve"]);
		await assert.rejects(lstat(fixture.home), { code: "ENOENT" });
	});
});

test("an absent home created before a later failure is reported honestly and left empty, not removed", async () => {
	await withAbsentHome(async (fixture) => {
		const trace = newTrace();
		const deps = traced(trace, { overrides: { installLauncher: async () => { trace.order.push("launcher"); throw new Error("fixture launcher failure"); } } });
		await assert.rejects(runBundledInstall(baseInput(fixture, fakeFetch(releaseRoutes()), fakeRunner([]), deps)), rejectsWith("launcher-failed", (error) => {
			assert.equal(error.createdHome, fixture.home);
			assert.match(error.message, /fresh bundled home was created/);
		}));
		assert.deepEqual(trace.order, ["resolve", "launcher"]);
		const home = await lstat(fixture.home);
		assert.ok(home.isDirectory() && !home.isSymbolicLink());
		assert.deepEqual(await readdir(fixture.home), []);
	});
});

test("an unavailable or malformed release target fails before any filesystem change", async () => {
	const cases: { name: string; routes: Record<string, Reply> }[] = [
		{ name: "unavailable", routes: { [NPM_LATEST]: new Error("offline"), [RELEASE_LATEST]: new Error("offline"), [GSLITE_MAIN]: new Error("offline") } },
		{ name: "malformed", routes: { [NPM_LATEST]: { body: "{not json" } } },
	];
	for (const { name, routes } of cases) {
		for (const old of [true, false]) {
			await withHome({ old }, async (fixture) => {
				const before = await snapshot(fixture.home);
				const trace = newTrace();
				const commands: BundledCommand[] = [];
				await assert.rejects(runBundledInstall(baseInput(fixture, fakeFetch(routes), fakeRunner(commands), traced(trace))), rejectsWith("resolve-failed", (error) => {
					assert.deepEqual(error.leftovers, []);
					assert.equal(error.launcher, undefined);
				}), name);
				assert.deepEqual(trace.order, ["resolve"], name);
				assert.deepEqual(commands, [], name);
				assert.deepEqual(await snapshot(fixture.home), before, `${name}: home changed`);
				assert.deepEqual(await readdir(fixture.scratchRoot), [], `${name}: scratch used`);
			});
		}
	}
});

test("a resolved target that is not an exact pinned candidate is refused before any filesystem change", async () => {
	const targets: { name: string; target: unknown }[] = [
		{ name: "floating spec", target: { channel: "release", source: "npm", ref: PIN, spec: "@zhalker/gslite@latest", expectedVersion: PIN, fallbacks: [] } },
		{ name: "version skew between spec and pin", target: { channel: "release", source: "npm", ref: PIN, spec: "@zhalker/gslite@0.3.0", expectedVersion: PIN, fallbacks: [] } },
		{ name: "branch spec", target: { channel: "release", source: "github-release", ref: "v0.2.0", spec: "github:zhalker/gslite#main", expectedVersion: PIN, fallbacks: [] } },
		{ name: "github-commit source", target: { channel: "release", source: "github-commit", ref: MAIN_COMMIT, commit: MAIN_COMMIT, spec: `github:zhalker/gslite#${MAIN_COMMIT}`, expectedVersion: PIN, fallbacks: [] } },
		{ name: "missing pin", target: { channel: "release", source: "npm", ref: PIN, spec: `@zhalker/gslite@${PIN}`, fallbacks: [] } },
		{ name: "channel mismatch", target: { channel: "other", source: "npm", ref: PIN, spec: `@zhalker/gslite@${PIN}`, expectedVersion: PIN, fallbacks: [] } },
		{ name: "not an object", target: null },
	];
	for (const { name, target } of targets) {
		await withHome({ old: true }, async (fixture) => {
			const before = await snapshot(fixture.home);
			const trace = newTrace();
			const dependencies = traced(trace, { overrides: { resolveTarget: async () => { trace.order.push("resolve"); return target as BundledTarget; } } });
			await assert.rejects(runBundledInstall(baseInput(fixture, fakeFetch({}), fakeRunner([]), dependencies)), rejectsWith("invalid-target"), name);
			assert.deepEqual(trace.order, ["resolve"], name);
			assert.deepEqual(await snapshot(fixture.home), before, `${name}: home changed`);
		});
	}
});

test("a release target that fell back to the latest main commit fails closed before any write", async () => {
	for (const old of [true, false]) {
		await withHome({ old }, async (fixture) => {
			const before = await snapshot(fixture.home);
			const trace = newTrace();
			const commands: BundledCommand[] = [];
			await assert.rejects(runBundledInstall(baseInput(fixture, fakeFetch(githubCommitFallbackRoutes()), fakeRunner(commands), traced(trace))), rejectsWith("invalid-target", (error) => {
				assert.match(error.message, /main commit|latest main|unreleased main/i);
				assert.match(error.message, /release/i);
				assert.match(error.message, /main/i);
				assert.deepEqual(error.leftovers, []);
				assert.equal(error.launcher, undefined);
			}));
			assert.deepEqual(trace.order, ["resolve"]);
			assert.deepEqual(commands, []);
			assert.deepEqual(await snapshot(fixture.home), before);
			if (old) assert.equal(await resolveBundledVersion(fixture.home), fixture.oldDirectory);
			assert.deepEqual(await readdir(fixture.scratchRoot), []);
		});
	}
});

test("main is accepted and threads kind, commits and platform into the stage and transaction", async () => {
	await withHome({ old: false }, async (fixture) => {
		const trace = newTrace();
		const commands: BundledCommand[] = [];
		const runCommand = async () => ({ code: 0, stdout: "", stderr: "" });
		const dependencies = traced(trace, {
			overrides: {
				withStageOperations: async (input, use) => {
					trace.order.push("stage");
					trace.adapterInputs.push(input);
					return use({ kind: "main", installPackage: async () => {}, provisionGentleAi: async () => {}, buildGentleAiMain: async () => "/built", verifyGentleAi: async () => "/built" });
				},
				installVersion: async (input) => {
					trace.order.push("transaction");
					trace.transactionInputs.push({ home: input.home, expectedVersion: input.expectedVersion, kind: input.kind, gsliteCommit: input.gsliteCommit, gentleAiCommit: input.gentleAiCommit });
					return { id: "x", version: PIN, directory: join(fixture.home, "gslite", "versions", "x"), payload: "payload", packageRoot: "packageRoot", gentleAiBinary: "/built", cleanupIssues: [] };
				},
			},
		});
		const input = baseInput(fixture, fakeFetch(mainRoutes()), fakeRunner(commands), dependencies, "main");
		input.runCommand = runCommand;
		const result = await runBundledInstall(input);
		assert.equal(result.target.channel, "main");
		assert.equal(result.target.gentleAiCommit, GENTLE_COMMIT);
		assert.equal(result.target.gsliteCommit, MAIN_COMMIT);
		assert.equal(trace.adapterInputs.length, 1);
		assert.equal(trace.adapterInputs[0].kind, "main");
		assert.equal(trace.adapterInputs[0].gentleAiCommit, GENTLE_COMMIT);
		assert.equal(trace.adapterInputs[0].home, fixture.home);
		assert.equal(trace.adapterInputs[0].runCommand, runCommand);
		assert.deepEqual(trace.transactionInputs, [{ home: fixture.home, expectedVersion: PIN, kind: "main", gsliteCommit: MAIN_COMMIT, gentleAiCommit: GENTLE_COMMIT }]);
	});
});

test("a target marked incomplete is refused even when it claims the release channel", async () => {
	await withHome({ old: false }, async (fixture) => {
		const trace = newTrace();
		const incomplete = { channel: "release", source: "npm", ref: PIN, spec: `@zhalker/gslite@${PIN}`, expectedVersion: PIN, fallbacks: [], status: "incomplete" };
		const dependencies = traced(trace, { overrides: { resolveTarget: async () => { trace.order.push("resolve"); return incomplete as unknown as BundledTarget; } } });
		await assert.rejects(runBundledInstall(baseInput(fixture, fakeFetch({}), fakeRunner([]), dependencies)), rejectsWith("main-incomplete"));
		assert.deepEqual(trace.order, ["resolve"]);
		assert.deepEqual(await readdir(fixture.home), []);
	});
});

test("a launcher failure stops before any stage or activation and leaves the old version selected", async () => {
	await withHome({ old: true }, async (fixture) => {
		// A launcher file changed by someone else: the launcher refuses before writing.
		await writeFile(join(fixture.home, "bin", "gslite.cmd"), "@ECHO OFF\r\nREM foreign\r\n");
		const before = await snapshot(fixture.home);
		const trace = newTrace();
		const commands: BundledCommand[] = [];
		await assert.rejects(runBundledInstall(baseInput(fixture, fakeFetch(releaseRoutes()), fakeRunner(commands), traced(trace))), rejectsWith("launcher-failed", (error) => {
			assert.equal(error.launcher, undefined);
			assert.ok(causeChain(error).some((cause) => (cause as { code?: string }).code === "foreign-file"));
		}));
		assert.deepEqual(trace.order, ["resolve", "launcher"]);
		assert.deepEqual(commands, []);
		assert.deepEqual(await snapshot(fixture.home), before);
		assert.equal(await resolveBundledVersion(fixture.home), fixture.oldDirectory);
		assert.deepEqual(await readdir(fixture.scratchRoot), []);
	});
});

test("a failed provisioning leaves the previous version selected and the launcher unchanged", async () => {
	await withHome({ old: true }, async (fixture) => {
		const before = await snapshot(fixture.home);
		const trace = newTrace();
		await assert.rejects(runBundledInstall(baseInput(fixture, fakeFetch(releaseRoutes()), fakeRunner([], { failProvision: true }), traced(trace))), rejectsWith("install-failed", (error) => {
			assert.deepEqual(error.launcher?.changed, []);
			assert.ok(causeChain(error).some((cause) => (cause as { code?: string }).code === "installer-failed"));
			// The populated stage is left for an operator, never removed recursively.
			assert.ok(error.leftovers.every((path) => path.startsWith(join(fixture.home, "gslite", "staging"))), error.leftovers.join(", "));
		}));
		assert.deepEqual(trace.order, ["resolve", "launcher", "stage", "transaction"]);
		assert.equal(await resolveBundledVersion(fixture.home), fixture.oldDirectory);
		const after = await snapshot(fixture.home);
		for (const [path, contents] of before) assert.equal(after.get(path), contents, `pre-existing ${path} changed`);
		await assert.rejects(lstat(join(fixture.home, "gslite", "activation.lock")), { code: "ENOENT" });
		assert.deepEqual(await readdir(fixture.scratchRoot), []);
	});
});

test("a candidate pinned to another Gentle AI release fails closed through the running trusted resolver", async () => {
	await withHome({ old: true }, async (fixture) => {
		const before = await snapshot(fixture.home);
		const trace = newTrace();
		await assert.rejects(runBundledInstall(baseInput(fixture, fakeFetch(releaseRoutes()), fakeRunner([], { skewRelease: "v0.0.1" }), traced(trace, { realVerify: true }))), rejectsWith("install-failed", (error) => {
			assert.ok(causeChain(error).some((cause) => (cause as { code?: string }).code === "gentle-ai-version-skew"), error.message);
		}));
		assert.equal(await resolveBundledVersion(fixture.home), fixture.oldDirectory);
		const after = await snapshot(fixture.home);
		for (const [path, contents] of before) assert.equal(after.get(path), contents, `pre-existing ${path} changed`);
	});
});

test("a first install whose staging fails keeps the new launcher inert: no version is selected", async () => {
	await withHome({ old: false }, async (fixture) => {
		const trace = newTrace();
		const bin = join(fixture.home, "bin");
		const remnants = ["gslite-dispatch.mjs", "gslite", "gslite.cmd", ".gslite-launcher.json"].map((name) => join(bin, name));
		await assert.rejects(runBundledInstall(baseInput(fixture, fakeFetch(releaseRoutes()), fakeRunner([], { failProvision: true }), traced(trace))), rejectsWith("install-failed", (error) => {
			assert.deepEqual(error.launcher?.changed, ["gslite-dispatch.mjs", "gslite", "gslite.cmd"]);
			assert.deepEqual(error.launcherRemnants, remnants);
			for (const path of remnants) assert.ok(error.message.includes(path), `message does not name ${path}: ${error.message}`);
		}));
		assert.deepEqual((await readdir(bin)).sort(), [".gslite-launcher.json", "gslite", "gslite-dispatch.mjs", "gslite.cmd"]);
		await assert.rejects(lstat(pointerPath(fixture.home)), { code: "ENOENT" });
		assert.equal(await resolveBundledVersion(fixture.home), undefined);
		const outcome = dispatch(fixture);
		assert.equal(outcome.status, 1);
		assert.equal(outcome.stdout, "");
		assert.match(outcome.stderr, /gslite launcher: no GSLite version is selected/);
	});
});

test("a launcher change followed by a failed transaction still runs the old selected entry with the same output and exit", async () => {
	await withHome({ old: true }, async (fixture) => {
		const earlier = await earlierOwnedDispatcher(fixture.home);
		const dispatcher = join(fixture.home, "bin", "gslite-dispatch.mjs");
		const before = dispatch(fixture);
		assert.equal(before.status, 7, before.stderr);
		assert.deepEqual(JSON.parse(before.stdout), { label: `gslite ${OLD}`, args: ["--exit", "7"] });
		assert.equal(before.stderr, `stderr-gslite ${OLD}`);

		const trace = newTrace();
		await assert.rejects(runBundledInstall(baseInput(fixture, fakeFetch(releaseRoutes()), fakeRunner([], { failProvision: true }), traced(trace))), rejectsWith("install-failed", (error) => {
			assert.deepEqual(error.launcher?.changed, ["gslite-dispatch.mjs"]);
			assert.deepEqual(error.launcherRemnants, [dispatcher, join(fixture.home, "bin", ".gslite-launcher.json")]);
		}));
		assert.deepEqual(trace.order, ["resolve", "launcher", "stage", "transaction"]);
		// The launcher really changed, and the transaction did not switch the pointer.
		assert.notEqual(await readFile(dispatcher, "utf8"), earlier);
		assert.equal(await readFile(dispatcher, "utf8"), bundledDispatcherSource(fixture.home));
		assert.equal(await resolveBundledVersion(fixture.home), fixture.oldDirectory);

		const after = dispatch(fixture);
		assert.deepEqual(after, before);
	});
});

test("problems after the pointer switched are reported in cleanupIssues, never thrown", async () => {
	await withHome({ old: true }, async (fixture) => {
		const trace = newTrace();
		const real = traced(trace);
		const dependencies = traced(trace, {
			overrides: {
				withStageOperations: async (input, use) => {
					await real.withStageOperations(input, use);
					throw new Error("fixture: scratch cleanup failed after commit");
				},
				installVersion: async (input) => {
					const result = await installBundledVersion(input);
					return { ...result, cleanupIssues: [...result.cleanupIssues, "fixture: activation lock was not released"] };
				},
			},
		});
		const result = await runBundledInstall(baseInput(fixture, fakeFetch(releaseRoutes()), fakeRunner([]), dependencies));
		assert.equal(await resolveBundledVersion(fixture.home), result.version.directory);
		assert.equal(result.cleanupIssues.length, 2, result.cleanupIssues.join("\n"));
		assert.match(result.cleanupIssues[0], /activation lock was not released/);
		assert.match(result.cleanupIssues[1], /scratch cleanup failed after commit/);
	});
});

test("missing injected dependencies or a relative home are rejected before resolving anything", async () => {
	await withHome({ old: false }, async (fixture) => {
		const trace = newTrace();
		const fetchCalls: string[] = [];
		const input = baseInput(fixture, fakeFetch(releaseRoutes(), fetchCalls), fakeRunner([]), traced(trace));
		const invalid: { name: string; value: BundledInstallInput }[] = [
			{ name: "relative home", value: { ...input, home: "relative/home" } },
			{ name: "unknown channel", value: { ...input, channel: "nightly" as "release" } },
			{ name: "no fetch", value: { ...input, fetch: undefined as unknown as BundledFetch } },
			{ name: "no runner", value: { ...input, runner: undefined as unknown as BundledCommandRunner } },
			{ name: "no scratch root", value: { ...input, scratchRoot: "" } },
		];
		for (const { name, value } of invalid) await assert.rejects(runBundledInstall(value), rejectsWith("invalid-request"), name);
		assert.deepEqual(trace.order, []);
		assert.deepEqual(fetchCalls, []);
		assert.deepEqual(await readdir(fixture.home), []);
	});
});
