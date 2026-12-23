import assert from "node:assert/strict";
import fs, { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createDesktopFeedExtension, type DesktopFeedOptions } from "../extensions/gentle-desktop-feed.ts";
import desktopRpc from "../extensions/gentle-desktop-rpc.ts";
import {
	answerKeys,
	createDesktopActionInbox,
	DESKTOP_ACTION_RESULT_SCHEMA,
	DESKTOP_ACTION_SCHEMA,
	desktopActionInboxDir,
	desktopActionOutboxDir,
	parseDesktopAction,
	privateWindowsDirectories,
	questionShape,
	setDesktopActionAclRunnerForTesting,
	runDesktopAction,
	sweepDesktopActionOrphans,
	type DesktopActionOwners,
} from "../lib/desktop-feed-actions.ts";
import type { DesktopFeedSnapshot, DesktopFeedTimers } from "../lib/desktop-feed.ts";
import { DESKTOP_FEED_BUILTIN_COMMANDS } from "../lib/desktop-feed.ts";
import { desktopFeedFile } from "../lib/desktop-feed-store.ts";
import { publishChoiceAnswerHandle, publishQuestionnaireAnswerHandle } from "../lib/desktop-feed-answers.ts";
import { DESKTOP_AGENTS_SERVICE_CHANNEL, DESKTOP_AGENTS_SERVICE_SCHEMA } from "../lib/desktop-rpc-agents.ts";
import { DESKTOP_JOBS_SERVICE_CHANNEL, DESKTOP_JOBS_SERVICE_SCHEMA, type DesktopJobEntry } from "../lib/desktop-rpc-jobs.ts";
import { DESKTOP_RPC_SCHEMA, type DesktopRpcOutcome } from "../lib/desktop-rpc.ts";
import { INTERACTIVE_HOST_ENV } from "../lib/rpc-host.ts";
import { NOTIFICATION_ATTENTION_EVENT } from "../lib/notification-events.ts";
import { registerYoloSessionPolicy } from "../lib/yolo-session-policy.ts";

// T7 (odd/tasks/herdr-desktop.md, S2/S5): the desktop's actions reach a live
// Gentle Shell session through a private per-session inbox, and every action
// goes through the same owner the desktop RPC already uses — never around it.

const NOW = Date.UTC(2026, 10, 15, 12, 0, 0);
const settle = () => new Promise((resolve) => setTimeout(resolve, 150));
const GENTLE_ENV = { PI_PROGRAM_STATUS_APP: "gentle-shell", HERDR_ENV: "1", HERDR_PANE_ID: "t7" };

// ---- Harness ----

function fakeTimers() {
	const pending = new Map<number, () => void>();
	const delays: number[] = [];
	let next = 0;
	const timers: DesktopFeedTimers = {
		set(fn, ms) { next += 1; pending.set(next, fn); delays.push(ms); return next; },
		clear(handle) { pending.delete(handle as number); },
	};
	return { timers, delays, get armed() { return pending.size; }, run() { const fns = [...pending.values()]; pending.clear(); for (const fn of fns) fn(); } };
}

function fakeBus() {
	const listeners = new Map<string, Set<(data: unknown) => void>>();
	return {
		on(name: string, fn: (data: unknown) => void) {
			const set = listeners.get(name) ?? new Set();
			set.add(fn);
			listeners.set(name, set);
			return () => { set.delete(fn); };
		},
		emit(name: string, data: unknown) { for (const fn of [...(listeners.get(name) ?? [])]) fn(data); },
	};
}

type Handler = (event: any, ctx: any) => unknown;
function fakePi() {
	const bus = fakeBus();
	const handlers = new Map<string, Handler[]>();
	const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
	// What pi.sendUserMessage received (T11 send_prompt).
	const sent: Array<{ content: unknown; options: unknown }> = [];
	// pi refuses a prompt while it compacts (agent-session prompt(): "Cannot submit a prompt
	// while compaction is in progress") and its runtime swallows the error (V9).
	const refused: Array<{ content: unknown; options: unknown }> = [];
	const state = { compacting: false };
	const pi = {
		on(name: string, fn: Handler) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); return () => {}; },
		events: bus,
		registerCommand(name: string, command: any) { commands.set(name, command); },
		registerTool() {},
		getThinkingLevel: () => "high",
		sendUserMessage(content: unknown, options: unknown) { (state.compacting ? refused : sent).push({ content, options }); },
	} as unknown as ExtensionAPI;
	const fire = (name: string, event: unknown, ctx: unknown) => { for (const fn of handlers.get(name) ?? []) fn(event, ctx); };
	return { pi, bus, commands, fire, sent, refused, setCompacting(value: boolean) { state.compacting = value; } };
}

function fakeCtx(cwd: string, overrides: Record<string, unknown> = {}) {
	const widgets: Array<{ key: string; lines: string[] }> = [];
	const notices: string[] = [];
	return {
		cwd, mode: "tui", hasUI: true,
		isIdle: () => true,
		model: { id: "claude-opus-5-5", provider: "anthropic", reasoning: true, contextWindow: 200_000 },
		modelRegistry: { isUsingOAuth: () => true },
		getContextUsage: () => ({ tokens: 1000, contextWindow: 200_000, percent: 0.5 }),
		ui: {
			setWidget(key: string, lines: string[]) { widgets.push({ key, lines }); },
			setStatus() {},
			notify(message: string) { notices.push(message); },
			select: async () => undefined,
			getAllThemes: () => [{}],
			confirm: async () => true,
		},
		widgets, notices,
		sessionManager: {
			getSessionId: () => "sess-1",
			getSessionFile: () => "/agent/sessions/--w--/2026_sess-1.jsonl",
			getSessionName: () => undefined,
			getCwd: () => cwd,
			getBranch: () => [],
			getEntries: () => [],
			getLeafId: () => null,
		},
		...overrides,
	};
}

interface OwnerCalls { cancelJob: string[]; cancelSubagent: string[] }

/** Minimal jobs and agents owners speaking the existing owner-service contracts. */
function fakeOwners(bus: ReturnType<typeof fakeBus>, calls: OwnerCalls, idle = false) {
	// `idle`: the job and the subagent have finished, so nothing of the session runs (T7 escalations).
	const job: DesktopJobEntry = idle ? { id: "j1", label: "npm test", status: "exited", startedAt: 1, endedAt: 2 } : { id: "j1", label: "npm test", status: "running", startedAt: 1 };
	bus.on(DESKTOP_JOBS_SERVICE_CHANNEL, (payload) => {
		(payload as { respond(service: unknown): void }).respond({
			schema: DESKTOP_JOBS_SERVICE_SCHEMA,
			read: () => ({ sessionId: "sess-1", jobs: [job] }),
			cancel: (id: string) => { calls.cancelJob.push(id); return id === "j1" ? { kind: "ok", job: { ...job, status: "stopped", endedAt: 2 }, changed: true } : { kind: "not_found" }; },
			observe: () => () => {},
			dispose: () => {},
		});
	});
	const agent = { id: "a1", agent: "gentle-writer", status: idle ? "completed" : "running", model: "sonnet", lastStep: "writing", usage: { total: 10, cost: 0.1 } };
	bus.on(DESKTOP_AGENTS_SERVICE_CHANNEL, (payload) => {
		(payload as { respond(service: unknown): void }).respond({
			schema: DESKTOP_AGENTS_SERVICE_SCHEMA,
			read: () => ({ sessionId: "sess-1", agents: [agent] }),
			cancel: (id: string) => { calls.cancelSubagent.push(id); return id === "a1" ? { kind: "ok", agent, requested: true, changed: false } : { kind: "not_found" }; },
			observe: () => () => {},
			dispose: () => {},
		});
	});
}

function harness(t: test.TestContext, { idle, ...options }: Partial<DesktopFeedOptions> & { owner?: "real" | "refusing" | "none"; idle?: boolean } = {}) {
	const root = mkdtempSync(join(tmpdir(), "desktop-actions-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	const workspace = join(root, "workspace");
	const configHome = join(root, "config");
	mkdirSync(workspace, { recursive: true });
	mkdirSync(configHome, { recursive: true });
	const clock = fakeTimers();
	const h = fakePi();
	const calls: OwnerCalls = { cancelJob: [], cancelSubagent: [] };
	const setModes: string[] = [];
	fakeOwners(h.bus, calls, idle);
	const ownerEnv = { ...GENTLE_ENV, GENTLE_PI_CONFIG_HOME: configHome };
	if ((options.owner ?? "real") === "real") {
		// Count every owner setMode the adapter receives without changing what it
		// does (registered first, so it wraps the request before the owner answers).
		h.bus.on("gentle:yolo:host-ui", (payload) => {
			const request = payload as { respond(adapter: unknown): void };
			const original = request.respond;
			request.respond = (adapter: any) => {
				if (adapter && typeof adapter.setMode === "function") {
					const setMode = adapter.setMode;
					adapter.setMode = async (mode: string) => { setModes.push(mode); return setMode(mode); };
				}
				original(adapter);
			};
		});
		registerYoloSessionPolicy(h.pi, ownerEnv, { resolveIdentity: async () => "workspace:test" });
	} else if (options.owner === "refusing") {
		h.bus.on("gentle:yolo:host-ui", (payload) => {
			(payload as { respond(adapter: unknown): void }).respond({
				read: async () => "OFF",
				readSnapshot: async () => ({ yolo: "OFF", mode: "normal", defaultMode: "normal" }),
				setMode: async (mode: string) => { setModes.push(mode); return false; },
				toggle: async () => {},
				observe: () => () => {},
				dispose: () => {},
			});
		});
	}
	let fireWatch: (() => void) | undefined;
	let watchClosed = 0;
	createDesktopFeedExtension({
		env: GENTLE_ENV,
		agentDir,
		now: () => NOW,
		timers: clock.timers,
		git: () => async () => ({ stdout: "", code: 128 }),
		parentOf: async () => undefined,
		profile: () => ({ name: undefined, tier: undefined }),
		realpath: (path) => path,
		sweep: () => {},
		actionWatch: (_dir, onChange) => { fireWatch = onChange; return () => { watchClosed += 1; }; },
		...options,
	})(h.pi);
	const ctx = fakeCtx(workspace);
	const inbox = desktopActionInboxDir(agentDir, "sess-1");
	const outbox = desktopActionOutboxDir(agentDir, "sess-1");
	const feedFile = desktopFeedFile(agentDir, "sess-1");
	const action = (id: string, kind: string, args: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
		JSON.stringify({ schema: DESKTOP_ACTION_SCHEMA, id, sessionId: "sess-1", kind, args, createdAt: new Date(NOW - 1000).toISOString(), ...extra });
	return {
		...h, ctx, clock, agentDir, inbox, outbox, calls, setModes,
		get watchClosed() { return watchClosed; },
		start: async () => { h.fire("session_start", { reason: "startup" }, ctx); await settle(); clock.run(); await settle(); clock.run(); },
		drop(name: string, text: string) { writeFileSync(join(inbox, name), text); },
		action,
		/** Fire the inbox watch, let the owners answer, flush the debounced snapshot. */
		async deliver() { fireWatch?.(); await settle(); await settle(); clock.run(); },
		result(id: string) {
			const file = join(outbox, `${id}.json`);
			return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
		},
		// The session's pid marker (`.owner`) is not an action.
		inboxFiles: () => readdirSync(inbox).filter((name) => !name.startsWith(".")),
		snapshot: () => JSON.parse(readFileSync(feedFile, "utf8")) as DesktopFeedSnapshot,
	};
}

const WINDOWS = process.platform === "win32";
const WINDOWS_ONLY = WINDOWS ? false : "the Windows DACL boundary only exists on Windows";
const SYSTEM_SID = "S-1-5-18";
const ADMINISTRATORS_SID = "S-1-5-32-544";

interface WindowsAclReading { owner: string; protected: boolean; rules: Array<{ sid: string; type: string; rights: string; inherited: boolean }> }

/**
 * Reads owners and access rules straight from Windows (Get-Acl), apart from
 * the code under test: the current user's SID and, per path, its owner,
 * whether its rules are protected from inheritance, and every rule.
 */
function readWindowsAcl(paths: string[]): { user: string; entries: WindowsAclReading[] } {
	const script = `$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::InputEncoding=[System.Text.Encoding]::UTF8
[object[]]$paths=ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
$sid=[System.Security.Principal.SecurityIdentifier]
$entries=@(foreach($path in $paths) {
  $acl=Get-Acl -LiteralPath ([string]$path)
  [pscustomobject]@{owner=$acl.GetOwner($sid).Value;protected=$acl.AreAccessRulesProtected;rules=@($acl.GetAccessRules($true,$true,$sid) | ForEach-Object { [pscustomobject]@{sid=$_.IdentityReference.Value;type=[string]$_.AccessControlType;rights=[string]$_.FileSystemRights;inherited=$_.IsInherited} })}
})
ConvertTo-Json -Compress -Depth 5 -InputObject @{user=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value;entries=$entries}`;
	const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	const output = execFileSync(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { encoding: "utf8", input: JSON.stringify(paths), timeout: 60_000, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
	return JSON.parse(output);
}

type PrivateEntry = [path: string, kind: "directory" | "file", posixMode: number];

/**
 * Each entry is a real directory or file (never a link) that only its user can
 * reach. POSIX: owned by this uid with the exact mode. Windows has no POSIX
 * mode (Node reports only the read-only attribute: 0o666 writable), so there
 * privacy is read from the ACL itself: owned by the user (or Administrators,
 * for an elevated run), and allowed to exactly the user, SYSTEM and
 * Administrators with full control and nobody else — a folder through its
 * own protected rules, a file through the rules it inherits from that folder.
 */
function assertPrivateEntries(entries: PrivateEntry[]) {
	for (const [path, kind] of entries) {
		const stat = lstatSync(path);
		assert.equal(stat.isSymbolicLink(), false, `${path} is not a link`);
		assert.equal(kind === "directory" ? stat.isDirectory() : stat.isFile(), true, `${path} is a ${kind}`);
		if (kind === "file") assert.equal(stat.nlink, 1, `${path} has one name`);
	}
	if (!WINDOWS) {
		for (const [path, , posixMode] of entries) {
			const stat = lstatSync(path);
			assert.equal(stat.uid, process.getuid!(), `${path} is the user's`);
			assert.equal(stat.mode & 0o777, posixMode, `${path} mode`);
		}
		return;
	}
	const acl = readWindowsAcl(entries.map(([path]) => path));
	const user = acl.user.toUpperCase();
	assert.equal(acl.entries.length, entries.length);
	entries.forEach(([path, kind], index) => {
		assert.equal(lstatSync(path).mode & 0o777, 0o666, `${path} stays writable`);
		const entry = acl.entries[index]!;
		assert.ok([user, ADMINISTRATORS_SID].includes(entry.owner.toUpperCase()), `${path} owner ${entry.owner}`);
		assert.deepEqual(entry.rules.map((rule) => rule.sid.toUpperCase()).sort(), [user, SYSTEM_SID, ADMINISTRATORS_SID].sort(), `${path} grants exactly the user, SYSTEM and Administrators`);
		for (const rule of entry.rules) {
			assert.equal(rule.type, "Allow", `${path} ${rule.sid}`);
			assert.equal(rule.rights, "FullControl", `${path} ${rule.sid}`);
			assert.equal(rule.inherited, kind === "file", `${path} ${rule.sid} inherited`);
		}
		assert.equal(entry.protected, kind === "directory", `${path} protected from its parent`);
	});
}

// ---- The inbox ----

test("S2: the session creates a private inbox and outbox, and removes them when it ends", async (t) => {
	const h = harness(t);
	await h.start();
	const desktop = join(h.agentDir, "desktop");
	assertPrivateEntries([
		[desktop, "directory", 0o700],
		[join(desktop, "inbox"), "directory", 0o700],
		[join(desktop, "outbox"), "directory", 0o700],
		[h.inbox, "directory", 0o700],
		[h.outbox, "directory", 0o700],
		[join(h.inbox, ".owner"), "file", 0o600],
	]);
	h.fire("session_shutdown", { reason: "quit" }, h.ctx);
	assert.equal(existsSync(h.inbox), false);
	assert.equal(existsSync(h.outbox), false);
	assert.equal(h.watchClosed, 1);
});

test("S2: set_permission_mode goes through the permission owner once and the snapshot follows it", async (t) => {
	const h = harness(t, { idle: true });
	await h.start();
	assert.equal(h.snapshot().permission!.mode, "normal");
	h.drop("p1.json", h.action("p1", "set_permission_mode", { mode: "super-yolo" }));
	await h.deliver();
	assert.deepEqual(h.setModes, ["super-yolo"], "the owner decides, once");
	assert.deepEqual(h.inboxFiles(), [], "the handled file is removed");
	const result = h.result("p1");
	assert.equal(result.schema, DESKTOP_ACTION_RESULT_SCHEMA);
	assert.equal(result.id, "p1");
	assert.equal(result.kind, "set_permission_mode");
	assert.equal(result.ok, true);
	assert.equal(result.data.mode, "super-yolo");
	assertPrivateEntries([[join(h.outbox, "p1.json"), "file", 0o600]]);
	assert.equal(h.snapshot().permission!.mode, "super-yolo");
	h.drop("p2.json", h.action("p2", "set_permission_mode", { mode: "normal" }));
	await h.deliver();
	assert.deepEqual(h.setModes, ["super-yolo", "normal"]);
	assert.equal(h.snapshot().permission!.mode, "normal");
});

test("S2: an owner refusal of super-yolo is reported and changes nothing", async (t) => {
	const h = harness(t, { owner: "refusing", idle: true });
	await h.start();
	h.drop("p1.json", h.action("p1", "set_permission_mode", { mode: "super-yolo" }));
	await h.deliver();
	assert.deepEqual(h.setModes, ["super-yolo"]);
	assert.deepEqual(h.result("p1").error, { code: "permission_denied", message: "Permission mode unchanged for this session" });
	assert.equal(h.result("p1").ok, false);
	assert.equal(h.snapshot().permission!.mode, "normal");
	assert.deepEqual(h.inboxFiles(), []);
});

test("S2: cancel_job and cancel_subagent call their owners exactly once with the id", async (t) => {
	const h = harness(t);
	await h.start();
	h.drop("c1.json", h.action("c1", "cancel_job", { id: "j1" }));
	h.drop("c2.json", h.action("c2", "cancel_subagent", { id: "a1" }));
	await h.deliver();
	assert.deepEqual(h.calls.cancelJob, ["j1"]);
	assert.deepEqual(h.calls.cancelSubagent, ["a1"]);
	assert.equal(h.result("c1").ok, true);
	assert.equal(h.result("c1").data.job.status, "stopped");
	assert.equal(h.result("c2").ok, true);
	assert.equal(h.result("c2").data.agent.id, "a1");
	h.drop("c3.json", h.action("c3", "cancel_job", { id: "nope" }));
	await h.deliver();
	assert.equal(h.result("c3").ok, false);
	assert.equal(h.result("c3").error.code, "not_found");
	assert.deepEqual(h.inboxFiles(), []);
});

test("S2: a crashed session's inbox and outbox are swept once they are old and its snapshot is gone", (t) => {
	const agentDir = mkdtempSync(join(tmpdir(), "desktop-actions-sweep-"));
	t.after(() => rmSync(agentDir, { recursive: true, force: true }));
	const old = (Date.now() - 11 * 60_000) / 1000;
	const make = (session: string, age: number | undefined, snapshot: boolean) => {
		for (const dir of [desktopActionInboxDir(agentDir, session), desktopActionOutboxDir(agentDir, session)]) {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			writeFileSync(join(dir, "x.json"), "{}");
			if (age !== undefined) utimesSync(dir, age, age);
		}
		if (snapshot) { mkdirSync(join(agentDir, "desktop", "sessions"), { recursive: true }); writeFileSync(desktopFeedFile(agentDir, session), "{}"); }
	};
	make("dead", old, false);
	make("fresh", undefined, false);
	make("alive", old, true);
	make("mine", old, false);
	sweepDesktopActionOrphans(agentDir, "mine");
	assert.equal(existsSync(desktopActionInboxDir(agentDir, "dead")), false);
	assert.equal(existsSync(desktopActionOutboxDir(agentDir, "dead")), false);
	for (const kept of ["fresh", "alive", "mine"]) {
		assert.ok(existsSync(desktopActionInboxDir(agentDir, kept)), kept);
		assert.ok(existsSync(desktopActionOutboxDir(agentDir, kept)), kept);
	}
});

// ---- Guards: each rejection has no side effect ----

test("S2: rejected actions never reach an owner, are removed and answer why", async (t) => {
	const h = harness(t);
	await h.start();
	const target = join(h.agentDir, "target.json");
	writeFileSync(target, h.action("g1", "cancel_job", { id: "j1" }));
	symlinkSync(target, join(h.inbox, "g1.json"));
	h.drop("g2.json", h.action("g2", "cancel_job", { id: "j1" }, { pad: "x".repeat(17 * 1024) }));
	h.drop("g3.json", h.action("g3", "cancel_job", { id: "j1" }, { createdAt: new Date(NOW - 61_000).toISOString() }));
	h.drop("g4.json", h.action("g4", "run_shell", { command: "rm -rf /" }));
	h.drop("g5.json", h.action("g5", "cancel_job", { id: "j1" }, { sessionId: "other" }));
	h.drop("g6.json", h.action("g6", "set_permission_mode", { mode: "super-yolo", persist: true, extra: 1 }));
	h.drop("g7.json", h.action("g7", "answer_question", { toolCallId: "call-1", option: 0 }));
	h.drop("g8.json", h.action("g8", "cancel_job", { id: "j1" }, { createdAt: new Date(NOW + 60_000).toISOString() }));
	h.drop("g9.json", h.action("other-id", "cancel_job", { id: "j1" }));
	await h.deliver();
	assert.deepEqual(h.calls, { cancelJob: [], cancelSubagent: [] });
	assert.deepEqual(h.setModes, []);
	assert.equal(h.snapshot().permission!.mode, "normal");
	assert.deepEqual(h.inboxFiles(), []);
	assert.ok(existsSync(target), "a symlink is removed, never followed");
	const codes = Object.fromEntries(["g1", "g2", "g3", "g4", "g5", "g6", "g7", "g8", "g9"].map((id) => [id, h.result(id)?.error?.code]));
	assert.deepEqual(codes, {
		g1: "unsafe_file", g2: "too_large", g3: "stale", g4: "unknown_kind", g5: "wrong_session",
		g6: "invalid_action", g7: "question_mismatch", g8: "stale", g9: "invalid_action",
	});
});

/**
 * Puts `around` in front of every `fs.openSync` until the returned restore
 * runs: the inbox reads through the shared `node:fs` exports, so this places a
 * writer's move between the inbox's check of an entry and its open. Opens made
 * from inside `around` pass straight through.
 */
function aroundOpen(t: test.TestContext, around: (path: string, open: () => number) => number): () => void {
	const original = fs.openSync;
	let busy = false;
	fs.openSync = ((path: fs.PathLike, ...rest: unknown[]) => {
		const open = () => (original as (...args: unknown[]) => number)(path, ...rest);
		if (busy) return open();
		busy = true;
		try { return around(String(path), open); } finally { busy = false; }
	}) as typeof fs.openSync;
	syncBuiltinESMExports();
	let restored = false;
	const restore = () => { if (restored) return; restored = true; fs.openSync = original; syncBuiltinESMExports(); };
	t.after(restore);
	return restore;
}

test("S2: an action file swapped for a link between its check and its open is refused, never followed", async (t) => {
	const h = harness(t);
	await h.start();
	const target = join(h.agentDir, "target.json");
	const linked = h.action("r1", "cancel_job", { id: "j1" });
	writeFileSync(target, linked);
	const entry = join(h.inbox, "r1.json");
	const text = h.action("r1", "cancel_job", { id: "j1" });
	h.drop("r1.json", text);
	let swaps = 0;
	// Every check sees a regular file; every open meets a link to the target.
	const restore = aroundOpen(t, (path, open) => {
		if (path !== entry) return open();
		swaps += 1;
		unlinkSync(entry);
		symlinkSync(target, entry);
		try { return open(); } finally { unlinkSync(entry); writeFileSync(entry, text); }
	});
	try { await h.deliver(); } finally { restore(); }
	assert.ok(swaps >= 1, "the open met the link");
	assert.ok(swaps <= 3, "a writer that keeps swapping is not retried without end");
	assert.deepEqual(h.calls, { cancelJob: [], cancelSubagent: [] });
	assert.deepEqual(h.setModes, []);
	assert.deepEqual(h.inboxFiles(), [], "the refused entry is removed");
	assert.equal(readFileSync(target, "utf8"), linked, "the link's target is left as it was");
	assert.deepEqual(h.result("r1").error, { code: "unsafe_file", message: "Refused a linked or unreadable action file" });
	assert.equal(h.result("r1").ok, false);
});

test("S2: an action file a writer replaces with a new regular file between its check and its open still runs once", async (t) => {
	const h = harness(t);
	await h.start();
	const entry = join(h.inbox, "r2.json");
	h.drop("r2.json", h.action("r2", "cancel_job", { id: "j1" }));
	let swaps = 0;
	const restore = aroundOpen(t, (path, open) => {
		if (path === entry && swaps === 0) {
			swaps += 1;
			const temporary = join(h.inbox, ".r2.tmp");
			writeFileSync(temporary, h.action("r2", "cancel_job", { id: "j1" }));
			renameSync(temporary, entry);
		}
		return open();
	});
	try { await h.deliver(); } finally { restore(); }
	assert.equal(swaps, 1);
	assert.deepEqual(h.calls, { cancelJob: ["j1"], cancelSubagent: [] });
	assert.equal(h.result("r2").ok, true);
	assert.equal(h.result("r2").data.job.status, "stopped");
	assert.deepEqual(readdirSync(h.inbox).filter((name) => name !== ".owner"), []);
});

// ---- Windows privacy (the DACL boundary) ----

const FAKE_USER = "S-1-5-21-1-2-3-1001";
const PRIVATE_SDDL = `D:PAI(A;OICI;FA;;;${FAKE_USER})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`;
const aclAnswer = (entries: Array<{ owner?: string; dacl?: string; rewritten?: boolean }>, extra: Record<string, unknown> = {}) => JSON.stringify({
	schema: "gentle-shell.desktop-action-acl/v1", user: FAKE_USER, localAdministrator: "S-1-5-21-1-2-3-500",
	entries: entries.map((entry, index) => ({ index, owner: entry.owner ?? FAKE_USER, dacl: entry.dacl ?? PRIVATE_SDDL, rewritten: entry.rewritten ?? false })),
	...extra,
});

function aclScratch(t: test.TestContext) {
	const root = mkdtempSync(join(tmpdir(), "desktop-actions-acl-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const dirs = [join(root, "a"), join(root, "a", "b")];
	mkdirSync(dirs[1]!, { recursive: true });
	return { root, dirs };
}

test("S2: the Windows DACL step accepts only a read-back private owner and DACL, and reports what it rewrote", (t) => {
	const { dirs } = aclScratch(t);
	const inputs: string[] = [];
	assert.deepEqual(privateWindowsDirectories(dirs, (script, input) => { inputs.push(input); assert.match(script, /SetAccessControl/); return aclAnswer([{ rewritten: true }, {}]); }), [true, false]);
	assert.deepEqual(inputs.map((input) => JSON.parse(input)), [dirs.map((path) => ({ path, enforce: true }))], "the folders travel on stdin, parents first");
	const refused = (answer: string | (() => string)) => assert.throws(() => privateWindowsDirectories(dirs, typeof answer === "string" ? () => answer : answer));
	refused(() => { throw new Error("powershell missing"); });
	refused("not json");
	refused(aclAnswer([{}]));
	refused(aclAnswer([{}, {}], { schema: "other" }));
	refused(aclAnswer([{}, { owner: "S-1-5-21-9-9-9-1002" }]));
	refused(aclAnswer([{}, { dacl: `${PRIVATE_SDDL}(A;OICI;0x1301bf;;;S-1-5-21-9-9-9-1002)` }]));
	refused(aclAnswer([{}, { dacl: `D:PAI(A;OICI;FA;;;${FAKE_USER})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;BU)` }]));
	refused(aclAnswer([{}, { dacl: `D:AI(A;OICIID;FA;;;${FAKE_USER})(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)` }]));
	refused(aclAnswer([{}, { dacl: `D:PAI(A;OICI;FA;;;${FAKE_USER})(A;OICI;FA;;;SY)` }]));
});

test("S2: the Windows DACL step refuses a link, and a folder replaced while its DACL is written", (t) => {
	const { root, dirs } = aclScratch(t);
	let calls = 0;
	assert.throws(() => privateWindowsDirectories(dirs, () => {
		calls += 1;
		renameSync(dirs[1]!, join(root, "moved"));
		mkdirSync(dirs[1]!);
		return aclAnswer([{}, {}]);
	}));
	assert.equal(calls, 1);
	const target = join(root, "elsewhere");
	mkdirSync(target);
	const link = join(root, "a", "link");
	symlinkSync(target, link, WINDOWS ? "junction" : "dir");
	assert.throws(() => privateWindowsDirectories([dirs[0]!, link], () => { calls += 1; return aclAnswer([{}, {}]); }));
	assert.equal(calls, 1, "a link is refused before any DACL is written");
});

/** Fails Windows ACL steps on purpose: answers a private read-back for every folder except `loose` (by index). */
const looseAnswer = (input: string, loose: number) => {
	const count = (JSON.parse(input) as unknown[]).length;
	return aclAnswer(Array.from({ length: count }, (_value, index) => (index === loose ? { dacl: `${PRIVATE_SDDL}(A;OICI;0x1301bf;;;S-1-5-21-9-9-9-1002)` } : {})));
};

test("S2: on Windows the inbox stays shut when its folders cannot be made private", { skip: WINDOWS_ONLY }, async (t) => {
	setDesktopActionAclRunnerForTesting((_script, input) => looseAnswer(input, 0));
	t.after(() => setDesktopActionAclRunnerForTesting());
	const h = harness(t);
	mkdirSync(h.inbox, { recursive: true });
	h.drop("f1.json", h.action("f1", "cancel_job", { id: "j1" }));
	await h.start();
	await h.deliver();
	assert.deepEqual(h.calls, { cancelJob: [], cancelSubagent: [] });
	assert.equal(existsSync(join(h.outbox, "f1.json")), false, "no answer is written");
	assert.deepEqual(h.inboxFiles(), ["f1.json"], "nothing is read");
	assert.equal(existsSync(join(h.inbox, ".owner")), false, "the session never announces the inbox");
});

const UNPRIVATE = { code: "unsafe_file", message: "Refused an action file left in the inbox before it was private" };
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/** The folders a box was set aside to, in its parent: `<box>.<state>-<uuid>`. */
function setAsideOf(box: string, state: "untrusted" | "refused" | "kept" | "refusals"): string[] {
	const pattern = new RegExp(`^${basename(box)}\\.${state}-${UUID}$`);
	return readdirSync(dirname(box)).filter((entry) => pattern.test(entry)).map((entry) => join(dirname(box), entry));
}

/** The inbox alone with recording owners, so a second session start can follow a first on the same folders. */
function directInbox(agentDir: string) {
	const calls: string[] = [];
	const owners: DesktopActionOwners = {
		setPermissionMode: async (mode) => { calls.push(`mode:${mode}`); return { ok: true, data: { mode } }; },
		cancelJob: async (id) => { calls.push(`job:${id}`); return { ok: true, data: { id } }; },
		cancelSubagent: async (id) => { calls.push(`agent:${id}`); return { ok: true, data: { id } }; },
		question: () => undefined, working: () => false, abortTurn: () => { calls.push("abort"); },
		permissionMode: () => "normal", busyAt: () => false,
		sendPrompt: (text) => { calls.push(`prompt:${text}`); return { queued: false }; },
	};
	let fire: (() => void) | undefined;
	const clock = fakeTimers();
	const inbox = createDesktopActionInbox({ agentDir, sessionId: "sess-1", owners, now: () => NOW, timers: clock.timers, watch: (_dir, onChange) => { fire = onChange; return () => {}; } });
	return {
		calls, inbox, clock,
		async deliver() { fire?.(); await settle(); },
		answer(id: string) { const file = join(inbox.outbox, `${id}.json`); return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined; },
	};
}

const actionFor = (id: string, kind: string, args: Record<string, unknown>) =>
	JSON.stringify({ schema: DESKTOP_ACTION_SCHEMA, id, sessionId: "sess-1", kind, args, createdAt: new Date(NOW - 1000).toISOString() });

/** Session folders under a scratch temp folder whose DACL they inherit (not private), holding `files`. */
function unprivateSession(t: test.TestContext, files: Record<string, string> = {}) {
	const agentDir = join(mkdtempSync(join(tmpdir(), "desktop-actions-unprivate-")), "agent");
	t.after(() => rmSync(dirname(agentDir), { recursive: true, force: true }));
	const inbox = desktopActionInboxDir(agentDir, "sess-1");
	const outbox = desktopActionOutboxDir(agentDir, "sess-1");
	mkdirSync(inbox, { recursive: true });
	mkdirSync(outbox, { recursive: true });
	for (const [name, text] of Object.entries(files)) writeFileSync(join(inbox, name), text);
	return { agentDir, inbox, outbox };
}

/** Puts `around` in front of `fs.renameSync` until the returned restore runs (the inbox moves through the shared exports). */
function aroundRename(t: test.TestContext, around: (from: string, to: string, rename: () => void) => void): () => void {
	const original = fs.renameSync;
	fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => around(String(from), String(to), () => original(from, to))) as typeof fs.renameSync;
	syncBuiltinESMExports();
	let restored = false;
	const restore = () => { if (restored) return; restored = true; fs.renameSync = original; syncBuiltinESMExports(); };
	t.after(restore);
	return restore;
}

test("S2: on Windows what this session's boxes held before they were private is set aside whole, answered unread and never run", { skip: WINDOWS_ONLY }, async (t) => {
	const h = harness(t);
	// mkdir under the scratch temp folder: both boxes inherit its DACL, not private.
	mkdirSync(h.inbox, { recursive: true });
	mkdirSync(h.outbox, { recursive: true });
	const planted: Record<string, string> = {
		"x1.json": h.action("x1", "cancel_job", { id: "j1" }),
		"x3.json": h.action("x3", "send_prompt", { text: "injected" }),
		"x!5.json": h.action("x5", "cancel_job", { id: "j1" }),
		".x6.json": h.action("x6", "cancel_job", { id: "j1" }),
		"notes.txt": "the user's notes",
	};
	for (const [name, text] of Object.entries(planted)) writeFileSync(join(h.inbox, name), text);
	// A link to a valid action outside the inbox: moved with the folder, never followed.
	const target = join(h.agentDir, "target.json");
	const targetText = h.action("x4", "cancel_job", { id: "j1" });
	writeFileSync(target, targetText);
	symlinkSync(target, join(h.inbox, "x4.json"));
	// An unread answer, and a link where this session's answer for x1 would go.
	const unread = JSON.stringify({ schema: DESKTOP_ACTION_RESULT_SCHEMA, id: "x2", ok: true });
	writeFileSync(join(h.outbox, "x2.json"), unread);
	const elsewhere = join(h.agentDir, "elsewhere.json");
	writeFileSync(elsewhere, "untouched");
	symlinkSync(elsewhere, join(h.outbox, "x1.json"));
	await h.start();
	await h.deliver();
	assert.deepEqual(h.calls, { cancelJob: [], cancelSubagent: [] });
	assert.deepEqual(h.sent, [], "no prompt reaches pi");
	assert.deepEqual(h.setModes, []);
	assert.deepEqual(readdirSync(h.inbox), [".owner"], "a fresh inbox");
	for (const id of ["x1", "x3", "x4"]) {
		const answer = h.result(id);
		assert.deepEqual(answer.error, UNPRIVATE, id);
		assert.equal(answer.ok, false, id);
		assert.equal(answer.kind, null, `${id} was never read`);
		assert.equal(answer.sessionId, "sess-1", id);
	}
	assert.deepEqual(readdirSync(h.outbox).sort(), ["x1.json", "x3.json", "x4.json"], "a fresh outbox: no answer for the other names");
	// Nothing is deleted: both old boxes are kept, as they were.
	const [oldInbox, ...moreInboxes] = setAsideOf(h.inbox, "refused");
	assert.ok(oldInbox, "the old inbox is kept, marked answered");
	assert.deepEqual(moreInboxes, []);
	assert.deepEqual(setAsideOf(h.inbox, "untrusted"), []);
	assert.deepEqual(readdirSync(oldInbox).sort(), [...Object.keys(planted), "x4.json"].sort());
	for (const [name, text] of Object.entries(planted)) assert.equal(readFileSync(join(oldInbox, name), "utf8"), text, name);
	assert.ok(lstatSync(join(oldInbox, "x4.json")).isSymbolicLink(), "the link is kept as a link");
	const [oldOutbox] = setAsideOf(h.outbox, "kept");
	assert.ok(oldOutbox, "the old outbox is kept, protected");
	assert.deepEqual(setAsideOf(h.outbox, "untrusted"), []);
	assert.equal(readFileSync(join(oldOutbox, "x2.json"), "utf8"), unread, "the unread answer is kept");
	assert.ok(lstatSync(join(oldOutbox, "x1.json")).isSymbolicLink());
	assert.equal(readFileSync(target, "utf8"), targetText, "the link's target is left as it was");
	assert.equal(readFileSync(elsewhere, "utf8"), "untouched", "no answer went through the planted link");
	assertPrivateEntries([
		[h.inbox, "directory", 0o700], [h.outbox, "directory", 0o700], [join(h.inbox, ".owner"), "file", 0o600],
		...["x1", "x3", "x4"].map((id): PrivateEntry => [join(h.outbox, `${id}.json`), "file", 0o600]),
	]);
	// The inbox works for what comes after; a later session never answers or runs the old box again.
	h.drop("x8.json", h.action("x8", "cancel_job", { id: "j1" }));
	await h.deliver();
	assert.deepEqual(h.calls.cancelJob, ["j1"]);
	assert.equal(h.result("x8").ok, true);
	const sent = Object.fromEntries(["x1", "x3", "x4"].map((id) => [id, readFileSync(join(h.outbox, `${id}.json`), "utf8")]));
	h.fire("session_shutdown", { reason: "quit" }, h.ctx);
	// The desktop leaves answers in place: the session end keeps the three refusals where it reads them
	// (every other answer goes), answered once, never taken back to be sent again.
	assert.deepEqual(readdirSync(h.outbox).sort(), ["x1.json", "x3.json", "x4.json"], "the refusals stay, the live answer goes");
	for (const [id, text] of Object.entries(sent)) assert.equal(readFileSync(join(h.outbox, `${id}.json`), "utf8"), text, `${id} as sent`);
	assert.deepEqual(setAsideOf(h.inbox, "refused"), [oldInbox], "still answered: none is due again");
	assert.deepEqual(setAsideOf(h.inbox, "untrusted"), []);
	const [work] = setAsideOf(h.inbox, "refusals");
	assert.deepEqual(readdirSync(work!).filter((name) => name.endsWith(".tmp") && !name.startsWith(".")), [], "none staged again");
	assert.ok(existsSync(join(oldInbox, "notes.txt")), "the session's own clean-up never touches what was set aside");
	sweepDesktopActionOrphans(h.agentDir, "other", Date.now() + 24 * 60 * 60_000);
	assert.ok(existsSync(join(oldInbox, "notes.txt")) && existsSync(join(oldOutbox, "x2.json")) && existsSync(join(work!, "ledger.json")), "nor does the orphan sweep");
});

/** The `.json` names in `outbox` (none when it is gone). */
const outboxJson = (outbox: string): string[] => existsSync(outbox) ? readdirSync(outbox).filter((entry) => entry.endsWith(".json")).sort() : [];

/** Sets the time of each answer in `outbox` `ms` back (by default past the 10 minutes an answer is kept). */
function ageOutbox(outbox: string, ms = 11 * 60_000) {
	const when = (Date.now() - ms) / 1000;
	for (const name of outboxJson(outbox)) utimesSync(join(outbox, name), when, when);
}

/**
 * The desktop as docs/desktop-feed.md describes it: it reads each answer and
 * leaves it in place (Herdr mods write only under the app's own folder). A
 * refusal counts once each time it appears in the outbox, so one sent again
 * after it left (taken back, pruned, cleared) counts twice.
 */
function leaveInPlaceReader(outbox: string) {
	const seen = new Map<string, number>();
	let before = new Set<string>();
	return {
		seen,
		read() {
			const now = new Set(outboxJson(outbox));
			for (const name of now) {
				if (before.has(name)) continue;
				const answer = JSON.parse(readFileSync(join(outbox, name), "utf8"));
				assert.deepEqual(answer.error, UNPRIVATE, name);
				assert.equal(answer.kind, null, name);
				seen.set(answer.id, (seen.get(answer.id) ?? 0) + 1);
			}
			before = now;
		},
	};
}

test("S3: on Windows refusals the desktop leaves in place survive the prune and the session end, each sent exactly once", { skip: WINDOWS_ONLY }, async (t) => {
	const ids = ["u1", "u2", "u3"];
	const s = unprivateSession(t, Object.fromEntries(ids.map((id) => [`${id}.json`, actionFor(id, "cancel_job", { id: "j1" })])));
	const reader = leaveInPlaceReader(s.outbox);
	const first = directInbox(s.agentDir);
	assert.equal(first.inbox.start(), true);
	reader.read();
	for (const id of ids) assert.deepEqual(first.answer(id).error, UNPRIVATE, id);
	const sent = Object.fromEntries(ids.map((id) => [id, readFileSync(join(s.outbox, `${id}.json`), "utf8")]));
	// 40 live actions answered after them: the prune keeps 32 answers, never a refusal still in its 10 minutes.
	for (let i = 0; i < 40; i++) writeFileSync(join(first.inbox.inbox, `l${i}.json`), actionFor(`l${i}`, "cancel_job", { id: "j1" }));
	await first.deliver();
	await first.deliver();
	assert.equal(first.calls.length, 40, "the live actions ran");
	for (const id of ids) assert.deepEqual(first.answer(id)?.error, UNPRIVATE, `${id} kept`);
	assert.equal(outboxJson(s.outbox).length, 32 + ids.length, "32 live answers and the refusals");
	// The session ends: the refusals stay where the desktop reads them, as sent; the live answers go.
	first.inbox.close();
	reader.read();
	assert.deepEqual(outboxJson(s.outbox), ids.map((id) => `${id}.json`), "only the refusals are left");
	for (const id of ids) assert.equal(readFileSync(join(s.outbox, `${id}.json`), "utf8"), sent[id], `${id} as sent`);
	const second = directInbox(s.agentDir);
	assert.equal(second.inbox.start(), true);
	second.clock.run();
	reader.read();
	assert.equal(second.clock.armed, 0, "nothing left to send");
	assert.equal(setAsideOf(s.inbox, "refused").length, 1, "still answered");
	// Their 10 minutes pass: the next session end removes them, and none is ever sent again.
	ageOutbox(s.outbox);
	second.inbox.close();
	reader.read();
	assert.equal(existsSync(s.outbox), false, "the outbox is cleared once no refusal is in its 10 minutes");
	const third = directInbox(s.agentDir);
	assert.equal(third.inbox.start(), true);
	third.clock.run();
	reader.read();
	assert.deepEqual(outboxJson(s.outbox), [], "never sent again");
	assert.deepEqual([...reader.seen.keys()].sort(), ids);
	assert.deepEqual([...reader.seen.values()].filter((count) => count !== 1), [], "each once");
	assert.equal(setAsideOf(s.inbox, "refused").length, 1);
	assert.deepEqual([...second.calls, ...third.calls], []);
	third.inbox.close();
});

test("S3: on Windows with a desktop that leaves answers in place, refusals past the first 16 follow as the 10 minutes pass, each once, across a session end", { skip: WINDOWS_ONLY }, async (t) => {
	const ids = Array.from({ length: 40 }, (_value, i) => `k${String(i).padStart(2, "0")}`);
	const s = unprivateSession(t, Object.fromEntries(ids.map((id) => [`${id}.json`, actionFor(id, "cancel_job", { id: "j1" })])));
	const reader = leaveInPlaceReader(s.outbox);
	const first = directInbox(s.agentDir);
	assert.equal(first.inbox.start(), true);
	reader.read();
	assert.equal(reader.seen.size, 16, "16 at once");
	first.clock.run();
	reader.read();
	assert.equal(reader.seen.size, 16, "the rest wait while those are kept for the desktop");
	assert.equal(first.clock.armed, 1, "and are due again");
	ageOutbox(s.outbox);
	first.clock.run();
	reader.read();
	assert.equal(reader.seen.size, 32, "once their 10 minutes pass, the next 16 follow");
	assert.equal(outboxJson(s.outbox).length, 16, "the first 16 left with the age prune");
	first.inbox.close();
	reader.read();
	assert.equal(outboxJson(s.outbox).length, 16, "the session end leaves the refusals still in their 10 minutes");
	const second = directInbox(s.agentDir);
	assert.equal(second.inbox.start(), true);
	reader.read();
	assert.equal(reader.seen.size, 32, "the next session sends none again");
	assert.equal(second.clock.armed, 1, "the last 8 wait for room");
	ageOutbox(s.outbox);
	second.clock.run();
	reader.read();
	assert.deepEqual([...reader.seen.keys()].sort(), ids, "every action answered");
	assert.deepEqual([...reader.seen.values()].filter((count) => count !== 1), [], "none twice");
	assert.deepEqual([...first.calls, ...second.calls], [], "none run");
	assert.equal(setAsideOf(s.inbox, "refused").length, 1, "marked answered");
	assert.equal(second.clock.armed, 0, "nothing left to try");
	second.inbox.close();
});

test("S3: on Windows the prune never removes a refusal in the outbox, whether its record is held or its move is not recorded yet", { skip: WINDOWS_ONLY }, async (t) => {
	const live = async (one: ReturnType<typeof directInbox>) => {
		for (let i = 0; i < 40; i++) writeFileSync(join(one.inbox.inbox, `l${i}.json`), actionFor(`l${i}`, "cancel_job", { id: "j1" }));
		await one.deliver();
		await one.deliver();
		assert.equal(one.calls.length, 40, "the live actions ran");
	};
	const refusalsIn = (outbox: string) => outboxJson(outbox).filter((name) => JSON.parse(readFileSync(join(outbox, name), "utf8")).error?.message === UNPRIVATE.message);
	// 1. A record that can no longer be trusted, while its 16 refusals are in the outbox.
	const ids = Array.from({ length: 20 }, (_value, i) => `h${String(i).padStart(2, "0")}`);
	const s = unprivateSession(t, Object.fromEntries(ids.map((id) => [`${id}.json`, actionFor(id, "cancel_job", { id: "j1" })])));
	const first = directInbox(s.agentDir);
	assert.equal(first.inbox.start(), true);
	assert.equal(refusalsIn(s.outbox).length, 16);
	const [work] = setAsideOf(s.inbox, "refusals");
	writeFileSync(join(work!, "ledger.json"), "{not json");
	first.clock.run();
	assert.equal(first.inbox.refusalDiagnostics()[0]?.code, "refusals_corrupt", "held");
	ageOutbox(s.outbox, 60_000);
	await live(first);
	assert.deepEqual(refusalsIn(s.outbox), ids.slice(0, 16).map((id) => `${id}.json`), "each refusal is kept");
	assert.equal(outboxJson(s.outbox).length, 32 + 16, "the count prunes only live answers");
	first.inbox.close();
	// 2. Refusals moved into the outbox, then a crash before the record says so.
	const r = unprivateSession(t, Object.fromEntries(["r1", "r2", "r3"].map((id) => [`${id}.json`, actionFor(id, "cancel_job", { id: "j1" })])));
	let crashed = false;
	setDesktopActionAclRunnerForTesting((script, input, next) => {
		const output = next(script, input);
		if (script.includes("[System.IO.File]::Move") && !crashed) { crashed = true; throw new Error("crash after the move"); }
		return output;
	});
	t.after(() => setDesktopActionAclRunnerForTesting());
	const second = directInbox(r.agentDir);
	assert.equal(second.inbox.start(), true);
	assert.equal(crashed, true);
	assert.deepEqual(refusalsIn(r.outbox), ["r1.json", "r2.json", "r3.json"], "moved");
	const moved = Object.fromEntries(["r1", "r2", "r3"].map((id) => [id, readFileSync(join(r.outbox, `${id}.json`), "utf8")]));
	ageOutbox(r.outbox, 60_000);
	await live(second);
	assert.deepEqual(refusalsIn(r.outbox), ["r1.json", "r2.json", "r3.json"], "each refusal is kept before its move is recorded");
	second.clock.run();
	for (const id of ["r1", "r2", "r3"]) assert.equal(readFileSync(join(r.outbox, `${id}.json`), "utf8"), moved[id], `${id} not sent again`);
	assert.equal(setAsideOf(r.inbox, "refused").length, 1, "recorded sent");
	second.inbox.close();
});

test("S3: on Windows refusals a session end leaves in the outbox stay through the orphan sweep for their 10 minutes, and are never sent again", { skip: WINDOWS_ONLY }, async (t) => {
	const ids = ["o1", "o2", "o3"];
	const s = unprivateSession(t, Object.fromEntries(ids.map((id) => [`${id}.json`, actionFor(id, "cancel_job", { id: "j1" })])));
	const first = directInbox(s.agentDir);
	assert.equal(first.inbox.start(), true);
	const sent = Object.fromEntries(ids.map((id) => [id, readFileSync(join(s.outbox, `${id}.json`), "utf8")]));
	first.inbox.close();
	assert.equal(existsSync(join(s.inbox, ".owner")), false, "the session announces no owner any more");
	assert.deepEqual(outboxJson(s.outbox), ids.map((id) => `${id}.json`), "the refusals stay");
	// Sent 5 minutes ago, in a folder unchanged for 11 (a folder's time is no proof of its files').
	ageOutbox(s.outbox, 5 * 60_000);
	const folderOld = (Date.now() - 11 * 60_000) / 1000;
	utimesSync(s.outbox, folderOld, folderOld);
	sweepDesktopActionOrphans(s.agentDir, "other");
	for (const id of ids) assert.equal(readFileSync(join(s.outbox, `${id}.json`), "utf8"), sent[id], `${id} kept by the sweep`);
	// Once their 10 minutes pass, the sweep removes the dead session's outbox.
	ageOutbox(s.outbox);
	utimesSync(s.outbox, folderOld, folderOld);
	sweepDesktopActionOrphans(s.agentDir, "other");
	assert.equal(existsSync(s.outbox), false, "swept");
	const second = directInbox(s.agentDir);
	assert.equal(second.inbox.start(), true);
	second.clock.run();
	assert.deepEqual(outboxJson(s.outbox), [], "a restart sends none again");
	assert.equal(setAsideOf(s.inbox, "refused").length, 1);
	assert.equal(second.clock.armed, 0);
	assert.deepEqual([...first.calls, ...second.calls], []);
	second.inbox.close();
});

test("S2: on Windows a box that cannot be set aside keeps the inbox shut, and the retry still refuses what it held", { skip: WINDOWS_ONLY }, async (t) => {
	const s = unprivateSession(t, { "c1.json": actionFor("c1", "cancel_job", { id: "j1" }), "notes.txt": "keep" });
	// First start: the box is locked (the move fails, as with a file open without delete sharing).
	let refusedMoves = 0;
	const restore = aroundRename(t, (from, to, rename) => {
		if (from === s.inbox) { refusedMoves += 1; throw Object.assign(new Error("EBUSY: locked"), { code: "EBUSY" }); }
		rename();
	});
	const first = directInbox(s.agentDir);
	assert.equal(first.inbox.start(), false, "fails closed");
	await first.deliver();
	restore();
	assert.equal(refusedMoves, 1);
	assert.deepEqual(first.calls, []);
	assert.deepEqual(readdirSync(s.inbox).sort(), ["c1.json", "notes.txt"], "left exactly as it was");
	// The parents are private now; the box only inherits that, so it is still untrusted.
	const second = directInbox(s.agentDir);
	assert.equal(second.inbox.start(), true);
	await second.deliver();
	assert.deepEqual(second.calls, [], "the retry never runs what the box held");
	assert.deepEqual(second.answer("c1").error, UNPRIVATE);
	const [aside] = setAsideOf(s.inbox, "refused");
	assert.deepEqual(readdirSync(aside!).sort(), ["c1.json", "notes.txt"]);
	second.inbox.close();
});

test("S2: on Windows a DACL step failing half way keeps the inbox shut, and the retry refuses what the box held", { skip: WINDOWS_ONLY }, async (t) => {
	const s = unprivateSession(t, { "c1.json": actionFor("c1", "cancel_job", { id: "j1" }) });
	let passes = 0;
	setDesktopActionAclRunnerForTesting((script, input, next) => {
		passes += 1;
		if (passes === 2) throw new Error("powershell stopped");
		return next(script, input);
	});
	t.after(() => setDesktopActionAclRunnerForTesting());
	const first = directInbox(s.agentDir);
	assert.equal(first.inbox.start(), false, "fails closed after the parents were made private and the box was set aside");
	assert.equal(passes, 2);
	assert.equal(first.answer("c1"), undefined, "not answered yet");
	assert.equal(setAsideOf(s.inbox, "untrusted").length, 1, "set aside, still to be answered");
	setDesktopActionAclRunnerForTesting();
	const second = directInbox(s.agentDir);
	assert.equal(second.inbox.start(), true);
	await second.deliver();
	assert.deepEqual(second.calls, [], "never run");
	assert.deepEqual(second.answer("c1").error, UNPRIVATE, "answered by the retry");
	assert.deepEqual(setAsideOf(s.inbox, "untrusted"), []);
	assert.equal(setAsideOf(s.inbox, "refused").length, 1);
	second.inbox.close();
});

test("S2: on Windows hundreds of actions an inbox held are each answered exactly once, as the outbox frees, across a restart", { skip: WINDOWS_ONLY }, async (t) => {
	const files: Record<string, string> = {};
	const ids = Array.from({ length: 302 }, (_value, i) => `c${String(i).padStart(3, "0")}`);
	for (const id of ids) files[`${id}.json`] = actionFor(id, "cancel_job", { id: "j1" });
	const s = unprivateSession(t, files);
	const seen = new Map<string, number>();
	/** The desktop reading the outbox: each answer read once, then removed. */
	const consume = () => {
		for (const name of readdirSync(s.outbox).filter((entry) => entry.endsWith(".json"))) {
			const answer = JSON.parse(readFileSync(join(s.outbox, name), "utf8"));
			assert.deepEqual(answer.error, UNPRIVATE, name);
			assert.equal(answer.kind, null);
			seen.set(answer.id, (seen.get(answer.id) ?? 0) + 1);
			unlinkSync(join(s.outbox, name));
		}
	};
	const first = directInbox(s.agentDir);
	assert.equal(first.inbox.start(), true);
	const firstBatch = readdirSync(s.outbox).filter((entry) => entry.endsWith(".json")).length;
	assert.ok(firstBatch > 0 && firstBatch <= 16, `${firstBatch} answers: no more than the outbox keeps safely`);
	for (let round = 0; round < 5; round++) { consume(); first.clock.run(); }
	consume();
	first.inbox.close();
	assert.ok(seen.size > firstBatch && seen.size < ids.length, "part answered before the restart");
	const second = directInbox(s.agentDir);
	assert.equal(second.inbox.start(), true);
	for (let round = 0; round < 40 && seen.size < ids.length; round++) { consume(); second.clock.run(); }
	consume();
	assert.deepEqual([...seen.keys()].sort(), ids, "every action answered");
	assert.deepEqual([...seen.values()].filter((count) => count !== 1), [], "none twice");
	assert.deepEqual([...first.calls, ...second.calls], [], "none run");
	const [aside] = setAsideOf(s.inbox, "refused");
	assert.ok(aside, "marked answered only once all are");
	assert.equal(readdirSync(aside!).length, ids.length, "all kept");
	second.inbox.close();
});

test("S2: on Windows a refusal never replaces an answer already in the outbox under its name; it waits for it to be read", { skip: WINDOWS_ONLY }, async (t) => {
	const s = unprivateSession(t, { "x1.json": actionFor("x1", "cancel_job", { id: "j1" }), "x2.json": actionFor("x2", "cancel_job", { id: "j1" }) });
	const desktop = join(s.agentDir, "desktop");
	// An outbox already private from an earlier session, with an answer the desktop has not read.
	privateWindowsDirectories([desktop, join(desktop, "inbox"), join(desktop, "outbox"), s.outbox]);
	const legit = JSON.stringify({ schema: DESKTOP_ACTION_RESULT_SCHEMA, id: "x1", sessionId: "sess-1", kind: "cancel_job", ok: true, data: { job: "stopped" } });
	writeFileSync(join(s.outbox, "x1.json"), legit);
	const one = directInbox(s.agentDir);
	assert.equal(one.inbox.start(), true);
	await one.deliver();
	assert.deepEqual(one.calls, []);
	assert.equal(readFileSync(join(s.outbox, "x1.json"), "utf8"), legit, "the earlier answer is left exactly as it was");
	assert.deepEqual(one.answer("x2").error, UNPRIVATE);
	one.clock.run();
	assert.equal(readFileSync(join(s.outbox, "x1.json"), "utf8"), legit, "still, while it is unread");
	unlinkSync(join(s.outbox, "x1.json")); // the desktop reads it
	one.clock.run();
	assert.deepEqual(one.answer("x1").error, UNPRIVATE, "then the refusal follows");
	assert.equal(setAsideOf(s.inbox, "refused").length, 1);
	one.inbox.close();
});

test("S2: on Windows a crash at any step of sending refusals neither loses nor repeats one", { skip: WINDOWS_ONLY }, async (t) => {
	const ids = ["r1", "r2", "r3"];
	const s = unprivateSession(t, Object.fromEntries(ids.map((id) => [`${id}.json`, actionFor(id, "cancel_job", { id: "j1" })])));
	const seen = new Map<string, number>();
	const consume = () => {
		for (const name of readdirSync(s.outbox).filter((entry) => entry.endsWith(".json"))) {
			seen.set(name.slice(0, -5), (seen.get(name.slice(0, -5)) ?? 0) + 1);
			unlinkSync(join(s.outbox, name));
		}
	};
	const isMove = (script: string) => script.includes("[System.IO.File]::Move");
	// 1. The record of the staged refusals is never written (a crash right after staging them).
	let ledgerWrites = 0;
	const restoreRename = aroundRename(t, (from, to, rename) => {
		if (to.endsWith("ledger.json") && (ledgerWrites += 1) === 2) throw Object.assign(new Error("crash"), { code: "EIO" });
		rename();
	});
	const first = directInbox(s.agentDir);
	assert.equal(first.inbox.start(), true);
	restoreRename();
	consume();
	assert.deepEqual([...seen.keys()], [], "nothing sent yet");
	first.inbox.close();
	// 2. The move happens, then the process dies before recording it; the desktop reads the answers meanwhile.
	setDesktopActionAclRunnerForTesting((script, input, next) => {
		const output = next(script, input);
		if (isMove(script)) throw new Error("crash after the move");
		return output;
	});
	const second = directInbox(s.agentDir);
	assert.equal(second.inbox.start(), true);
	setDesktopActionAclRunnerForTesting();
	consume();
	assert.deepEqual([...seen.keys()].sort(), ids, "sent once");
	second.inbox.close();
	// 3. A restart finds them sent: none is sent again.
	const third = directInbox(s.agentDir);
	assert.equal(third.inbox.start(), true);
	third.clock.run();
	consume();
	assert.deepEqual([...seen.values()], [1, 1, 1], "none repeated");
	assert.deepEqual([...first.calls, ...second.calls, ...third.calls], []);
	assert.equal(setAsideOf(s.inbox, "refused").length, 1);
	third.inbox.close();
});

/** Grants Users Modify, inherited by what the folder holds: as a shared parent would. */
function grantUsersModify(path: string) {
	const script = `$ErrorActionPreference='Stop'
$path=[Console]::In.ReadToEnd()
$acl=Get-Acl -LiteralPath $path
$users=New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-545')
$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($users,'Modify','ContainerInherit,ObjectInherit','None','Allow')))
Set-Acl -LiteralPath $path -AclObject $acl`;
	const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	execFileSync(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { input: path, timeout: 60_000, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
}

test("S2: on Windows an inbox set aside with an explicit Users grant is protected, without changing what its links point to", { skip: WINDOWS_ONLY }, async (t) => {
	const s = unprivateSession(t, { "c1.json": actionFor("c1", "cancel_job", { id: "j1" }), "notes.txt": "keep" });
	grantUsersModify(s.inbox);
	const outside = join(dirname(s.agentDir), "outside");
	mkdirSync(outside);
	writeFileSync(join(outside, "data.txt"), "outside");
	symlinkSync(outside, join(s.inbox, "j1.json"), "junction");
	writeFileSync(join(dirname(s.agentDir), "target.txt"), "target");
	symlinkSync(join(dirname(s.agentDir), "target.txt"), join(s.inbox, "l1.json"));
	const before = readWindowsAcl([s.inbox, outside, join(outside, "data.txt"), join(dirname(s.agentDir), "target.txt")]);
	assert.ok(before.entries[0]!.rules.some((rule) => rule.sid === "S-1-5-32-545"), "the box grants Users before");
	const one = directInbox(s.agentDir);
	assert.equal(one.inbox.start(), true);
	await one.deliver();
	assert.deepEqual(one.calls, []);
	for (const id of ["c1", "j1", "l1"]) assert.deepEqual(one.answer(id)?.error, UNPRIVATE, id);
	const [aside] = setAsideOf(s.inbox, "refused");
	const after = readWindowsAcl([aside!, join(aside!, "notes.txt"), outside, join(outside, "data.txt"), join(dirname(s.agentDir), "target.txt")]);
	const user = after.user.toUpperCase();
	assert.equal(after.entries[0]!.protected, true, "the box set aside is protected");
	assert.deepEqual(after.entries[0]!.rules.map((rule) => rule.sid.toUpperCase()).sort(), [user, SYSTEM_SID, ADMINISTRATORS_SID].sort(), "and allows only the user, SYSTEM and Administrators");
	assert.ok(!after.entries[1]!.rules.some((rule) => rule.sid === "S-1-5-32-545"), "what it holds no longer inherits the Users grant");
	assert.deepEqual(after.entries.slice(2), before.entries.slice(1), "link targets keep their ACLs");
	assert.equal(readFileSync(join(outside, "data.txt"), "utf8"), "outside");
	assert.equal(readFileSync(join(aside!, "notes.txt"), "utf8"), "keep");
	assert.ok(lstatSync(join(aside!, "j1.json")).isSymbolicLink() && lstatSync(join(aside!, "l1.json")).isSymbolicLink(), "links kept as links");
	one.inbox.close();
});

/** Counts the PowerShell runs of the inbox, by what they do, until the test ends. */
function countRuns(t: test.TestContext) {
	const runs = { moves: 0, all: 0 };
	setDesktopActionAclRunnerForTesting((script, input, next) => {
		runs.all += 1;
		if (script.includes("[System.IO.File]::Move")) runs.moves += 1;
		return next(script, input);
	});
	t.after(() => setDesktopActionAclRunnerForTesting());
	return runs;
}

test("S2: on Windows a refusal waiting for a name taken in the outbox runs no PowerShell while it waits, and is tried less often", { skip: WINDOWS_ONLY }, async (t) => {
	const s = unprivateSession(t, { "x1.json": actionFor("x1", "cancel_job", { id: "j1" }), "x2.json": actionFor("x2", "cancel_job", { id: "j1" }) });
	const desktop = join(s.agentDir, "desktop");
	privateWindowsDirectories([desktop, join(desktop, "inbox"), join(desktop, "outbox"), s.outbox]);
	const legit = JSON.stringify({ schema: DESKTOP_ACTION_RESULT_SCHEMA, id: "x1", sessionId: "sess-1", kind: "cancel_job", ok: true, data: { job: "stopped" } });
	writeFileSync(join(s.outbox, "x1.json"), legit);
	const runs = countRuns(t);
	const one = directInbox(s.agentDir);
	assert.equal(one.inbox.start(), true);
	assert.deepEqual(one.answer("x2").error, UNPRIVATE);
	assert.equal(runs.moves, 1, "one move, for the name that is free");
	const atStart = runs.all;
	for (let round = 0; round < 6; round++) {
		assert.equal(one.clock.armed, 1, "still due");
		one.clock.run();
	}
	assert.equal(runs.all, atStart, "no PowerShell run while the name stays taken");
	assert.deepEqual(one.clock.delays, [2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000], "each pass that moves none waits longer, up to 30 s");
	assert.equal(readFileSync(join(s.outbox, "x1.json"), "utf8"), legit, "the earlier answer is left exactly as it was");
	unlinkSync(join(s.outbox, "x1.json")); // the desktop reads it
	one.clock.run();
	assert.equal(runs.moves, 2, "the name freed: one move");
	assert.deepEqual(one.answer("x1").error, UNPRIVATE);
	assert.equal(one.clock.armed, 0, "nothing left to try");
	assert.equal(setAsideOf(s.inbox, "refused").length, 1);
	assert.deepEqual(one.calls, []);
	one.inbox.close();
});

test("S2: on Windows a start that fails leaves no refusal timer armed and sends nothing; the retry sends them", { skip: WINDOWS_ONLY }, async (t) => {
	const ids = Array.from({ length: 20 }, (_value, i) => `f${String(i).padStart(2, "0")}`);
	const s = unprivateSession(t, Object.fromEntries(ids.map((id) => [`${id}.json`, actionFor(id, "cancel_job", { id: "j1" })])));
	const restore = aroundRename(t, (from, to, rename) => {
		if (basename(to) === ".owner") throw Object.assign(new Error("crash"), { code: "EIO" });
		rename();
	});
	const one = directInbox(s.agentDir);
	assert.equal(one.inbox.start(), false, "the owner marker cannot be written");
	restore();
	assert.equal(one.clock.armed, 0, "no timer left armed");
	one.clock.run();
	assert.deepEqual(readdirSync(s.outbox).filter((name) => name.endsWith(".json")), [], "nothing sent by a start that failed");
	assert.equal(one.inbox.start(), true, "the retry starts");
	assert.equal(readdirSync(s.outbox).filter((name) => name.endsWith(".json")).length, 16, "and sends what the outbox has room for");
	assert.equal(one.clock.armed, 1, "the rest due later");
	assert.deepEqual(one.calls, []);
	one.inbox.close();
	assert.equal(one.clock.armed, 0, "closing clears it");
});

test("S2: on Windows a refusal record that cannot be trusted holds that inbox's refusals with a diagnostic, never guessed, until a later start", { skip: WINDOWS_ONLY }, async (t) => {
	const ids = Array.from({ length: 20 }, (_value, i) => `g${String(i).padStart(2, "0")}`);
	const s = unprivateSession(t, Object.fromEntries(ids.map((id) => [`${id}.json`, actionFor(id, "cancel_job", { id: "j1" })])));
	const seen = new Map<string, number>();
	const consume = () => {
		for (const name of readdirSync(s.outbox).filter((entry) => entry.endsWith(".json"))) {
			seen.set(name, (seen.get(name) ?? 0) + 1);
			unlinkSync(join(s.outbox, name));
		}
	};
	const first = directInbox(s.agentDir);
	assert.equal(first.inbox.start(), true);
	consume();
	assert.equal(seen.size, 16);
	first.inbox.close();
	const [aside] = setAsideOf(s.inbox, "untrusted");
	const [work] = setAsideOf(s.inbox, "refusals");
	const ledger = join(work!, "ledger.json");
	const valid = readFileSync(ledger, "utf8");
	const runs = countRuns(t);
	for (const [code, text] of [
		["refusals_corrupt", "{not json"],
		["refusals_corrupt", valid.replace(/"sent":\[/, `"sent":["zz",`)],
		["refusals_oversized", valid + " ".repeat(300 * 1024)],
		["refusals_oversized", JSON.stringify({ ...JSON.parse(valid), names: Array.from({ length: 1025 }, (_value, i) => `n${i}`) })],
		["refusals_corrupt", JSON.stringify({ ...JSON.parse(valid), end: null })],
		["refusals_corrupt", JSON.stringify({ ...JSON.parse(valid), names: [...JSON.parse(valid).names].reverse() })],
	] as const) {
		writeFileSync(ledger, text);
		const next = directInbox(s.agentDir);
		const before = runs.moves;
		assert.equal(next.inbox.start(), true, "the session still starts");
		assert.equal(next.clock.armed, 0, `${code}: not tried again on a timer`);
		next.clock.run();
		assert.equal(runs.moves, before, `${code}: no move`);
		assert.deepEqual(readdirSync(s.outbox).filter((name) => name.endsWith(".json")), [], `${code}: no refusal sent`);
		assert.deepEqual(next.inbox.refusalDiagnostics(), [{ folder: aside, record: work, code, message: next.inbox.refusalDiagnostics()[0]?.message }]);
		assert.match(next.inbox.refusalDiagnostics()[0]!.message, /so none more is sent and none is repeated\. None of them ran\. To answer the rest, remove /);
		assert.ok(next.inbox.refusalDiagnostics()[0]!.message.includes(aside!), "names the folder");
		const durable = JSON.parse(readFileSync(join(work!, "diagnostic.json"), "utf8"));
		assert.deepEqual(durable, { schema: "gentle-shell.desktop-action-refusals-diagnostic/v1", ...next.inbox.refusalDiagnostics()[0] }, `${code}: kept durably`);
		assert.equal(readFileSync(ledger, "utf8"), text, `${code}: the record is left as it is`);
		assert.deepEqual(setAsideOf(s.inbox, "untrusted"), [aside], `${code}: the inbox set aside is kept`);
		assert.equal(readdirSync(aside!).length, ids.length, `${code}: with all it held`);
		assert.deepEqual(next.calls, []);
		next.inbox.close();
	}
	// The record readable again: a later start sends the rest, each once.
	writeFileSync(ledger, valid);
	const last = directInbox(s.agentDir);
	assert.equal(last.inbox.start(), true);
	assert.deepEqual(last.inbox.refusalDiagnostics(), []);
	consume();
	assert.deepEqual([...seen.keys()].sort(), ids.map((id) => `${id}.json`), "every one answered");
	assert.deepEqual([...seen.values()].filter((count) => count !== 1), [], "none twice");
	assert.equal(setAsideOf(s.inbox, "refused").length, 1);
	assert.equal(existsSync(join(work!, "diagnostic.json")), false, "the diagnostic no longer holds");
	last.inbox.close();
});

/**
 * Moves in-process instead of through PowerShell, so a test can send
 * thousands of refusals: a hard link, then the unlink, which like MoveFile
 * never goes over an existing file. The tests above use the real move.
 */
function fastMoves(t: test.TestContext, afterMoves: (moves: Array<{ from: string; to: string }>) => void = () => {}) {
	const runs = { moves: 0 };
	setDesktopActionAclRunnerForTesting((script, input, next) => {
		if (!script.includes("[System.IO.File]::Move")) return next(script, input);
		runs.moves += 1;
		const moves = JSON.parse(input) as Array<{ from: string; to: string }>;
		const results = moves.map(({ from, to }) => {
			try { fs.linkSync(from, to); } catch (error) { return (error as NodeJS.ErrnoException).code === "EEXIST" ? "exists" : "failed"; }
			fs.unlinkSync(from);
			return "moved";
		});
		afterMoves(moves);
		return JSON.stringify({ schema: "gentle-shell.desktop-action-move/v1", results });
	});
	t.after(() => setDesktopActionAclRunnerForTesting());
	return runs;
}

/** The desktop reading the outbox: each refusal read once, then removed; `skip` (an answer left unread) stays. */
function refusalReader(outbox: string, skip: (name: string) => boolean = () => false) {
	const seen = new Map<string, number>();
	return {
		seen,
		consume() {
			for (const name of readdirSync(outbox).filter((entry) => entry.endsWith(".json"))) {
				if (skip(name)) continue;
				const answer = JSON.parse(readFileSync(join(outbox, name), "utf8"));
				assert.deepEqual(answer.error, UNPRIVATE, name);
				assert.equal(answer.kind, null);
				seen.set(answer.id, (seen.get(answer.id) ?? 0) + 1);
				unlinkSync(join(outbox, name));
			}
		},
	};
}

test("S2: on Windows more action names than a record chunk holds are all answered, chunk by chunk, each once, through crashes, a restart and a name taken in the outbox", { skip: WINDOWS_ONLY }, async (t) => {
	const ids = Array.from({ length: 1030 }, (_value, i) => `a${String(i).padStart(4, "0")}`);
	const files: Record<string, string> = { "notes.txt": "keep" };
	for (const id of ids) files[`${id}.json`] = actionFor(id, "cancel_job", { id: "j1" });
	const s = unprivateSession(t, files);
	const legit = JSON.stringify({ schema: DESKTOP_ACTION_RESULT_SCHEMA, id: "a1027", sessionId: "sess-1", kind: "cancel_job", ok: true, data: { job: "stopped" } });
	// Three crashes: writing the record past the first chunk, writing the second chunk into it,
	// and right after the second chunk's refusals moved, before the record says so.
	const crashes = { advance: 0, chunk: 0, moved: 0 };
	fastMoves(t, (moves) => {
		if (moves.some(({ to }) => basename(to) === "a1025.json") && (crashes.moved += 1) === 1) throw new Error("crash after the move");
	});
	aroundRename(t, (from, to, rename) => {
		if (basename(to) === "ledger.json") {
			const next = JSON.parse(readFileSync(from, "utf8"));
			if (next.after === "a1023" && next.names.length === 0 && (crashes.advance += 1) === 1) throw Object.assign(new Error("crash"), { code: "EIO" });
			if (next.after === "a1023" && next.names.length > 0 && next.prepared.length === 0 && next.sent.length === 0 && (crashes.chunk += 1) === 1) throw Object.assign(new Error("crash"), { code: "EIO" });
		}
		rename();
	});
	const reader = refusalReader(s.outbox, (name) => name === "a1027.json" && readFileSync(join(s.outbox, name), "utf8") === legit);
	const first = directInbox(s.agentDir);
	assert.equal(first.inbox.start(), true);
	for (let round = 0; round < 200 && reader.seen.size < 500; round++) { reader.consume(); first.clock.run(); }
	first.inbox.close(); // a restart in the first chunk, with refusals sent and not read yet
	assert.ok(reader.seen.size >= 500 && reader.seen.size < 1024, `${reader.seen.size} read before the restart`);
	const second = directInbox(s.agentDir);
	assert.equal(second.inbox.start(), true);
	// An answer the desktop has not read yet, under a name of the second chunk (a session ending clears its live answers, so after the restart).
	writeFileSync(join(s.outbox, "a1027.json"), legit);
	for (let round = 0; round < 400 && reader.seen.size < ids.length - 1; round++) { reader.consume(); second.clock.run(); }
	assert.deepEqual(crashes, { advance: 2, chunk: 2, moved: 1 }, "each crash happened, then the write went through");
	assert.equal(reader.seen.size, ids.length - 1, "all but the name taken");
	assert.equal(readFileSync(join(s.outbox, "a1027.json"), "utf8"), legit, "the earlier answer is left exactly as it was");
	assert.deepEqual(setAsideOf(s.inbox, "refused"), [], "not all answered yet");
	unlinkSync(join(s.outbox, "a1027.json")); // the desktop reads it
	second.clock.run();
	reader.consume();
	assert.deepEqual([...reader.seen.keys()].sort(), ids, "every action answered");
	assert.deepEqual([...reader.seen.values()].filter((count) => count !== 1), [], "none twice");
	assert.deepEqual([...first.calls, ...second.calls], [], "none run");
	const [aside] = setAsideOf(s.inbox, "refused");
	assert.ok(aside, "marked answered once all are");
	assert.equal(readdirSync(aside!).length, ids.length + 1, "all it held is kept");
	assert.equal(readFileSync(join(aside!, "notes.txt"), "utf8"), "keep");
	assert.equal(second.clock.armed, 0, "nothing left to try");
	second.inbox.close();
});

test("S2: on Windows an inbox set aside with thousands of mixed entries is looked through a bounded number at a time, and every action name in it is answered once", { skip: WINDOWS_ONLY }, async (t) => {
	const ids = Array.from({ length: 3000 }, (_value, i) => `m${String(i).padStart(4, "0")}`);
	const files: Record<string, string> = {};
	for (const id of ids) files[`${id}.json`] = "{}";
	for (let i = 0; i < 600; i++) files[`n${i}.txt`] = `note ${i}`;
	for (let i = 0; i < 300; i++) files[`bad name ${i}.json`] = "{}";
	for (let i = 0; i < 300; i++) files[`.hidden${i}.json`] = "{}";
	assert.equal(Object.keys(files).length, 4200);
	const s = unprivateSession(t, files);
	mkdirSync(join(s.inbox, "subdir")); // a real subdirectory, not an action name
	mkdirSync(join(s.inbox, "sub.json")); // a directory with an action-looking name (refused by name, never read)
	fastMoves(t);
	let reads = 0;
	const original = fs.opendirSync;
	fs.opendirSync = ((path: fs.PathLike, options?: fs.OpenDirOptions) => {
		const handle = original(path, options);
		const readSync = handle.readSync.bind(handle);
		handle.readSync = () => { reads += 1; return readSync(); };
		return handle;
	}) as typeof fs.opendirSync;
	syncBuiltinESMExports();
	t.after(() => { fs.opendirSync = original; syncBuiltinESMExports(); });
	const passes: number[] = [];
	const reader = refusalReader(s.outbox);
	const one = directInbox(s.agentDir);
	assert.equal(one.inbox.start(), true);
	passes.push(reads);
	let [work] = setAsideOf(s.inbox, "refusals");
	for (let round = 0; round < 900 && setAsideOf(s.inbox, "refused").length === 0; round++) {
		if (round % 2 === 0) reader.consume(); // the desktop reads every other pass
		reads = 0;
		one.clock.run();
		passes.push(reads);
		work ??= setAsideOf(s.inbox, "refusals")[0];
		if (!work || !existsSync(join(work, "ledger.json"))) continue;
		// The record moves past a chunk only once each of its refusals is read: an unread one stays in it.
		const { after } = JSON.parse(readFileSync(join(work, "ledger.json"), "utf8"));
		const unread = readdirSync(s.outbox).filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5));
		if (after !== null) assert.deepEqual(unread.filter((id) => id <= after), [], `nothing unread at or before ${after}`);
	}
	reader.consume();
	fs.opendirSync = original;
	syncBuiltinESMExports();
	assert.ok(Math.max(...passes) <= 2048 + 1, `no pass reads more than 2048 entries (most: ${Math.max(...passes)})`);
	assert.ok(passes.filter((count) => count > 0).length >= 3 * 3, "each of the three chunks took a look of several passes");
	assert.deepEqual([...reader.seen.keys()].sort(), [...ids, "sub"].sort(), "every action name answered, the action-named directory too");
	assert.deepEqual([...reader.seen.values()].filter((count) => count !== 1), [], "none twice");
	assert.deepEqual(one.calls, []);
	const [aside] = setAsideOf(s.inbox, "refused");
	assert.ok(aside, "marked answered");
	assert.equal(readdirSync(aside!).length, 4202, "all it held is kept");
	assert.equal(readFileSync(join(aside!, "n599.txt"), "utf8"), "note 599");
	assert.ok(lstatSync(join(aside!, "subdir")).isDirectory() && !lstatSync(join(aside!, "subdir")).isSymbolicLink(), "the subdirectory is kept as a directory");
	assert.ok(lstatSync(join(aside!, "sub.json")).isDirectory() && !lstatSync(join(aside!, "sub.json")).isSymbolicLink(), "the action-named directory is kept as a directory, unread");
	one.inbox.close();
});

test("S2: on Windows the person is told in the session when the refusals of an inbox set aside are held, where, and what to do", { skip: WINDOWS_ONLY }, async (t) => {
	const ids = Array.from({ length: 20 }, (_value, i) => `w${String(i).padStart(2, "0")}`);
	const s = unprivateSession(t, Object.fromEntries(ids.map((id) => [`${id}.json`, actionFor(id, "cancel_job", { id: "j1" })])));
	const first = directInbox(s.agentDir);
	assert.equal(first.inbox.start(), true);
	refusalReader(s.outbox).consume();
	first.inbox.close();
	const [aside] = setAsideOf(s.inbox, "untrusted");
	const [work] = setAsideOf(s.inbox, "refusals");
	writeFileSync(join(work!, "ledger.json"), "{not json");
	const h = harness(t, { agentDir: s.agentDir });
	await h.start();
	const told = h.ctx.notices.filter((notice) => notice.includes(aside!));
	assert.equal(told.length, 1, "told once");
	assert.ok(told[0]!.includes(join(work!, "ledger.json")) && told[0]!.includes(`remove ${work}`) && told[0]!.includes("None of them ran."), told[0]);
	assert.deepEqual(readdirSync(s.outbox).filter((name) => name.endsWith(".json")), [], "nothing sent");
	h.fire("session_shutdown", { reason: "quit" }, h.ctx);
	assert.equal(readFileSync(join(work!, "ledger.json"), "utf8"), "{not json", "the record is left as it is");
	assert.equal(readdirSync(aside!).length, ids.length, "with all it held");
});

test("S2: on Windows a name an untrusted writer adds after the first chunk cannot displace an original one from the last chunk", { skip: WINDOWS_ONLY }, async (t) => {
	const ids = Array.from({ length: 2000 }, (_value, i) => `a${String(i).padStart(4, "0")}`);
	const files: Record<string, string> = {};
	for (const id of ids) files[`${id}.json`] = "{}";
	const s = unprivateSession(t, files);
	fastMoves(t);
	// The untrusted writer adds `a1024x.json` right as the look past the first chunk opens: a name
	// that sorts inside the last chunk's range and, with a fixed total, would push `a1999` out.
	let injected = false;
	const original = fs.opendirSync;
	fs.opendirSync = ((path: fs.PathLike, options?: fs.OpenDirOptions) => {
		const dir = String(path);
		if (!injected && dir.includes(".untrusted-")) {
			try {
				const rec = JSON.parse(readFileSync(join(dir.replace(".untrusted-", ".refusals-"), "ledger.json"), "utf8"));
				if (rec.after === "a1023" && rec.names.length === 0) {
					injected = true;
					writeFileSync(join(dir, "a1024x.json"), "{}");
				}
			} catch { /* no record yet */ }
		}
		return original(path, options);
	}) as typeof fs.opendirSync;
	syncBuiltinESMExports();
	t.after(() => { fs.opendirSync = original; syncBuiltinESMExports(); });
	const reader = refusalReader(s.outbox);
	const one = directInbox(s.agentDir);
	assert.equal(one.inbox.start(), true);
	for (let round = 0; round < 400 && setAsideOf(s.inbox, "refused").length === 0; round++) { reader.consume(); one.clock.run(); }
	reader.consume();
	assert.equal(injected, true, "the writer's name landed before the last chunk was looked through");
	assert.deepEqual([...reader.seen.keys()].sort(), [...ids, "a1024x"].sort(), "every original answered, and the added one too");
	assert.deepEqual([...reader.seen.values()].filter((count) => count !== 1), [], "none twice");
	assert.deepEqual(one.calls, []);
	const [aside] = setAsideOf(s.inbox, "refused");
	assert.ok(aside, "marked answered");
	assert.equal(readdirSync(aside!).length, ids.length + 1, "all it held is kept");
	one.inbox.close();
});

test("S2: on Windows an inbox set aside whose owner is not trusted is held with a warning, none answered, until it can be made private", { skip: WINDOWS_ONLY }, async (t) => {
	const ids = Array.from({ length: 20 }, (_value, i) => `u${String(i).padStart(2, "0")}`);
	const s = unprivateSession(t, Object.fromEntries(ids.map((id) => [`${id}.json`, actionFor(id, "cancel_job", { id: "j1" })])));
	// The folder's owner is not trusted, so its DACL cannot be made private: making it fail closed.
	setDesktopActionAclRunnerForTesting((script, input, next) => {
		if (script.includes("SetAccessControl")) {
			const requests = JSON.parse(input) as Array<{ path: string; enforce: boolean }>;
			if (requests.some((request) => request.enforce && request.path.includes(".untrusted-"))) throw new Error("untrusted owner");
		}
		return next(script, input);
	});
	t.after(() => setDesktopActionAclRunnerForTesting());
	const one = directInbox(s.agentDir);
	assert.equal(one.inbox.start(), true, "the session still starts");
	assert.equal(one.clock.armed, 0, "not tried again on a timer");
	one.clock.run();
	const [aside] = setAsideOf(s.inbox, "untrusted");
	const [work] = setAsideOf(s.inbox, "refusals");
	assert.deepEqual(one.inbox.refusalDiagnostics(), [{ folder: aside, record: work, code: "refusals_unprotected", message: one.inbox.refusalDiagnostics()[0]?.message }]);
	assert.match(one.inbox.refusalDiagnostics()[0]!.message, /not trusted/);
	assert.match(one.inbox.refusalDiagnostics()[0]!.message, /None more is sent and none is repeated/);
	assert.deepEqual(readdirSync(s.outbox).filter((name) => name.endsWith(".json")), [], "none answered");
	assert.equal(readdirSync(aside!).length, ids.length, "kept whole");
	assert.equal(existsSync(join(work!, "ledger.json")), false, "no record written");
	const durable = JSON.parse(readFileSync(join(work!, "diagnostic.json"), "utf8"));
	assert.deepEqual(durable, { schema: "gentle-shell.desktop-action-refusals-diagnostic/v1", ...one.inbox.refusalDiagnostics()[0] }, "kept durably");
	assert.deepEqual(one.calls, []);
	one.inbox.close();
});

test("S2: on Windows the person is told when an inbox set aside cannot be made private", { skip: WINDOWS_ONLY }, async (t) => {
	const ids = Array.from({ length: 20 }, (_value, i) => `p${String(i).padStart(2, "0")}`);
	const s = unprivateSession(t, Object.fromEntries(ids.map((id) => [`${id}.json`, actionFor(id, "cancel_job", { id: "j1" })])));
	setDesktopActionAclRunnerForTesting((script, input, next) => {
		if (script.includes("SetAccessControl")) {
			const requests = JSON.parse(input) as Array<{ path: string; enforce: boolean }>;
			if (requests.some((request) => request.enforce && request.path.includes(".untrusted-"))) throw new Error("untrusted owner");
		}
		return next(script, input);
	});
	t.after(() => setDesktopActionAclRunnerForTesting());
	const h = harness(t, { agentDir: s.agentDir });
	await h.start();
	const [aside] = setAsideOf(s.inbox, "untrusted");
	const told = h.ctx.notices.filter((notice) => notice.includes(aside!));
	assert.equal(told.length, 1, "told once");
	assert.ok(told[0]!.includes("not trusted") && told[0]!.includes("None more is sent"), told[0]);
	assert.deepEqual(readdirSync(s.outbox).filter((name) => name.endsWith(".json")), [], "nothing sent");
	h.fire("session_shutdown", { reason: "quit" }, h.ctx);
});

test("S2: on Windows an entry really held open keeps the inbox shut; once closed, the retry refuses it and a non-empty entry", { skip: WINDOWS_ONLY }, async (t) => {
	const s = unprivateSession(t, { "c1.json": actionFor("c1", "cancel_job", { id: "j1" }) });
	mkdirSync(join(s.inbox, "d1.json"));
	writeFileSync(join(s.inbox, "d1.json", "inside"), "x");
	// An open file inside a folder stops Windows moving that folder.
	const held = fs.openSync(join(s.inbox, "c1.json"), "r");
	t.after(() => { try { fs.closeSync(held); } catch { /* closed */ } });
	const first = directInbox(s.agentDir);
	assert.equal(first.inbox.start(), false, "fails closed while the entry is held");
	assert.deepEqual(readdirSync(s.inbox).sort(), ["c1.json", "d1.json"], "left exactly as it was");
	fs.closeSync(held);
	const second = directInbox(s.agentDir);
	assert.equal(second.inbox.start(), true);
	await second.deliver();
	assert.deepEqual([...first.calls, ...second.calls], [], "never run");
	assert.deepEqual(second.answer("c1").error, UNPRIVATE);
	assert.deepEqual(second.answer("d1").error, UNPRIVATE);
	const [aside] = setAsideOf(s.inbox, "refused");
	assert.equal(readFileSync(join(aside!, "d1.json", "inside"), "utf8"), "x", "its content is kept");
	second.inbox.close();
});

test("S2: on Windows a box made private only by inheriting its parent's DACL is still not trusted", { skip: WINDOWS_ONLY }, async (t) => {
	const s = unprivateSession(t, { "c1.json": actionFor("c1", "cancel_job", { id: "j1" }) });
	const desktop = join(s.agentDir, "desktop");
	// As after a start that made the parents private: the box now inherits a private DACL.
	privateWindowsDirectories([desktop, join(desktop, "inbox"), join(desktop, "outbox")]);
	const one = directInbox(s.agentDir);
	assert.equal(one.inbox.start(), true);
	await one.deliver();
	assert.deepEqual(one.calls, [], "inheritance never makes a box trusted");
	assert.deepEqual(one.answer("c1").error, UNPRIVATE);
	one.inbox.close();
});

test("S2: on Windows an action file in an inbox that is already private runs as before", { skip: WINDOWS_ONLY }, async (t) => {
	const h = harness(t);
	mkdirSync(h.inbox, { recursive: true });
	mkdirSync(h.outbox, { recursive: true });
	const desktop = join(h.agentDir, "desktop");
	assert.deepEqual(privateWindowsDirectories([desktop, join(desktop, "inbox"), join(desktop, "outbox"), h.inbox, h.outbox]), [true, true, true, true, true]);
	h.drop("e1.json", h.action("e1", "cancel_job", { id: "j1" }));
	await h.start();
	await h.deliver();
	assert.deepEqual(h.calls.cancelJob, ["j1"], "a file written in a private inbox is trusted");
	assert.equal(h.result("e1").ok, true);
});

test("S2: on Windows a folder put in place of the private inbox or outbox is never used", { skip: WINDOWS_ONLY }, async (t) => {
	const h = harness(t);
	await h.start();
	renameSync(h.inbox, `${h.inbox}.moved`);
	mkdirSync(h.inbox);
	h.drop("y1.json", h.action("y1", "cancel_job", { id: "j1" }));
	await h.deliver();
	assert.deepEqual(h.calls, { cancelJob: [], cancelSubagent: [] });
	assert.deepEqual(h.inboxFiles(), ["y1.json"], "the stranger folder is not read");
	assert.equal(h.result("y1"), undefined);
	h.fire("session_shutdown", { reason: "quit" }, h.ctx);
	assert.ok(existsSync(join(h.inbox, "y1.json")), "nor cleared");
});

test("S2: an id seen before is refused, so an action never runs twice", async (t) => {
	const h = harness(t);
	await h.start();
	h.drop("d1.json", h.action("d1", "cancel_job", { id: "j1" }));
	await h.deliver();
	h.drop("d1.json", h.action("d1", "cancel_job", { id: "j1" }));
	await h.deliver();
	assert.deepEqual(h.calls.cancelJob, ["j1"]);
	assert.equal(h.result("d1").error.code, "duplicate");
});

test("S2: a half-written file waits for the rest instead of being rejected", async (t) => {
	const h = harness(t);
	await h.start();
	const full = h.action("w1", "cancel_job", { id: "j1" });
	h.drop("w1.json", full.slice(0, 20));
	await h.deliver();
	assert.deepEqual(h.inboxFiles(), ["w1.json"]);
	assert.equal(h.result("w1"), undefined);
	writeFileSync(join(h.inbox, "w1.json"), full);
	h.clock.run(); // the retry armed for the partial file
	await settle();
	assert.deepEqual(h.calls.cancelJob, ["j1"]);
	assert.deepEqual(h.inboxFiles(), []);
});

// ---- Stop the agent's turn (T10, S9: the TUI's Esc Esc) ----

test("S9: abort_turn stops a working turn through the session's own abort, once", async (t) => {
	const h = harness(t);
	await h.start();
	let aborts = 0;
	let idle = false;
	Object.assign(h.ctx, { isIdle: () => idle, abort: () => { aborts += 1; } });
	h.drop("s1.json", h.action("s1", "abort_turn", {}));
	await h.deliver();
	assert.equal(aborts, 1);
	assert.deepEqual(h.result("s1"), { schema: DESKTOP_ACTION_RESULT_SCHEMA, id: "s1", sessionId: "sess-1", kind: "abort_turn", ok: true, data: { aborted: true }, finishedAt: new Date(NOW).toISOString() });
	assert.deepEqual(h.inboxFiles(), []);
	idle = true;
	h.drop("s2.json", h.action("s2", "abort_turn", {}));
	h.drop("s3.json", h.action("s3", "abort_turn", { force: true }));
	await h.deliver();
	assert.equal(aborts, 1, "an idle session or a malformed action aborts nothing");
	assert.deepEqual(h.result("s2").error, { code: "not_working", message: "The agent is not working" });
	assert.equal(h.result("s3").error.code, "invalid_action");
	assert.deepEqual(h.inboxFiles(), []);
	assert.deepEqual(h.calls, { cancelJob: [], cancelSubagent: [] }, "no other owner is reached");
	assert.deepEqual(h.setModes, []);
});

// ---- Questions ----

test("S5: answer_question answers only the open question with the keys the real list takes", async (t) => {
	const h = harness(t);
	await h.start();
	h.fire("tool_execution_start", { toolCallId: "call-9", toolName: "ask_user_choice", args: { question: "Which?", options: [{ label: "A", value: "x" }, { label: "B", value: "y" }, { label: "C", value: "z" }], allowCustomResponse: true } }, h.ctx);
	h.drop("q1.json", h.action("q1", "answer_question", { toolCallId: "call-9", option: 1 }));
	h.drop("q2.json", h.action("q2", "answer_question", { toolCallId: "call-8", option: 0 }));
	h.drop("q3.json", h.action("q3", "answer_question", { toolCallId: "call-9", option: 3 }));
	await h.deliver();
	// NativeChoiceList clamps: four ups reach the top from anywhere, one down is option 2.
	assert.deepEqual(h.result("q1"), { schema: DESKTOP_ACTION_RESULT_SCHEMA, id: "q1", sessionId: "sess-1", kind: "answer_question", ok: true, data: { toolCallId: "call-9", keys: ["up", "up", "up", "up", "down", "enter"] }, finishedAt: new Date(NOW).toISOString() });
	assert.equal(h.result("q2").error.code, "question_mismatch");
	assert.equal(h.result("q3").error.code, "invalid_action");
	h.drop("q4.json", h.action("q4", "answer_question", { toolCallId: "call-9", text: "my own" }));
	await h.deliver();
	assert.deepEqual(h.result("q4").data, { toolCallId: "call-9", keys: ["up", "up", "up", "up", "down", "down", "down", "enter"], text: "my own" });
	h.fire("tool_execution_end", { toolCallId: "call-9", toolName: "ask_user_choice", isError: false, result: {} }, h.ctx);
	h.drop("q5.json", h.action("q5", "answer_question", { toolCallId: "call-9", option: 0 }));
	await h.deliver();
	assert.equal(h.result("q5").error.code, "question_mismatch", "a closed question cannot be answered");
});

test("S5: multi-question, multi-select and consent prompts are answered in the terminal", () => {
	const multi = questionShape("ask_user_question", "q", { questions: [{ question: "a", options: [{ label: "1" }, { label: "2" }] }, { question: "b", options: [{ label: "1" }, { label: "2" }] }] })!;
	assert.deepEqual(answerKeys(multi, { option: 0 }), { error: { code: "answer_in_terminal", message: "Answer this question in the Terminal view" } });
	const select = questionShape("ask_user_question", "q", { questions: [{ question: "a", multiSelect: true, options: [{ label: "1" }, { label: "2" }] }] })!;
	assert.equal("error" in answerKeys(select, { option: 0 }), true);
	const single = questionShape("ask_user_question", "q", { questions: [{ question: "a", options: [{ label: "1" }, { label: "2" }] }] })!;
	assert.deepEqual(answerKeys(single, { option: 1 }), { keys: ["up", "up", "up", "down", "enter"] });
	const noCustom = questionShape("ask_user_choice", "c", { question: "a", options: [{ label: "1" }, { label: "2" }] })!;
	assert.equal("error" in answerKeys(noCustom, { text: "x" }), true, "free text only where the list offers it");
	assert.equal(questionShape("bash", "b", {}), undefined);
});

// ---- Pure parsing and dispatch ----

test("S2: parseDesktopAction checks schema, id, session, kind, args and age", () => {
	const base = { schema: DESKTOP_ACTION_SCHEMA, id: "a-1", sessionId: "s", kind: "cancel_job", args: { id: "j" }, createdAt: new Date(NOW).toISOString() };
	assert.deepEqual(parseDesktopAction(JSON.stringify(base), "s", NOW), { ok: true, action: { id: "a-1", sessionId: "s", kind: "cancel_job", args: { id: "j" }, createdAt: NOW } });
	const code = (value: unknown) => { const r = parseDesktopAction(JSON.stringify(value), "s", NOW); return "error" in r ? r.error.code : "ok"; };
	assert.equal(code({ ...base, schema: "other" }), "invalid_action");
	assert.equal(code({ ...base, id: "../x" }), "invalid_action");
	assert.equal(code({ ...base, args: { id: "" } }), "invalid_action");
	assert.equal(code({ ...base, args: { id: "j", more: 1 } }), "invalid_action");
	assert.equal(code({ ...base, kind: "set_permission_mode", args: { mode: "root" } }), "invalid_action");
	assert.equal(code({ ...base, kind: "answer_question", args: { toolCallId: "c", option: 0, text: "x" } }), "invalid_action");
	assert.equal(code({ ...base, kind: "abort_turn", args: {} }), "ok");
	assert.equal(code({ ...base, kind: "abort_turn", args: { id: "j" } }), "invalid_action");
	assert.equal(parseDesktopAction("{", "s", NOW).ok, false);
});

test("S2: runDesktopAction calls only the owner its kind names", async () => {
	const seen: string[] = [];
	const answer = (name: string) => async (value: string): Promise<DesktopRpcOutcome> => { seen.push(`${name}:${value}`); return { ok: true, data: { value } }; };
	let working = true;
	const owners: DesktopActionOwners = { setPermissionMode: answer("mode"), cancelJob: answer("job"), cancelSubagent: answer("agent"), question: () => undefined, working: () => working, abortTurn: () => { seen.push("abort"); }, permissionMode: () => "normal", busyAt: () => false, confirmEscalation: async () => true };
	const run = (kind: string, args: Record<string, unknown>) => runDesktopAction({ id: "x", sessionId: "s", kind: kind as never, args, createdAt: NOW }, owners);
	assert.deepEqual(await run("set_permission_mode", { mode: "auto" }), { ok: true, data: { value: "auto" } });
	assert.deepEqual(await run("cancel_job", { id: "j" }), { ok: true, data: { value: "j" } });
	assert.deepEqual(await run("cancel_subagent", { id: "a" }), { ok: true, data: { value: "a" } });
	assert.deepEqual(await run("abort_turn", {}), { ok: true, data: { aborted: true } });
	working = false;
	assert.deepEqual(await run("abort_turn", {}), { ok: false, error: { code: "not_working", message: "The agent is not working" } });
	assert.deepEqual(seen, ["mode:auto", "job:j", "agent:a", "abort"]);
	const failing: DesktopActionOwners = { ...owners, cancelJob: async () => { throw new Error("/secret/path exploded"); } };
	const failed = await runDesktopAction({ id: "x", sessionId: "s", kind: "cancel_job", args: { id: "j" }, createdAt: NOW }, failing);
	assert.deepEqual(failed, { ok: false, error: { code: "owner_failed", message: "The session could not run this action" } });
});

// ---- Existing desktop RPC behaviour is unchanged ----


/** Channel lines other than the feed's session_snapshot events, without the shared event counter. */
function withoutSessionSnapshots(lines: Array<string | undefined>): unknown[] {
	return lines
		.map((line) => JSON.parse(line!) as Record<string, unknown>)
		.filter((line) => line.event !== "session_snapshot")
		.map(({ seq: _seq, ...line }) => line);
}

test("S2: desktop RPC set_permission_mode answers are byte-identical with the feed and its inbox loaded", async (t) => {
	const previous = process.env[INTERACTIVE_HOST_ENV];
	process.env[INTERACTIVE_HOST_ENV] = "1";
	t.after(() => { if (previous === undefined) delete process.env[INTERACTIVE_HOST_ENV]; else process.env[INTERACTIVE_HOST_ENV] = previous; });
	const run = async (withFeed: boolean) => {
		const root = mkdtempSync(join(tmpdir(), "desktop-actions-rpc-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		mkdirSync(join(root, "w"));
		mkdirSync(join(root, "config"));
		const h = fakePi();
		registerYoloSessionPolicy(h.pi, { ...GENTLE_ENV, GENTLE_PI_CONFIG_HOME: join(root, "config"), [INTERACTIVE_HOST_ENV]: "1" }, { resolveIdentity: async () => "workspace:test" });
		desktopRpc(h.pi);
		const clock = fakeTimers();
		if (withFeed) createDesktopFeedExtension({ env: { ...GENTLE_ENV, [INTERACTIVE_HOST_ENV]: "1" }, agentDir: join(root, "agent"), timers: clock.timers, git: () => async () => ({ stdout: "", code: 128 }), parentOf: async () => undefined, profile: () => ({ name: undefined, tier: undefined }), sweep: () => {}, actionWatch: () => () => {} })(h.pi);
		const ctx = fakeCtx(join(root, "w"), { mode: "rpc" });
		h.fire("session_start", { reason: "startup" }, ctx);
		await settle();
		for (const [requestId, params] of [["r1", { mode: "super-yolo" }], ["r2", { mode: "normal" }], ["r3", { mode: "nope" }]] as const) {
			await h.commands.get("gentle:desktop")!.handler(JSON.stringify({ schema: DESKTOP_RPC_SCHEMA, requestId, method: "set_permission_mode", params }), ctx);
		}
		clock.run();
		return ctx.widgets.filter((widget) => widget.key === "gentle-desktop-rpc").map((widget) => widget.lines[0]);
	};
	const without = await run(false);
	const withFeed = await run(true);
	// #3319: the feed also publishes its own session_snapshot events on the
	// channel; every other line is unchanged, in the same order.
	assert.deepEqual(withoutSessionSnapshots(withFeed), withoutSessionSnapshots(without));
	assert.equal(without.length, 5, "two answers with their events and one refusal");
});

// ---- T11: sessions outside Herdr app (S10) ----

test("S10: send_prompt types the text into the session through pi, steering while the agent works", async (t) => {
	const h = harness(t);
	await h.start();
	Object.assign(h.pi, { getCommands: () => [{ name: "gentle:mode", source: "extension" }, { name: "review", source: "prompt" }] });
	h.drop("p1.json", h.action("p1", "send_prompt", { text: "hola" }));
	await h.deliver();
	assert.deepEqual(h.sent, [{ content: "hola", options: { deliverAs: "steer", expandPromptTemplates: false } }]);
	assert.deepEqual(h.result("p1"), { schema: DESKTOP_ACTION_RESULT_SCHEMA, id: "p1", sessionId: "sess-1", kind: "send_prompt", ok: true, data: { queued: false }, finishedAt: new Date(NOW).toISOString() });
	Object.assign(h.ctx, { isIdle: () => false });
	h.fire("agent_start", {}, h.ctx);
	h.drop("p2.json", h.action("p2", "send_prompt", { text: "/review the parser" }));
	await h.deliver();
	assert.deepEqual(h.sent[1], { content: "/review the parser", options: { deliverAs: "steer", expandPromptTemplates: true } });
	assert.deepEqual(h.result("p2").data, { queued: true });
	h.drop("p3.json", h.action("p3", "send_prompt", { text: "/gentle:mode super-yolo" }));
	h.drop("p4.json", h.action("p4", "send_prompt", { text: "/new" }));
	await h.deliver();
	assert.equal(h.result("p3").error.code, "terminal_command");
	assert.equal(h.result("p4").error.code, "terminal_command");
	assert.equal(h.sent.length, 2, "no command reached pi");
	assert.deepEqual(h.setModes, [], "the permission owner was never asked");
	assert.deepEqual(h.inboxFiles(), []);
});

test("S10: send_prompt is refused while a question, an extension prompt or a consent is open", async (t) => {
	const h = harness(t);
	await h.start();
	h.fire("tool_execution_start", { toolCallId: "call-1", toolName: "ask_user_choice", args: { question: "Which?", options: [{ label: "A", value: "a" }, { label: "B", value: "b" }] } }, h.ctx);
	h.drop("p1.json", h.action("p1", "send_prompt", { text: "A" }));
	await h.deliver();
	assert.deepEqual(h.result("p1").error, { code: "question_open", message: "Answer the open question first." });
	h.fire("tool_execution_end", { toolCallId: "call-1", toolName: "ask_user_choice", isError: false, result: {} }, h.ctx);
	h.fire("ui_prompt_start", { title: "Continue?", kind: "confirm" }, h.ctx);
	h.drop("p2.json", h.action("p2", "send_prompt", { text: "yes" }));
	await h.deliver();
	assert.equal(h.result("p2").error.code, "question_open");
	h.fire("ui_prompt_end", {}, h.ctx);
	h.bus.emit(NOTIFICATION_ATTENTION_EVENT, { active: true, label: "Review consent" });
	h.drop("p3.json", h.action("p3", "send_prompt", { text: "yes" }));
	await h.deliver();
	assert.equal(h.result("p3").error.code, "question_open");
	assert.deepEqual(h.sent, []);
});

test("S10: answer_question via session answers through the ask tool's handle; the key path is unchanged", async (t) => {
	const h = harness(t);
	await h.start();
	const params = { question: "Which?", options: [{ label: "A", description: "", value: "tok-a" }, { label: "B", description: "", value: "tok-b" }] };
	h.fire("tool_execution_start", { toolCallId: "call-1", toolName: "ask_user_choice", args: params }, h.ctx);
	h.drop("a0.json", h.action("a0", "answer_question", { toolCallId: "call-1", option: 1, via: "session" }));
	await h.deliver();
	assert.deepEqual(h.result("a0").error, { code: "answer_in_terminal", message: "Answer this question in that session's terminal." }, "no handle yet");
	const finished: unknown[] = [];
	let done = false;
	publishChoiceAnswerHandle("call-1", params, (result) => { finished.push(result); done = true; }, () => done);
	h.drop("a1.json", h.action("a1", "answer_question", { toolCallId: "call-1", option: 1, via: "session" }));
	await h.deliver();
	assert.deepEqual(finished, [{ value: "tok-b", label: "B", index: 2 }]);
	assert.deepEqual(h.result("a1").data, { toolCallId: "call-1", answered: true });
	h.drop("a2.json", h.action("a2", "answer_question", { toolCallId: "call-1", option: 0 }));
	await h.deliver();
	assert.deepEqual(h.result("a2").data, { toolCallId: "call-1", keys: ["up", "up", "enter"] }, "keys, as before");
	assert.equal(finished.length, 1, "the key path never answers by itself");
	h.fire("tool_execution_end", { toolCallId: "call-1", toolName: "ask_user_choice", isError: false, result: {} }, h.ctx);
	h.drop("a3.json", h.action("a3", "answer_question", { toolCallId: "call-1", option: 0, via: "session" }));
	await h.deliver();
	assert.equal(h.result("a3").error.code, "question_mismatch");
	assert.equal(finished.length, 1);
});

// ---- T11 regressions (verifier, S10) ----

const STEER = (content: string, expand = false) => ({ content, options: { deliverAs: "steer", expandPromptTemplates: expand } });

test("S10: no pi built-in, extension command or ! line reaches pi, leading whitespace included", async (t) => {
	const h = harness(t);
	await h.start();
	Object.assign(h.pi, { getCommands: () => [{ name: "gentle:mode", source: "extension" }, { name: "gentle:agents", source: "extension" }, { name: "review", source: "prompt" }] });
	const texts = [
		...DESKTOP_FEED_BUILTIN_COMMANDS.map((command) => `/${command.name}`),
		"/quit", "/exit", "/settings", "/scoped-models", "/hotkeys", "/debug",
		"/gentle:mode super-yolo", "/gentle:agents", "  /new", "\t/model x", "\n/gentle:mode yolo",
		"!rm -rf build", "!!ls", "   !ls", "\n!ls",
	];
	// Batches under the outbox's 32 kept answers.
	for (let start = 0; start < texts.length; start += 20) {
		const batch = texts.slice(start, start + 20);
		const id = (index: number) => `c${String(start + index).padStart(3, "0")}`;
		batch.forEach((text, index) => h.drop(`${id(index)}.json`, h.action(id(index), "send_prompt", { text })));
		await h.deliver();
		batch.forEach((text, index) => assert.equal(h.result(id(index))?.error?.code, "terminal_command", JSON.stringify(text)));
	}
	assert.deepEqual(h.sent, [], "nothing reached pi");
	assert.deepEqual(h.refused, []);
	assert.deepEqual(h.setModes, [], "the permission owner was never asked");
	assert.deepEqual(h.inboxFiles(), []);
});

test("S10: send_prompt bounds through the inbox: 4000 characters and multi-line text go in, CRLF as LF; the rest is invalid", async (t) => {
	const h = harness(t);
	await h.start();
	h.drop("b1.json", h.action("b1", "send_prompt", { text: "x".repeat(4000) }));
	h.drop("b2.json", h.action("b2", "send_prompt", { text: "x".repeat(4001) }));
	h.drop("b3.json", h.action("b3", "send_prompt", { text: "" }));
	h.drop("b4.json", h.action("b4", "send_prompt", { text: "  \n\t " }));
	h.drop("b5.json", h.action("b5", "send_prompt", { text: "clear\u001b[2J" }));
	h.drop("b6.json", h.action("b6", "send_prompt", { text: 42 }));
	h.drop("b7.json", h.action("b7", "send_prompt", { text: "line one\nline two\tend" }));
	h.drop("b8.json", h.action("b8", "send_prompt", { text: "from windows\r\nsecond line" }));
	h.drop("b9.json", h.action("b9", "send_prompt", { text: "lone\rreturn" }));
	await h.deliver();
	for (const id of ["b1", "b7", "b8"]) assert.deepEqual(h.result(id).data, { queued: false }, id);
	for (const id of ["b2", "b3", "b4", "b5", "b6", "b9"]) assert.equal(h.result(id).error.code, "invalid_action", id);
	assert.deepEqual(h.sent, [STEER("x".repeat(4000)), STEER("line one\nline two\tend"), STEER("from windows\nsecond line")]);
	assert.deepEqual(h.inboxFiles(), []);
});

test("S10: via session never answers a relayed consent, another call id or a multi-select list", async (t) => {
	const h = harness(t);
	await h.start();
	const answered: unknown[] = [];
	// A consent relayed by its own tokens.
	const consent = { question: "Allow review?", options: [{ label: "Yes", description: "", value: "granted" }, { label: "No", description: "", value: "declined" }] };
	h.fire("tool_execution_start", { toolCallId: "call-c", toolName: "ask_user_choice", args: consent }, h.ctx);
	publishChoiceAnswerHandle("call-c", consent, (result) => answered.push(result), () => false);
	h.drop("v1.json", h.action("v1", "answer_question", { toolCallId: "call-c", option: 0, via: "session" }));
	h.drop("v2.json", h.action("v2", "answer_question", { toolCallId: "call-c", text: "granted", via: "session" }));
	await h.deliver();
	assert.deepEqual(h.result("v1").error, { code: "answer_in_terminal", message: "Answer this question in the Terminal view" });
	assert.equal(h.result("v2").error.code, "answer_in_terminal");
	h.fire("tool_execution_end", { toolCallId: "call-c", toolName: "ask_user_choice", isError: false, result: {} }, h.ctx);
	// A consent relayed after a provider decision envelope in this run's tool results.
	h.fire("agent_start", {}, h.ctx);
	h.fire("tool_execution_end", { toolCallId: "b-1", toolName: "bash", isError: false, result: { content: [{ type: "text", text: "status: consent_required" }] } }, h.ctx);
	const plain = { question: "Go on?", options: [{ label: "Yes", description: "", value: "yes" }, { label: "No", description: "", value: "no" }] };
	h.fire("tool_execution_start", { toolCallId: "call-r", toolName: "ask_user_choice", args: plain }, h.ctx);
	publishChoiceAnswerHandle("call-r", plain, (result) => answered.push(result), () => false);
	h.drop("v3.json", h.action("v3", "answer_question", { toolCallId: "call-r", option: 0, via: "session" }));
	await h.deliver();
	assert.equal(h.result("v3").error.code, "answer_in_terminal");
	h.fire("tool_execution_end", { toolCallId: "call-r", toolName: "ask_user_choice", isError: false, result: {} }, h.ctx);
	// Another call id: the open question is call-o; a handle for call-x exists.
	h.fire("agent_start", {}, h.ctx);
	h.fire("agent_start", {}, h.ctx);
	h.fire("tool_execution_start", { toolCallId: "call-o", toolName: "ask_user_choice", args: plain }, h.ctx);
	publishChoiceAnswerHandle("call-x", plain, (result) => answered.push(result), () => false);
	h.drop("v4.json", h.action("v4", "answer_question", { toolCallId: "call-x", option: 0, via: "session" }));
	await h.deliver();
	assert.deepEqual(h.result("v4").error, { code: "question_mismatch", message: "That question is no longer open" });
	h.fire("tool_execution_end", { toolCallId: "call-o", toolName: "ask_user_choice", isError: false, result: {} }, h.ctx);
	// A multi-select list.
	const multi = [{ question: "Which?", header: "H", multiSelect: true, options: [{ label: "A", description: "" }, { label: "B", description: "" }] }];
	h.fire("tool_execution_start", { toolCallId: "call-m", toolName: "ask_user_question", args: { questions: multi } }, h.ctx);
	publishQuestionnaireAnswerHandle("call-m", multi, (result) => answered.push(result), () => false);
	h.drop("v5.json", h.action("v5", "answer_question", { toolCallId: "call-m", option: 0, via: "session" }));
	await h.deliver();
	assert.equal(h.result("v5").error.code, "answer_in_terminal");
	assert.deepEqual(answered, [], "no handle was ever used");
	assert.deepEqual(h.sent, []);
});

test("S10 (V9): a prompt sent while pi compacts is held, never reported delivered while pi refuses it, and goes in once compaction ends", async (t) => {
	const h = harness(t);
	await h.start();
	// /compact: pi refuses prompts until its compaction state clears.
	h.setCompacting(true);
	Object.assign(h.ctx, { isIdle: () => false });
	h.fire("session_before_compact", { reason: "manual", willRetry: false }, h.ctx);
	h.drop("k1.json", h.action("k1", "send_prompt", { text: "after the summary" }));
	await h.deliver();
	assert.deepEqual(h.refused, [], "nothing was handed to pi while it refuses prompts");
	assert.deepEqual(h.sent, []);
	assert.deepEqual(h.result("k1").data, { queued: true, after: "compaction" });
	h.drop("k2.json", h.action("k2", "send_prompt", { text: "and this too" }));
	await h.deliver();
	assert.deepEqual(h.result("k2").error, { code: "session_compacting", message: "Pi is compacting this session and already holds one prompt for after it; send this one when compaction ends." });
	h.clock.run();
	h.clock.run();
	assert.deepEqual([h.sent, h.refused], [[], []], "still compacting: still held");
	// pi emits session_compact, then clears its compaction state.
	h.fire("session_compact", { reason: "manual", willRetry: false }, h.ctx);
	h.setCompacting(false);
	Object.assign(h.ctx, { isIdle: () => true });
	h.clock.run();
	assert.deepEqual(h.sent, [STEER("after the summary")]);
	h.clock.run();
	assert.equal(h.sent.length, 1, "delivered once");
	assert.deepEqual(h.refused, []);
	assert.equal(h.clock.armed, 0, "no timer while nothing is held");
});

test("S10 (V9): /tree's summary holds a prompt too, also when the navigation ends without session_tree", async (t) => {
	const h = harness(t);
	await h.start();
	h.setCompacting(true);
	Object.assign(h.ctx, { isIdle: () => false });
	h.fire("session_before_tree", { preparation: {} }, h.ctx);
	h.drop("t1.json", h.action("t1", "send_prompt", { text: "first" }));
	await h.deliver();
	assert.deepEqual(h.result("t1").data, { queued: true, after: "compaction" });
	h.fire("session_tree", { newLeafId: "x", oldLeafId: "y" }, h.ctx);
	h.setCompacting(false);
	Object.assign(h.ctx, { isIdle: () => true });
	h.clock.run();
	assert.deepEqual(h.sent, [STEER("first")]);
	// A cancelled navigation emits no session_tree: pi turning idle releases the prompt.
	h.setCompacting(true);
	Object.assign(h.ctx, { isIdle: () => false });
	h.fire("session_before_tree", { preparation: {} }, h.ctx);
	h.drop("t2.json", h.action("t2", "send_prompt", { text: "second" }));
	await h.deliver();
	h.clock.run();
	assert.equal(h.sent.length, 1);
	h.setCompacting(false);
	Object.assign(h.ctx, { isIdle: () => true });
	h.clock.run();
	assert.deepEqual(h.sent, [STEER("first"), STEER("second")]);
	assert.deepEqual(h.refused, []);
});

test("S10 (V9): a busy pi with no agent run started is waited for, not handed a prompt it may refuse", async (t) => {
	const h = harness(t);
	await h.start();
	// Compacting before this extension heard of it (an earlier handler still runs).
	h.setCompacting(true);
	Object.assign(h.ctx, { isIdle: () => false });
	h.drop("w1.json", h.action("w1", "send_prompt", { text: "wait for it" }));
	await h.deliver();
	assert.deepEqual(h.result("w1").data, { queued: true });
	assert.deepEqual([h.sent, h.refused], [[], []]);
	h.setCompacting(false);
	Object.assign(h.ctx, { isIdle: () => true });
	h.clock.run();
	assert.deepEqual(h.sent, [STEER("wait for it")]);
});

test("S10 (V9): a held prompt is dropped with a clear error when the session ends", async (t) => {
	const h = harness(t);
	await h.start();
	h.setCompacting(true);
	Object.assign(h.ctx, { isIdle: () => false });
	h.fire("session_before_compact", { reason: "manual", willRetry: false }, h.ctx);
	h.drop("s1.json", h.action("s1", "send_prompt", { text: "never mind" }));
	await h.deliver();
	assert.deepEqual(h.result("s1").data, { queued: true, after: "compaction" });
	h.fire("session_shutdown", { reason: "quit" }, h.ctx);
	h.clock.run();
	assert.deepEqual([h.sent, h.refused], [[], []]);
	assert.deepEqual(h.ctx.notices, ["Gentle Shell Desktop: a prompt sent during compaction was not delivered (the session ended)."]);
	assert.equal(h.clock.armed, 0);
});
