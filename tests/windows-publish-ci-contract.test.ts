import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// The Windows `npm publish` run surfaced failures in test files no Windows CI
// job ever executed (the full `pnpm test` gate runs only on Ubuntu). This pins a
// bounded matrix job that runs each of those files whole, in its own isolated
// GitHub job, with GitHub's runner and timeouts owning the process lifecycle.

const root = join(import.meta.dirname, "..");
const read = (relative: string): string => readFileSync(join(root, relative), "utf8");
const workflow = read(".github/workflows/ci.yml");

const REGRESSION_FILES = [
	"tests/desktop-feed.test.ts",
	"tests/desktop-feed-plan-profiles.test.ts",
	"tests/desktop-feed-send-prompt.test.ts",
	"tests/review-snapshot.test.ts",
	"tests/session-scratch.test.ts",
	"tests/review-host-relay.test.ts",
	"tests/review-transaction.test.ts",
	"tests/review-one-call-reviewer-requests.test.ts",
	"tests/theme-customization.test.ts",
	"tests/skill-registry.test.ts",
	"tests/skill-registry-watcher.test.ts",
];

function workflowJobs(text: string): Map<string, string> {
	const jobs = new Map<string, string>();
	const jobsAt = text.search(/^jobs:\s*$/m);
	if (jobsAt < 0) return jobs;
	let current: { name: string; lines: string[] } | undefined;
	for (const line of text.slice(jobsAt).split("\n").slice(1)) {
		const header = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
		if (header) {
			if (current) jobs.set(current.name, current.lines.join("\n"));
			current = { name: header[1], lines: [] };
		} else if (/^\S/.test(line)) break;
		else current?.lines.push(line);
	}
	if (current) jobs.set(current.name, current.lines.join("\n"));
	return jobs;
}

const jobs = workflowJobs(workflow);
const job = jobs.get("windows-publish-regressions") ?? "";

test("Windows publish regression job is a Windows matrix with one job per file", () => {
	assert.ok(job, "missing windows-publish-regressions job");
	assert.match(job, /^ {4}runs-on: windows-latest$/m);
	assert.match(job, /^ {4}timeout-minutes: 30$/m);
	assert.match(job, /^ {6}fail-fast: false$/m);
	assert.match(job, /^ {6}max-parallel: 3$/m);
	assert.match(job, /^ {6}matrix:\s*\n {8}include:/m);
	assert.match(job, /^ {8}timeout-minutes: 20$/m);
});

test("Windows publish regression matrix lists exactly the eleven files, each existing, with unique names", () => {
	const files = [...job.matchAll(/^\s*- file: (tests\/[^ ]+)\s*$/gm)].map((m) => m[1]);
	assert.deepEqual(files, REGRESSION_FILES);
	for (const file of REGRESSION_FILES) assert.ok(existsSync(join(root, file)), `${file} does not exist`);
	const names = [...job.matchAll(/^\s*name: ([a-z0-9-]+)\s*$/gm)].map((m) => m[1]);
	assert.equal(names.length, REGRESSION_FILES.length, "each matrix entry must declare a unique name");
	assert.equal(new Set(names).size, names.length, "matrix names must be unique");
});

test("Windows publish regression job runs each file via the UTF-8 runner with no filtering or process enumeration", () => {
	assert.doesNotMatch(job, /--test-name-pattern|--test-skip-pattern|--test-only|\.only\b/);
	assert.doesNotMatch(job, /node\s+\S*run-test-suite\.mjs|\bpnpm (?:run )?test\b|npm publish|prepublish/);
	// The Node runner (not PowerShell `>`) captures raw UTF-8 bytes and the real
	// exit code, so no `1> $tap` UTF-16LE redirection remains.
	assert.match(job, /node scripts\/windows-ci-tap-validate\.mjs run --file "\$\{\{ matrix\.file \}\}" --tap \$tap --stderr \$stderr/);
	assert.doesNotMatch(job, /1> \$tap|2> \$stderr|--test-reporter=tap "\$\{\{ matrix\.file \}\}"/);
	assert.doesNotMatch(job, /Get-CimInstance|taskkill|Stop-Process|\.Kill\(|Expand-OwnedTree|Get-ProcessTable|WaitForExit/);
});

test("Windows publish regression job installs per convention and isolates env before assigning", () => {
	assert.match(job, /run: pnpm install --frozen-lockfile\n\s+env:\n\s+GENTLE_PI_SKIP_GENTLE_AI_INSTALL: "1"/);
	assert.match(job, /node scripts\/windows-ci-tap-validate\.mjs --tap \$tap --file "\$\{\{ matrix\.file \}\}" --exit \$nodeExit/);
	// $home clashes with the automatic read-only $HOME; the isolated var is renamed.
	assert.match(job, /\$isolatedHome = Join-Path \$runRoot "home"/);
	assert.doesNotMatch(job, /^\s*\$home =/m);
	// Strip inherited sensitive vars BEFORE assigning isolation, then assert values.
	assert.match(job, /-match "\^\(GIT_\|GENTLE_PI_AGENTS_\)"/);
	assert.match(job, /-in @\("GENTLE_PI_CONFIG_HOME","GENTLE_SHELL_CONFIG_HOME","HOME","USERPROFILE","TEMP","TMP","TMPDIR"\)/);
	assert.match(job, /\$env:HOME = \$isolatedHome/);
	assert.match(job, /\$env:USERPROFILE = \$isolatedHome/);
	assert.match(job, /\$env:GIT_CONFIG_GLOBAL = \$emptyGit/);
	assert.match(job, /\$env:GIT_CONFIG_NOSYSTEM = "1"/);
	assert.match(job, /throw "HOME not isolated"/);
	assert.match(job, /throw "GIT_CONFIG_GLOBAL not isolated"/);
	assert.match(job, /throw "TEMP\/TMP\/TMPDIR not isolated"/);
});

test("Windows publish regression job uploads a unique artifact per matrix entry", () => {
	assert.match(job, /if: always\(\)\n\s+uses: actions\/upload-artifact@/);
	assert.match(job, /name: windows-publish-regressions-\$\{\{ matrix\.name \}\}/);
	assert.match(job, /path: \|\n\s+\$\{\{ runner\.temp \}\}\/wpr-\$\{\{ matrix\.name \}\}\/result\.tap/);
	assert.match(job, /retention-days: 7/);
});

test("Windows publish regression job reuses only SHA-pinned actions already in the workflow", () => {
	const others = [...jobs].filter(([name]) => name !== "windows-publish-regressions").map(([, body]) => body).join("\n");
	const uses = [...job.matchAll(/uses: (\S+)/g)].map((match) => match[1]);
	assert.equal(uses.length, 4, "expected checkout, pnpm, node, and upload-artifact");
	for (const action of uses) {
		assert.match(action, /@[0-9a-f]{40}$/, `${action} must be SHA-pinned`);
		assert.ok(others.includes(`uses: ${action}`), `${action} must already be used by another job`);
	}
});

test("existing Ubuntu full-suite and publish gates are unchanged", () => {
	const verify = jobs.get("verify") ?? "";
	assert.match(verify, /^ {4}runs-on: ubuntu-latest$/m);
	for (const command of ["pnpm test", "pnpm run typecheck", "pnpm run check:runtime-modules", "node scripts/verify-package-files.mjs", "pnpm run test:packed-package"]) {
		assert.ok(verify.includes(`run: ${command}\n`), `verify job lost: ${command}`);
	}
	const scripts = (JSON.parse(read("package.json")) as { scripts: Record<string, string> }).scripts;
	assert.equal(scripts.prepublishOnly, "pnpm test && pnpm run check:runtime-modules && node scripts/verify-package-files.mjs && pnpm run test:packed-package");
	assert.equal(scripts.test, "node scripts/run-test-suite.mjs");
	for (const name of ["review-routing-focused-windows", "review-repository-windows"]) assert.ok(jobs.has(name), `missing ${name}`);
});

// --- Executable PowerShell regression: the run step's env setup isolates
// HOME/USERPROFILE/TEMP/TMP/TMPDIR and Git config inside the runner scratch. ---

function extractRunStepBody(): string {
	const start = job.indexOf("        run: |\n");
	const end = job.indexOf("\n      - name: Upload TAP evidence", start);
	const raw = job.slice(start + "        run: |\n".length, end);
	return raw.split("\n").map((l) => l.slice(10)).join("\n");
}

test("PowerShell run step isolates HOME/TEMP/Git config inside scratch (Windows-only)", { skip: process.platform !== "win32" }, () => {
	const body = extractRunStepBody();
	const lines = body.split("\n");
	const cut = lines.findIndex((l) => l.includes("node scripts/windows-ci-tap-validate.mjs run"));
	assert.ok(cut > 0, "run step must invoke the validator runner");
	// Keep only the env setup + assertions (before the runner), with placeholders replaced.
	const setup = lines.slice(0, cut).join("\n").replace(/\$\{\{ matrix\.name \}\}/g, "synth").replace(/\$\{\{ matrix\.file \}\}/g, "tests/synth.test.ts");

	const dir = mkdtempSync(join(tmpdir(), "gslite-pwsh-env-"));
	const scriptPath = join(dir, "probe.ps1");
	const script = [
		`$env:RUNNER_TEMP = "${dir}"`,
		'$env:GIT_DIR = "fake-git-dir"',
		'$env:GIT_WORK_TREE = "fake-work-tree"',
		'$env:GIT_AUTHOR_NAME = "fake-author"',
		'$env:GENTLE_PI_AGENTS_CHILD = "fake-child"',
		'$env:GENTLE_PI_AGENTS_PROFILE = "fake-profile"',
		setup,
		'Write-Output ("OUT HOME=" + $env:HOME)',
		'Write-Output ("OUT USERPROFILE=" + $env:USERPROFILE)',
		'Write-Output ("OUT TEMP=" + $env:TEMP)',
		'Write-Output ("OUT TMP=" + $env:TMP)',
		'Write-Output ("OUT TMPDIR=" + $env:TMPDIR)',
		'Write-Output ("OUT GIT_CONFIG_GLOBAL=" + $env:GIT_CONFIG_GLOBAL)',
		'Write-Output ("OUT GIT_CONFIG_NOSYSTEM=" + $env:GIT_CONFIG_NOSYSTEM)',
		'Write-Output ("OUT GENTLE_PI_CONFIG_HOME=" + $env:GENTLE_PI_CONFIG_HOME)',
		'Write-Output ("OUT GIT_DIR=" + $env:GIT_DIR)',
		'Write-Output ("OUT GIT_WORK_TREE=" + $env:GIT_WORK_TREE)',
		'Write-Output ("OUT GIT_AUTHOR_NAME=" + $env:GIT_AUTHOR_NAME)',
		'Write-Output ("OUT GENTLE_PI_AGENTS_CHILD=" + $env:GENTLE_PI_AGENTS_CHILD)',
		'Write-Output ("OUT GENTLE_PI_AGENTS_PROFILE=" + $env:GENTLE_PI_AGENTS_PROFILE)',
	].join("\n");
	writeFileSync(scriptPath, script, "utf8");
	try {
		const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath], { encoding: "utf8", windowsHide: true });
		const got = (key: string) => {
			const m = new RegExp(`OUT ${key}=(.*)$`, "m").exec(out);
			return m ? m[1].trim() : "";
		};
		const isolatedHome = join(dir, "wpr-synth", "home");
		const temp = join(dir, "wpr-synth", "temp");
		const emptyGit = join(isolatedHome, "empty.gitconfig");
		const configHome = join(isolatedHome, "config");
		const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
		assert.ok(eq(got("HOME"), isolatedHome), `HOME=${got("HOME")} expected ${isolatedHome}`);
		assert.ok(eq(got("USERPROFILE"), isolatedHome));
		assert.ok(eq(got("TEMP"), temp) && eq(got("TMP"), temp) && eq(got("TMPDIR"), temp));
		assert.ok(eq(got("GIT_CONFIG_GLOBAL"), emptyGit));
		assert.equal(got("GIT_CONFIG_NOSYSTEM"), "1");
		assert.ok(eq(got("GENTLE_PI_CONFIG_HOME"), configHome));
		// Poisoned inherited GIT_*/GENTLE_PI_AGENTS_* keys must be gone.
		assert.equal(got("GIT_DIR"), "");
		assert.equal(got("GIT_WORK_TREE"), "");
		assert.equal(got("GIT_AUTHOR_NAME"), "");
		assert.equal(got("GENTLE_PI_AGENTS_CHILD"), "");
		assert.equal(got("GENTLE_PI_AGENTS_PROFILE"), "");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
