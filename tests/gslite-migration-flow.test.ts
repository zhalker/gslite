import assert from "node:assert/strict";
import test from "node:test";
import { consumeOwnedLauncherEvidence, runMigrationFlow, type MigrationFlowDeps, type MigrationFlowInput } from "../lib/gslite-migration-flow.ts";
import { globalRemovalFailureMessage, globalRemovalGroupQuestion, globalRemovalQuestion, type MigrationState } from "../lib/gslite-global-removal.ts";
import { PATH_ENTRY_CHANGED_MESSAGE, type PathEntryPlan } from "../lib/gslite-path-entry.ts";

const npm = { status: "found", owner: "npm", packageRoot: "/global/gslite" } as const;
const pnpm = { status: "found", owner: "pnpm", packageRoot: "/pnpm/gslite" } as const;
const profile: PathEntryPlan = { kind: "profile", path: "/user/.bashrc", line: 'export PATH="/owned/bin:$PATH" # gslite bundled install', create: true };
const none: PathEntryPlan = { kind: "none", reason: "bin-already-on-path" };
function fixture(options: { plan?: PathEntryPlan; answers?: (string | undefined)[]; owner?: typeof npm | typeof pnpm | { status: "absent" } | { status: "unverified"; reason: string }; state?: MigrationState; env?: Record<string, string>; tty?: boolean; failed?: boolean; refused?: boolean; refusal?: string; verifyFails?: boolean } = {}) {
	const stderr: string[] = [], questions: string[] = [], calls: string[] = [];
	let state = options.state;
	const answers = [...(options.answers ?? ["yes", "yes"])];
	const deps: MigrationFlowDeps = {
		platform: "linux", env: options.env ?? { PATH: "/owned/bin:/usr/bin" }, homeDir: "/user", stateHome: "/user/.gslite", packageRoot: "/global/gslite", scratch: "/scratch",
		stdinIsTTY: options.tty ?? true, stderrIsTTY: options.tty ?? true,
		stderr: { write: text => { stderr.push(text); } },
		prompt: async question => { questions.push(question); return answers.shift(); },
		runCommand: async () => assert.fail("only injected removal functions may run commands"),
		planPathEntry: () => { calls.push("plan"); return options.plan ?? none; },
		applyPathEntry: () => { calls.push("apply"); return { status: "unchanged" }; },
		predictShadow: () => null,
		ownerOfPackageRoot: async () => { calls.push("owner"); return options.owner ?? npm; },
		locateGlobalGslite: async () => { calls.push("locate"); return options.owner ?? pnpm; },
		removeGlobalGslite: async input => { calls.push(`remove:${input.expected.owner}`); return options.failed ? { status: "failed", command: "npm uninstall -g @zhalker/gslite", detail: "fixture failure" } : options.refused ? { status: "refused", reason: options.refusal ?? "owner changed" } : { status: "removed" }; },
		readMigrationState: () => { calls.push("read-state"); return state ? { status: "found", state } : { status: "absent" }; },
		writeMigrationState: (_home, next) => { calls.push("write-state"); state = next; return { status: "written" }; },
	};
	const input: MigrationFlowInput = { kind: "bundled-install", argv: [], binDir: "/owned/bin", ownedLauncher: false,
		verifyLauncher: async () => { calls.push("verify"); if (options.verifyFails) throw new Error("broken launcher"); },
	};
	return { deps, input, stderr, questions, calls, state: () => state, run: (change: Partial<MigrationFlowInput> = {}) => runMigrationFlow({ ...input, ...change }, deps) };
}

for (const item of [
	{ label: "non-TTY", tty: false }, { label: "CI", env: { CI: "true" } }, { label: "empty CI", env: { CI: "" } },
	{ label: "rpc", argv: ["--mode", "rpc"] }, { label: "json", argv: ["--mode=json"] },
	{ label: "print", argv: ["-p", "message"] }, { label: "long print", argv: ["--print"] },
]) test(`non-interactive ${item.label}: exact instructions, no prompt or persistent changes`, async () => {
	const f = fixture({ plan: profile, tty: item.tty, env: item.env });
	assert.equal(await f.run({ argv: item.argv ?? [] }), true);
	assert.deepEqual(f.questions, []);
	assert.deepEqual(f.calls, ["verify", "plan", "owner"]);
	assert.equal(f.state(), undefined);
	assert.deepEqual(f.stderr, [
		'gslite: Add this line to /user/.bashrc, then open a new terminal: export PATH="/owned/bin:$PATH" # gslite bundled install\n',
		"gslite: Remove the old global @zhalker/gslite manually with: npm uninstall -g @zhalker/gslite\n",
	]);
});

test("declined profile edit predicts shadowing against unchanged PATH", async () => {
	const f = fixture({ plan: profile, answers: ["no"], owner: { status: "absent" }, env: { PATH: "/old/bin" } });
	f.deps.predictShadow = input => input.plan.kind === "profile" ? null : "/old/bin/gslite";
	assert.equal(await f.run(), true);
	assert.deepEqual(f.questions, ["Add /owned/bin to your PATH (/user/.bashrc)? [y/N]"]);
	assert.deepEqual(f.calls, ["verify", "plan", "owner"]);
	assert.equal(f.state(), undefined);
	assert.deepEqual(f.stderr, [
		"gslite: Complete the migration to the verified bundled GSLite launcher\n",
		'gslite: Add this line to /user/.bashrc, then open a new terminal: export PATH="/owned/bin:$PATH" # gslite bundled install\n',
		"gslite: warning: /old/bin/gslite may shadow the owned gslite launcher on PATH\n",
	]);
});

for (const tty of [false, true]) test(`unsafe manual instructions omit rejected shell code (interactive: ${tty})`, async () => {
	const f = fixture({ tty, owner: { status: "absent" }, plan: { kind: "manual", line: "", reason: "The bin path cannot be safely quoted; choose a quoting-safe owned launcher path" } });
	assert.equal(await f.run(), true);
	assert.deepEqual(f.questions, []);
	assert.equal(f.state(), undefined);
	assert.deepEqual(f.stderr, [
		...(tty ? ["gslite: Complete the migration to the verified bundled GSLite launcher\n"] : []),
		"gslite: The bin path cannot be safely quoted; choose a quoting-safe owned launcher path\n",
	]);
});

test("stderr must also be a TTY", async () => {
	const f = fixture(); f.deps.stderrIsTTY = false;
	assert.equal(await f.run(), true); assert.deepEqual(f.questions, []); assert.ok(!f.calls.includes("write-state"));
});

for (const answer of ["yes", "no", undefined]) test(`PATH profile consent ${String(answer)}`, async () => {
	const f = fixture({ plan: profile, answers: [answer, "no"] });
	assert.equal(await f.run(), true);
	assert.equal(f.questions[0], "Add /owned/bin to your PATH (/user/.bashrc)? [y/N]");
	assert.equal(f.calls.includes("apply"), answer === "yes");
	assert.equal(f.questions[1], globalRemovalQuestion("npm"));
	assert.deepEqual(f.state(), { removalDeclined: true });
});

test("registry apply prints the adapter message and shadow warning", async () => {
	const f = fixture({ plan: { kind: "registry", key: "Environment", name: "Path", entry: "C:\\owned\\bin", systemRoot: "C:\\Windows" }, owner: pnpm, answers: ["y"] });
	f.deps.platform = "win32";
	f.deps.applyPathEntry = () => ({ status: "changed", message: PATH_ENTRY_CHANGED_MESSAGE, receipt: { schema: "gslite.path-entry/v1", kind: "registry", key: "Environment", name: "Path", entry: "C:\\owned\\bin", systemRoot: "C:\\Windows" } });
	f.deps.predictShadow = () => "C:\\machine\\gslite.cmd";
	assert.equal(await f.run(), true);
	assert.equal(f.questions[0], "Add /owned/bin to your PATH (HKCU\\Environment\\Path)? [y/N]");
	assert.ok(f.stderr.includes(`gslite: ${PATH_ENTRY_CHANGED_MESSAGE}\n`));
	assert.ok(f.stderr.includes("gslite: warning: C:\\machine\\gslite.cmd may shadow the owned gslite launcher on PATH\n"));
	assert.deepEqual(f.state(), { pendingRemoval: { owner: "pnpm", packageRoot: pnpm.packageRoot } });
});

for (const owner of [{ status: "absent" } as const, { status: "unverified", reason: "linked" } as const]) test(`${owner.status} owner never prompts for removal`, async () => {
	const f = fixture({ owner }); assert.equal(await f.run(), true); assert.deepEqual(f.questions, []); assert.equal(f.state(), undefined);
});

test("manual plan prints exact line without a PATH question", async () => {
	const f = fixture({ owner: { status: "absent" }, plan: { kind: "manual", path: "/user/profile", line: "manual export", reason: "unsafe" } });
	assert.equal(await f.run(), true); assert.deepEqual(f.questions, []);
	assert.deepEqual(f.stderr, ["gslite: Complete the migration to the verified bundled GSLite launcher\n", "gslite: Add this line to /user/profile, then open a new terminal: manual export\n"]);
});

for (const answer of ["y", "N", undefined]) test(`npm removal consent ${String(answer)}`, async () => {
	const f = fixture({ answers: [answer] }); assert.equal(await f.run(), true);
	assert.deepEqual(f.questions, [globalRemovalQuestion("npm")]);
	assert.equal(f.calls.includes("remove:npm"), answer === "y");
	assert.deepEqual(f.state(), answer === "y" ? {} : { removalDeclined: true });
});

for (const kind of ["bundled-install", "first-run"] as const) test(`${kind} reports partial removal failure`, async () => {
	const f = fixture({ failed: true }); assert.equal(await f.run({ kind }), false);
	assert.ok(f.stderr.includes(`gslite: ${globalRemovalFailureMessage("npm")}\n`));
	assert.ok(f.stderr.includes("gslite: fixture failure\n"));
	assert.equal(f.calls.includes("write-state"), false);
});

test("changed owner is refused with recovery command", async () => {
	const f = fixture({ refused: true }); assert.equal(await f.run(), false);
	assert.ok(f.stderr.includes("gslite: owner changed\n"));
	assert.ok(f.stderr.includes("gslite: Remove the old global @zhalker/gslite manually with: npm uninstall -g @zhalker/gslite\n"));
});

// pnpm 11 `remove -g` removes the whole install group: a refused pnpm removal may
// mean the group became shared without a recorded confirmation or is otherwise
// unverified, so no pnpm removal command is offered.
const UNSAFE_PNPM = "pnpm remove -g @zhalker/gslite";
const SHARED_GROUP = "pnpm 11 global install group identity or membership changed after it was verified; nothing was removed";
const UNVERIFIED_GROUP = "pnpm 11 global install group manifest /pnpm/global/v11/0001-abc/package.json cannot be read safely; pnpm remove -g removes the whole group, so it is not removed automatically";
const PNPM_REFUSED = "gslite: The old global @zhalker/gslite was not removed; the bundled launcher stays installed. No pnpm removal command is suggested: pnpm 11 removes a whole global install group, so check which packages share that group before removing anything manually\n";
const pending = { pendingRemoval: { owner: "pnpm", packageRoot: pnpm.packageRoot } } as const;
for (const refusal of [SHARED_GROUP, "owner changed"]) for (const item of [
	{ label: "deferred owned run", change: { kind: "owned-run", ownedLauncher: true } as const, state: pending as MigrationState, calls: ["read-state", "verify", "locate", "remove:pnpm"] },
	{ label: "explicit bundled-install from the owned wrapper", change: { ownedLauncher: true } as const, state: undefined, calls: ["verify", "plan", "owner", "locate", "remove:pnpm"] },
]) test(`${item.label}: refused pnpm removal (${refusal === SHARED_GROUP ? "group became shared" : refusal}) never offers ${UNSAFE_PNPM}`, async () => {
	const f = fixture({ owner: { status: "unverified", reason: "selected bundled package" }, state: item.state, answers: ["yes"], refused: true, refusal });
	f.deps.locateGlobalGslite = async () => { f.calls.push("locate"); return pnpm; };
	assert.equal(await f.run(item.change), false);
	assert.deepEqual(f.questions, [globalRemovalQuestion("pnpm")]);
	assert.deepEqual(f.calls, item.calls);
	assert.deepEqual(f.state(), item.state, "no decline recorded and no pending removal cleared");
	assert.deepEqual(f.stderr.filter(line => line.includes(UNSAFE_PNPM)), []);
	assert.deepEqual(f.stderr.slice(-2), [`gslite: ${refusal}\n`, PNPM_REFUSED]);
});

for (const kind of ["bundled-install", "first-run"] as const) for (const tty of [true, false]) test(`${kind} discovery of an unverified pnpm group: no question, runner or removal command (interactive: ${tty})`, async () => {
	const f = fixture({ owner: { status: "unverified", reason: UNVERIFIED_GROUP }, tty, plan: none, answers: ["yes"] });
	assert.equal(await f.run({ kind }), true);
	assert.deepEqual(f.questions, []);
	assert.ok(!f.calls.some(call => call.startsWith("remove:")));
	assert.equal(f.state(), undefined);
	assert.deepEqual(f.stderr.filter(line => line.includes(UNSAFE_PNPM)), []);
});

for (const change of [{ kind: "owned-run", ownedLauncher: true } as const, { ownedLauncher: true } as const]) test(`owned ${change.kind ?? "bundled-install"} locating an unverified pnpm group: no question, runner or removal command`, async () => {
	const f = fixture({ owner: { status: "unverified", reason: "selected bundled package" }, state: pending, answers: ["yes"] });
	f.deps.locateGlobalGslite = async () => { f.calls.push("locate"); return { status: "unverified", reason: UNVERIFIED_GROUP }; };
	assert.equal(await f.run(change), true);
	assert.deepEqual(f.questions, []);
	assert.ok(!f.calls.some(call => call.startsWith("remove:")));
	assert.deepEqual(f.state(), pending);
	assert.deepEqual(f.stderr.filter(line => line.includes(UNSAFE_PNPM)), []);
});

for (const plan of [none, { kind: "none", reason: "line-already-present" } as const, profile]) test(`pnpm on PATH plan ${plan.kind}/${"reason" in plan ? plan.reason : "apply"} records pending without removing`, async () => {
	const f = fixture({ owner: pnpm, plan }); assert.equal(await f.run(), true);
	assert.ok(!f.calls.some(c => c.startsWith("remove:")));
	assert.deepEqual(f.state(), { pendingRemoval: { owner: "pnpm", packageRoot: pnpm.packageRoot } });
	assert.ok(f.stderr.includes("gslite: Global pnpm removal will be offered on the next interactive run from the owned launcher in a new terminal\n"));
});

for (const answer of ["no", undefined]) test(`pnpm PATH declined ${String(answer)}: no pending state`, async () => {
	const f = fixture({ owner: pnpm, plan: profile, answers: [answer], env: {} }); assert.equal(await f.run(), true);
	assert.equal(f.state(), undefined); assert.equal(f.calls.includes("write-state"), false);
	assert.ok(f.stderr.includes("gslite: Remove the old global @zhalker/gslite manually with: pnpm remove -g @zhalker/gslite\n"));
});

test("existing profile line without bin in process PATH may defer; manual plan may not", async () => {
	for (const plan of [{ kind: "none", reason: "line-already-present" } as const, { kind: "manual", line: "export", reason: "unsafe" } as const]) {
		const f = fixture({ owner: pnpm, plan, env: {} }); await f.run();
		assert.equal(f.state(), undefined);
	}
});

for (const ownedLauncher of [false, true]) test(`deferred offer requires owned evidence ${ownedLauncher}`, async () => {
	const f = fixture({ owner: pnpm, state: { pendingRemoval: { owner: "pnpm", packageRoot: pnpm.packageRoot } }, answers: ["yes"] });
	assert.equal(await f.run({ kind: "owned-run", ownedLauncher }), true);
	assert.deepEqual(f.questions, ownedLauncher ? [globalRemovalQuestion("pnpm")] : []);
	assert.equal(f.calls.includes("remove:pnpm"), ownedLauncher);
	assert.equal(f.calls.includes("owner"), false);
	assert.equal(f.calls.includes("plan"), false);
});

test("decline asked once, explicit bundled-install re-offers", async () => {
	const f = fixture({ owner: pnpm, state: { pendingRemoval: { owner: "pnpm", packageRoot: pnpm.packageRoot } }, answers: [undefined, "no"] });
	await f.run({ kind: "owned-run", ownedLauncher: true }); await f.run({ kind: "owned-run", ownedLauncher: true });
	assert.deepEqual(f.questions, [globalRemovalQuestion("pnpm")]);
	assert.deepEqual(f.state(), { removalDeclined: true });
	await f.run();
	assert.deepEqual(f.state(), { pendingRemoval: { owner: "pnpm", packageRoot: pnpm.packageRoot } });
});

for (const owner of [npm, { status: "absent" } as const, { status: "unverified", reason: "unknown" } as const, { ...pnpm, packageRoot: "/different" }]) test(`deferred mismatched owner ${JSON.stringify(owner)}`, async () => {
	const f = fixture({ owner: owner as typeof pnpm, state: { pendingRemoval: { owner: "pnpm", packageRoot: pnpm.packageRoot } } });
	assert.equal(await f.run({ kind: "owned-run", ownedLauncher: true }), true); assert.deepEqual(f.questions, []);
});

const winPnpmRoot = "C:\\Users\\Tony\\AppData\\Local\\pnpm\\global\\5\\node_modules\\@zhalker\\gslite";
for (const answer of ["no", "yes"]) test(`Windows case-equivalent pending pnpm root still offers deferred removal, answer ${answer}`, async () => {
	const pending = { pendingRemoval: { owner: "pnpm", packageRoot: winPnpmRoot.toLowerCase() } } as const;
	const f = fixture({ owner: { ...pnpm, packageRoot: winPnpmRoot } as unknown as typeof pnpm, state: pending, answers: [answer] });
	f.deps.platform = "win32";
	const expected: unknown[] = [];
	const remove = f.deps.removeGlobalGslite;
	f.deps.removeGlobalGslite = async input => { expected.push(input.expected); return remove(input); };
	assert.equal(await f.run({ kind: "owned-run", ownedLauncher: true }), true);
	assert.deepEqual(f.questions, [globalRemovalQuestion("pnpm")]);
	if (answer === "no") {
		assert.deepEqual(f.calls, ["read-state", "verify", "locate", "write-state"]);
		assert.deepEqual(f.state(), { removalDeclined: true });
		assert.deepEqual(f.stderr, []);
	} else {
		// The rediscovered identity, not the persisted text, reaches the primitive that re-verifies ownership.
		assert.deepEqual(expected, [{ owner: "pnpm", packageRoot: winPnpmRoot, group: undefined }]);
		assert.deepEqual(f.state(), {});
	}
});

for (const item of [
	{ platform: "linux", pending: "/pnpm/GSLite", found: "/pnpm/gslite" },
	{ platform: "win32", pending: winPnpmRoot.toLowerCase(), found: winPnpmRoot.replace("gslite", "gslite-other") },
]) test(`deferred pending root must be the same path on ${item.platform}: ${item.pending} vs ${item.found}`, async () => {
	const pending = { pendingRemoval: { owner: "pnpm", packageRoot: item.pending } } as const;
	const f = fixture({ owner: { ...pnpm, packageRoot: item.found } as unknown as typeof pnpm, state: pending, answers: ["yes"] });
	f.deps.platform = item.platform;
	assert.equal(await f.run({ kind: "owned-run", ownedLauncher: true }), true);
	assert.deepEqual(f.questions, []);
	assert.deepEqual(f.calls, ["read-state", "verify", "locate"]);
	assert.deepEqual(f.state(), pending);
});

test("non-interactive deferred run does not even read state", async () => {
	const f = fixture({ tty: false, state: { pendingRemoval: pnpm } });
	assert.equal(await f.run({ kind: "owned-run", ownedLauncher: true }), true);
	assert.deepEqual(f.calls, []); assert.deepEqual(f.stderr, []);
});

test("launcher verification failure precedes any PATH or removal action", async () => {
	const f = fixture({ verifyFails: true }); assert.equal(await f.run(), false);
	assert.deepEqual(f.calls, ["verify"]); assert.deepEqual(f.questions, []);
	assert.deepEqual(f.stderr, ["gslite: Migration was not completed: broken launcher; the bundled launcher stays installed. The old global installation was not removed\n"]);
});

test("home-bound owned evidence is consumed, not inherited", () => {
	for (const value of ["/owned", "/different", undefined]) {
		const context = { [Symbol.for("gslite.owned-launcher/v1")]: value, KEEP: "yes" };
		assert.equal(consumeOwnedLauncherEvidence(context, "/owned"), value === "/owned");
		assert.deepEqual(context, { KEEP: "yes" });
	}
});

test("explicit bundled-install from an owned wrapper re-offers a declined pnpm removal", async () => {
	const f = fixture({ owner: { status: "unverified", reason: "selected bundled package" }, state: { removalDeclined: true }, answers: ["y"] });
	f.deps.locateGlobalGslite = async () => pnpm;
	assert.equal(await f.run({ ownedLauncher: true }), true);
	assert.deepEqual(f.questions, [globalRemovalQuestion("pnpm")]);
	assert.ok(f.calls.includes("remove:pnpm")); assert.deepEqual(f.state(), {});
});

test("an unexpected removal exception never claims the old global was preserved", async () => {
	const f = fixture(); f.deps.removeGlobalGslite = async () => { throw new Error("fixture throw"); };
	assert.equal(await f.run(), false);
	assert.deepEqual(f.stderr, [
		"gslite: Complete the migration to the verified bundled GSLite launcher\n",
		`gslite: ${globalRemovalFailureMessage("npm")}\n`,
		"gslite: fixture throw\n",
	]);
	assert.equal(f.state(), undefined);
});

for (const change of [{ kind: "owned-run", ownedLauncher: true } as const, { ownedLauncher: true } as const]) test(`owned ${change.kind ?? "bundled-install"}: an unexpected pnpm removal exception warns of partial removal without offering ${UNSAFE_PNPM}`, async () => {
	const f = fixture({ owner: { status: "unverified", reason: "selected bundled package" }, state: pending, answers: ["yes"] });
	f.deps.locateGlobalGslite = async () => { f.calls.push("locate"); return pnpm; };
	f.deps.removeGlobalGslite = async input => { f.calls.push(`remove:${input.expected.owner}`); throw new Error("fixture throw"); };
	assert.equal(await f.run(change), false);
	assert.deepEqual(f.questions, [globalRemovalQuestion("pnpm")]);
	assert.ok(f.calls.includes("remove:pnpm"));
	assert.ok(!f.calls.includes("write-state"), "no decline recorded and no pending removal cleared");
	assert.deepEqual(f.state(), pending);
	assert.deepEqual(f.stderr.filter(line => line.includes(UNSAFE_PNPM)), []);
	assert.deepEqual(f.stderr.slice(-2), [
		"gslite: could not remove the global @zhalker/gslite with pnpm; it may be partially removed. The bundled GSLite launcher stays installed. No pnpm removal command is suggested: pnpm 11 removes a whole global install group, so check which packages share that group before removing anything manually\n",
		"gslite: fixture throw\n",
	]);
});

test("an unexpected npm removal exception keeps its manual command and records no state", async () => {
	const f = fixture(); f.deps.removeGlobalGslite = async () => { throw new Error("fixture throw"); };
	assert.equal(await f.run(), false);
	assert.ok(!f.calls.includes("write-state"));
	assert.deepEqual(f.stderr.slice(-2), [
		"gslite: could not remove the global @zhalker/gslite with npm; it may be partially removed. The bundled GSLite launcher stays installed. Remove it manually with: npm uninstall -g @zhalker/gslite\n",
		"gslite: fixture throw\n",
	]);
});

test("state write failure reports failure, never removes after a decline", async () => {
	const f = fixture({ answers: ["no"] });
	f.deps.writeMigrationState = () => ({ status: "failed", reason: "fixture permission denied" });
	assert.equal(await f.run(), false); assert.ok(!f.calls.includes("remove:npm"));
	assert.ok(f.stderr.includes("gslite: could not save migration state: fixture permission denied\n"));
});

test("first-run respects a saved decline, explicit npm bundled-install re-offers", async () => {
	const f = fixture({ state: { removalDeclined: true }, answers: ["y"] });
	assert.equal(await f.run({ kind: "first-run" }), true); assert.deepEqual(f.questions, []);
	assert.equal(await f.run(), true); assert.deepEqual(f.questions, [globalRemovalQuestion("npm")]);
});

test("noninteractive pnpm prints its exact command without recording pending removal", async () => {
	const f = fixture({ owner: pnpm, tty: false }); assert.equal(await f.run(), true);
	assert.deepEqual(f.questions, []); assert.equal(f.state(), undefined);
	assert.ok(f.stderr.includes("gslite: Remove the old global @zhalker/gslite manually with: pnpm remove -g @zhalker/gslite\n"));
	assert.ok(!f.calls.includes("read-state")); assert.ok(!f.calls.includes("write-state"));
});

test("PATH apply failure never offers global removal", async () => {
	const f = fixture({ plan: profile }); f.deps.applyPathEntry = () => { throw new Error("PATH receipt failed"); };
	assert.equal(await f.run(), false); assert.deepEqual(f.questions, ["Add /owned/bin to your PATH (/user/.bashrc)? [y/N]"]);
	assert.ok(!f.calls.includes("owner"));
});

test("migration state and PATH receipt live under the GSLite state home, never the user home", async () => {
	const f = fixture({ plan: profile, owner: pnpm, answers: ["yes"] });
	const homes: string[] = [];
	f.deps.applyPathEntry = (_plan, options) => { homes.push(`apply:${options.home}`); return { status: "changed", message: PATH_ENTRY_CHANGED_MESSAGE, receipt: { schema: "gslite.path-entry/v1", kind: "profile", path: "/user/.bashrc", line: "x", created: true, identity: { dev: 1, ino: 1 } } }; };
	f.deps.readMigrationState = home => { homes.push(`read:${home}`); return { status: "absent" }; };
	f.deps.writeMigrationState = home => { homes.push(`write:${home}`); return { status: "written" }; };
	await f.run();
	assert.ok(homes.length > 0, "the flow touched state or receipt");
	assert.deepEqual(homes.filter(entry => !entry.endsWith(":/user/.gslite")), []);
});

// A failed pnpm removal may leave the group partially removed or with changed
// membership, so the warning keeps partial/bundled/manual recovery but never
// recommends the whole-group pnpm command.
for (const change of [{ kind: "owned-run", ownedLauncher: true } as const, { ownedLauncher: true } as const]) test(`owned ${change.kind ?? "bundled-install"}: a failed pnpm removal warns of partial removal without offering ${UNSAFE_PNPM}`, async () => {
	const f = fixture({ owner: { status: "unverified", reason: "selected bundled package" }, state: pending, answers: ["yes"] });
	f.deps.locateGlobalGslite = async () => { f.calls.push("locate"); return pnpm; };
	f.deps.removeGlobalGslite = async input => {
		f.calls.push(`remove:${input.expected.owner}`);
		return { status: "failed", command: UNSAFE_PNPM, detail: `${globalRemovalFailureMessage("pnpm")}\nexit 1: manager detail` };
	};
	assert.equal(await f.run(change), false);
	assert.deepEqual(f.questions, [globalRemovalQuestion("pnpm")]);
	assert.ok(!f.calls.includes("write-state"), "no decline recorded and no pending removal cleared");
	assert.deepEqual(f.state(), pending);
	assert.deepEqual(f.stderr.filter(line => line.includes(UNSAFE_PNPM)), []);
	assert.deepEqual(f.stderr.slice(-2), [
		"gslite: could not remove the global @zhalker/gslite with pnpm; it may be partially removed. The bundled GSLite launcher stays installed. No pnpm removal command is suggested: pnpm 11 removes a whole global install group, so check which packages share that group before removing anything manually\n",
		"gslite: exit 1: manager detail\n",
	]);
});

// T5 S7: a verified pnpm 11 group with other members is listed and needs an
// explicit confirmation that the whole group (and those members) will be removed.
const sharedGroup: { group: string; identity: string; otherMembers: string[] } = { group: "/pnpm/global/v11/1234-abc", identity: "dev:ino", otherMembers: ["@other/tool", "typescript"] };
const sharedPnpm = { ...pnpm, group: sharedGroup } as const;

test("shared pnpm group: deferred owned run lists every other member and binds consent to the verified group", async () => {
	const f = fixture({ owner: { status: "unverified", reason: "selected bundled package" }, state: { pendingRemoval: { owner: "pnpm", packageRoot: pnpm.packageRoot } }, answers: ["yes"] });
	f.deps.locateGlobalGslite = async () => { f.calls.push("locate"); return sharedPnpm; };
	const expected: unknown[] = [];
	f.deps.removeGlobalGslite = async input => { expected.push(input.expected); f.calls.push(`remove:${input.expected.owner}`); return { status: "removed" }; };
	assert.equal(await f.run({ kind: "owned-run", ownedLauncher: true }), true);
	assert.deepEqual(f.questions, [globalRemovalGroupQuestion("pnpm", sharedGroup.otherMembers)]);
	assert.deepEqual(expected, [{ owner: "pnpm", packageRoot: pnpm.packageRoot, group: sharedGroup }]);
	assert.deepEqual(f.state(), {});
});

for (const answer of ["no", undefined]) test(`shared pnpm group declined (${String(answer)}): no removal, decline recorded`, async () => {
	const f = fixture({ owner: sharedPnpm, state: { pendingRemoval: { owner: "pnpm", packageRoot: pnpm.packageRoot } }, answers: [answer] });
	f.deps.locateGlobalGslite = async () => sharedPnpm;
	assert.equal(await f.run({ kind: "owned-run", ownedLauncher: true }), true);
	assert.deepEqual(f.questions, [globalRemovalGroupQuestion("pnpm", sharedGroup.otherMembers)]);
	assert.ok(!f.calls.includes("remove:pnpm"));
	assert.deepEqual(f.state(), { removalDeclined: true });
});

test("noninteractive shared pnpm group: no prompt, no removal, no bare pnpm command", async () => {
	const f = fixture({ owner: sharedPnpm, tty: false, plan: none, answers: ["yes"] });
	assert.equal(await f.run(), true);
	assert.deepEqual(f.questions, []);
	assert.ok(!f.calls.some(call => call.startsWith("remove:")));
	assert.equal(f.state(), undefined);
	assert.deepEqual(f.stderr.filter(line => line.includes("pnpm remove -g")), []);
});

test("sole-member pnpm group (empty otherMembers) still asks the normal question", async () => {
	const sole = { ...pnpm, group: { group: "/pnpm/global/v11/g", identity: "id1", otherMembers: [] } };
	const f = fixture({ owner: sole, state: { pendingRemoval: { owner: "pnpm", packageRoot: pnpm.packageRoot } }, answers: ["yes"] });
	f.deps.locateGlobalGslite = async () => sole;
	assert.equal(await f.run({ kind: "owned-run", ownedLauncher: true }), true);
	assert.deepEqual(f.questions, [globalRemovalQuestion("pnpm")]);
	assert.ok(f.calls.includes("remove:pnpm"));
});

test("sole pnpm group: owned run binds the verified group identity for removal", async () => {
	const sole = { ...pnpm, group: { group: "/pnpm/global/v11/g", identity: "id1", otherMembers: [] } };
	const f = fixture({ owner: sole, state: { pendingRemoval: { owner: "pnpm", packageRoot: pnpm.packageRoot } }, answers: ["yes"] });
	f.deps.locateGlobalGslite = async () => sole;
	const expected: unknown[] = [];
	f.deps.removeGlobalGslite = async input => { expected.push(input.expected); f.calls.push(`remove:${input.expected.owner}`); return { status: "removed" }; };
	assert.equal(await f.run({ kind: "owned-run", ownedLauncher: true }), true);
	assert.deepEqual(f.questions, [globalRemovalQuestion("pnpm")]);
	assert.deepEqual(expected, [{ owner: "pnpm", packageRoot: pnpm.packageRoot, group: sole.group }]);
});

test("shared pnpm group membership change after consent: refused, pending preserved, no pnpm command", async () => {
	const f = fixture({ owner: sharedPnpm, state: { pendingRemoval: { owner: "pnpm", packageRoot: pnpm.packageRoot } }, answers: ["yes"] });
	f.deps.locateGlobalGslite = async () => sharedPnpm;
	f.deps.removeGlobalGslite = async () => ({ status: "refused", reason: "pnpm 11 global install group identity or membership changed after it was verified; nothing was removed" });
	assert.equal(await f.run({ kind: "owned-run", ownedLauncher: true }), false);
	assert.deepEqual(f.questions, [globalRemovalGroupQuestion("pnpm", sharedGroup.otherMembers)]);
	assert.deepEqual(f.state(), { pendingRemoval: { owner: "pnpm", packageRoot: pnpm.packageRoot } });
	assert.deepEqual(f.stderr.filter(line => line.includes("pnpm remove -g")), []);
});
