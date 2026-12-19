import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { BundledStageError, prepareBundledCandidate, type BundledStageErrorCode, type BundledStageOperations } from "../lib/gslite-bundled-install.ts";

const PIN = "0.2.0";

const CANDIDATE = {
	name: "@zhalker/gslite",
	version: PIN,
	bin: { gslite: "bin/gslite.mjs" },
	dependencies: { "dep-a": "1.0.0" },
	peerDependencies: { "peer-b": ">=3.0.0", "peer-c": "*" },
	peerDependenciesMeta: { "peer-c": { optional: true } },
};

async function writeJson(path: string, value: unknown): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, `${JSON.stringify(value)}\n`);
}

function candidateRoot(stage: string): string {
	return join(stage, "node_modules", "@zhalker", "gslite");
}

/** A synthetic package-manager result: the candidate plus its hoisted dependencies. */
async function installFixture(stage: string, manifest: Record<string, unknown> = CANDIDATE, dependencies = true): Promise<void> {
	const root = candidateRoot(stage);
	await writeJson(join(root, "package.json"), manifest);
	await mkdir(join(root, "bin"), { recursive: true });
	await writeFile(join(root, "bin", "gslite.mjs"), "export {};\n");
	if (!dependencies) return;
	await writeJson(join(stage, "node_modules", "dep-a", "package.json"), { name: "dep-a", version: "1.0.0" });
	await writeJson(join(stage, "node_modules", "peer-b", "package.json"), { name: "peer-b", version: "3.1.0" });
}

function binaryPath(packageRoot: string): string {
	return join(packageRoot, ".gentle-ai", "v5.3.0", "gentle-ai.exe");
}

function fixtureOperations(calls: string[], overrides: Partial<BundledStageOperations> = {}): BundledStageOperations {
	return {
		installPackage: async ({ stage }) => { calls.push("install"); await installFixture(stage); },
		provisionGentleAi: async ({ packageRoot }) => {
			calls.push("provision");
			await mkdir(dirname(binaryPath(packageRoot)), { recursive: true });
			await writeFile(binaryPath(packageRoot), "binary");
		},
		verifyGentleAi: async ({ packageRoot }) => { calls.push("verify"); return binaryPath(packageRoot); },
		...overrides,
	};
}

async function withStage(run: (stage: string, root: string) => Promise<void>): Promise<void> {
	const root = await realpath(await mkdtemp(join(tmpdir(), "gslite-bundled-install-")));
	try {
		const stage = join(root, "stage");
		await mkdir(stage);
		await run(stage, root);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

function rejectsWith(code: BundledStageErrorCode) {
	return (error: unknown) => {
		assert.ok(error instanceof BundledStageError, `expected BundledStageError, got ${String(error)}`);
		assert.equal(error.code, code, error.message);
		return true;
	};
}

test("prepares a verified candidate inside the stage after explicit Gentle AI provisioning", async () => {
	await withStage(async (stage, root) => {
		const calls: string[] = [];
		const prepared = await prepareBundledCandidate({ stage, expectedVersion: PIN, operations: fixtureOperations(calls) });
		const packageRoot = await realpath(candidateRoot(stage));
		assert.deepEqual(prepared, {
			stage: await realpath(stage),
			packageRoot,
			version: "0.2.0",
			gentleAiBinary: binaryPath(packageRoot),
			gentleAiKind: "package-local",
			gentleAiBinarySha256: createHash("sha256").update("binary").digest("hex"),
		});
		assert.deepEqual(calls, ["install", "provision", "verify"]);
		assert.deepEqual(await readdir(root), ["stage"]);
	});
});

test("an absent or malformed version pin is refused before running any operation", async () => {
	await withStage(async (stage) => {
		const calls: string[] = [];
		for (const expectedVersion of [undefined, "", "v0.2.0", "0.2", "latest", 2]) {
			const input = { stage, expectedVersion, operations: fixtureOperations(calls) } as unknown as Parameters<typeof prepareBundledCandidate>[0];
			await assert.rejects(prepareBundledCandidate(input), rejectsWith("invalid-expected-version"), String(expectedVersion));
		}
		assert.deepEqual(calls, []);
		assert.deepEqual(await readdir(stage), []);
	});
});

test("a staged candidate whose version differs from the pin is rejected before provisioning", async () => {
	await withStage(async (stage) => {
		const calls: string[] = [];
		await assert.rejects(prepareBundledCandidate({ stage, expectedVersion: "0.1.0", operations: fixtureOperations(calls) }), rejectsWith("invalid-package"));
		assert.deepEqual(calls, ["install"]);
	});
});

test("a failed provisioning leaves an unrelated previous install unchanged", async () => {
	await withStage(async (stage, root) => {
		const previous = join(root, "previous", "gslite");
		const files: Record<string, string> = {
			[join(previous, "current.json")]: '{"schema":"gslite.bundled-current/v1","version":"0.1.0"}\n',
			[join(previous, "versions", "0.1.0", "node_modules", "@zhalker", "gslite", "package.json")]: '{"name":"@zhalker/gslite","version":"0.1.0"}\n',
			[join(previous, "versions", "0.1.0", "node_modules", "@zhalker", "gslite", ".gentle-ai", "v5.3.0", "gentle-ai.exe")]: "previous binary",
		};
		for (const [path, contents] of Object.entries(files)) {
			await mkdir(dirname(path), { recursive: true });
			await writeFile(path, contents);
		}
		const calls: string[] = [];
		const operations = fixtureOperations(calls, { provisionGentleAi: async () => { calls.push("provision"); throw new Error("postinstall exit 1"); } });
		await assert.rejects(prepareBundledCandidate({ stage, expectedVersion: PIN, operations }), rejectsWith("gentle-ai-provision-failed"));
		assert.deepEqual(calls, ["install", "provision"]);
		for (const [path, contents] of Object.entries(files)) assert.equal(await readFile(path, "utf8"), contents, path);
		assert.deepEqual((await readdir(root)).sort(), ["previous", "stage"]);
		assert.deepEqual(await readdir(join(previous, "versions")), ["0.1.0"]);
	});
});

test("refuses a stage that is relative, missing, linked or already populated; accepts an empty real directory directly", async () => {
	await withStage(async (stage, root) => {
		const calls: string[] = [];
		await writeFile(join(stage, "existing"), "previous install");
		const emptyTarget = join(root, "empty-target");
		await mkdir(emptyTarget);
		const linked = join(root, "linked");
		await symlink(emptyTarget, linked, "junction");
		for (const candidate of ["relative-stage", join(root, "missing"), linked, stage]) {
			await assert.rejects(prepareBundledCandidate({ stage: candidate, expectedVersion: PIN, operations: fixtureOperations(calls) }), rejectsWith("invalid-stage"));
		}
		assert.deepEqual(calls, []);
		assert.equal(await readFile(join(stage, "existing"), "utf8"), "previous install");
		// The same empty directory, given directly (not through a link), is accepted.
		await prepareBundledCandidate({ stage: emptyTarget, expectedVersion: PIN, operations: fixtureOperations(calls) });
		assert.deepEqual(calls, ["install", "provision", "verify"]);
	});
});

test("a failing package-manager command stops before Gentle AI provisioning", async () => {
	await withStage(async (stage) => {
		const calls: string[] = [];
		const operations = fixtureOperations(calls, { installPackage: async () => { calls.push("install"); throw new Error("exit 1"); } });
		await assert.rejects(prepareBundledCandidate({ stage, expectedVersion: PIN, operations }), rejectsWith("install-failed"));
		assert.deepEqual(calls, ["install"]);
	});
});

test("a package-manager success without a valid GSLite package fails closed", async () => {
	const cases: Array<[string, (stage: string) => Promise<void>, string | undefined]> = [
		["missing package", async () => {}, undefined],
		["foreign package name", (stage) => installFixture(stage, { ...CANDIDATE, name: "@other/gslite" }), undefined],
		["unexpected version", (stage) => installFixture(stage), "0.3.0"],
		["missing bin entry", async (stage) => { await installFixture(stage); await rm(join(candidateRoot(stage), "bin"), { recursive: true }); }, undefined],
	];
	for (const [label, install, expectedVersion] of cases) {
		await withStage(async (stage) => {
			const calls: string[] = [];
			const operations = fixtureOperations(calls, { installPackage: async ({ stage: target }) => { calls.push("install"); await install(target); } });
			await assert.rejects(prepareBundledCandidate({ stage, expectedVersion: expectedVersion ?? PIN, operations }), rejectsWith("invalid-package"), label);
			assert.deepEqual(calls, ["install"], label);
		});
	}
});

test("a bin directory linked outside the package is rejected at install and after provisioning", async () => {
	const linkBinOutside = async (packageRoot: string, root: string) => {
		const outside = join(root, "outside-bin");
		await mkdir(outside, { recursive: true });
		await writeFile(join(outside, "gslite.mjs"), "export {};\n");
		await rm(join(packageRoot, "bin"), { recursive: true });
		await symlink(outside, join(packageRoot, "bin"), "junction");
	};
	for (const phase of ["install", "provision"] as const) {
		await withStage(async (stage, root) => {
			const calls: string[] = [];
			const defaults = fixtureOperations(calls);
			const operations = fixtureOperations(calls, phase === "install"
				? { installPackage: async (context) => { await defaults.installPackage(context); await linkBinOutside(candidateRoot(context.stage), root); } }
				: { provisionGentleAi: async (context) => { await defaults.provisionGentleAi(context); await linkBinOutside(context.packageRoot, root); } });
			await assert.rejects(prepareBundledCandidate({ stage, expectedVersion: PIN, operations }), rejectsWith("invalid-package"), phase);
			assert.deepEqual(calls, phase === "install" ? ["install"] : ["install", "provision"], phase);
		});
	}
});

test("a candidate linked outside the stage is rejected without loading it", async () => {
	await withStage(async (stage, root) => {
		const calls: string[] = [];
		const outside = join(root, "outside-gslite");
		// A complete valid package (with its bin entry), so the only reason it can be
		// rejected is that it resolves outside the stage, not a missing bin.
		await writeJson(join(outside, "package.json"), CANDIDATE);
		await mkdir(join(outside, "bin"), { recursive: true });
		await writeFile(join(outside, "bin", "gslite.mjs"), "export {};\n");
		const operations = fixtureOperations(calls, {
			installPackage: async ({ stage: target }) => {
				calls.push("install");
				await mkdir(join(target, "node_modules", "@zhalker"), { recursive: true });
				await symlink(outside, candidateRoot(target), "junction");
			},
		});
		await assert.rejects(prepareBundledCandidate({ stage, expectedVersion: PIN, operations }), (error: unknown) => {
			assert.ok(rejectsWith("invalid-package")(error));
			assert.match((error as Error).message, /resolves outside the staging directory/);
			return true;
		});
		assert.deepEqual(calls, ["install"]);
	});
});

test("dependencies must resolve inside the stage with the declared identity", async () => {
	const cases: Array<[string, (stage: string, root: string) => Promise<void>]> = [
		["resolvable only above the stage", async (stage, root) => {
			await installFixture(stage, CANDIDATE, false);
			await writeJson(join(stage, "node_modules", "peer-b", "package.json"), { name: "peer-b", version: "3.1.0" });
			await writeJson(join(root, "node_modules", "dep-a", "package.json"), { name: "dep-a", version: "1.0.0" });
		}],
		["wrong exact version", async (stage) => {
			await installFixture(stage);
			await writeJson(join(stage, "node_modules", "dep-a", "package.json"), { name: "dep-a", version: "1.0.1" });
		}],
		["below the declared minimum", async (stage) => {
			await installFixture(stage);
			await writeJson(join(stage, "node_modules", "peer-b", "package.json"), { name: "peer-b", version: "2.9.9" });
		}],
		["unsupported version range", (stage) => installFixture(stage, { ...CANDIDATE, dependencies: { "dep-a": "^1.0.0" } })],
		["foreign package identity", async (stage) => {
			await installFixture(stage);
			await writeJson(join(stage, "node_modules", "peer-b", "package.json"), { name: "other", version: "3.1.0" });
		}],
		["linked outside the stage", async (stage, root) => {
			await installFixture(stage);
			await rm(join(stage, "node_modules", "dep-a"), { recursive: true });
			await writeJson(join(root, "dep-a", "package.json"), { name: "dep-a", version: "1.0.0" });
			await symlink(join(root, "dep-a"), join(stage, "node_modules", "dep-a"), "junction");
		}],
	];
	for (const [label, install] of cases) {
		await withStage(async (stage, root) => {
			const calls: string[] = [];
			const operations = fixtureOperations(calls, { installPackage: async ({ stage: target }) => { calls.push("install"); await install(target, root); } });
			await assert.rejects(prepareBundledCandidate({ stage, expectedVersion: PIN, operations }), rejectsWith("invalid-dependency"), label);
			assert.deepEqual(calls, ["install"], label);
		});
	}
});

test("a dependency nested under the candidate's own node_modules is accepted", async () => {
	await withStage(async (stage) => {
		const calls: string[] = [];
		const operations = fixtureOperations(calls, {
			installPackage: async ({ stage: target }) => {
				calls.push("install");
				await installFixture(target, CANDIDATE, false);
				await writeJson(join(candidateRoot(target), "node_modules", "dep-a", "package.json"), { name: "dep-a", version: "1.0.0" });
				await writeJson(join(target, "node_modules", "peer-b", "package.json"), { name: "peer-b", version: "3.1.0" });
			},
		});
		const prepared = await prepareBundledCandidate({ stage, expectedVersion: PIN, operations });
		assert.equal(prepared.packageRoot, await realpath(candidateRoot(stage)));
	});
});

test("a failed Gentle AI provisioning command fails closed before verification", async () => {
	await withStage(async (stage) => {
		const calls: string[] = [];
		const operations = fixtureOperations(calls, { provisionGentleAi: async () => { calls.push("provision"); throw new Error("postinstall exit 1"); } });
		await assert.rejects(prepareBundledCandidate({ stage, expectedVersion: PIN, operations }), rejectsWith("gentle-ai-provision-failed"));
		assert.deepEqual(calls, ["install", "provision"]);
	});
});

test("a provisioned candidate whose package identity changed is rejected before verification", async () => {
	await withStage(async (stage) => {
		const calls: string[] = [];
		const operations = fixtureOperations(calls, {
			provisionGentleAi: async ({ packageRoot }) => { calls.push("provision"); await writeJson(join(packageRoot, "package.json"), { ...CANDIDATE, name: "@other/gslite" }); },
		});
		await assert.rejects(prepareBundledCandidate({ stage, expectedVersion: PIN, operations }), rejectsWith("invalid-package"));
		assert.deepEqual(calls, ["install", "provision"]);
	});
});

test("a provisioned candidate whose dependency was dropped is rejected before verification", async () => {
	await withStage(async (stage) => {
		const calls: string[] = [];
		const operations = fixtureOperations(calls, {
			provisionGentleAi: async ({ packageRoot, stage: target }) => {
				calls.push("provision");
				await mkdir(dirname(binaryPath(packageRoot)), { recursive: true });
				await writeFile(binaryPath(packageRoot), "binary");
				await rm(join(target, "node_modules", "dep-a"), { recursive: true });
			},
		});
		await assert.rejects(prepareBundledCandidate({ stage, expectedVersion: PIN, operations }), rejectsWith("invalid-dependency"));
		assert.deepEqual(calls, ["install", "provision"]);
	});
});

test("main prepares a candidate by building Gentle AI main instead of provisioning the release", async () => {
	await withStage(async (stage, root) => {
		const calls: string[] = [];
		const home = join(root, "home");
		await mkdir(home, { recursive: true });
		const commit = "a".repeat(40);
		const built = join(home, "main", "gentle-ai", commit, process.platform === "win32" ? "gentle-ai.exe" : "gentle-ai");
		await mkdir(dirname(built), { recursive: true });
		await writeFile(built, "main binary");
		if (process.platform !== "win32") await chmod(built, 0o755);
		const operations: BundledStageOperations = {
			kind: "main",
			home,
			gentleAiCommit: commit,
			platform: process.platform,
			installPackage: async ({ stage: target }: { stage: string }) => { calls.push("install"); await installFixture(target); },
			provisionGentleAi: async () => { calls.push("provision"); },
			buildGentleAiMain: async () => { calls.push("build"); return built; },
			verifyGentleAi: async () => { calls.push("verify"); return built; },
		};
		const prepared = await prepareBundledCandidate({ stage, expectedVersion: PIN, operations });
		const packageRoot = await realpath(candidateRoot(stage));
		assert.deepEqual(calls, ["install", "build", "verify"]);
		assert.equal(prepared.gentleAiKind, "main-build");
		assert.equal(prepared.gentleAiCommit, commit);
		assert.equal(prepared.gentleAiBinary, built);
		assert.equal(prepared.gentleAiBinarySha256, createHash("sha256").update("main binary").digest("hex"));
	});
});

test("the native Gentle AI binary must verify inside the candidate's runtime directory", async () => {
	const cases: Array<[string, Partial<BundledStageOperations>]> = [
		["verification failure", { verifyGentleAi: async () => { throw new Error("integrity mismatch"); } }],
		["binary missing after provisioning success", { provisionGentleAi: async () => {} }],
		["binary outside the runtime directory", { verifyGentleAi: async ({ packageRoot }) => join(packageRoot, "bin", "gslite.mjs") }],
		["relative binary path", { verifyGentleAi: async () => join(".gentle-ai", "v5.3.0", "gentle-ai.exe") }],
	];
	for (const [label, overrides] of cases) {
		await withStage(async (stage) => {
			await assert.rejects(prepareBundledCandidate({ stage, expectedVersion: PIN, operations: fixtureOperations([], overrides) }), rejectsWith("gentle-ai-invalid"), label);
		});
	}
});
