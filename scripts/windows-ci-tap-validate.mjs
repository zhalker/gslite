#!/usr/bin/env node
// Validates a Node `--test --test-reporter=tap` stream for the Windows publish
// regression gate. Cross-checks the node exit code, the final summary block (in
// its strict trailing position), result markers with their SKIP/TODO directives
// and test-vs-suite type, and rejects a file-level wrapper (an empty file or one
// calling process.exit(0)). The summary is never guessed from arbitrary lines.
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;

export function stripAnsi(text) {
	return text.replace(ANSI, "");
}

// Canonical, case-insensitive path identity. Backslashes are treated as
// separators on every platform so `tests\empty.test.ts` and `tests/empty.test.ts`
// (and absolute spellings) identify the same file.
export function canonicalPath(p) {
	return normalize(resolve(p.replace(/\\/g, "/"))).toLowerCase();
}

function parseFinalSummary(lines) {
	let start = -1;
	for (let i = lines.length - 1; i >= 0; i--) {
		if (/^# tests \d+\s*$/.test(lines[i])) {
			start = i;
			break;
		}
	}
	if (start < 0) return null;
	const names = ["tests", "suites", "pass", "fail", "cancelled", "skipped", "todo"];
	const values = {};
	let i = start;
	for (const name of names) {
		const m = new RegExp(`^# ${name} (\\d+)\\s*$`).exec(lines[i]);
		if (!m) return null;
		values[name] = Number(m[1]);
		i++;
	}
	const dm = /^# duration_ms ([\d.]+)\s*$/.exec(lines[i]);
	if (!dm) return null;
	i++;
	for (let j = i; j < lines.length; j++) {
		if (lines[j].trim() !== "") return null;
	}
	return { ...values, duration_ms: Number(dm[1]) };
}

export function parseTap(tapText) {
	const text = stripAnsi(tapText);
	const lines = text.split(/\r?\n/);
	const parsed = {
		version: /^TAP version 13\s*$/m.test(text),
		topLevelPlan: null,
		duplicatePlan: false,
		topLevelResults: [],
		allResults: [],
		testMarkers: [],
		suiteMarkers: [],
		summary: null,
	};

	const planLines = lines.filter((l) => /^1\.\.\d+\s*$/.test(l));
	if (planLines.length >= 1) parsed.topLevelPlan = Number(/^1\.\.(\d+)\s*$/.exec(planLines[0])[1]);
	if (planLines.length > 1) parsed.duplicatePlan = true;

	for (let i = 0; i < lines.length; i++) {
		const m = /^( *)(ok|not ok) (\d+) - (.+?)\s*$/.exec(lines[i]);
		if (!m) continue;
		const indent = m[1].length;
		const raw = m[4].trim();
		// Directive may carry a reason: `# SKIP <reason>` / `# TODO <reason>`.
		const dir = /\s+#\s*(SKIP|TODO)\b/i.exec(raw);
		const name = dir ? raw.slice(0, dir.index).trim() : raw;
		// Node marks a describe() wrapper with type 'suite' (not counted in
		// # tests) and leaf tests with type 'test'; a missing type is a leaf test.
		let type = "test";
		for (let j = i + 1; j < lines.length; j++) {
			if (/^(ok|not ok) \d+ - |^1\.\.\d+/.test(lines[j])) break;
			const tm = /^\s*type: '(test|suite)'\s*$/.exec(lines[j]);
			if (tm) {
				type = tm[1];
				break;
			}
		}
		const result = { status: m[2], index: Number(m[3]), name, directive: dir ? dir[1].toUpperCase() : null, type };
		parsed.allResults.push(result);
		if (type === "suite") parsed.suiteMarkers.push(result);
		else parsed.testMarkers.push(result);
		if (indent === 0) parsed.topLevelResults.push(result);
	}

	parsed.summary = parseFinalSummary(lines);
	return parsed;
}

export function validateTap(tapText, { file, exitCode }) {
	const problems = [];
	if (typeof exitCode === "number" && exitCode !== 0) {
		problems.push(`node exited with code ${exitCode}`);
	}
	const parsed = parseTap(tapText);
	if (!parsed.version) problems.push("missing TAP version 13 header");
	if (parsed.topLevelPlan === null) problems.push("missing top-level TAP plan (1..N)");
	if (parsed.duplicatePlan) problems.push("duplicate top-level TAP plan");
	if (parsed.summary === null) problems.push("missing or malformed final TAP summary block");

	if (parsed.topLevelPlan !== null && parsed.summary !== null) {
		const { tests, suites, pass, fail, cancelled, skipped, todo } = parsed.summary;
		if (tests !== pass + fail + cancelled + skipped + todo) {
			problems.push(`TAP accounting does not balance: tests=${tests} != pass+failed+cancelled+skipped+todo=${pass + fail + cancelled + skipped + todo}`);
		}
		if (fail > 0) problems.push(`failures present (${fail})`);
		if (cancelled > 0) problems.push(`cancellations present (${cancelled})`);
		if (todo > 0) problems.push(`todos present (${todo})`);
		if (pass < 1) problems.push(`no passing tests (pass=${pass})`);

		// Top-level plan must match the top-level marker count, with sequential,
		// unique IDs in order.
		if (parsed.topLevelResults.length !== parsed.topLevelPlan) {
			problems.push(`top-level plan ${parsed.topLevelPlan} does not match ${parsed.topLevelResults.length} top-level result marker(s)`);
		}
		const expectedIds = Array.from({ length: parsed.topLevelPlan }, (_, k) => k + 1);
		const actualIds = parsed.topLevelResults.map((r) => r.index);
		if (JSON.stringify(actualIds) !== JSON.stringify(expectedIds)) {
			problems.push(`top-level result IDs are not sequential 1..${parsed.topLevelPlan} in order (got ${actualIds.join(",")})`);
		}

		// Leaf test markers (nested included) must total # tests; suite wrappers
		// total # suites. A describe() wrapper is never counted as a test.
		if (parsed.testMarkers.length !== tests) {
			problems.push(`test marker count ${parsed.testMarkers.length} does not match # tests ${tests}`);
		}
		if (parsed.suiteMarkers.length !== suites) {
			problems.push(`suite marker count ${parsed.suiteMarkers.length} does not match # suites ${suites}`);
		}

		// Directive counts (on leaf tests) must match the summary exactly.
		const d = { pass: 0, fail: 0, skipped: 0, todo: 0 };
		for (const r of parsed.testMarkers) {
			if (r.status === "ok" && r.directive === "SKIP") d.skipped++;
			else if (r.status === "not ok" && r.directive === "TODO") d.todo++;
			else if (r.status === "not ok") d.fail++;
			else d.pass++;
		}
		if (d.pass !== pass) problems.push(`pass markers ${d.pass} != # pass ${pass}`);
		if (d.fail !== fail) problems.push(`fail markers ${d.fail} != # fail ${fail}`);
		if (d.skipped !== skipped) problems.push(`skip markers ${d.skipped} != # skipped ${skipped}`);
		if (d.todo !== todo) problems.push(`todo markers ${d.todo} != # todo ${todo}`);

		// Wrapper-only rejection: a real top-level test name is never the file path.
		if (parsed.topLevelResults.length > 0) {
			const fileCanonical = canonicalPath(file);
			const real = parsed.topLevelResults.filter((r) => canonicalPath(r.name) !== fileCanonical);
			if (real.length === 0) problems.push("no real test cases executed (file-level wrapper only)");
		} else if (parsed.topLevelPlan > 0) {
			problems.push("no result markers found");
		}
	}

	return { ok: problems.length === 0, problems, summary: parsed.summary, plan: parsed.topLevelPlan };
}

function cleanEnv() {
	const env = { ...process.env };
	delete env.NODE_TEST_CONTEXT;
	return env;
}

// `run` mode: spawn the test file with Node, capture raw stdout/stderr bytes and
// write them to files, and exit with the child's code. This avoids PowerShell
// `>` redirection (UTF-16LE on Windows PowerShell 5.1), so the TAP file is always
// UTF-8 and the real exit code reaches the validator.
function runMode(args) {
	const get = (flag) => {
		const i = args.indexOf(flag);
		return i >= 0 ? args[i + 1] : undefined;
	};
	const file = get("--file");
	const tapPath = get("--tap");
	const stderrPath = get("--stderr");
	if (!file || !tapPath || !stderrPath) {
		console.error("usage: node windows-ci-tap-validate.mjs run --file <test-file> --tap <out-file> --stderr <err-file>");
		process.exit(2);
	}
	const child = spawnSync(process.execPath, ["--experimental-strip-types", "--test", "--test-reporter=tap", file], {
		encoding: "buffer",
		maxBuffer: 128 * 1024 * 1024,
		env: cleanEnv(),
	});
	if (child.error) {
		console.error(`run failed to spawn node: ${child.error.message}`);
		process.exit(1);
	}
	try {
		writeFileSync(tapPath, child.stdout ?? Buffer.alloc(0));
		writeFileSync(stderrPath, child.stderr ?? Buffer.alloc(0));
	} catch (e) {
		console.error(`run failed to write output: ${e.message}`);
		process.exit(1);
	}
	process.exit(child.status ?? 1);
}

function validateMode(args) {
	const get = (flag) => {
		const i = args.indexOf(flag);
		return i >= 0 ? args[i + 1] : undefined;
	};
	const tapPath = get("--tap");
	const file = get("--file");
	const exitArg = get("--exit");
	if (!tapPath || !file || exitArg === undefined || !/^-?\d+$/.test(exitArg)) {
		console.error("usage: node windows-ci-tap-validate.mjs --tap <tap-file> --file <test-file> --exit <integer>");
		process.exit(2);
	}
	let tapText;
	try {
		tapText = readFileSync(tapPath, "utf8");
	} catch (e) {
		console.error(`cannot read TAP file ${tapPath}: ${e.message}`);
		process.exit(2);
	}
	const result = validateTap(tapText, { file, exitCode: Number(exitArg) });
	if (result.ok) {
		console.log(`TAP valid: ${file} (tests=${result.summary?.tests}, pass=${result.summary?.pass})`);
		process.exit(0);
	}
	for (const p of result.problems) console.error(`TAP INVALID (${file}): ${p}`);
	process.exit(1);
}

function main() {
	const argv = process.argv.slice(2);
	if (argv[0] === "run") return runMode(argv.slice(1));
	return validateMode(argv);
}

// Main detection must resolve the real path on both sides so a Windows junction
// or symlink alias still invokes main, while a plain import never does. On any
// realpath error we fail closed (do not invoke main) rather than guessing.
function isMainModule() {
	if (!process.argv[1]) return false;
	try {
		const entry = realpathSync(resolve(process.argv[1]));
		const self = realpathSync(fileURLToPath(import.meta.url));
		return process.platform === "win32" ? entry.toLowerCase() === self.toLowerCase() : entry === self;
	} catch {
		return false;
	}
}

if (isMainModule()) {
	main();
}
