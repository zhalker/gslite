import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { test } from "node:test";
import type { BundledStageOperations } from "../lib/gslite-bundled-install.ts";
import { activateBundledVersion, resolveBundledVersion } from "../lib/gslite-bundled-store.ts";
import { BundledTransactionError, installBundledVersion, type BundledTransactionErrorCode } from "../lib/gslite-bundled-transaction.ts";

const PIN = "0.2.0";
const CANDIDATE = { name: "@zhalker/gslite", version: PIN, bin: { gslite: "bin/gslite.mjs" }, dependencies: { "dep-a": "1.0.0" } };

async function writeJson(path: string, value: unknown): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, `${JSON.stringify(value)}\n`);
}

/** A synthetic package-manager result: the candidate plus a dependency hoisted to the stage's node_modules. */
async function installFixture(stage: string, root = join(stage, "node_modules", "@zhalker", "gslite")): Promise<void> {
	await writeJson(join(root, "package.json"), CANDIDATE);
	await mkdir(join(root, "bin"), { recursive: true });
	await writeFile(join(root, "bin", "gslite.mjs"), "export {};\n");
	await writeJson(join(stage, "node_modules", "dep-a", "package.json"), { name: "dep-a", version: "1.0.0" });
}

const binaryPath = (packageRoot: string) => join(packageRoot, ".gentle-ai", "v5.3.0", "gentle-ai.exe");

interface Call { step: string; stage: string; packageRoot?: string }

function fakeOperations(calls: Call[], overrides: Partial<BundledStageOperations> = {}): BundledStageOperations {
	return {
		installPackage: async ({ stage }) => { calls.push({ step: "install", stage }); await installFixture(stage); },
		provisionGentleAi: async ({ stage, packageRoot }) => {
			calls.push({ step: "provision", stage, packageRoot });
			await mkdir(dirname(binaryPath(packageRoot)), { recursive: true });
			await writeFile(binaryPath(packageRoot), "new binary");
		},
		verifyGentleAi: async ({ stage, packageRoot }) => { calls.push({ step: "verify", stage, packageRoot }); return binaryPath(packageRoot); },
		...overrides,
	};
}

/** A home with an active "old" bundled version selected through the public store API, plus unrelated data. */
async function withOldInstall(run: (home: string) => Promise<void>): Promise<void> {
	const home = await realpath(await mkdtemp(join(tmpdir(), "gslite-transaction-")));
	try {
		const old = join(home, "gslite", "versions", "old", "node_modules", "@zhalker", "gslite");
		await writeJson(join(old, "package.json"), { name: "@zhalker/gslite", version: "0.1.0" });
		await mkdir(dirname(binaryPath(old)), { recursive: true });
		await writeFile(binaryPath(old), "old binary");
		await writeFile(join(home, "gslite", "unrelated.txt"), "keep me");
		await mkdir(join(home, "other-app"));
		await writeFile(join(home, "other-app", "settings.json"), "{}\n");
		await activateBundledVersion(home, "old", async () => {});
		await run(home);
	} finally {
		await rm(home, { recursive: true, force: true });
	}
}

/** Every entry under `root` with file bytes, so a later snapshot proves nothing pre-existing changed. */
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

async function assertUnchanged(home: string, before: Map<string, string>): Promise<void> {
	const after = await snapshot(home);
	for (const [path, contents] of before) assert.equal(after.get(path), contents, `pre-existing ${path} changed`);
	assert.equal(await resolveBundledVersion(home), join(home, "gslite", "versions", "old"));
	await assert.rejects(lstat(join(home, "gslite", "activation.lock")), { code: "ENOENT" });
}

function rejectsWith(code: BundledTransactionErrorCode, check: (error: BundledTransactionError) => void = () => {}) {
	return (error: unknown) => {
		assert.ok(error instanceof BundledTransactionError, `expected BundledTransactionError, got ${String(error)}`);
		assert.equal(error.code, code, error.message);
		check(error);
		return true;
	};
}

const stagingEntries = (home: string) => readdir(join(home, "gslite", "staging"));
const versionEntries = async (home: string) => (await readdir(join(home, "gslite", "versions"))).sort();

test("a verified candidate is published as a new version and only then selected", async () => {
	await withOldInstall(async (home) => {
		const before = await snapshot(home);
		const calls: Call[] = [];
		const result = await installBundledVersion({ home, expectedVersion: PIN, operations: fakeOperations(calls) });
		const directory = join(home, "gslite", "versions", result.id);
		assert.match(result.id, /^0\.2\.0-[0-9a-f]{16}$/);
		assert.equal(result.directory, directory);
		assert.equal(result.version, PIN);
		assert.equal(result.payload, join(directory, "payload"));
		assert.equal(result.packageRoot, join(result.payload, "node_modules", "@zhalker", "gslite"));
		assert.equal(result.gentleAiBinary, binaryPath(result.packageRoot));
		assert.deepEqual(result.cleanupIssues, []);
		assert.equal(await resolveBundledVersion(home), directory);
		// The whole stage moved, including the ancestor node_modules that hold hoisted dependencies.
		assert.equal(await readFile(join(result.payload, "node_modules", "dep-a", "package.json"), "utf8"), '{"name":"dep-a","version":"1.0.0"}\n');
		assert.deepEqual(await readdir(directory), ["payload"]);
		assert.equal(await readFile(result.gentleAiBinary, "utf8"), "new binary");
		const stage = join(home, "gslite", "staging", result.id);
		assert.deepEqual(calls.map((call) => call.step), ["install", "provision", "verify", "verify"]);
		assert.deepEqual(calls.slice(0, 3).map((call) => call.stage), [stage, stage, stage]);
		assert.deepEqual(calls[3], { step: "verify", stage: result.payload, packageRoot: result.packageRoot });
		assert.deepEqual(await stagingEntries(home), []);
		assert.deepEqual(await versionEntries(home), [result.id, "old"].sort());
		const after = await snapshot(home);
		for (const [path, contents] of before) {
			if (path !== join("gslite", "current.json")) assert.equal(after.get(path), contents, path);
		}
		await assert.rejects(lstat(join(home, "gslite", "activation.lock")), { code: "ENOENT" });
	});
});

test("a first install creates the store inside an empty home", async () => {
	const home = await realpath(await mkdtemp(join(tmpdir(), "gslite-transaction-")));
	try {
		const result = await installBundledVersion({ home, expectedVersion: PIN, operations: fakeOperations([]) });
		assert.equal(await resolveBundledVersion(home), join(home, "gslite", "versions", result.id));
		assert.deepEqual((await readdir(join(home, "gslite"))).sort(), ["current.json", "staging", "versions"]);
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});

test("an install failure leaves the previous version selected and its own empty stage removed", async () => {
	await withOldInstall(async (home) => {
		const before = await snapshot(home);
		const calls: Call[] = [];
		const operations = fakeOperations(calls, { installPackage: async ({ stage }) => { calls.push({ step: "install", stage }); throw new Error("exit 1"); } });
		await assert.rejects(installBundledVersion({ home, expectedVersion: PIN, operations }), rejectsWith("prepare-failed", (error) => {
			assert.equal((error.cause as { code?: string }).code, "install-failed");
			assert.deepEqual(error.leftovers, []);
		}));
		assert.deepEqual(calls.map((call) => call.step), ["install"]);
		await assertUnchanged(home, before);
		assert.deepEqual(await versionEntries(home), ["old"]);
		assert.deepEqual(await stagingEntries(home), []);
	});
});

test("a partial install is left in its stage and reported, never published", async () => {
	await withOldInstall(async (home) => {
		const before = await snapshot(home);
		const operations = fakeOperations([], { installPackage: async ({ stage }) => { await installFixture(stage); throw new Error("exit 1 after writing"); } });
		await assert.rejects(installBundledVersion({ home, expectedVersion: PIN, operations }), rejectsWith("prepare-failed", (error) => {
			assert.equal((error.cause as { code?: string }).code, "install-failed");
			const [stage] = error.leftovers;
			assert.equal(error.leftovers.length, 1);
			assert.equal(dirname(stage), join(home, "gslite", "staging"));
			assert.match(basename(stage), /^0\.2\.0-[0-9a-f]{16}$/);
		}));
		await assertUnchanged(home, before);
		assert.deepEqual(await versionEntries(home), ["old"]);
		assert.equal((await stagingEntries(home)).length, 1);
	});
});

test("a provisioning failure leaves the previous version selected and nothing published", async () => {
	await withOldInstall(async (home) => {
		const before = await snapshot(home);
		const calls: Call[] = [];
		const operations = fakeOperations(calls, { provisionGentleAi: async ({ stage }) => { calls.push({ step: "provision", stage }); throw new Error("postinstall exit 1"); } });
		await assert.rejects(installBundledVersion({ home, expectedVersion: PIN, operations }), rejectsWith("prepare-failed", (error) => {
			assert.equal((error.cause as { code?: string }).code, "gentle-ai-provision-failed");
			assert.deepEqual(error.leftovers, [calls[0].stage]);
		}));
		assert.deepEqual(calls.map((call) => call.step), ["install", "provision"]);
		await assertUnchanged(home, before);
		assert.deepEqual(await versionEntries(home), ["old"]);
	});
});

test("publication never replaces an existing version directory", async () => {
	await withOldInstall(async (home) => {
		const before = await snapshot(home);
		let occupied = "";
		const operations = fakeOperations([], {
			// Trusted same-process callback: occupy the version path this invocation is about to publish to.
			verifyGentleAi: async ({ stage, packageRoot }) => {
				occupied = join(home, "gslite", "versions", basename(stage));
				await mkdir(occupied);
				await writeFile(join(occupied, "marker"), "existing version");
				return binaryPath(packageRoot);
			},
		});
		await assert.rejects(installBundledVersion({ home, expectedVersion: PIN, operations }), rejectsWith("publish-failed", (error) => {
			assert.deepEqual(error.leftovers, [join(home, "gslite", "staging", basename(occupied))]);
		}));
		assert.deepEqual(await readdir(occupied), ["marker"]);
		assert.equal(await readFile(join(occupied, "marker"), "utf8"), "existing version");
		await assertUnchanged(home, before);
	});
});

test("a final verification failure at the published path leaves the previous version selected", async () => {
	await withOldInstall(async (home) => {
		const before = await snapshot(home);
		const calls: Call[] = [];
		const operations = fakeOperations(calls, {
			verifyGentleAi: async ({ stage, packageRoot }) => {
				calls.push({ step: "verify", stage, packageRoot });
				if (calls.filter((call) => call.step === "verify").length > 1) throw new Error("integrity mismatch at final path");
				return binaryPath(packageRoot);
			},
		});
		await assert.rejects(installBundledVersion({ home, expectedVersion: PIN, operations }), rejectsWith("verify-failed", (error) => {
			assert.deepEqual(calls.map((call) => call.step), ["install", "provision", "verify", "verify"]);
			const published = calls[3].stage;
			// Only the version directory this invocation reserved is left, unselected.
			assert.deepEqual(error.leftovers, [dirname(published)]);
			assert.equal(dirname(dirname(published)), join(home, "gslite", "versions"));
			assert.equal(basename(published), "payload");
		}));
		await assertUnchanged(home, before);
		assert.deepEqual(await stagingEntries(home), []);
	});
});

test("a final binary that differs from the one verified in the stage fails closed", async () => {
	await withOldInstall(async (home) => {
		const before = await snapshot(home);
		let verifications = 0;
		const operations = fakeOperations([], {
			verifyGentleAi: async ({ packageRoot }) => {
				verifications += 1;
				if (verifications === 1) return binaryPath(packageRoot);
				const other = join(packageRoot, ".gentle-ai", "other.exe");
				await writeFile(other, "other");
				return other;
			},
		});
		await assert.rejects(installBundledVersion({ home, expectedVersion: PIN, operations }), rejectsWith("verify-failed"));
		await assertUnchanged(home, before);
	});
});

test("a candidate linked by absolute path inside the stage does not survive relocation and is never selected", async () => {
	await withOldInstall(async (home) => {
		const before = await snapshot(home);
		const operations = fakeOperations([], {
			installPackage: async ({ stage }) => {
				const real = join(stage, "node_modules", ".store", "gslite");
				await installFixture(stage, real);
				await mkdir(join(stage, "node_modules", "@zhalker"), { recursive: true });
				await symlink(real, join(stage, "node_modules", "@zhalker", "gslite"), "junction");
			},
		});
		// The absolute junction breaks on relocation, so the launcher entry policy rejects
		// the published version with the specific link error, never a generic prepare error.
		await assert.rejects(installBundledVersion({ home, expectedVersion: PIN, operations }), rejectsWith("verify-failed", (error) => {
			assert.match(error.message, /link at /);
		}));
		await assertUnchanged(home, before);
	});
});

test("a dependency linked by absolute path into the stage breaks on relocation and fails closed", async () => {
	await withOldInstall(async (home) => {
		const before = await snapshot(home);
		const calls: Call[] = [];
		const operations = fakeOperations(calls, {
			installPackage: async ({ stage }) => {
				calls.push({ step: "install", stage });
				await installFixture(stage);
				const real = join(stage, "node_modules", ".store", "dep-a");
				await writeJson(join(real, "package.json"), { name: "dep-a", version: "1.0.0" });
				await rm(join(stage, "node_modules", "dep-a"), { recursive: true });
				await symlink(real, join(stage, "node_modules", "dep-a"), "junction");
			},
		});
		await assert.rejects(installBundledVersion({ home, expectedVersion: PIN, operations }), rejectsWith("verify-failed", (error) => {
			assert.match(error.message, /link is broken after relocation/);
		}));
		assert.deepEqual(calls.map((call) => call.step), ["install", "provision", "verify"]);
		await assertUnchanged(home, before);
	});
});

test("an in-payload junction on the launcher entry path is rejected before the pointer switch", async () => {
	// Each case replaces one directory on the launcher entry path with a junction to an in-payload copy, so every
	// path still resolves inside the published version; the stable launcher refuses any link on that path.
	const cases: Array<[string, (payload: string, packageRoot: string) => string]> = [
		["bin", (_payload, packageRoot) => join(packageRoot, "bin")],
		["package", (_payload, packageRoot) => packageRoot],
		["scope", (_payload, packageRoot) => dirname(packageRoot)],
		["payload", (payload) => payload],
	];
	for (const [label, linked] of cases) {
		await withOldInstall(async (home) => {
			const before = await snapshot(home);
			const calls: Call[] = [];
			const operations = fakeOperations(calls, {
				verifyGentleAi: async ({ stage, packageRoot }) => {
					calls.push({ step: "verify", stage, packageRoot });
					if (calls.filter((call) => call.step === "verify").length === 2) {
						// Trusted callback at the published path (under the activation lock): swap in the junction.
						const path = linked(stage, packageRoot);
						const real = `${path}-real`;
						await rename(path, real);
						await symlink(real, path, "junction");
					}
					return binaryPath(packageRoot);
				},
			});
			await assert.rejects(installBundledVersion({ home, expectedVersion: PIN, operations }), rejectsWith("verify-failed", (error) => {
				assert.match(error.message, /link at /, label);
				assert.deepEqual(error.leftovers, [dirname(calls[3].stage)], label);
			}), label);
			assert.deepEqual(calls.map((call) => call.step), ["install", "provision", "verify", "verify"], label);
			await assertUnchanged(home, before);
		});
	}
});

test("a candidate whose manifest bin is not the launcher entry is rejected before the pointer switch", async () => {
	await withOldInstall(async (home) => {
		const before = await snapshot(home);
		const operations = fakeOperations([], {
			// Accepted by the stage (its bin is a regular file), but the launcher only runs bin/gslite.mjs.
			installPackage: async ({ stage }) => {
				const root = join(stage, "node_modules", "@zhalker", "gslite");
				await writeJson(join(root, "package.json"), { ...CANDIDATE, bin: { gslite: "cli/gslite.mjs" } });
				await mkdir(join(root, "cli"), { recursive: true });
				await writeFile(join(root, "cli", "gslite.mjs"), "export {};\n");
				await writeJson(join(stage, "node_modules", "dep-a", "package.json"), { name: "dep-a", version: "1.0.0" });
			},
		});
		await assert.rejects(installBundledVersion({ home, expectedVersion: PIN, operations }), rejectsWith("verify-failed", (error) => {
			// The first missing segment of the launcher entry is reported, as the launcher does.
			assert.match(error.message, /missing .*[\\/]@zhalker[\\/]gslite[\\/]bin\)/);
		}));
		await assertUnchanged(home, before);
	});
});

test("a declared bin other than the launcher entry is rejected even when both entry files exist", async () => {
	await withOldInstall(async (home) => {
		const before = await snapshot(home);
		const calls: Call[] = [];
		const operations = fakeOperations(calls, {
			// The launcher's fixed bin/gslite.mjs exists and passes its entry policy, but the package declares cli/gslite.mjs.
			installPackage: async ({ stage }) => {
				calls.push({ step: "install", stage });
				await installFixture(stage);
				const root = join(stage, "node_modules", "@zhalker", "gslite");
				await writeJson(join(root, "package.json"), { ...CANDIDATE, bin: { gslite: "cli/gslite.mjs" } });
				await mkdir(join(root, "cli"), { recursive: true });
				await writeFile(join(root, "cli", "gslite.mjs"), "export {};\n");
			},
		});
		await assert.rejects(installBundledVersion({ home, expectedVersion: PIN, operations }), rejectsWith("verify-failed", (error) => {
			assert.match(error.message, /declared gslite bin "cli\/gslite\.mjs" is not the launcher entry/);
			assert.equal(error.leftovers.length, 1);
			assert.equal(dirname(error.leftovers[0]), join(home, "gslite", "versions"));
		}));
		// Rejected before the trusted final Gentle AI verification runs.
		assert.deepEqual(calls.map((call) => call.step), ["install", "provision", "verify"]);
		await assertUnchanged(home, before);
	});
});

test("a declared bin spelled as an equivalent relative path to the launcher entry is accepted", async () => {
	await withOldInstall(async (home) => {
		const operations = fakeOperations([], {
			installPackage: async ({ stage }) => {
				await installFixture(stage);
				await writeJson(join(stage, "node_modules", "@zhalker", "gslite", "package.json"), { ...CANDIDATE, bin: { gslite: "./bin/gslite.mjs" } });
			},
		});
		const result = await installBundledVersion({ home, expectedVersion: PIN, operations });
		assert.equal(await resolveBundledVersion(home), result.directory);
	});
});

test("an activation already holding the store lock rejects the transaction and keeps the previous selection", async () => {
	await withOldInstall(async (home) => {
		const before = await snapshot(home);
		let entered!: () => void;
		let release!: () => void;
		const holding = new Promise<void>((resolve) => { entered = resolve; });
		const released = new Promise<void>((resolve) => { release = resolve; });
		const other = activateBundledVersion(home, "old", async () => { entered(); await released; });
		await holding;
		const calls: Call[] = [];
		await assert.rejects(installBundledVersion({ home, expectedVersion: PIN, operations: fakeOperations(calls) }), rejectsWith("activation-failed", (error) => {
			assert.match(error.message, /bundled activation lock is held/);
			assert.deepEqual(error.leftovers, [join(home, "gslite", "versions", basename(calls[0].stage))]);
		}));
		assert.deepEqual(calls.map((call) => call.step), ["install", "provision", "verify"]);
		release();
		await other;
		await assertUnchanged(home, before);
	});
});

test("a lock cleanup problem after the switch is reported, not thrown as a failed update", async () => {
	await withOldInstall(async (home) => {
		let verifications = 0;
		const operations = fakeOperations([], {
			verifyGentleAi: async ({ packageRoot }) => {
				verifications += 1;
				// Trusted callback running under the activation lock replaces it, so its release cannot be proven safe.
				if (verifications === 2) await writeFile(join(home, "gslite", "activation.lock"), "replaced");
				return binaryPath(packageRoot);
			},
		});
		const result = await installBundledVersion({ home, expectedVersion: PIN, operations });
		assert.equal(await resolveBundledVersion(home), result.directory);
		assert.equal(result.cleanupIssues.length, 1);
		assert.match(result.cleanupIssues[0], /activation lock was not released/);
	});
});

test("repeated installs of the same version publish distinct directories without touching earlier ones", async () => {
	await withOldInstall(async (home) => {
		const first = await installBundledVersion({ home, expectedVersion: PIN, operations: fakeOperations([]) });
		const firstBytes = await snapshot(first.directory);
		const second = await installBundledVersion({ home, expectedVersion: PIN, operations: fakeOperations([]) });
		assert.notEqual(first.id, second.id);
		assert.deepEqual(await snapshot(first.directory), firstBytes);
		assert.equal(await resolveBundledVersion(home), second.directory);
		assert.deepEqual(await versionEntries(home), [first.id, second.id, "old"].sort());
	});
});

test("invalid requests and linked store directories are refused before any operation or write", async () => {
	await withOldInstall(async (home) => {
		const elsewhere = await realpath(await mkdtemp(join(tmpdir(), "gslite-transaction-elsewhere-")));
		try {
			const linkedHome = join(elsewhere, "home");
			await mkdir(join(linkedHome));
			await symlink(join(home, "gslite"), join(linkedHome, "gslite"), "junction");
			const before = await snapshot(home);
			const calls: Call[] = [];
			const cases: Array<[unknown, unknown, BundledTransactionErrorCode]> = [
				["relative-home", PIN, "invalid-request"],
				[join(elsewhere, "missing"), PIN, "invalid-request"],
				[home, 2, "invalid-request"],
				[home, undefined, "invalid-request"],
				[home, "x".repeat(200), "invalid-request"],
				[linkedHome, PIN, "invalid-store"],
			];
			for (const [target, expectedVersion, code] of cases) {
				const input = { home: target, expectedVersion, operations: fakeOperations(calls) } as unknown as Parameters<typeof installBundledVersion>[0];
				await assert.rejects(installBundledVersion(input), rejectsWith(code), `${String(target)} ${String(expectedVersion)}`);
			}
			assert.deepEqual(calls, []);
			assert.deepEqual(await snapshot(home), before);
			assert.deepEqual((await readdir(elsewhere)).sort(), ["home"]);
			assert.deepEqual(await readdir(linkedHome), ["gslite"]);
		} finally {
			await rm(elsewhere, { recursive: true, force: true });
		}
	});
});

test("a malformed version pin is refused by preparation and its empty stage removed", async () => {
	await withOldInstall(async (home) => {
		const before = await snapshot(home);
		const calls: Call[] = [];
		await assert.rejects(installBundledVersion({ home, expectedVersion: "latest", operations: fakeOperations(calls) }), rejectsWith("prepare-failed", (error) => {
			assert.equal((error.cause as { code?: string }).code, "invalid-expected-version");
			assert.deepEqual(error.leftovers, []);
		}));
		assert.deepEqual(calls, []);
		await assertUnchanged(home, before);
		assert.deepEqual(await stagingEntries(home), []);
	});
});

const MAIN_COMMIT = "c".repeat(40);
const GENTLE_COMMIT = "b".repeat(40);

function mainBinary(home: string, commit: string): string {
	return join(home, "main", "gentle-ai", commit, process.platform === "win32" ? "gentle-ai.exe" : "gentle-ai");
}

function mainOperations(home: string, calls: Call[] = [], overrides: Partial<BundledStageOperations> = {}): BundledStageOperations {
	const built = mainBinary(home, GENTLE_COMMIT);
	return {
		kind: "main",
		home,
		gentleAiCommit: GENTLE_COMMIT,
		platform: process.platform,
		installPackage: async ({ stage }) => { calls.push({ step: "install", stage }); await installFixture(stage); },
		provisionGentleAi: async ({ stage }) => { calls.push({ step: "provision", stage }); },
		buildGentleAiMain: async ({ stage }) => {
			calls.push({ step: "build", stage });
			await mkdir(dirname(built), { recursive: true });
			await writeFile(built, "main binary");
			if (process.platform !== "win32") await chmod(built, 0o755);
			return built;
		},
		verifyGentleAi: async ({ stage, packageRoot }) => { calls.push({ step: "verify", stage, packageRoot }); return built; },
		...overrides,
	};
}

const registrationPath = (home: string) => join(home, "gentle-ai", "dev-binary.json");

test("a main candidate publishes the built binary outside the payload and registers it atomically", async () => {
	await withOldInstall(async (home) => {
		const calls: Call[] = [];
		const result = await installBundledVersion({ home, expectedVersion: PIN, operations: mainOperations(home, calls), kind: "main", gsliteCommit: MAIN_COMMIT, gentleAiCommit: GENTLE_COMMIT, platform: process.platform });
		const pointer = JSON.parse(await readFile(join(home, "gslite", "current.json"), "utf8"));
		assert.deepEqual(pointer, { schema: "gslite.bundled-current/v2", version: result.id, channel: "main", gsliteCommit: MAIN_COMMIT, gentleAiCommit: GENTLE_COMMIT });
		const registration = JSON.parse(await readFile(registrationPath(home), "utf8"));
		assert.deepEqual(registration, { schema: "gentle-pi.dev-binary/v1", path: mainBinary(home, GENTLE_COMMIT) });
		assert.equal(result.gentleAiBinary, mainBinary(home, GENTLE_COMMIT));
		assert.deepEqual(result.cleanupIssues, []);
		assert.equal(await resolveBundledVersion(home), result.directory);
		assert.deepEqual(calls.map((call) => call.step), ["install", "build", "verify", "verify"]);
	});
});

test("a foreign dev-binary registration on main activation fails closed and leaves everything untouched", async () => {
	await withOldInstall(async (home) => {
		const before = await snapshot(home);
		await mkdir(dirname(registrationPath(home)), { recursive: true });
		const foreign = `${JSON.stringify({ schema: "gentle-pi.dev-binary/v1", path: join(home, "user", "gentle-ai") })}\n`;
		await writeFile(registrationPath(home), foreign);
		await assert.rejects(installBundledVersion({ home, expectedVersion: PIN, operations: mainOperations(home), kind: "main", gsliteCommit: MAIN_COMMIT, gentleAiCommit: GENTLE_COMMIT, platform: process.platform }), rejectsWith("activation-failed", (error) => {
			assert.match(error.message, /not owned by the main channel/);
		}));
		assert.equal(await readFile(registrationPath(home), "utf8"), foreign, "the foreign registration was overwritten");
		// The pointer must not have switched: the previous release selection stays reachable.
		await assertUnchanged(home, before);
	});
});

test("a main binary that changes after the build is rejected before the pointer switch", async () => {
	await withOldInstall(async (home) => {
		const before = await snapshot(home);
		let verifications = 0;
		const built = mainBinary(home, GENTLE_COMMIT);
		const operations = mainOperations(home, [], {
			verifyGentleAi: async () => {
				verifications += 1;
				if (verifications === 2) await writeFile(built, "tampered");
				return built;
			},
		});
		await assert.rejects(installBundledVersion({ home, expectedVersion: PIN, operations, kind: "main", gsliteCommit: MAIN_COMMIT, gentleAiCommit: GENTLE_COMMIT, platform: process.platform }), rejectsWith("verify-failed", (error) => {
			assert.match(error.message, /does not match the built sha256/);
		}));
		await assertUnchanged(home, before);
	});
});
