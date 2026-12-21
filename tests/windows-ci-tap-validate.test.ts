import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { canonicalPath, parseTap, validateTap } from "../scripts/windows-ci-tap-validate.mjs";

const CLI = join(import.meta.dirname, "..", "scripts", "windows-ci-tap-validate.mjs");
const ROOT = join(import.meta.dirname, "..");

// Run real Node --test on a synthetic file and return its TAP + exit code.
function runNodeTap(contents, name) {
	const dir = mkdtempSync(join(tmpdir(), "gslite-tap-validate-"));
	const file = join(dir, name);
	writeFileSync(file, contents, "utf8");
	try {
		const childEnv = { ...process.env };
		delete childEnv.NODE_TEST_CONTEXT;
		let tap = "";
		let exit = 0;
		try {
			tap = execFileSync(process.execPath, ["--experimental-strip-types", "--test", "--test-reporter=tap", file], { encoding: "utf8", cwd: dir, env: childEnv }).toString();
		} catch (e) {
			exit = typeof e.status === "number" ? e.status : 1;
			tap = e.stdout ? e.stdout.toString() : "";
		}
		return { tap, exit, file };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function runCliAt(cliPath, args) {
	const r = spawnSync(process.execPath, [cliPath, ...args], { encoding: "utf8" });
	return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function runCli(args) {
	return runCliAt(CLI, args);
}

function writeTapFile(tap) {
	const dir = mkdtempSync(join(tmpdir(), "gslite-tap-cli-"));
	const tapPath = join(dir, "result.tap");
	writeFileSync(tapPath, tap, "utf8");
	return { dir, tapPath };
}

const CASES = {
	pass: 'import test from "node:test";\ntest("real one", () => {});\ntest("real two", () => {});\n',
	nested: 'import test from "node:test";\ntest("outer", async (t) => { await t.test("inner a", () => {}); await t.test("inner b", () => {}); });\n',
	skip: 'import test from "node:test";\ntest("real pass", () => {});\ntest("skipped", { skip: true }, () => {});\n',
	skipReason: 'import test from "node:test";\ntest("skip reason", (t) => { t.skip("os.tmpdir() reads TMP/TEMP differently on Windows"); });\ntest("real pass", () => {});\n',
	fail: 'import test from "node:test";\ntest("boom", () => { throw new Error("x"); });\n',
	empty: "",
	exit0: "process.exit(0);\n",
	todo: 'import test from "node:test";\ntest("todo case", { todo: true }, () => { throw new Error("expected"); });\n',
	describe: 'import { describe, it } from "node:test";\ndescribe("suite", () => { it("a", () => {}); it("b", () => {}); });\n',
	describeSkip: 'import { describe, it } from "node:test";\ndescribe("suite", () => { it("a", () => {}); it.skip("skipped b", () => {}); });\n',
};

const SUMMARY = "# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1\n";

test("parser rejects the file-level wrapper Node emits for an empty file", () => {
	const { tap, exit, file } = runNodeTap(CASES.empty, "empty.test.ts");
	const r = validateTap(tap, { file, exitCode: exit });
	assert.equal(r.ok, false);
	assert.match(r.problems.join("; "), /file-level wrapper only/);
});

test("parser rejects the file-level wrapper Node emits for process.exit(0)", () => {
	const { tap, exit, file } = runNodeTap(CASES.exit0, "exit0.test.ts");
	const r = validateTap(tap, { file, exitCode: exit });
	assert.equal(r.ok, false);
	assert.match(r.problems.join("; "), /file-level wrapper only/);
});

test("parser accepts genuine passing tests", () => {
	const { tap, exit, file } = runNodeTap(CASES.pass, "pass.test.ts");
	assert.deepEqual(validateTap(tap, { file, exitCode: exit }).problems, []);
});

test("parser accepts nested subtests", () => {
	const { tap, exit, file } = runNodeTap(CASES.nested, "nested.test.ts");
	assert.deepEqual(validateTap(tap, { file, exitCode: exit }).problems, []);
});

test("parser accepts a skip alongside a real pass", () => {
	const { tap, exit, file } = runNodeTap(CASES.skip, "skip.test.ts");
	assert.deepEqual(validateTap(tap, { file, exitCode: exit }).problems, []);
});

test("parser accepts a skip with a reason (directive text follows # SKIP)", () => {
	const { tap, exit, file } = runNodeTap(CASES.skipReason, "skip-reason.test.ts");
	assert.equal(exit, 0);
	const r = validateTap(tap, { file, exitCode: exit });
	assert.deepEqual(r.problems, [], `got: ${r.problems.join("; ")}`);
});

test("parser accepts a describe/it suite (suite wrapper is not a test)", () => {
	const { tap, exit, file } = runNodeTap(CASES.describe, "describe.test.ts");
	assert.equal(exit, 0);
	const r = validateTap(tap, { file, exitCode: exit });
	assert.deepEqual(r.problems, [], `got: ${r.problems.join("; ")}`);
});

test("parser accepts a describe suite with a nested skip", () => {
	const { tap, exit, file } = runNodeTap(CASES.describeSkip, "describe-skip.test.ts");
	assert.equal(exit, 0);
	const r = validateTap(tap, { file, exitCode: exit });
	assert.deepEqual(r.problems, [], `got: ${r.problems.join("; ")}`);
});

test("parser rejects a failing test and a nonzero exit", () => {
	const { tap, exit, file } = runNodeTap(CASES.fail, "fail.test.ts");
	const r = validateTap(tap, { file, exitCode: exit });
	assert.equal(r.ok, false);
	assert.match(r.problems.join("; "), /failures present|node exited with code/);
});

test("parser rejects a todo test (todo is a gate failure)", () => {
	const { tap, exit, file } = runNodeTap(CASES.todo, "todo.test.ts");
	const r = validateTap(tap, { file, exitCode: exit });
	assert.equal(r.ok, false);
	assert.match(r.problems.join("; "), /todos present \(1\)/);
});

test("parser ignores a mid-stream '# fail 1' comment and trusts only the final summary", () => {
	const spoof = "TAP version 13\n# fail 1\n# Subtest: passes\nok 1 - passes\n  ---\n  duration_ms: 1\n  type: 'test'\n  ...\n1..1\n" + SUMMARY;
	assert.equal(validateTap(spoof, { file: "tests/spoof.test.ts", exitCode: 0 }).ok, true);
});

test("parser rejects a forged summary that hides a todo", () => {
	const forged = "TAP version 13\n# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# Subtest: todo\nnot ok 1 - todo # TODO\n  ---\n  duration_ms: 1\n  type: 'test'\n  ...\n1..1\n# tests 1\n# suites 0\n# pass 0\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 1\n# duration_ms 1\n";
	const r = validateTap(forged, { file: "tests/todo-forged.test.ts", exitCode: 0 });
	assert.equal(r.ok, false);
	assert.match(r.problems.join("; "), /todos present \(1\)/);
});

test("parser rejects a duplicate top-level plan", () => {
	const dup = "TAP version 13\nok 1 - a\n  ---\n  duration_ms: 1\n  type: 'test'\n  ...\n1..1\n1..1\n" + SUMMARY;
	assert.match(validateTap(dup, { file: "tests/x.test.ts", exitCode: 0 }).problems.join("; "), /duplicate top-level TAP plan/);
});

test("parser rejects out-of-order result IDs", () => {
	const ooo = "TAP version 13\nok 2 - b\n  ---\n  duration_ms: 1\n  type: 'test'\n  ...\nok 1 - a\n  ---\n  duration_ms: 1\n  type: 'test'\n  ...\n1..2\n# tests 2\n# suites 0\n# pass 2\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1\n";
	const r = validateTap(ooo, { file: "tests/x.test.ts", exitCode: 0 });
	assert.equal(r.ok, false);
	assert.match(r.problems.join("; "), /not sequential/);
});

test("parser rejects a forged SKIP marker that the summary does not count", () => {
	const skipMismatch = "TAP version 13\nok 1 - x # SKIP\n  ---\n  duration_ms: 1\n  type: 'test'\n  ...\n1..1\n" + SUMMARY;
	const r = validateTap(skipMismatch, { file: "tests/x.test.ts", exitCode: 0 });
	assert.equal(r.ok, false);
	assert.match(r.problems.join("; "), /skip markers 1 != # skipped 0/);
});

test("parser rejects a forged nested not-ok with a clean summary", () => {
	const forged = "TAP version 13\n# Subtest: suite\n    not ok 1 - inner\n      ---\n      duration_ms: 1\n      type: 'test'\n      ...\n    1..1\nok 1 - suite\n  ---\n  duration_ms: 1\n  type: 'suite'\n  ...\n1..1\n# tests 1\n# suites 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1\n";
	const r = validateTap(forged, { file: "tests/x.test.ts", exitCode: 0 });
	assert.equal(r.ok, false);
	assert.match(r.problems.join("; "), /fail markers 1 != # fail 0/, `got: ${r.problems.join("; ")}`);
});

test("parser rejects a suite with missing children (claimed tests exceed markers)", () => {
	const missing = "TAP version 13\nok 1 - suite\n  ---\n  duration_ms: 1\n  type: 'suite'\n  ...\n1..1\n# tests 2\n# suites 1\n# pass 2\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1\n";
	const r = validateTap(missing, { file: "tests/x.test.ts", exitCode: 0 });
	assert.equal(r.ok, false);
	assert.match(r.problems.join("; "), /test marker count 0 does not match # tests 2/, `got: ${r.problems.join("; ")}`);
});

test("parser rejects truncated output without a final summary", () => {
	const r = validateTap("TAP version 13\nok 1 - x\n1..1\n", { file: "tests/x.test.ts", exitCode: 0 });
	assert.equal(r.ok, false);
	assert.match(r.problems.join("; "), /missing or malformed final TAP summary block/);
});

test("canonicalPath treats both separators and case as the same file", () => {
	assert.equal(canonicalPath("tests/empty.test.ts"), canonicalPath("tests\\empty.test.ts"));
	assert.equal(canonicalPath("tests/empty.test.ts"), canonicalPath("tests/EMPTY.test.ts"));
});

test("parseTap finds the top-level plan, summary, and test/suite markers", () => {
	const { tap } = runNodeTap(CASES.describe, "describe.test.ts");
	const p = parseTap(tap);
	assert.equal(p.version, true);
	assert.equal(p.topLevelPlan, 1);
	assert.equal(p.duplicatePlan, false);
	assert.equal(p.summary.tests, 2);
	assert.equal(p.summary.suites, 1);
	assert.equal(p.testMarkers.length, 2);
	assert.equal(p.suiteMarkers.length, 1);
});

// --- CLI integration (the process itself, not the exported function) ---

test("CLI exits 0 for a valid TAP with exit 0", () => {
	const { dir, tapPath } = writeTapFile("TAP version 13\nok 1 - real\n  ---\n  duration_ms: 1\n  type: 'test'\n  ...\n1..1\n" + SUMMARY);
	try {
		const r = runCli(["--tap", tapPath, "--file", "tests/real.test.ts", "--exit", "0"]);
		assert.equal(r.status, 0, `stderr: ${r.stderr}`);
		assert.match(r.stdout, /TAP valid/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("CLI exits nonzero for an invalid TAP", () => {
	const { dir, tapPath } = writeTapFile("TAP version 13\nnot ok 1 - boom\n1..1\n# tests 1\n# suites 0\n# pass 0\n# fail 1\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1\n");
	try {
		const r = runCli(["--tap", tapPath, "--file", "tests/x.test.ts", "--exit", "1"]);
		assert.notEqual(r.status, 0);
		assert.match(r.stderr, /TAP INVALID/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("CLI exits nonzero for a nonzero --exit code", () => {
	const { dir, tapPath } = writeTapFile("TAP version 13\nok 1 - real\n  ---\n  duration_ms: 1\n  type: 'test'\n  ...\n1..1\n" + SUMMARY);
	try {
		const r = runCli(["--tap", tapPath, "--file", "tests/real.test.ts", "--exit", "3"]);
		assert.notEqual(r.status, 0);
		assert.match(r.stderr, /node exited with code 3/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("CLI exits nonzero for missing args and missing files", () => {
	assert.equal(runCli(["--tap", "/no/such.tap", "--file", "x", "--exit", "0"]).status, 2);
	assert.equal(runCli([]).status, 2);
});

test("CLI run mode captures UTF-8 TAP and propagates the child exit code", () => {
	const dir = mkdtempSync(join(tmpdir(), "gslite-tap-run-"));
	const file = join(dir, "fail.test.ts");
	const tapPath = join(dir, "result.tap");
	const stderrPath = join(dir, "stderr.log");
	writeFileSync(file, CASES.fail, "utf8");
	try {
		const r = runCli(["run", "--file", file, "--tap", tapPath, "--stderr", stderrPath]);
		assert.notEqual(r.status, 0, "failing test must propagate nonzero");
		const tap = readFileSync(tapPath, "utf8");
		assert.match(tap, /TAP version 13/);
		assert.match(tap, /# fail 1/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("CLI main detection works via a Windows junction alias", async (t) => {
	if (process.platform !== "win32") {
		t.skip("junctions are Windows-only");
		return;
	}
	const dir = mkdtempSync(join(tmpdir(), "gslite-junction-"));
	const junction = join(dir, "alias-work");
	try {
		symlinkSync(ROOT, junction, "junction");
	} catch (e) {
		t.skip(`cannot create junction: ${e instanceof Error ? e.message : String(e)}`);
		return;
	}
	try {
		const aliasCli = join(junction, "scripts", "windows-ci-tap-validate.mjs");
		const a = writeTapFile("TAP version 13\nnot ok 1 - boom\n1..1\n# tests 1\n# suites 0\n# pass 0\n# fail 1\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1\n");
		try {
			const invalid = runCliAt(aliasCli, ["--tap", a.tapPath, "--file", "tests/x.test.ts", "--exit", "1"]);
			assert.notEqual(invalid.status, 0, `junction alias with invalid TAP must exit nonzero, got ${invalid.status}`);
		} finally {
			rmSync(a.dir, { recursive: true, force: true });
		}
		const b = writeTapFile("TAP version 13\nok 1 - real\n  ---\n  duration_ms: 1\n  type: 'test'\n  ...\n1..1\n" + SUMMARY);
		try {
			const valid = runCliAt(aliasCli, ["--tap", b.tapPath, "--file", "tests/real.test.ts", "--exit", "0"]);
			assert.equal(valid.status, 0, `junction alias with valid TAP must exit 0, got ${valid.status}: ${valid.stderr}`);
		} finally {
			rmSync(b.dir, { recursive: true, force: true });
		}
	} finally {
		rmdirSync(junction);
		rmSync(dir, { recursive: true, force: true });
	}
});
