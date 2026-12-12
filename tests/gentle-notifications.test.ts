import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createNotificationExtension } from "../extensions/gentle-notifications.ts";

let nextSession = 0;
interface Options {
 sessionId?: string; mode?: string; child?: boolean; noUnsubscribe?: boolean;
 percent?: number | null; visualNotice?: boolean;
 compaction?: ReturnType<ExtensionAPI["getSettings"]>["compaction"]; contextWindow?: number;
}
function harness(options: Options = {}) {
 const id = options.sessionId ?? `parent-${++nextSession}`;
 const native = new Map<string, Set<(event: any, ctx: ExtensionContext) => unknown>>();
 const pi = { getSettings: () => options.compaction === undefined ? undefined : { compaction: options.compaction },
  on: (key: string, fn: any) => { if (!native.has(key)) native.set(key, new Set()); native.get(key)!.add(fn);
   return options.noUnsubscribe ? undefined : () => native.get(key)!.delete(fn); } } as unknown as ExtensionAPI;
 const notes: string[] = []; let percent: number | null = options.percent ?? null, tokens: number | null = null;
 const contextWindow = options.contextWindow ?? 100;
 const ctx = { mode: options.mode ?? "tui", hasUI: true, sessionManager: { getSessionId: () => id },
  model: { provider: "provider", id: "model", contextWindow },
  getContextUsage: () => ({ tokens, contextWindow, percent }),
  ui: { notify: (message: string) => notes.push(message) } } as unknown as ExtensionContext;
 const retire = createNotificationExtension(pi, { env: { GENTLE_PI_AGENTS_CHILD: options.child ? "1" : "0" }, visualNotice: () => options.visualNotice ?? true });
 const emit = async (type: string, data: object = {}, context = ctx) => { for (const fn of [...native.get(type) ?? []]) await fn({ type, ...data }, context); };
 const start = (reason = "reload") => emit("session_start", { reason });
 return { ctx, retire, emit, start, notes, native,
  setPercent: (value: number | null) => { percent = value; },
  setTokens: (value: number | null) => { tokens = value; percent = value === null ? null : value / contextWindow * 100; } };
}

test("agent lifecycle does not play notification sounds", async () => {
	const h = harness();
	try {
		await h.start();
		await h.emit("agent_start");
		await h.emit("agent_before_settle", { outcome: "completed" });
		await h.emit("agent_settled");
		assert.equal(h.native.has("agent_settled"), false);
	} finally { h.retire(); }
});

test("stale owners and foreign sessions cannot emit visual context warnings", async () => {
	const old = harness({ percent: 93, noUnsubscribe: true });
	await old.start();
	const current = harness({ percent: 93 });
	try {
		await current.start();
		await old.emit("turn_end");
		assert.deepEqual(old.notes, []);
		const foreign = { ...current.ctx, sessionManager: { ...current.ctx.sessionManager, getSessionId: () => "foreign" } };
		await current.emit("turn_end", {}, foreign);
		assert.deepEqual(current.notes, []);
		await current.emit("turn_end");
		assert.equal(current.notes.length, 1);
	} finally { old.retire(); current.retire(); }
});

test("context warning remains visible without playing audio", async () => {
	const h = harness({ percent: 93 });
	try {
		await h.start();
		await h.emit("turn_end");
		assert.equal(h.notes.length, 1);
	} finally { h.retire(); }
});

test("context.high warns once per high episode and rearms only below the threshold", async () => {
	const h = harness(); try {
		await h.start();
		const warnings = () => h.notes.length;
		h.setPercent(90); await h.emit("turn_end", { outcome: "completed" });
		assert.equal(warnings(), 1, "reaching the threshold warns once");
		h.setPercent(92); await h.emit("turn_end", { outcome: "completed" });
		assert.equal(warnings(), 1, "repeated readings above the threshold stay silent");
		await h.emit("agent_start", {}); await h.emit("model_select", {});
		assert.equal(warnings(), 1, "agent_start and model_change re-evaluate without warning again");
		h.setPercent(40); await h.emit("turn_end", { outcome: "completed" });
		h.setPercent(95); await h.emit("turn_end", { outcome: "completed" });
		assert.equal(warnings(), 2, "dropping below the threshold rearms a new episode");
	} finally { h.retire(); }
});

test("context.high warns once at the active model's compaction threshold, not at a rounded window percentage", async () => {
	const h = harness({ contextWindow: 1_048_576, compaction: {
		reserveTokens: 209_715, modelOverrides: { "provider/model": { reserveTokens: 419_430 } },
	} });
	try {
		await h.start();
		h.setTokens(629_145); await h.emit("turn_end");
		assert.deepEqual(h.notes, []);
		const note = "Context usage has reached the auto-compaction threshold; Pi compacts when usage exceeds it.";
		h.setTokens(629_146); await h.emit("turn_end");
		assert.deepEqual(h.notes, [note]);
		h.setTokens(null); await h.emit("turn_end");
		h.setTokens(629_147); await h.emit("turn_end");
		assert.deepEqual(h.notes, [note]);
		h.setTokens(629_145); await h.emit("turn_end");
		h.setTokens(629_146); await h.emit("turn_end");
		assert.deepEqual(h.notes, [note, note]);
	} finally { h.retire(); }
});

test("context.high preserves the inclusive 90% warning when compaction is disabled or the threshold is unknown", async () => {
	for (const compaction of [{ enabled: false, reserveTokens: 40_000 }, { reserveTokens: -1 }, undefined]) {
		const h = harness({ contextWindow: 100_000, compaction });
		try {
			await h.start();
			h.setTokens(89_999); await h.emit("turn_end");
			assert.deepEqual(h.notes, []);
			h.setTokens(90_000); await h.emit("turn_end");
			assert.deepEqual(h.notes, ["Context usage is at 90% (≥ 90%); consider compacting before the next turn."]);
		} finally { h.retire(); }
	}
});

test("same-session reload preserves the context episode until usage drops below 90%", async () => {
	const h = harness({ percent: 93 }); try {
		await h.start(); await h.emit("turn_end");
		assert.equal(h.notes.length, 1);
		await h.start("reload"); await h.emit("turn_end");
		assert.equal(h.notes.length, 1, "same-session reload must not repeat the visual notice");
		h.setPercent(40); await h.emit("turn_end");
		h.setPercent(93); await h.emit("turn_end");
		assert.equal(h.notes.length, 2);
	} finally { h.retire(); }
});

test("shutdown followed by the same session ID rearms the context episode", async () => {
	const h = harness({ percent: 93 }); try {
		await h.start(); await h.emit("turn_end");
		assert.equal(h.notes.length, 1);
		await h.emit("session_shutdown", { reason: "reload" });
		await h.start("reload"); await h.emit("turn_end");
		assert.equal(h.notes.length, 2);
	} finally { h.retire(); }
});

test("changed session ID without shutdown rearms the context episode", async () => {
	const h = harness({ percent: 93 }); try {
		await h.start(); await h.emit("turn_end");
		const fresh = { ...h.ctx, sessionManager: { ...h.ctx.sessionManager, getSessionId: () => "fresh-without-shutdown" } };
		await h.emit("session_start", { reason: "new" }, fresh);
		await h.emit("turn_end", {}, fresh);
		assert.equal(h.notes.length, 2);
	} finally { h.retire(); }
});

test("successful compaction rearms while a canceled compaction preserves the latch", async () => {
	const h = harness(); try {
		await h.start();
		h.setPercent(91); await h.emit("turn_end", { outcome: "completed" }); assert.equal(h.notes.length, 1);
		h.setPercent(null); await h.emit("session_compact_failed", { aborted: true }); await h.emit("turn_end", { outcome: "completed" });
		assert.equal(h.notes.length, 1, "a canceled or failed compaction must not rearm");
		h.setPercent(93); await h.emit("turn_end", { outcome: "completed" });
		assert.equal(h.notes.length, 1, "an unknown reading preserves the latch so the episode cannot warn twice");
		await h.emit("session_compact", { reason: "threshold" });
		h.setPercent(93); await h.emit("turn_end", { outcome: "completed" });
		assert.equal(h.notes.length, 2, "a successful compaction rearms");
	} finally { h.retire(); }
});

test("a new session rearms the context warning for the fresh session", async () => {
	const h = harness(); try {
		await h.start();
		h.setPercent(91); await h.emit("turn_end", { outcome: "completed" }); assert.equal(h.notes.length, 1);
		await h.emit("session_shutdown", { reason: "new" });
		const fresh = { ...h.ctx, sessionManager: { ...h.ctx.sessionManager, getSessionId: () => "fresh-context" } };
		await h.emit("session_start", { reason: "new" }, fresh);
		h.setPercent(91); await h.emit("turn_end", { outcome: "completed" }, fresh);
		assert.equal(h.notes.length, 2, "the new session warns again");
	} finally { h.retire(); }
});

test("the visual context warning respects its preference", async () => {
	const silent = harness(); try {
		await silent.start(); silent.setPercent(93); await silent.emit("turn_end", { outcome: "completed" });
		assert.equal(silent.notes.length, 1, "the visual warning fires when enabled");
		assert.match(silent.notes[0]!, /90/);
	} finally { silent.retire(); }
	const visualOff = harness({ visualNotice: false }); try {
		await visualOff.start(); visualOff.setPercent(93); await visualOff.emit("turn_end", { outcome: "completed" });
		assert.deepEqual(visualOff.notes, [], "the visual warning stays off");
	} finally { visualOff.retire(); }
});

for (const options of [{ child: true }, { mode: "rpc" }, { mode: "print" }, { mode: "json" }]) test(`silent guard ${JSON.stringify(options)}`, async () => {
	const h = harness(options); try {
		await h.start(); h.setPercent(93); await h.emit("agent_start");
		assert.deepEqual(h.notes, []);
	} finally { h.retire(); }
});
