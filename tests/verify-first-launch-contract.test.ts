import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, statSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { isAbsolute, join, parse, relative, sep } from "node:path";
import test, { after, before } from "node:test";
import { getShellConfig } from "@earendil-works/pi-coding-agent";
import { blockChildDestructiveCommand } from "../extensions/child-safety.ts";
import { __testing } from "../extensions/gentle-ai.ts";
import { recognizeDestructiveCommands } from "../lib/destructive-command-guard.ts";

// gentle-shell#1731 T16 (S5; L33-L34): in the after3 bench (B x4/x5) the first
// verify launch ran no probes because the handoff said only "read-only" and
// named no probe commands or isolated state, so every probe was reported
// unverified and the parent continued the task (~2 min per cell). Read-only now
// means no repository or git-state edits, and probes in a fresh scratch copy run
// on the first launch.
// T17 (S3; L33-L34): B x4 delegated a 1.2 min exploration and then the parent
// re-read the same 10 files; exploration is delegated only for a map the parent
// needs to decide or route.
// These are instruction-delivery contracts, not proof of model adherence.

const read = (relative: string): string => readFileSync(join(import.meta.dirname, "..", relative), "utf8");
const verify = read("assets/agents/gentle-ai-verify.md");
const verification = read("assets/orchestrator-verification.md");
let scratch: string;
let previousConfigHome: string | undefined;
before(() => {
	scratch = mkdtempSync(join(tmpdir(), "gentle-verify-first-"));
	previousConfigHome = process.env.GENTLE_PI_CONFIG_HOME;
	process.env.GENTLE_PI_CONFIG_HOME = join(scratch, "config");
});
after(() => {
	if (previousConfigHome === undefined) delete process.env.GENTLE_PI_CONFIG_HOME;
	else process.env.GENTLE_PI_CONFIG_HOME = previousConfigHome;
	if (scratch) rmSync(scratch, { recursive: true, force: true });
});

function containsAll(text: string, clauses: readonly string[], label: string): void {
	for (const clause of clauses) assert.ok(text.includes(clause), `${label} is missing: ${clause}`);
}

// Issue #1494: these pin prompt policy, not a runtime-enforced limit or model compliance.
test("S1: verifier makes one isolated preparation attempt before checks", () => {
	containsAll(verify, [
		"Make one isolated preparation attempt",
		// Cost-speed P8 B2: the verifier runs its evidence commands and probes, never the writer's reported suite.
		"If preparation succeeds, run your evidence commands and independent spec-derived probes",
	], "preparation bound");
});

test("S2: preparation failure reports a concrete blocker and exact unrun checks", () => {
	containsAll(verify, [
		"At a second failure, or at any missing or unavailable prerequisite of the preparation itself (network, space, permission), stop setup",
		"is not a setup prerequisite: when it is missing in the probe environment, report each check that needs it unverified",
		"Those toolchain locations are the user's own: no probe may install or download into them",
		"report one concrete setup blocker and the exact checks left unrun as unverified, not passed",
		"list every scratch directory you created by exact path",
	], "setup failure");
});

test("S3: setup failures do not trigger repair loops or automatic relaunch", () => {
	containsAll(verify, [
		"When it fails on a deterministic error in a command or environment you constructed (a wrong flag, conflicting config, a typo, a path you chose), make exactly one corrected attempt without asking anyone and report both attempts.",
		"No further setup retries and no repair-helper loops.",
	], "verifier setup");
	assert.ok(!verify.includes("Do not retry setup"), "verifier self-correction replaces the blanket no-retry rule");
	containsAll(verification, [
		"A verifier's self-fix of its own setup error (one correction in the same verification) needs no decision;",
		"If setup still fails or lacks prerequisites, stop verifying: name the blocker and exact unrun checks as unverified",
		"never repair helpers more or auto-relaunch for it",
		"Setup/infrastructure failures aren't code findings.",
		"does not reset the prior attempt or unrelated budgets",
		"Auxiliary verifier tooling defects have a separate correction bound: one fix per failing check, a second only if it still fails after a real fix.",
		"If still failing, report `status: partial` with command and output. Setup failure never resets it.",
	], "parent setup");
});

// gentle-shell#3698: a verifier admitted without the inputs it binds to found the gap mid-setup and was relaunched with
// the same handoff. The parent checks the handoff before launching, the verifier returns missing inputs before any
// setup, and the unasked relaunch needs a corrected command or the missing inputs.
test("#3698: the parent checks the verify handoff before launching", () => {
	containsAll(verification, [
		"the baseline commit, the candidate (its commit, or its isolated worktree when no commit is authorized), and the probe command forms",
		"its exact failing command, error text, tool versions and configuration. Launch when complete.",
	], "verify handoff preflight");
});

test("#3698: a verifier missing a required input returns it before any setup", () => {
	containsAll(verify, [
		"Before any setup, check that the handoff names the baseline and candidate (a commit, or an isolated worktree when no commit is authorized), the spec reference or Risk item, and the probe command forms. If any is missing, return one `missing input` result naming each one: create no scratch, run no probes and make no partial verdicts.",
	], "verifier input check");
	assert.ok(verify.indexOf("Before any setup, check that the handoff") < verify.indexOf("Before isolated setup, establish the required payload"), "the input check comes before setup");
});

// An uncommitted candidate is supported (item 2's isolated worktree, probes that stay uncommitted, a preparer that
// copies HEAD plus the index and working tree), so naming one is a complete handoff, never a missing input.
test("#3698: an uncommitted candidate in its isolated worktree is a complete handoff", () => {
	containsAll(verify, [
		"names the baseline and candidate (a commit, or an isolated worktree when no commit is authorized),",
	], "verifier input check");
	assert.ok(!verification.includes("the candidate commit"), "the parent never requires a committed candidate");
	assert.ok(!verify.includes("candidate commit"), "the verifier never requires a committed candidate");
});

test("#3698: the unasked relaunch needs a corrected command or the missing inputs", () => {
	containsAll(verification, [
		"if it made none, relaunch once with the corrected command or missing inputs, unasked.",
	], "parent relaunch");
});

test("S3: parent setup rule keeps the human-requested relaunch after a repaired prerequisite", () => {
	assert.doesNotMatch(verification, /never[^.]*\brelaunch for (that|the same)[^.]*prerequisite/);
	assert.match(verification, /auto-?(matically )?relaunch/);
});

test("S2-S3: setup recovery references the always-on bounded policy", () => {
	containsAll(verification, [
		"Follow **Authorized work continuity** for setup and worker recovery; scratch: `gentle-ai-verify`.",
		"auto-relaunch for it",
	], "parent setup recovery");
});

test("S3: scratch preparation establishes capacity and a complete payload before copying", () => {
	containsAll(verify, [
		"Before isolated setup, establish the required payload, available dependencies, and scratch capacity, including space and inodes when relevant.",
		"A smaller copy is permitted only when it includes all source, test/build files, baseline material, and dependencies needed for every authorized probe.",
		"If a prerequisite cannot be established, report it as missing instead of blindly copying or omitting required inputs",
		"If setup fails before probes, preserve the failed attempt and report zero tests run",
		"never run `git worktree` or `git stash` yourself or create a link into the workspace (the helper's dependency links are the only ones)",
		"No network, no installs, no writes outside the scratch directory",
		"under the system temp directory, never inside the workspace",
	], "scratch isolation remains required");
});

test("S5: documentation identifies the instruction as policy rather than runtime enforcement", () => {
	const docs = read("docs/delegated-verification.md");
	containsAll(docs, [
		"one isolated preparation attempt",
		"the verifier makes exactly one corrected attempt without asking and reports both",
		"the parent relaunches it once with the corrected command, without asking a human",
		"automatically relaunching for the same prerequisite",
		"prompt policy, not a runtime-enforced limit",
		"unverified, not passed",
	], "delegated verification documentation");
});

test("S4: successful setup retains independent probes, isolation, consent and finding correction", () => {
	containsAll(verify, [
		"independent probes required by the risk tier",
		"never run `git worktree` or `git stash` yourself or create a link into the workspace (the helper's dependency links are the only ones)",
		"No network, no installs, no writes outside the scratch directory",
		"one correction batch and one recheck limited to the reported blockers",
	], "verification safeguards");
	containsAll(verification, [
		"one separate `gentle-ai-verify` run",
		"one correction batch that fixes every reported blocker",
	], "parent safeguards");
	assert.ok(read("docs/delegated-verification.md").includes("human consent for native review"));
});

test("T16: read-only means no repository or git-state edits", () => {
	containsAll(verify, [
		"read-only technical verifier for generic ODD work",
		"Read-only means no edits to the repository or its git state",
	], "verify agent");
});

test("T16: verify probes on its first launch inside a fresh mktemp scratch copy without waiting for authorization", () => {
	containsAll(verify, [
		"Probe on your first launch; never wait for further authorization",
		"fresh `mktemp -d` scratch copy of the workspace",
		"the project's own test, CLI, and typecheck commands",
		"No network, no installs, no writes outside the scratch directory",
		"report that probe as unverified with its exact command instead of running it",
	], "first-launch probe rule");
	assert.ok(
		!verify.includes("Run every probe only through command forms the parent authorized and only on isolated state the parent named"),
		"the old rule makes every probe unverified when the handoff names no commands",
	);
});

test("T16/W1: the scratch copy method cannot write outside the scratch directory", () => {
	containsAll(verify, [
		"copy the workspace files without `.git`",
		"never run `git worktree` or `git stash` yourself or create a link into the workspace (the helper's dependency links are the only ones)",
		// S23: the probe runner sets them there.
		"`HOME`, `TMPDIR` and `NODE_COMPILE_CACHE` inside `$s`",
	], "scratch copy method");
});

// Verifier shared-clone preparation (odd/tasks/verifier-shared-preparation.md S8): the helper prepares every Git
// workspace through a shared clone with linked dependencies; the tar copy is only for a non-Git workspace, and
// the old copy limits (512MiB staged-patch buffer, 60-second budget, links rejected) are gone.
test("S8: the helper prepares every Git workspace with linked dependencies; tar only outside Git", () => {
	containsAll(verify, [
		"For every Git workspace, prepare with the packaged helper exposed by `GENTLE_PI_VERIFIER_PREPARER`.",
		`'{"checks":["exact authorized command"],"baseline":"full-commit-object-id"}'`,
		"`$s/work` is a `git clone --shared` holding HEAD, the index, staged and unstaged tracked bytes and tracked symlinks, with its own refs, config, index and stash",
		"with `baseline`, `$s/baseline` holds that commit: run baseline commands there",
		"Optional `include` names only required untracked source.",
		"are linked, not copied, and listed in the receipt's `linkedDependencies`",
		"Linked dependencies are shared with the workspace: no probe may install into, generate code into, or delete from them (package installs, `prisma generate`); report such a probe unverified with its exact command, and point tool caches (`XDG_CACHE_HOME` and the like) inside the scratch.",
		"The clones have no remote; never push or fetch toward the workspace.",
		"A Python virtual environment (`pyvenv.cfg`) is mirrored down to its interpreter directory and `site-packages`, where each editable install naming the workspace is rewritten to name the same path in the scratch tree (listed in the receipt's `retargetedEditables`; one that cannot be rewritten is a setup blocker): run Python as the scratch tree's `.venv/bin/python` (`.venv\\Scripts\\python.exe` on Windows), with `-m` for tools, never through activation scripts or console-script launchers, which name the workspace interpreter.",
		"When the receipt's `dependencyManifestChanges` is non-empty, baseline and candidate share dependencies installed for the candidate: report every baseline-vs-candidate difference that depends on them unverified.",
		"Each initialized submodule is a `git clone --shared` at the commit the index records (an uninitialized one stays an empty directory), listed in the receipt's `submodules`; its uncommitted changes are not copied, so for a submodule with `drift` true report every check that depends on it unverified.",
		"Unmerged entries, unsupported history or inputs outside the repository are setup blockers.",
		"Limits are 20000 files and 256MiB, counting only bytes copied from the live workspace (unstaged tracked changes and `include`), within a 300-second budget.",
		"The runtime deletes the scratch, clones included, when you end.",
		"missing helper never permits a metadata-free fallback in a Git workspace",
		"Only for a workspace that is not a Git repository, build it: copy the workspace files without `.git`",
	], "verifier shared-clone preparation");
	const copyRule = verify.split("\n").find((line) => SCRATCH_COPY.test(line)) ?? "";
	assert.ok(copyRule.indexOf("Only for a workspace that is not a Git repository") >= 0 && copyRule.indexOf("Only for a workspace that is not a Git repository") < copyRule.search(SCRATCH_COPY), "the tar copy is scoped to a non-Git workspace");
	for (const removed of ["512MiB staged-patch buffer", "60-second", "links, submodules", "submodules, unmerged entries", "For checks independent of Git metadata", "For checks requiring Git publication/index semantics", "Include required untracked source and ignored dependencies explicitly"]) {
		assert.ok(!verify.includes(removed), `verify still carries the retired copy wording: ${removed}`);
	}
	const docs = read("docs/delegated-verification.md");
	containsAll(docs, [
		"For every Git workspace, the verifier prepares with the packaged `scripts/prepare-verifier.mjs`",
		"optional `include` (only required untracked source: tracked files, including staged and unstaged changes, come automatically)",
		"`$s/work` is a `git clone --shared` of the workspace: it reads Git objects through alternates, while its refs, config, index and stash stay independent",
		"With `baseline`, `$s/baseline` holds that commit and the verifier runs baseline commands there.",
		"are linked, not copied",
		"Linked dependencies are shared with the workspace, so no probe may install into, generate code into, or delete from them (package installs, `prisma generate`)",
		"has no remote, so no probe can push or fetch toward the workspace",
		"each editable install whose `.pth` path line or `__editable__` finder string literal names the workspace is rewritten to name the same path in the scratch tree, listed in the receipt's `retargetedEditables`; an editable install that names the workspace any other way is a setup blocker naming the file.",
		"Probes run Python through that interpreter path (`-m` for tools), never through activation scripts or console-script launchers, which name the workspace interpreter.",
		"when it is non-empty, baseline-vs-candidate differences that depend on those dependencies are unverified",
		"Limits are 20000 files and 256MiB, counting only bytes copied from the live workspace (unstaged tracked changes and `include`), never tracked files Git materializes, and a 300-second checked preparation budget.",
		"the runtime deletes the verifier's scratch, clones included, when the verifier ends",
		"The Bash `pipefail` tar copy is retained only for a workspace that is not a Git repository.",
		"Each initialized submodule (nested ones too) is a `git clone --shared` of the source submodule at the commit the index records, and an uninitialized one is an empty directory",
		"Unmerged entries, shallow/shared/sparse/partial/replaced history and inputs outside the root are setup blockers",
	], "delegated verification preparation docs");
	for (const removed of ["512MiB staged-patch buffer", "60-second", "It rejects links, submodules", "submodules, unmerged entries", "for probes independent of Git metadata"]) {
		assert.ok(!docs.includes(removed), `docs still carry the retired copy wording: ${removed}`);
	}
});

// S10 / #3304: the clean probe env dropped Windows system roots (`ProgramFiles` and the like), so
// `docker compose` (a CLI plugin under %ProgramFiles%), `cmd` and other system tools broke.
const WINDOWS_ROOTS = ["SystemRoot", "windir", "ComSpec", "PATHEXT", "SystemDrive", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "CommonProgramFiles", "CommonProgramFiles(x86)", "CommonProgramW6432", "ProgramData"];
// S23 (Josh, Windows: first probe start exit 134 with empty system variables): the runner, not the model,
// builds that environment, so the prompt names the runner's clean env and never asks for `env -i`.
test("S10 / S23: the probe runner builds the clean env, keeping Windows system roots; the model never assembles env -i", () => {
	const runnerLine = verify.split("\n").find((line) => line.includes("$GENTLE_PI_VERIFIER_PROBE_RUNNER")) ?? "";
	containsAll(runnerLine, [
		"It starts every probe from a clean environment so parent-session variables do not leak (only `PATH`; `HOME`, `TMPDIR` and `NODE_COMPILE_CACHE` inside `$s`; the real locations of installed toolchains and package caches such as `RUSTUP_HOME`, `CARGO_HOME` and `GOPATH`; Windows system roots; `NO_UPDATE_NOTIFIER=1` for every probe); never wrap it in `env -i`.",
		"adding `--env NAME=value` only for variables the handoff authorizes",
	], "verify runner-built clean env");
	assert.ok(!verify.includes("`env -i` with an explicit"), "the prompt no longer asks the model to assemble env -i");
	const docs = read("docs/delegated-verification.md");
	containsAll(docs, [
		"The probe runner builds the clean probe environment itself; the verifier passes `--scratch \"$s\"` and never assembles `env -i`.",
		"nothing else from the parent environment reaches the probe",
		"On Windows it also passes the parent's",
		...WINDOWS_ROOTS.map((name) => `\`${name}\``),
	], "docs runner clean env and Windows system roots");
	assert.ok(!docs.includes("clean probe environment (`env -i`)"), "docs no longer describe a model-built env -i");
});

// S18 (Discord, L11): probes ran without any bound, so a hung command left the verifier
// with no verdict; a stuck command is now restarted once and then reported unverified.
test("S18: every probe runs through the packaged probe runner and a budget stop returns a verdict", () => {
	containsAll(verify, [
		"Run every probe command (tests, builds, CLI runs and spec examples) through the packaged probe runner: `node \"$GENTLE_PI_VERIFIER_PROBE_RUNNER\" --scratch \"$s\" --window 300 -- '<exact command>'`",
		"kills and restarts a stuck one once",
		"exit 124 with `stoppedBy` `stuck` or `budget` leaves that check unverified with its exact command, never passed",
		"Never add your own timeout loop or further retries.",
		"When told \"Verification budget exhausted\", stop probing and return your verdict now: what passed, what failed, and the exact checks left unrun.",
	], "verify probe runner");
	containsAll(read("docs/delegated-verification.md"), ["`GENTLE_PI_VERIFIER_PROBE_RUNNER`", "a stuck one is killed and restarted once"], "docs probe runner");
});

// gentle-shell#2818: the prompt asked for a copy without `.git` but named only
// `cp -a --reflink=auto`, which cannot exclude anything. Verifiers then ran
// `rm -rf "$s/work/.git"` (blocked by child safety) or `cp --exclude` (no such
// option), so no probe ran. The prompt names one exact guard-compatible form.
const SCRATCH_COPY = /`((?:set -o pipefail && )?[^`]*?mkdir (?:-p )?"\$s\/work" && [^`]*?tar --exclude=\.\/\.git [^`]+)`/;
// Outside Git Bash for Windows the copy is the original single pipeline, byte for byte.
const POSIX_SCRATCH_PIPELINE = '*) tar --exclude=./.git -cf - . | tar -xf - -C "$s/work";; esac';

// On a PowerShell PATH (System32 before Git), `bash` resolves to the WSL launcher, which drops
// Windows environment variables, so `$s` was empty and the copy ran `mkdir -p "/work"`. Windows
// uses the Bash pi's own tool runs the prompt's command in; POSIX keeps `bash` from PATH.
const SCRATCH_SHELL = process.platform === "win32" ? getShellConfig().shell : "bash";
// Git Bash's tar cannot open a native `C:\...` directory (`tar: C\:\\Users\\...: Cannot open`), and a
// verifier's own `s=$(mktemp -d)` is POSIX form, so Windows hands the shell `cygpath -u` of the
// scratch and proves it maps back to that same directory. POSIX passes the path unchanged.
// Git Bash mounts /tmp as the process temp directory (usertemp), whose resolution follows
// TMP/TEMP/TMPDIR; converting a path under it via /tmp makes the shell path depend on which
// process converts it. Use the drive's cygdrive path instead, which does not depend on temp.
function shellPath(path: string, env: NodeJS.ProcessEnv = process.env): string {
	if (process.platform !== "win32") return path;
	const cygpath = (flag: string, p: string) => spawnSync(SCRATCH_SHELL, ["-c", `cygpath ${flag} -- "$p"`], { env: { ...env, p }, encoding: "utf8" });
	let converted: string;
	const drive = /^([A-Za-z]):[\\/](.*)$/.exec(path);
	if (drive) {
		const driveRoot = cygpath("-u", `${drive[1]}:\\`);
		assert.equal(driveRoot.status, 0, driveRoot.stderr);
		const prefix = driveRoot.stdout.trim().replace(/\/+$/, "");
		converted = `${prefix}/${drive[2].replaceAll("\\", "/")}`;
	} else {
		const posix = cygpath("-u", path);
		assert.equal(posix.status, 0, posix.stderr);
		converted = posix.stdout.trim();
	}
	const back = cygpath("-w", converted);
	assert.ok(/^\/[^/]/.test(converted) && back.status === 0 && back.stdout.trim().toLowerCase() === path.toLowerCase(),
		`shell path ${converted} must map back to the scratch ${path}: ${back.stderr}`);
	return converted;
}
// Fails closed before any write: the shell must see `$s` as this test's own scratch, so an
// empty `$s` can never turn `mkdir -p "$s/work"` into `mkdir -p "/work"`.
const shellQuote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
function runInScratch(script: string, cwd: string, s: string, extraEnv: NodeJS.ProcessEnv = {}) {
	assert.ok(isAbsolute(s) && s.startsWith(scratch), `scratch copy target must be inside ${scratch}: ${s}`);
	// The runner exposes the packaged link helper to the verifier (lib/agents-runner.ts).
	const env: NodeJS.ProcessEnv = { ...process.env, GENTLE_PI_VERIFIER_COPY_SCRATCH: join(import.meta.dirname, "..", "scripts", "copy-scratch.mjs"), ...extraEnv };
	const shellS = shellPath(s, env);
	env.s = shellS;
	const seen = spawnSync(SCRATCH_SHELL, ["-c", 'printf %s "${s-}"'], { cwd, env, encoding: "utf8" });
	assert.equal(seen.stdout, env.s, `${SCRATCH_SHELL} must receive the scratch path in $s before any write: ${seen.stderr}`);
	// A verifier sets `s=$(mktemp -d)` as a shell variable; assign it in the script too so an
	// inherited Windows environment variable named `s` can never shadow the tested path.
	return spawnSync(SCRATCH_SHELL, ["-c", `s=${shellQuote(shellS)}; ${script}`], { cwd, env, encoding: "utf8" });
}

test("#2818: the scratch copy names one exact command the child guard allows", () => {
	const command = verify.match(SCRATCH_COPY)?.[1];
	assert.ok(command, "verify must name the exact tar scratch copy command");
	assert.ok(command.includes(POSIX_SCRATCH_PIPELINE), "non-Windows shells keep the single pipeline unchanged");
	assert.deepEqual(recognizeDestructiveCommands(command), []);
	assert.equal(blockChildDestructiveCommand(command), undefined);
	assert.ok(!verify.includes("for example `cp -a --reflink=auto`"), "the cp example cannot exclude `.git`");
	containsAll(verify, [
		"never copy `.git` and delete it afterwards",
		"`cp` has no `--exclude` option",
	], "scratch copy method");
});

test("#2818: the named scratch copy omits top-level .git and keeps dotfiles, dependencies and symlinks", (t) => {
	const command = verify.match(SCRATCH_COPY)?.[1];
	assert.ok(command);
	const workspace = join(scratch, "workspace");
	mkdirSync(join(workspace, ".git", "objects"), { recursive: true });
	writeFileSync(join(workspace, ".git", "HEAD"), "ref: refs/heads/main\n");
	writeFileSync(join(workspace, ".env.example"), "KEY=\n");
	mkdirSync(join(workspace, "node_modules", "dep"), { recursive: true });
	writeFileSync(join(workspace, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
	mkdirSync(join(workspace, "app"));
	mkdirSync(join(workspace, "shared"));
	writeFileSync(join(workspace, "shared", "value.cjs"), "module.exports = 2;\n");
	writeFileSync(join(workspace, "app", "intended-untracked.cjs"), 'if (require("dep") + require("../shared/value.cjs") !== 3) process.exit(1);\n');
	mkdirSync(join(workspace, "node_modules", ".bin"));
	symlinkSync("../dep/index.js", join(workspace, "node_modules", ".bin", "dep"));
	// A directory link with no `..` reaches the extractor before its target: on Windows it must
	// still arrive as a working directory link, never a copy or a file link Node cannot follow.
	mkdirSync(join(workspace, "z-shared"));
	writeFileSync(join(workspace, "z-shared", "value.txt"), "3\n");
	symlinkSync("z-shared", join(workspace, "a-link"), "dir");
	const s = mkdtempSync(join(scratch, "probe-"));
	const started = performance.now();
	const result = runInScratch(command, workspace, s);
	const elapsedMs = performance.now() - started;
	assert.equal(result.status, 0, result.stderr);
	const work = join(s, "work");
	assert.equal(existsSync(join(work, ".git")), false);
	assert.equal(readFileSync(join(work, ".env.example"), "utf8"), "KEY=\n");
	assert.equal(readFileSync(join(work, "node_modules", "dep", "index.js"), "utf8"), "module.exports = 1;\n");
	// Windows stores a link target with backslashes (Node's own source link reads `..\dep\index.js`),
	// so the copy must match the source link exactly; POSIX keeps the literal target.
	const sourceTarget = (path: string) => process.platform === "win32" ? readlinkSync(join(workspace, path)) : undefined;
	assert.ok(lstatSync(join(work, "node_modules", ".bin", "dep")).isSymbolicLink(), "node_modules/.bin/dep must stay a symlink");
	assert.equal(readlinkSync(join(work, "node_modules", ".bin", "dep")), sourceTarget("node_modules/.bin/dep") ?? "../dep/index.js");
	assert.ok(lstatSync(join(work, "a-link")).isSymbolicLink(), "a-link must stay a symlink");
	assert.equal(readlinkSync(join(work, "a-link")), sourceTarget("a-link") ?? "z-shared");
	// Windows follows a file link to a directory as a middle path component, but not the link itself.
	assert.ok(statSync(join(work, "a-link")).isDirectory(), "a-link itself must resolve to a directory");
	assert.equal(readFileSync(join(work, "a-link", "value.txt"), "utf8"), "3\n");
	// The copy keeps no archive or other file beside `work`.
	assert.deepEqual(readdirSync(s), ["work"]);
	assert.equal(existsSync(join(workspace, "copy.tar")), false);
	const probe = spawnSync(process.execPath, [join(work, "app", "intended-untracked.cjs")], { cwd: work, encoding: "utf8" });
	assert.equal(probe.status, 0, probe.stderr);
	assert.equal(existsSync(join(workspace, ".git", "HEAD")), true);
	const payloadBytes = [".env.example", "node_modules/dep/index.js", "shared/value.cjs", "app/intended-untracked.cjs"]
		.reduce((bytes, path) => bytes + readFileSync(join(workspace, path)).byteLength, 0);
	t.diagnostic(`fixture copy: ${elapsedMs.toFixed(1)} ms, ${payloadBytes} regular-file bytes plus two symlinks; no production throughput claim`);
});

// #3009: a producer read failure can still leave a valid partial tar stream.
// Without pipefail, a successful extractor hides that failure and admits probes
// against missing candidate inputs. Reproduced on Windows with a locked file;
// a missing required input gives the same deterministic producer failure here.
test("#3009: a failed archive producer cannot run probes against its partial payload", () => {
	const command = verify.match(SCRATCH_COPY)?.[1];
	assert.ok(command);
	const workspace = mkdtempSync(join(scratch, "producer-source-"));
	writeFileSync(join(workspace, "intended-untracked.txt"), "candidate\n");
	const s = mkdtempSync(join(scratch, "producer-copy-"));
	const producerFailure = 'tar() { if [[ "$*" == *"-cf -"* ]]; then command tar "$@" missing-required-input; else command tar "$@"; fi; }';
	const result = runInScratch(`${producerFailure}\n${command} && printf probe-ran > "$s/probe-ran"`, workspace, s);
	assert.notEqual(result.status, 0, "a successful extractor must not mask its failed producer");
	assert.match(result.stderr, /missing-required-input/);
	assert.equal(readFileSync(join(s, "work", "intended-untracked.txt"), "utf8"), "candidate\n", "the failure produced a readable but incomplete copy");
	assert.equal(existsSync(join(s, "probe-ran")), false, "no verification runs after setup failure");
});

test("#3009: a failed extractor cannot run probes", () => {
	const command = verify.match(SCRATCH_COPY)?.[1];
	assert.ok(command);
	const workspace = mkdtempSync(join(scratch, "extractor-source-"));
	writeFileSync(join(workspace, "candidate.txt"), "candidate\n");
	const s = mkdtempSync(join(scratch, "extractor-copy-"));
	const extractorFailure = 'tar() { if [[ "$*" == *"-xf -"* ]]; then cat > /dev/null; return 2; else command tar "$@"; fi; }';
	const result = runInScratch(`${extractorFailure}\n${command} && printf probe-ran > "$s/probe-ran"`, workspace, s);
	assert.notEqual(result.status, 0);
	assert.equal(existsSync(join(s, "probe-ran")), false);
});

// An unset, empty, relative or root `s` turned `mkdir -p "$s/work"` into `mkdir -p "/work"`. Every
// command that could write is shadowed to only append to a log in this test's scratch, so even a
// missing guard writes nothing else; the guard must stop the copy before any of them runs.
test("#2818: the scratch copy refuses an unset, empty, relative or root s before anything runs", () => {
	const command = verify.match(SCRATCH_COPY)?.[1];
	assert.ok(command);
	const workspace = mkdtempSync(join(scratch, "guard-source-"));
	writeFileSync(join(workspace, "candidate.txt"), "candidate\n");
	const log = join(mkdtempSync(join(scratch, "guard-log-")), "calls.log");
	const shadow = ["mkdir", "tar", "tee", "node", "cp", "ln", "rm", "cat"]
		.map((name) => `${name}() { builtin printf '${name} %s\\n' "$*" >> "$LOG"; }`).join("\n");
	for (const [label, value] of [["unset", undefined], ["empty", ""], ["relative", "rel/dir"], ["root", "/"], ["double root", "//"]] as const) {
		const env: NodeJS.ProcessEnv = { ...process.env, LOG: shellPath(log) };
		for (const key of Object.keys(env)) if (key.toLowerCase() === "s") delete env[key];
		if (value !== undefined) env.s = value;
		const result = spawnSync(SCRATCH_SHELL, ["-c", `${shadow}\n${command} && builtin printf 'probe ran\\n' >> "$LOG"`], { cwd: workspace, env, encoding: "utf8" });
		assert.notEqual(result.status, 0, `${label} s must fail the copy`);
		assert.equal(result.stderr.trim(), "s must name an absolute scratch directory", `${label} s`);
		assert.equal(existsSync(log) ? readFileSync(log, "utf8") : "", "", `${label} s must reach no command`);
	}
	assert.deepEqual(readdirSync(workspace), ["candidate.txt"]);
});

// A tar archive does not record whether a Windows link is a file or a directory link, so links that
// precede their target (here a whole chain) arrive as file links Node cannot follow, however many
// extraction passes run. The copy must deliver every level as a working directory link.
test("#2818: multi-level directory link chains arrive as working links", () => {
	const command = verify.match(SCRATCH_COPY)?.[1];
	assert.ok(command);
	const workspace = mkdtempSync(join(scratch, "chain-source-"));
	mkdirSync(join(workspace, "z-target"));
	writeFileSync(join(workspace, "z-target", "value.txt"), "chain\n");
	const chain = ["chain1", "chain2", "chain3", "chain4"];
	chain.forEach((name, index) => symlinkSync(chain[index + 1] ?? "z-target", join(workspace, name), "dir"));
	const s = mkdtempSync(join(scratch, "chain-copy-"));
	const result = runInScratch(command, workspace, s);
	assert.equal(result.status, 0, result.stderr);
	for (const [index, name] of chain.entries()) {
		const copy = join(s, "work", name);
		assert.ok(lstatSync(copy).isSymbolicLink(), `${name} must stay a symlink`);
		assert.equal(readlinkSync(copy), process.platform === "win32" ? readlinkSync(join(workspace, name)) : chain[index + 1] ?? "z-target");
		assert.ok(statSync(copy).isDirectory(), `${name} itself must resolve to a directory, not only as a middle path component`);
		assert.equal(readFileSync(join(copy, "value.txt"), "utf8"), "chain\n", `${name} must resolve to the target directory`);
	}
});

// On Git Bash for Windows a `node` step repairs and checks every link; its failure must stop probes.
// Elsewhere the copy runs no such step, so the fake never fires (the scratch check still runs for real).
test("#2818: a failed Windows link check cannot run probes", () => {
	const command = verify.match(SCRATCH_COPY)?.[1];
	assert.ok(command);
	const workspace = mkdtempSync(join(scratch, "check-source-"));
	writeFileSync(join(workspace, "candidate.txt"), "candidate\n");
	const s = mkdtempSync(join(scratch, "check-copy-"));
	const checkFailure = 'node() { if [[ " $* " == *" links "* ]]; then builtin printf node-ran > "$s/node-ran"; return 1; fi; command node "$@"; }';
	const result = runInScratch(`${checkFailure}\n${command} && printf probe-ran > "$s/probe-ran"`, workspace, s);
	if (process.platform === "win32") {
		assert.notEqual(result.status, 0, "a failed link check must fail the copy");
		assert.equal(existsSync(join(s, "node-ran")), true);
		assert.equal(existsSync(join(s, "probe-ran")), false, "no verification runs after setup failure");
	} else {
		assert.equal(result.status, 0, result.stderr);
		assert.equal(existsSync(join(s, "node-ran")), false);
		assert.equal(existsSync(join(s, "probe-ran")), true);
	}
	assert.equal(readFileSync(join(s, "work", "candidate.txt"), "utf8"), "candidate\n");
});

// A runtime that does not expose the helper cannot check the scratch, so no copy starts on any platform.
test("#2818: the scratch copy fails before writing when the runner exposes no helper", () => {
	const command = verify.match(SCRATCH_COPY)?.[1];
	assert.ok(command);
	const workspace = mkdtempSync(join(scratch, "nohelper-source-"));
	writeFileSync(join(workspace, "candidate.txt"), "candidate\n");
	const s = mkdtempSync(join(scratch, "nohelper-copy-"));
	const result = runInScratch(`${command} && printf probe-ran > "$s/probe-ran"`, workspace, s, { GENTLE_PI_VERIFIER_COPY_SCRATCH: "" });
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /GENTLE_PI_VERIFIER_COPY_SCRATCH/);
	assert.deepEqual(readdirSync(s), [], "nothing is written to the scratch");
});

// An absolute `s` outside the system temp directory, reached through a link below it, already holding
// `work`, naming the temp directory itself, or carrying `.`/`..` segments is refused by the packaged
// check before `mkdir` or tar run. Every writing command is shadowed to only append to a log in this
// test's scratch, so even a missing check writes nowhere; the real `node` check runs and reads only.
test("#2818: the scratch copy validates real temp containment before any write", () => {
	const command = verify.match(SCRATCH_COPY)?.[1];
	assert.ok(command);
	const workspace = mkdtempSync(join(scratch, "contain-source-"));
	writeFileSync(join(workspace, "candidate.txt"), "candidate\n");
	const log = join(mkdtempSync(join(scratch, "contain-log-")), "calls.log");
	const real = mkdtempSync(join(scratch, "contain-real-"));
	mkdirSync(join(real, "child"));
	const viaLink = join(scratch, `contain-link-${process.pid}`);
	symlinkSync(real, viaLink, "junction");
	const occupied = mkdtempSync(join(scratch, "contain-occupied-"));
	symlinkSync(real, join(occupied, "work"), "junction");
	const fresh = mkdtempSync(join(scratch, "contain-fresh-"));
	const before = [treeSnapshot(real), treeSnapshot(occupied), treeSnapshot(fresh), treeSnapshot(workspace)];
	const shadow = ["mkdir", "tar", "tee", "cp", "ln", "rm", "cat"]
		.map((name) => `${name}() { builtin printf '${name} %s\\n' "$*" >> "$LOG"; }`).join("\n");
	const cases: [string, string, RegExp][] = [
		// A child of the filesystem root (never a temp root) lies outside every accepted temp root wherever the
		// checkout lives; the bare root would stop at the command's own `s` guard instead of the helper.
		["outside the system temp directory", shellPath(join(parse(tmpdir()).root, "copy-scratch-not-temp")), /copy-scratch: scratch must be under the system temp directory/],
		["the system temp directory itself", process.platform === "win32" ? shellPath(tmpdir()) : "/tmp", /copy-scratch: scratch must be under the system temp directory/],
		["reached through a link", `${shellPath(viaLink)}/child`, /copy-scratch: scratch must not pass through a link below the temp directory/],
		["itself a link", shellPath(viaLink), /copy-scratch: scratch must not pass through a link below the temp directory/],
		["already holding work", shellPath(occupied), /copy-scratch: scratch already has a work entry/],
		["with .. segments", `${shellPath(fresh)}/../${fresh.split(sep).at(-1)}`, /copy-scratch: scratch must not contain \. or \.\. segments/],
	];
	for (const [label, value, expected] of cases) {
		const env: NodeJS.ProcessEnv = { ...process.env, LOG: shellPath(log), GENTLE_PI_VERIFIER_COPY_SCRATCH: join(import.meta.dirname, "..", "scripts", "copy-scratch.mjs"), s: value };
		const result = spawnSync(SCRATCH_SHELL, ["-c", `${shadow}\n${command} && builtin printf 'probe ran\\n' >> "$LOG"`], { cwd: workspace, env, encoding: "utf8" });
		assert.notEqual(result.status, 0, `${label}: the copy must fail`);
		assert.match(result.stderr, expected, label);
		assert.equal(existsSync(log) ? readFileSync(log, "utf8") : "", "", `${label}: no writing command may run`);
	}
	assert.deepEqual([treeSnapshot(real), treeSnapshot(occupied), treeSnapshot(fresh), treeSnapshot(workspace)], before);
});

// The Windows link helper runs after tar, so tar itself must not write through a link it has just
// extracted. GNU tar creates absolute and `..` links as placeholders until extraction ends, so a
// (crafted) archive member below such a link fails instead of landing outside the copy; bsdtar (libarchive)
// refuses to extract through the link instead. Either way the member fails and is named in the diagnostic.
test("#2818: the copy's extractor never writes through an extracted link that leaves the copy", () => {
	const root = mkdtempSync(join(scratch, "through-"));
	const outside = join(root, "outside");
	mkdirSync(outside);
	writeFileSync(join(outside, "user-data.txt"), "user\n");
	const extractor = process.platform === "win32" ? "MSYS=winsymlinks:nativestrict tar -xf -" : "tar -xf -";
	for (const [label, target] of [["absolute", shellPath(outside)], ["escaping", "../../outside"]] as const) {
		const source = join(root, label, "a"), member = join(root, label, "b"), work = join(root, label, "s", "work");
		for (const dir of [source, join(member, "leak"), work]) mkdirSync(dir, { recursive: true });
		writeFileSync(join(member, "leak", "pwn.txt"), "pwned\n");
		const env = { ...process.env, A: shellPath(source), B: shellPath(member), W: shellPath(work), T: target, ARCH: shellPath(join(root, label, "crafted.tar")) };
		const build = spawnSync(SCRATCH_SHELL, ["-c", 'set -o pipefail && cd "$A" && MSYS=winsymlinks:nativestrict ln -s "$T" leak && tar -cf "$ARCH" leak && tar -rf "$ARCH" -C "$B" leak/pwn.txt'], { env, encoding: "utf8" });
		assert.equal(build.status, 0, build.stderr);
		const result = spawnSync(SCRATCH_SHELL, ["-c", `set -o pipefail && ${extractor} -C "$W" < "$ARCH"`], { env, encoding: "utf8" });
		assert.notEqual(result.status, 0, `${label}: the member below the link must fail`);
		assert.match(result.stderr, /pwn\.txt/, `${label}: tar reports the refused member`);
		assert.deepEqual(treeSnapshot(outside), ["user-data.txt = user\n"], `${label}: nothing is written outside the copy`);
	}
});

// On Git Bash for Windows a workspace link that is absolute (a junction included) or leaves the workspace
// would let probes reach the workspace or the real filesystem, so the copy refuses it before probes.
// POSIX keeps the single pipeline, which copies such a link verbatim as it always did.
test("#2818: a Windows copy refuses workspace links that leave the workspace", () => {
	const command = verify.match(SCRATCH_COPY)?.[1];
	assert.ok(command);
	const outside = mkdtempSync(join(scratch, "leak-outside-"));
	writeFileSync(join(outside, "user-data.txt"), "user\n");
	for (const [label, target] of [["absolute", outside], ["escaping", join("..", "..", "outside")]] as const) {
		const workspace = mkdtempSync(join(scratch, `leak-${label}-source-`));
		writeFileSync(join(workspace, "candidate.txt"), "candidate\n");
		symlinkSync(target, join(workspace, "leak"), "dir");
		const workspaceBefore = treeSnapshot(workspace);
		const s = mkdtempSync(join(scratch, `leak-${label}-copy-`));
		const result = runInScratch(`${command} && printf probe-ran > "$s/probe-ran"`, workspace, s);
		if (process.platform === "win32") {
			assert.notEqual(result.status, 0, `${label}: the copy must fail`);
			assert.match(result.stderr, /copy-scratch: refused symlinks that leave the copy: leak \((absolute target|escapes the copy)\)/, label);
			assert.equal(existsSync(join(s, "probe-ran")), false, `${label}: no verification runs after setup failure`);
		} else {
			assert.equal(result.status, 0, result.stderr);
			assert.equal(readlinkSync(join(s, "work", "leak")), target, `${label}: POSIX copies the link verbatim`);
		}
		assert.deepEqual(treeSnapshot(workspace), workspaceBefore, `${label}: the workspace is untouched`);
	}
	assert.deepEqual(treeSnapshot(outside), ["user-data.txt = user\n"], "nothing outside the workspace changes");
});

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

// The copy reads the workspace and writes only `$s/work`: the workspace, HOME, TMP and the
// directory holding the scratch keep every byte and link, and nothing appears beside `work`.
test("#2818: the scratch copy writes only inside $s/work", () => {
	const command = verify.match(SCRATCH_COPY)?.[1];
	assert.ok(command);
	const root = mkdtempSync(join(scratch, "confine-"));
	const workspace = join(root, "workspace");
	mkdirSync(join(workspace, "target"), { recursive: true });
	writeFileSync(join(workspace, "target", "value.txt"), "value\n");
	writeFileSync(join(workspace, "file.txt"), "file\n");
	symlinkSync("file.txt", join(workspace, "file-link"));
	symlinkSync("target", join(workspace, "dir-link"), "dir");
	for (const name of ["home", "tmp"]) mkdirSync(join(root, name));
	writeFileSync(join(root, "home", "user-data.txt"), "user\n");
	// Like a verifier's `s=$(mktemp -d)`, the scratch lives in the temp directory the copy runs with.
	const s = mkdtempSync(join(root, "tmp", "s-"));
	const scratchKey = `${relative(root, s).split(sep).join("/")}/`;
	const outside = () => treeSnapshot(root).filter((entry) => !entry.startsWith(scratchKey));
	const before = outside();
	const result = runInScratch(command, workspace, s, { HOME: join(root, "home"), USERPROFILE: join(root, "home"), TMP: join(root, "tmp"), TEMP: join(root, "tmp"), TMPDIR: join(root, "tmp") });
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(outside(), before);
	assert.deepEqual(readdirSync(s), ["work"]);
	assert.equal(readFileSync(join(s, "work", "dir-link", "value.txt"), "utf8"), "value\n");
});

test("#3009: the prescribed tar copy skips a live Unix socket and keeps candidate input", { skip: process.platform === "win32" }, async (t) => {
	const command = verify.match(SCRATCH_COPY)?.[1];
	assert.ok(command);
	// Keep the socket under the OS pathname limit even with a nested TMPDIR.
	const workspace = mkdtempSync(join(tmpdir(), "sock-"));
	const server = createServer();
	t.after(async () => {
		try {
			if (server.listening) {
				await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
			}
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});
	mkdirSync(join(workspace, ".cache"));
	writeFileSync(join(workspace, "intended-untracked.txt"), "candidate\n");
	const socket = join(workspace, ".cache", "socket");
	await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socket, resolve); });
	const s = mkdtempSync(join(scratch, "socket-copy-"));
	const result = runInScratch(command, workspace, s);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(existsSync(join(s, "work", ".cache", "socket")), false);
	assert.equal(readFileSync(join(s, "work", "intended-untracked.txt"), "utf8"), "candidate\n");
	assert.equal(existsSync(socket), true, "the live source socket is untouched");
});

// T21 (L44): in after4, verify reported a behavior already present at the
// baseline (B x5, unchecked import amounts the request kept "as they do today")
// and a value far outside the realistic domain (B x4, sums near 9e15) as
// blockers; each forced a correction round. Blockers need provenance and
// realistic inputs; the rest are reported as advisories.
test("T21: verify grades severity by provenance and realistic inputs", () => {
	containsAll(verify, [
		"## Severity",
		"A blocker is a defect the change caused or a spec item the change leaves unmet",
		"Before calling a finding a blocker, reproduce it at the baseline",
		"already present at the baseline and not asked to change is a pre-existing advisory",
		"only with inputs outside the realistic domain",
		"is an advisory",
		"Any file, flag, or value a user can feed through the program's own commands is realistic input, hand-edited files included",
		"a rule the request sets for one entry path holds for every path that creates the same data",
		"Silently ignoring an option or value the user passed explicitly, with a success exit, is always a blocker",
		"An unrequested change to the output, error text, or line numbering of a command that existed at the baseline is change-caused and a blocker, even when it looks like an improvement",
	], "verify severity rule");
});

// T22 (L45): R-xh x4 ran about six verify/fix/recheck rounds on one delivery
// (each recheck found something new) and hit the 60 min timeout; the only rule
// was "resolve every unmet item before closing". Corrections are bounded.
test("T22: verify blockers get one correction batch and one scoped recheck", () => {
	containsAll(verification, [
		"5. **One correction**",
		"one correction batch that fixes every reported blocker",
		"one re-verify limited to those blockers",
		"never a new full sweep",
		"Blockers still open after that leave the unit `status: partial`, naming any genuine human decision; independent authorized work continues",
		"Advisories never start a correction",
		"A second correction runs automatically only when the recheck shows the same blocker still failing",
		"a new finding never earns one",
	], "verification correction bound");
	containsAll(verify, [
		"Keep the scratch path in your commands; never write it, or anything else, to a file outside the scratch",
		"NO_UPDATE_NOTIFIER=1",
		"Create the scratch directory with `mktemp -d` under the system temp directory, never inside the workspace",
		"`NODE_COMPILE_CACHE`",
		"leave no new file in the workspace",
	], "verify scratch hygiene");
});

test("T16: verify keeps its repository and tool boundaries", () => {
	containsAll(verify, [
		"Do not edit, write, or fix findings.",
		"install dependencies, or mutate repository state",
		"Treat every unexpected mutation as a blocker",
	], "verify boundaries");
	const tools = verify.split("---")[1] ?? "";
	assert.ok(!/\n {2}- (edit|write)\n/.test(tools), "verify must not gain edit or write tools");
});

test("T16: the verify handoff names probe command forms and the scratch location, never just read-only", () => {
	const item = verification.split("\n").find((line) => line.startsWith("4. **Verify handoff**"));
	assert.ok(item, "verify handoff item is missing");
	containsAll(item, [
		"the probe command forms (tests, CLI, typecheck)",
		"probes on isolated state",
		"fresh `mktemp -d` scratch copy",
		"never just \"read-only\"",
	], "verify handoff");
});

// T17b (L42): preparation for an understood inline write stays inline, but
// discovery cannot evade the evidence budget merely because a write is planned.
test("T17b: inline-write preparation is distinct from discovery", () => {
	const core = read("assets/orchestrator.md");
	const rule = core.split("\n").find((line) => line.includes("**Evidence-budget rule**"));
	assert.ok(rule, "Evidence-budget rule is missing");
	assert.match(rule, /Exempt only preparation for an understood inline write, not discovery/);
	assert.match(rule, /cumulative discovery each batch, never reset/);
	assert.match(core, /No explore, worker, or verifier unless a trigger fires/);
});

test("T17: the always-on Explore step delegates exploration only for a map the parent needs", () => {
	for (const persona of ["gentleman", "neutral"] as const) {
		const prompt = __testing.buildGentlePrompt(persona, scratch, ["read"]);
		const step = prompt.split("\n").find((line) => line.startsWith("2. **Explore.**"));
		assert.ok(step, "ODD step 2 Explore is missing");
		containsAll(step, [
			"Do not delegate exploration of files you will read anyway to work inline",
			"explore only for a map you need to decide or route",
		], "ODD Explore step");
	}
});
