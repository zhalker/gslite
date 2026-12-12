import assert from "node:assert/strict";
import { test } from "node:test";
import { buildDesktopFeedSnapshot, type DesktopFeedInput } from "../lib/desktop-feed.ts";
import type { PersonaMode } from "../lib/persona-config.ts";

// The persona a Desktop client shows comes from the feed. gslite retired the
// Herdr Chat mod that capitalized it for its header (herdr/mods/gentle-chat),
// so the retained contract is the feed field itself: the session's persona
// mode verbatim, or null when the session carries none.

function input(persona?: PersonaMode): DesktopFeedInput {
	return {
		now: Date.UTC(2026, 10, 14, 12, 0, 0),
		identity: { sessionId: "sess-1", sessionFile: undefined, sessionName: undefined, cwd: "/w", realCwd: undefined, pid: 100, ppid: 99, ancestors: [], mode: "tui", agentDir: "/agent", env: {} },
		branch: undefined,
		model: undefined,
		thinkingLevel: undefined,
		subscription: false,
		profile: { name: undefined, tier: undefined },
		...(persona === undefined ? {} : { persona }),
		context: undefined,
		usage: undefined,
		permission: undefined,
		todo: { tasks: [], nextId: 1, updatedTurn: 0 },
		changes: undefined,
		agents: undefined,
		jobs: undefined,
		review: undefined,
		stats: { cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0, toolCalls: 0, toolErrors: 0, spanMs: 0, cacheHitRate: 0, models: [] },
		activity: { working: false, blocked: 0, blockedLabel: undefined, streaming: false, phase: undefined },
		pendingQuestion: undefined,
	};
}

test("should carry the session's persona mode in the Desktop feed", () => {
	assert.equal(buildDesktopFeedSnapshot(input("gentleman")).persona, "gentleman");
	assert.equal(buildDesktopFeedSnapshot(input("neutral")).persona, "neutral");
	assert.equal(JSON.parse(JSON.stringify(buildDesktopFeedSnapshot(input("neutral")))).persona, "neutral", "the published JSON keeps it");
});

test("should leave the Desktop feed persona null when the session carries none", () => {
	assert.equal(buildDesktopFeedSnapshot(input()).persona, null);
	assert.equal(JSON.parse(JSON.stringify(buildDesktopFeedSnapshot(input()))).persona, null, "the published JSON keeps it");
});
