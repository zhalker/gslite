import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, sep } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// scripts/copy-scratch.mjs completes a verifier's non-Git scratch copy on Git Bash for Windows, where tar
// types each link by what exists when it is created. Every fixture lives in a fresh OS temp root; the
// helper may change only `<scratch>/work`, so each test also proves the rest of the root is untouched.
const HELPER = fileURLToPath(new URL("../scripts/copy-scratch.mjs", import.meta.url));
const win32 = process.platform === "win32";
// The filesystem root is never strictly below any directory, so it lies outside every accepted temp root
// wherever the checkout lives (the helper reads nothing there before refusing it).
const NOT_TEMP = parse(tmpdir()).root;

// Every path under a root with its type and content or link target, never following links.
function treeSnapshot(root: string, prefix = ""): string[] {
	return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
		const path = join(root, entry.name);
		const key = `${prefix}${entry.name}`;
		if (entry.isSymbolicLink()) return [`${key} -> ${readlinkSync(path)}`];
		if (entry.isDirectory()) return [`${key}/`, ...treeSnapshot(path, `${key}/`)];
		return [`${key} = ${readFileSync(path, "utf8")}`];
	}).sort();
}

interface Fixture { root: string; work: string; outside: string; outsideBefore: string[] }

function withFixture(run: (fixture: Fixture) => void): void {
	const root = mkdtempSync(join(tmpdir(), "copy-scratch-"));
	try {
		// mkdtemp makes the scratch the way mktemp -d does: owned by the caller, writable by nobody else.
		const work = join(mkdtempSync(join(root, "s-")), "work");
		mkdirSync(work);
		const outside = join(root, "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "user-data.txt"), "user\n");
		run({ root, work, outside, outsideBefore: treeSnapshot(outside) });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

const runHelper = (args: string[], env: NodeJS.ProcessEnv = process.env, execArgv: string[] = []) =>
	spawnSync(process.execPath, [...execArgv, HELPER, ...args], { encoding: "utf8", env, timeout: 30_000 });

// Git Bash's tar leaves a link created before its target directory as a file link; on Windows "file" makes
// exactly that, elsewhere the type is ignored and the link is already correct.
const tarLink = (target: string, path: string) => symlinkSync(target, path, "file");
const resolvesToDirectory = (path: string) => { try { return statSync(path).isDirectory(); } catch { return false; } };

test("copy-scratch repairs relative directory link chains and keeps file, dangling and cyclic links", () => {
	withFixture(({ work, outside, outsideBefore }) => {
		mkdirSync(join(work, "z-target"));
		writeFileSync(join(work, "z-target", "value.txt"), "value\n");
		mkdirSync(join(work, "sub"));
		const chain = ["chain1", "chain2", "chain3", "chain4"];
		chain.forEach((name, index) => tarLink(chain[index + 1] ?? "z-target", join(work, name)));
		tarLink("../z-target", join(work, "sub", "up"));
		symlinkSync("z-target/value.txt", join(work, "file-link"), "file");
		symlinkSync("missing.txt", join(work, "dangling"), "file");
		symlinkSync("cyc2", join(work, "cyc1"), "file");
		symlinkSync("cyc1", join(work, "cyc2"), "file");
		const directoryLinks = [...chain, join("sub", "up")];
		const targets = Object.fromEntries([...directoryLinks, "file-link", "dangling", "cyc1", "cyc2"].map((link) => [link, readlinkSync(join(work, link))]));
		if (win32) assert.equal(resolvesToDirectory(join(work, "chain1")), false, "fixture reproduces the broken file link");
		const result = runHelper(["links", work]);
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.stderr, "");
		assert.deepEqual(JSON.parse(result.stdout), { links: 9, repaired: win32 ? 5 : 0 });
		for (const link of directoryLinks) {
			assert.ok(lstatSync(join(work, link)).isSymbolicLink(), `${link} stays a symlink`);
			assert.equal(readlinkSync(join(work, link)), targets[link], `${link} keeps its target`);
			// Windows follows a file link to a directory as a middle path component, but not the link itself.
			assert.ok(resolvesToDirectory(join(work, link)), `${link} itself resolves to a directory`);
			assert.equal(readFileSync(join(work, link, "value.txt"), "utf8"), "value\n", `${link} resolves to the directory`);
		}
		assert.equal(readFileSync(join(work, "file-link"), "utf8"), "value\n");
		for (const link of ["file-link", "dangling", "cyc1", "cyc2"]) assert.equal(readlinkSync(join(work, link)), targets[link], `${link} is unchanged`);
		assert.deepEqual(treeSnapshot(outside), outsideBefore);
	});
});

// A chain longer than the hop limit can be neither typed nor proven to stay inside the copy, so it fails the
// copy before any link changes instead of passing as a dangling link (Windows follows up to 63 reparse points).
const chainOf = (work: string, length: number) => {
	mkdirSync(join(work, "z-target"));
	writeFileSync(join(work, "z-target", "value.txt"), "value\n");
	const names = Array.from({ length }, (_, index) => `chain${String(index + 1).padStart(2, "0")}`);
	names.forEach((name, index) => tarLink(names[index + 1] ?? "z-target", join(work, name)));
	return names;
};

test("copy-scratch fails before changing anything on a link chain longer than the hop limit", () => {
	withFixture(({ work, outside, outsideBefore }) => {
		chainOf(work, 41);
		const before = treeSnapshot(work);
		const result = runHelper(["links", work]);
		assert.equal(result.status, 1, result.stdout);
		assert.equal(result.stderr, "copy-scratch: symlink chains exceed the 40-hop limit: chain01\n");
		assert.equal(result.stdout, "");
		assert.deepEqual(treeSnapshot(work), before, "a hop-limit failure changes nothing in the copy");
		if (win32) assert.equal(resolvesToDirectory(join(work, "chain02")), false, "no link is repaired before the failure");
		assert.deepEqual(treeSnapshot(outside), outsideBefore);
	});
});

test("copy-scratch still repairs a chain of exactly the hop limit", { skip: !win32 && "only Windows repairs links; POSIX kernels cap chains at their own limit (macOS: 32)" }, () => {
	withFixture(({ work, outside, outsideBefore }) => {
		const names = chainOf(work, 40);
		assert.equal(resolvesToDirectory(join(work, "chain01")), false, "fixture reproduces the broken file link");
		const result = runHelper(["links", work]);
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.stderr, "");
		assert.deepEqual(JSON.parse(result.stdout), { links: 40, repaired: 40 });
		for (const [index, name] of names.entries()) {
			assert.equal(readlinkSync(join(work, name)), names[index + 1] ?? "z-target", `${name} keeps its target`);
			assert.ok(resolvesToDirectory(join(work, name)), `${name} itself resolves to a directory`);
		}
		assert.equal(readFileSync(join(work, "chain01", "value.txt"), "utf8"), "value\n");
		assert.deepEqual(treeSnapshot(outside), outsideBefore);
	});
});

// Each refused link would let a probe reach the workspace or the real filesystem. The helper analyses
// every link before changing any, so a refusal leaves the copy exactly as tar left it.
for (const [label, build, expected] of [
	["absolute target", (work: string, outside: string) => symlinkSync(outside, join(work, "leak"), "dir"), /leak \(absolute target\)/],
	["directory junction", (work: string, outside: string) => symlinkSync(outside, join(work, "leak"), "junction"), /leak \(absolute target\)/],
	["relative target leaving the copy", (work: string) => symlinkSync(join("..", "..", "outside"), join(work, "leak"), "dir"), /leak \(escapes the copy\)/],
	// Literal targets: path.join would collapse `up/..` to `.` before the link is made.
	["chain leaving the copy through a link (physical model)", (work: string) => {
		mkdirSync(join(work, "a", "b"), { recursive: true });
		symlinkSync("..", join(work, "a", "b", "up"), "dir");
		symlinkSync(["a", "b", "up", "..", "..", ".."].join(sep), join(work, "leak"), "dir");
	}, /leak \(escapes the copy\)/],
	["chain leaving the copy once `..` collapses (Windows lexical model)", (work: string) => {
		mkdirSync(join(work, "x", "y", "z"), { recursive: true });
		symlinkSync(join("x", "y", "z"), join(work, "deep"), "dir");
		symlinkSync(["deep", "..", "..", ".."].join(sep), join(work, "leak"), "dir");
	}, /leak \(escapes the copy\)/],
	["parent directory replaced by a link to outside", (work: string, outside: string) => {
		symlinkSync(outside, join(work, "parent"), "dir");
	}, /parent \(absolute target\)/],
] as const) {
	test(`copy-scratch refuses a ${label} and changes nothing`, () => {
		withFixture(({ work, outside, outsideBefore }) => {
			mkdirSync(join(work, "z-target"));
			tarLink("z-target", join(work, "pending"));
			build(work, outside);
			const before = treeSnapshot(work);
			const result = runHelper(["links", work]);
			assert.equal(result.status, 1, result.stdout);
			assert.match(result.stderr, /^copy-scratch: refused symlinks that leave the copy: /);
			assert.match(result.stderr, expected);
			assert.equal(result.stdout, "");
			assert.deepEqual(treeSnapshot(work), before, "a refusal changes nothing in the copy");
			if (win32) assert.equal(resolvesToDirectory(join(work, "pending")), false, "no link is repaired before a refusal");
			assert.deepEqual(treeSnapshot(outside), outsideBefore, "nothing outside the copy changes");
			assert.deepEqual(readdirSync(outside), ["user-data.txt"]);
		});
	});
}

test("copy-scratch rejects a missing, relative, misnamed, linked or out-of-temp work directory before reading it", () => {
	withFixture(({ root, work, outside, outsideBefore }) => {
		mkdirSync(join(work, "z-target"));
		tarLink("z-target", join(work, "pending"));
		const other = join(root, "elsewhere", "work");
		mkdirSync(join(root, "elsewhere"));
		symlinkSync(work, other, "junction");
		const narrowTemp = join(root, "narrow-temp");
		mkdirSync(narrowTemp);
		const before = treeSnapshot(root);
		const usage = /^copy-scratch: usage: copy-scratch\.mjs check <scratch> \| links <scratch>\/work$/m;
		const cases: [string, string[], RegExp, NodeJS.ProcessEnv?][] = [
			["no argument", [], usage],
			["bare path (old form)", [work], usage],
			["unknown mode", ["repair", work], usage],
			["two paths", ["links", work, work], usage],
			["relative path", ["links", join("s-relative", "work")], /scratch must be an absolute path/],
			["misnamed directory", ["links", join(work, "z-target")], /links needs the <scratch>\/work directory/],
			["work is a link", ["links", other], /work must be a real directory, not a link/],
			["missing directory", ["links", join(root, "missing", "work")], /scratch must be an existing directory/],
			["scratch outside the system temp directory", ["links", join(NOT_TEMP, "work")], /scratch must be under the system temp directory/],
		];
		// Node's Windows tmpdir() follows TEMP/TMP; POSIX always also accepts /tmp and /var/tmp, so a narrowed
		// temp directory excludes this fixture only on Windows.
		if (win32) {
			cases.push(["scratch outside a narrowed system temp directory", ["links", work], /under the system temp directory/, { ...process.env, TEMP: narrowTemp, TMP: narrowTemp }]);
		}
		for (const [label, args, expected, env] of cases) {
			const result = runHelper(args, env);
			assert.equal(result.status, 1, `${label}: ${result.stdout}`);
			assert.match(result.stderr, expected, label);
			assert.equal(result.stdout, "", label);
			assert.deepEqual(treeSnapshot(root), before, `${label}: nothing changes`);
		}
		if (win32) assert.equal(resolvesToDirectory(join(work, "pending")), false);
		assert.deepEqual(treeSnapshot(outside), outsideBefore);
	});
});

// Windows can transiently report ENOENT while another process holds the directory; a bounded retry keeps a
// healthy fresh scratch accepted, while a truly missing path still fails closed with the exact path and code.
test("copy-scratch retries a transient Windows lstat failure and still validates the path", { skip: !win32 && "the retry is Windows-only" }, () => {
	withFixture(({ root }) => {
		const scratch = mkdtempSync(join(root, "s-"));
		const preload = join(root, "flaky-lstat.mjs");
		writeFileSync(preload, 'import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module"; const real = fs.lstatSync; let left = 2; fs.lstatSync = (...args) => { if (left > 0) { left--; const error = new Error("transient"); error.code = "ENOENT"; throw error; } return real(...args); }; syncBuiltinESMExports();\n');
		const result = runHelper(["check", scratch], process.env, ["--import", pathToFileURL(preload).href]);
		assert.equal(result.status, 0, result.stderr);
	});
});

// A failure partway through the repair (here an injected symlinkSync error after the first unlink) exits
// non-zero, so the Bash copy command stops before probes; the damage stays inside the copy.
test("copy-scratch exits non-zero when a repair fails partway and touches nothing outside the copy", { skip: !win32 && "only Windows repairs links; elsewhere every fixture link already resolves" }, () => {
	withFixture(({ root, work, outside, outsideBefore }) => {
		mkdirSync(join(work, "z-target"));
		tarLink("z-target", join(work, "first"));
		tarLink("z-target", join(work, "second"));
		const preload = join(root, "fail-symlink.mjs");
		writeFileSync(preload, 'import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module"; fs.symlinkSync = () => { throw new Error("injected symlink failure"); }; syncBuiltinESMExports();\n');
		const result = runHelper(["links", work], process.env, ["--import", pathToFileURL(preload).href]);
		assert.equal(result.status, 1, result.stdout);
		assert.equal(result.stderr, "copy-scratch: injected symlink failure\n");
		assert.equal(result.stdout, "");
		const remaining = readdirSync(work).sort();
		assert.ok(remaining.includes("z-target") && remaining.length === 2, `exactly one link was removed before the failure: ${remaining.join(",")}`);
		assert.deepEqual(treeSnapshot(outside), outsideBefore);
	});
});

// `check` runs before any write: it accepts only a fresh real directory below the system temp directory,
// reached without links below that directory, and reads nothing else; it creates nothing.
test("copy-scratch check accepts a fresh temp scratch and refuses every other location without writing", () => {
	withFixture(({ root, outside, outsideBefore }) => {
		const fresh = mkdtempSync(join(root, "fresh-"));
		const accepted = runHelper(["check", fresh]);
		assert.equal(accepted.status, 0, accepted.stderr);
		assert.equal(accepted.stdout, "");
		assert.equal(accepted.stderr, "");
		assert.deepEqual(readdirSync(fresh), [], "check creates nothing");
		const real = join(root, "real");
		mkdirSync(join(real, "child"), { recursive: true });
		symlinkSync(real, join(root, "via-link"), "junction");
		const occupied = mkdtempSync(join(root, "occupied-"));
		symlinkSync(outside, join(occupied, "work"), "junction");
		writeFileSync(join(root, "a-file"), "file\n");
		const before = treeSnapshot(root);
		const cases: [string, string, RegExp][] = [
			["relative", "fresh", /scratch must be an absolute path/],
			["dot segments", `${fresh}${sep}..${sep}${fresh.split(sep).at(-1)}`, /scratch must not contain \. or \.\. segments/],
			["not empty", root, /scratch must be a fresh empty directory/],
			["outside the system temp directory", NOT_TEMP, /scratch must be under the system temp directory/],
			["the system temp directory itself", win32 ? tmpdir() : "/tmp", /scratch must be under the system temp directory/],
			["reached through a link", join(root, "via-link", "child"), /scratch must not pass through a link below the temp directory/],
			["itself a link", join(root, "via-link"), /scratch must not pass through a link below the temp directory/],
			["missing", join(root, "missing"), /scratch must be an existing directory \(.*[\\/]missing: ENOENT\)/],
			["a file", join(root, "a-file"), /scratch must be an existing directory \(.*[\\/]a-file: not a directory\)/],
			["already holding work", occupied, /scratch already has a work entry/],
		];
		for (const [label, scratchArg, expected] of cases) {
			const result = runHelper(["check", scratchArg]);
			assert.equal(result.status, 1, `${label}: ${result.stdout}`);
			assert.match(result.stderr, expected, label);
			assert.equal(result.stdout, "", label);
			assert.deepEqual(treeSnapshot(root), before, `${label}: nothing changes`);
		}
		assert.deepEqual(treeSnapshot(outside), outsideBefore);
	});
});

test("the runner exposes copy-scratch to the verifier next to the preparer and probe runner", () => {
	const runner = readFileSync(fileURLToPath(new URL("../lib/agents-runner.ts", import.meta.url)), "utf8");
	assert.match(runner, /env\.GENTLE_PI_VERIFIER_COPY_SCRATCH = fileURLToPath\(new URL\("\.\.\/scripts\/copy-scratch\.mjs", import\.meta\.url\)\);/);
	assert.match(runner, /delete env\.GENTLE_PI_VERIFIER_COPY_SCRATCH;/);
	const verify = readFileSync(fileURLToPath(new URL("../assets/agents/gentle-ai-verify.md", import.meta.url)), "utf8");
	assert.ok(verify.includes('node "${GENTLE_PI_VERIFIER_COPY_SCRATCH:?}" check "$s" && mkdir "$s/work"'), "the copy command checks the scratch before its first write");
	assert.ok(verify.includes('node "${GENTLE_PI_VERIFIER_COPY_SCRATCH:?}" links "$s/work"'), "the Windows copy runs the link step");
});
