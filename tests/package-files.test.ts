import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { requiredPaths } from "../scripts/verify-package-files.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));

test("git-spec installs do not run the test suite or require pnpm through prepack", () => {
	const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
	assert.equal(manifest.scripts?.prepack, undefined, "no prepack lifecycle for git installs");
	assert.match(manifest.scripts?.prepublishOnly ?? "", /pnpm test/);
});

// prepublishOnly runs the check with plain `node`, and Node 23.0-23.5
// (inside engines >=22.19.0) cannot load TypeScript without a flag.
test("the package check runs on a Node without TypeScript type stripping", async () => {
	const result = spawnSync(process.execPath, ["--no-experimental-strip-types", "scripts/verify-package-files.mjs"], { cwd: root, encoding: "utf8" });
	assert.equal(result.stderr, "");
	assert.equal(result.status, 0);
	assert.match(result.stdout, /^gentle-pi package resource check passed/);
});

test("the package check no longer requires the removed voice command, its modules or the worker script", () => {
	const voice = ["extensions/gentle-voice.ts", "lib/voice-command.ts", "lib/voice-session.ts", "lib/voice-ui.ts", "scripts/voice-worker.cjs", "docs/voice.md"];
	for (const path of voice) assert.equal(requiredPaths.includes(path), false, `${path} is not required`);
});


