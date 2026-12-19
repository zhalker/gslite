import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { activateBundledVersion, resolveBundledVersion } from "../lib/gslite-bundled-store.ts";

test("a candidate is activated only after verification succeeds", async () => {
	const home = await mkdtemp(join(tmpdir(), "gslite-store-test-"));
	try {
		const versions = join(home, "gslite", "versions");
		await mkdir(join(versions, "old"), { recursive: true });
		await mkdir(join(versions, "new"), { recursive: true });
		await writeFile(join(versions, "old", "marker"), "old");
		await writeFile(join(versions, "new", "marker"), "new");
		const verified: string[] = [];
		const verify = async (directory: string) => { verified.push(directory); };
		await activateBundledVersion(home, "old", verify);
		await assert.rejects(activateBundledVersion(home, "new", async () => { throw new Error("verification failed"); }), /verification failed/);
		assert.equal(await resolveBundledVersion(home), join(versions, "old"));
		await activateBundledVersion(home, "new", verify);
		assert.equal(await resolveBundledVersion(home), join(versions, "new"));
		assert.deepEqual(verified, [join(versions, "old"), join(versions, "new")]);
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});

async function storeWithVersions(...ids: string[]): Promise<string> {
	const home = await mkdtemp(join(tmpdir(), "gslite-store-test-"));
	for (const id of ids) await mkdir(join(home, "gslite", "versions", id), { recursive: true });
	return home;
}

function gate() {
	let open!: () => void;
	const opened = new Promise<void>((resolve) => { open = resolve; });
	return { open, opened };
}

const lockPath = (home: string) => join(home, "gslite", "activation.lock");

test("an overlapping activation is rejected while the first one is verifying", async () => {
	const home = await storeWithVersions("old", "new", "other");
	try {
		const versions = join(home, "gslite", "versions");
		await activateBundledVersion(home, "old", async () => {});
		const entered = gate();
		const release = gate();
		const first = activateBundledVersion(home, "new", async () => {
			entered.open();
			await release.opened;
		});
		await entered.opened;
		let secondVerified = false;
		await assert.rejects(
			activateBundledVersion(home, "other", async () => { secondVerified = true; }),
			/bundled activation lock is held/,
		);
		assert.equal(secondVerified, false);
		assert.equal(await resolveBundledVersion(home), join(versions, "old"));
		release.open();
		await first;
		assert.equal(await resolveBundledVersion(home), join(versions, "new"));
		await assert.rejects(readFile(lockPath(home)), { code: "ENOENT" });
		await activateBundledVersion(home, "other", async () => {});
		assert.equal(await resolveBundledVersion(home), join(versions, "other"));
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});

test("an existing unknown lock fails closed and is never removed", async () => {
	const home = await storeWithVersions("old", "new");
	try {
		await activateBundledVersion(home, "old", async () => {});
		await writeFile(lockPath(home), "left by a crashed activation");
		let verified = false;
		await assert.rejects(activateBundledVersion(home, "new", async () => { verified = true; }), /bundled activation lock is held/);
		assert.equal(verified, false);
		assert.equal(await readFile(lockPath(home), "utf8"), "left by a crashed activation");
		assert.equal(await resolveBundledVersion(home), join(home, "gslite", "versions", "old"));
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});

test("a failed activation releases its lock and leaves the active version", async () => {
	const home = await storeWithVersions("old", "new");
	try {
		await activateBundledVersion(home, "old", async () => {});
		await assert.rejects(activateBundledVersion(home, "new", async () => { throw new Error("verification failed"); }), /verification failed/);
		await assert.rejects(activateBundledVersion(home, "missing", async () => {}), { code: "ENOENT" });
		await assert.rejects(readFile(lockPath(home)), { code: "ENOENT" });
		assert.equal(await resolveBundledVersion(home), join(home, "gslite", "versions", "old"));
		assert.deepEqual((await readdir(join(home, "gslite"))).sort(), ["current.json", "versions"]);
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});

test("a lock cleanup problem after the switch is reported without failing the activation", async () => {
	const home = await storeWithVersions("old", "new");
	try {
		await activateBundledVersion(home, "old", async () => {});
		// The verify callback is trusted code; here it replaces the lock to simulate a release that cannot be proven safe.
		const result = await activateBundledVersion(home, "new", async () => { await writeFile(lockPath(home), "replaced"); });
		assert.equal(await resolveBundledVersion(home), join(home, "gslite", "versions", "new"));
		assert.equal(result.directory, join(home, "gslite", "versions", "new"));
		assert.equal(result.cleanupIssues.length, 1);
		assert.match(result.cleanupIssues[0], /activation lock was not released/);
		assert.equal(await readFile(lockPath(home), "utf8"), "replaced");
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});

test("invalid version identifiers do not change the active version", async () => {
	const home = await mkdtemp(join(tmpdir(), "gslite-store-test-"));
	try {
		await mkdir(join(home, "gslite", "versions", "old"), { recursive: true });
		await activateBundledVersion(home, "old", async () => {});
		await assert.rejects(activateBundledVersion(home, "../elsewhere", async () => {}), /invalid/i);
		assert.equal(await resolveBundledVersion(home), join(home, "gslite", "versions", "old"));
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});
