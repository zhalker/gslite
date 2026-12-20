import assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test, { type TestContext } from "node:test";
import { bundledDispatcherSource } from "../lib/gslite-bundled-launcher.ts";
import { applyPathEntry, planPathEntry, revertPathEntry, type PathEntryFs, type PathEntryReceipt } from "../lib/gslite-path-entry.ts";

function fixture(t: TestContext, prefix: string) {
	const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
	t.after(() => fs.rmSync(home, { recursive: true, force: true }));
	const env: NodeJS.ProcessEnv = {
		HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
		TEMP: home, TMP: home, TMPDIR: home, PATH: "", SHELL: "/bin/bash",
	};
	for (const key of ["SystemRoot", "SYSTEMROOT", "windir"]) if (process.env[key]) env[key] = process.env[key];
	return { home, env };
}

test("inherited marker cannot impersonate owned wrapper", t => {
	const { home, env } = fixture(t, "gslite-provenance-");
	const bin = path.join(home, "bin"); fs.mkdirSync(bin);
	const entry = path.join(home, "gslite", "versions", "v1", "payload", "node_modules", "@zhalker", "gslite", "bin", "gslite.mjs");
	fs.mkdirSync(path.dirname(entry), { recursive: true });
	fs.writeFileSync(entry, `// GSLite owned-launcher evidence consumer v1.\nconsole.log(globalThis[Symbol.for("gslite.owned-launcher/v1")] ? "evidence" : "none");\n`);
	fs.writeFileSync(path.join(home, "gslite", "current.json"), JSON.stringify({ schema: "gslite.bundled-current/v1", version: "v1" }));
	const dispatcher = path.join(bin, "gslite-dispatch.mjs");
	fs.writeFileSync(dispatcher, bundledDispatcherSource(home));
	const result = spawnSync(process.execPath, [dispatcher], { cwd: home, encoding: "utf8", timeout: 20_000, env: { ...env, GSLITE_OWNED_LAUNCHER: dispatcher } });
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stderr, "");
	assert.equal(result.stdout.trim(), "none");
});

test("receipt failure restores profile byte for byte", t => {
	const { home, env } = fixture(t, "gslite-path-probe-");
	const profile = path.join(home, ".bashrc");
	fs.writeFileSync(profile, "existing without newline");
	const plan = planPathEntry({ platform: "linux", env: { ...env, PATH: "/usr/bin" }, homeDir: home, binDir: "/owned/bin" });
	assert.equal(plan.kind, "profile");
	const io: PathEntryFs = { ...fs, mkdirSync(dir, options) {
		if (dir === path.join(home, "gslite")) throw new Error("receipt failure");
		return fs.mkdirSync(dir, options);
	} };
	assert.throws(() => applyPathEntry(plan, { home, fs: io }), /receipt failure/);
	assert.equal(fs.readFileSync(profile, "utf8"), "existing without newline");
	assert.equal(fs.existsSync(path.join(home, "gslite", "path-entry.json")), false);
});

for (const original of [undefined, "", "existing without newline", "existing with newline\n", "existing CRLF\r\n", "existing final CR\r"]) {
	test(`normal profile revert restores original bytes: ${JSON.stringify(original)}`, t => {
		const { home, env } = fixture(t, "gslite-profile-revert-");
		const profile = path.join(home, ".bashrc");
		if (original !== undefined) fs.writeFileSync(profile, original);
		const plan = planPathEntry({ platform: "linux", env, homeDir: home, binDir: "/owned/bin" });
		assert.equal(plan.kind, "profile");
		const applied = applyPathEntry(plan, { home });
		assert.equal(applied.status, "changed");
		if (applied.status !== "changed") assert.fail("profile was not applied");
		// Use the persisted public receipt, not in-memory-only rollback metadata.
		const receipt: PathEntryReceipt = JSON.parse(fs.readFileSync(path.join(home, "gslite", "path-entry.json"), "utf8"));
		assert.deepEqual(receipt, applied.receipt);
		assert.deepEqual(revertPathEntry(receipt, {}), { status: "removed" });
		if (original === undefined) assert.equal(fs.existsSync(profile), false);
		else assert.deepEqual(fs.readFileSync(profile), Buffer.from(original));
	});
}

