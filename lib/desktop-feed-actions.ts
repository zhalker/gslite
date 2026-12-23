// Gentle Shell Desktop actions (odd/tasks/herdr-desktop.md T7, S2/S5): the
// Herdr app mods ask a live session to act by dropping one small JSON file in
// the session's private inbox, `<agentDir>/desktop/inbox/<session>/<id>.json`;
// the session answers in `<agentDir>/desktop/outbox/<session>/<id>.json`.
//
// Authority is exactly the user's: only the user can write the 0700 inbox, and
// every action runs through the owner the desktop RPC already uses
// (DesktopPermissionBridge, DesktopJobsBridge, DesktopAgentsBridge), so each
// owner's own rules still decide. Questions are never answered here: the
// session only checks that the question the desktop shows is the one open and
// tells it which keys the real TUI list takes; the keys are pressed in the
// terminal like a person would. Consent prompts have no action at all, and a
// provider consent or maintenance authorization the agent relays through an
// ask tool is answered in the terminal only. `abort_turn` (T10) is the TUI's
// Esc Esc: the session's own abort, and only while its agent works.
//
// T11 (S10): a session that runs outside Herdr app has no terminal the desktop
// can type into, so two more paths go through the inbox, with the same
// authority as its editor: `send_prompt` hands the text to pi as if typed and
// submitted (steering while the agent works, as Enter does in the TUI), never
// while a question, prompt or consent is open, and only for plain text, prompt
// templates and skills: pi's built-in commands, extension commands (TUI code
// with their own authority, /gentle:mode among them) and `!` shell lines stay
// in that session's terminal. `answer_question { via: "session" }` answers an
// ask tool question through the tool's own handle (lib/desktop-feed-answers.ts)
// under the same rules as the key path.
//
// Any process of the same user can write the inbox, the agent's own tools
// included (the guard in extensions/gentle-ai.ts denies the folder to the
// agent's file and shell tools, but a shell can always spell a path some other
// way, and a detached process outlives the turn). So a permission ESCALATION is
// refused when its file was written while the agent, a background job or a
// subagent of this session could act, or within 2 s after, and is otherwise
// applied only after the human confirms it in the session's own UI; lowering
// the mode and stopping work are always accepted.
//
// S12: `refresh_usage` is the TUI usage panel's `r` (the usage owner's forced
// refresh, as desktop RPC `refresh_subscription_usage`), and `apply_profile` is
// /gentle:profiles' "Use in this session" (its own apply, as desktop RPC
// `apply_profile` with mode `session`; never the global default). A profile
// changes which models the agent and its subagents run, so, like an escalation,
// it is refused when its file was written while the session could act.

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { basename, dirname, join } from "node:path";
import { resolveWindowsSystemProbeTimeoutMs, validatePrivateWindowsDacl, validatePrivateWindowsOwner, withWindowsSystemProbeRetry } from "./review-candidate-view-owner.ts";
import type { DesktopRpcOutcome } from "./desktop-rpc.ts";
import { clipText, DESKTOP_FEED_BUILTIN_COMMANDS, type DesktopFeedTimers } from "./desktop-feed.ts";
import { desktopFeedFile, desktopFeedName, desktopFeedProcessGone } from "./desktop-feed-store.ts";
import { isPermissionMode } from "./permission-mode-policy.ts";

export const DESKTOP_ACTION_SCHEMA = "gentle-shell.desktop-action/v1";
export const DESKTOP_ACTION_RESULT_SCHEMA = "gentle-shell.desktop-action-result/v1";
export const DESKTOP_ACTION_KINDS = ["set_permission_mode", "cancel_job", "cancel_subagent", "answer_question", "abort_turn", "send_prompt", "refresh_usage", "apply_profile"] as const;
export type DesktopActionKind = (typeof DESKTOP_ACTION_KINDS)[number];

export const DESKTOP_ACTION_LIMITS = {
	/** Largest action file read. */
	bytes: 16 * 1024,
	/** An action older than this is refused, and one dated later than `futureMs` ahead. */
	staleMs: 60_000,
	futureMs: 5_000,
	/** A file that does not parse yet is waited for this long (it may still be written). */
	partialMs: 2_000,
	retryMs: 250,
	/** Files handled per scan; the rest wait for the next one. */
	perScan: 32,
	/** Ids remembered so an action never runs twice. */
	seen: 256,
	/** Answers kept in the outbox, and for how long. */
	results: 32,
	resultAgeMs: 10 * 60_000,
	/** Largest answer `data` written; a bigger one is dropped. */
	resultData: 4 * 1024,
	text: 2_000,
	/** Longest prompt a `send_prompt` carries (its file stays under `bytes`). */
	prompt: 4_000,
	/** A folder without a live snapshot is swept once it is this old (a crashed session). */
	orphanMs: 10 * 60_000,
	sweepEntries: 256,
	/** An escalation written this long after the session's activity ended is still refused. */
	activityGraceMs: 2_000,
	/**
	 * How far a file's time may lag the activity clock: Linux stamps files with
	 * its coarse clock (up to a tick behind Date.now), and some filesystems keep
	 * whole seconds (FAT: 2 s). A file stamped this long before a busy span may
	 * have been written in it, so it counts as busy.
	 */
	fileClockLagMs: 2_000,
	/** How long the session UI waits for the human to confirm an escalation. */
	confirmMs: 60_000,
	/** Activity spans remembered; older ones count as busy. */
	activitySpans: 64,
	/** Non-regular inbox entries remembered so they are never reprocessed. */
	ignored: 64,
	/** Text of a tool result read for a provider decision envelope. */
	scanChars: 256 * 1024,
} as const;

/** The session's pid, written in its inbox so the sweep can tell a live session. */
export const DESKTOP_ACTION_OWNER_FILE = ".owner";

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function desktopActionInboxDir(agentDir: string, sessionId: string): string {
	return join(agentDir, "desktop", "inbox", desktopFeedName(sessionId));
}

export function desktopActionOutboxDir(agentDir: string, sessionId: string): string {
	return join(agentDir, "desktop", "outbox", desktopFeedName(sessionId));
}

export interface DesktopAction {
	id: string;
	sessionId: string;
	kind: DesktopActionKind;
	args: Record<string, unknown>;
	createdAt: number;
}

export interface DesktopActionError { code: string; message: string }
export type DesktopActionOutcome = { ok: true; data: Record<string, unknown> } | { ok: false; error: DesktopActionError };

const fail = (code: string, message: string): { ok: false; error: DesktopActionError } => ({ ok: false, error: { code, message } });
const INVALID = (detail = "Invalid desktop action") => fail("invalid_action", detail);

const record = (value: unknown): Record<string, unknown> | undefined =>
	value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const onlyKeys = (value: Record<string, unknown>, keys: readonly string[]) => Object.keys(value).every((key) => keys.includes(key));
const nonEmpty = (value: unknown, max = 256): value is string => typeof value === "string" && value.length > 0 && value.length <= max;

function argsValid(kind: DesktopActionKind, args: Record<string, unknown>): boolean {
	switch (kind) {
		case "set_permission_mode":
			return onlyKeys(args, ["mode"]) && isPermissionMode(args.mode);
		case "cancel_job":
		case "cancel_subagent":
			return onlyKeys(args, ["id"]) && nonEmpty(args.id);
		case "answer_question": {
			if (!onlyKeys(args, ["toolCallId", "option", "text", "via"]) || !nonEmpty(args.toolCallId)) return false;
			if (args.via !== undefined && args.via !== "session") return false;
			const option = args.option !== undefined;
			const text = args.text !== undefined;
			if (option === text) return false;
			if (option) return Number.isInteger(args.option) && (args.option as number) >= 0 && (args.option as number) < 64;
			return nonEmpty(args.text, DESKTOP_ACTION_LIMITS.text) && !/[\u0000-\u001f\u007f]/.test(args.text);
		}
		case "abort_turn":
			return onlyKeys(args, []);
		case "send_prompt":
			// Typed text: new lines and tabs, never another control character.
			return onlyKeys(args, ["text"]) && nonEmpty(args.text, DESKTOP_ACTION_LIMITS.prompt) && args.text.trim().length > 0
				&& !/[\u0000-\u0008\u000b-\u001f\u007f]/.test(args.text);
		case "refresh_usage":
			// The RPC's own params: the whole scope, or exactly one provider.
			return onlyKeys(args, ["provider"]) && (args.provider === undefined || nonEmpty(args.provider, 128));
		case "apply_profile":
			// The RPC's bounds (128 characters); the owner checks the name and the token.
			return onlyKeys(args, ["name", "confirmation"]) && nonEmpty(args.name, 128) && (args.confirmation === undefined || nonEmpty(args.confirmation, 128));
	}
}

/** Parses one action file against the session it was dropped for. */
export function parseDesktopAction(text: string, sessionId: string, now: number): { ok: true; action: DesktopAction } | { ok: false; error: DesktopActionError } {
	let value: unknown;
	try { value = JSON.parse(text); } catch { return INVALID(); }
	const data = record(value);
	if (!data || data.schema !== DESKTOP_ACTION_SCHEMA) return INVALID();
	if (!onlyKeys(data, ["schema", "id", "sessionId", "kind", "args", "createdAt"])) return INVALID();
	if (typeof data.id !== "string" || !SAFE_ID.test(data.id)) return INVALID();
	if (data.sessionId !== sessionId) return fail("wrong_session", "This action is for another session");
	if (typeof data.kind !== "string" || !(DESKTOP_ACTION_KINDS as readonly string[]).includes(data.kind)) return fail("unknown_kind", "Unknown desktop action");
	const createdAt = typeof data.createdAt === "string" ? Date.parse(data.createdAt) : Number.NaN;
	if (!Number.isFinite(createdAt)) return INVALID();
	if (now - createdAt > DESKTOP_ACTION_LIMITS.staleMs || createdAt - now > DESKTOP_ACTION_LIMITS.futureMs) return fail("stale", "This action is too old to run");
	const kind = data.kind as DesktopActionKind;
	let args = record(data.args);
	// Typed text from Windows line ends: CRLF is one new line, as the editor takes it.
	if (kind === "send_prompt" && args && typeof args.text === "string") args = { ...args, text: args.text.replace(/\r\n/g, "\n") };
	if (!args || !argsValid(kind, args)) return INVALID();
	return { ok: true, action: { id: data.id, sessionId, kind, args, createdAt } };
}

// ---- Questions ----

/** What the open ask tool's real TUI list looks like: enough to reach an option by keys. */
export interface DesktopActionQuestion {
	toolCallId: string;
	tool: "ask_user_choice" | "ask_user_question";
	/** Options of the (first) question, before the free-text row. */
	options: number;
	/** A free-text row follows the options. */
	custom: boolean;
	questions: number;
	multi: boolean;
	/** A provider consent or maintenance authorization relayed by the agent: terminal only. */
	provider: boolean;
}

// Provider-owned decisions (assets/orchestrator-prompts.md): review consent
// envelopes, their bindings, and maintenance/repair authorizations. Matching
// more than needed only sends a question to the terminal.
const PROVIDER_DECISION = /gentle-ai\.review-integration\.consent\/|gentle-ai\.review-repair-authorization\/|native-review-consent-required|\bconsent_required\b|\bconsent_?binding\b|maintainer_authorization|explicit-maintainer-action|--consent\s+(?:granted|declined)\b/i;
// A relayed consent's option tokens are the envelope's own answers.
const CONSENT_TOKENS = new Set(["granted", "declined"]);

/** Whether a tool result (or any value) carries a provider decision envelope; reads a bounded amount. */
export function providerDecisionIn(value: unknown): boolean {
	let budget: number = DESKTOP_ACTION_LIMITS.scanChars;
	const seen = new Set<unknown>();
	const visit = (item: unknown, depth: number): boolean => {
		if (budget <= 0 || depth > 8) return false;
		if (typeof item === "string") {
			const text = item.length > budget ? item.slice(0, budget) : item;
			budget -= text.length;
			return PROVIDER_DECISION.test(text);
		}
		if (item === null || typeof item !== "object" || seen.has(item)) return false;
		seen.add(item);
		if (Array.isArray(item)) return item.some((entry) => visit(entry, depth + 1));
		return Object.entries(item as Record<string, unknown>).some(([key, entry]) => visit(key, depth + 1) || visit(entry, depth + 1));
	};
	try { return visit(value, 0); } catch { return true; }
}

/** Whether an ask call's own text or option tokens are a relayed provider decision. */
function relayedDecision(input: Record<string, unknown>): boolean {
	const options = [input.options, ...(Array.isArray(input.questions) ? input.questions.map((question) => record(question)?.options) : [])]
		.flatMap((list) => (Array.isArray(list) ? list : []));
	if (options.some((option) => { const value = record(option)?.value; return typeof value === "string" && CONSENT_TOKENS.has(value.trim().toLowerCase()); })) return true;
	return providerDecisionIn(input);
}

/**
 * The shape of an ask tool call from its arguments, or undefined for any other
 * tool. `relayed`: the session saw a provider decision envelope in this turn's
 * tool results, so this question is the agent relaying it.
 */
export function questionShape(toolName: string, toolCallId: string, args: unknown, relayed = false): DesktopActionQuestion | undefined {
	const input = record(args) ?? {};
	if (toolName === "ask_user_choice") {
		const options = Array.isArray(input.options) ? input.options.length : 0;
		return { toolCallId, tool: toolName, options, custom: input.allowCustomResponse === true, questions: 1, multi: false, provider: relayed || relayedDecision(input) };
	}
	if (toolName === "ask_user_question") {
		const questions = Array.isArray(input.questions) ? input.questions : [];
		const first = record(questions[0]) ?? {};
		const options = Array.isArray(first.options) ? first.options.length : 0;
		// The questionnaire view always offers its free-text row after the options.
		return { toolCallId, tool: toolName, options, custom: true, questions: questions.length, multi: first.multiSelect === true, provider: relayed || relayedDecision(input) };
	}
	return undefined;
}

/** Whether the desktop may pick an answer for this question (else: the terminal). */
export function answerableFromDesktop(question: DesktopActionQuestion): boolean {
	return !question.provider && question.questions === 1 && !question.multi && question.options >= 1;
}

const TERMINAL_ONLY: DesktopActionError = { code: "answer_in_terminal", message: "Answer this question in the Terminal view" };

/**
 * The keys that pick an answer in the real list: both lists (NativeChoiceList,
 * the questionnaire view) clamp the cursor, so one "up" per row reaches the
 * first row from anywhere, then "down" to the row and "enter". A free-text
 * answer opens the list's own editor; the text is then typed like any input.
 */
export function answerKeys(question: DesktopActionQuestion, answer: { option?: number; text?: string }): { keys: string[] } | { error: DesktopActionError } {
	if (!answerableFromDesktop(question)) return { error: TERMINAL_ONLY };
	const rows = question.options + (question.custom ? 1 : 0);
	let row: number;
	if (answer.text !== undefined) {
		if (!question.custom) return { error: { code: "invalid_action", message: "This question takes no typed answer" } };
		row = question.options;
	} else {
		if (answer.option === undefined || answer.option >= question.options) return { error: { code: "invalid_action", message: "No such option" } };
		row = answer.option;
	}
	return { keys: [...Array<string>(rows).fill("up"), ...Array<string>(row).fill("down"), "enter"] };
}

// ---- Dispatch ----

/** The existing owners, reached through the desktop RPC bridges. */
export interface DesktopActionOwners {
	setPermissionMode(mode: string): Promise<DesktopRpcOutcome | undefined>;
	cancelJob(id: string): Promise<DesktopRpcOutcome | undefined>;
	cancelSubagent(id: string): Promise<DesktopRpcOutcome | undefined>;
	/** The ask tool question open right now, if any. */
	question(): DesktopActionQuestion | undefined;
	/** Whether the session's agent is working now (abort_turn's guard). */
	working(): boolean;
	/** The session's own abort, the one its TUI's Esc Esc runs. */
	abortTurn(): void;
	/** The session's permission mode now, if known. */
	permissionMode(): string | undefined;
	/** Whether the agent, a background job or a subagent could act at `time` (file clock), or 2 s after. */
	busyAt(time: number): boolean;
	/** Asks the human in the session's own UI; absent without an interactive UI. */
	confirmEscalation?(from: string | undefined, to: string): Promise<boolean>;
	/** Whether a question, an extension prompt or a consent is open now (send_prompt's guard, T11). */
	questionOpen?(): boolean;
	/** Where pi's registry says a slash command comes from, if it has one. */
	commandSource?(name: string): string | undefined;
	/**
	 * Submits `text` as if typed in the session's editor (`expand`: prompt templates and skills).
	 * While pi compacts (it refuses prompts then) the session holds it for after, as the TUI
	 * editor does (`after: "compaction"`), or answers `compacting` when it already holds one.
	 */
	sendPrompt?(text: string, expand: boolean): { queued: boolean; after?: "compaction" } | { compacting: true };
	/** Answers the open ask tool question through the tool's own handle; false without one. */
	answerQuestion?(toolCallId: string, answer: { option?: number; text?: string }): boolean;
	/** The usage owner's forced refresh (the TUI panel's r), for the whole scope or one provider (S12). */
	refreshUsage?(provider: string | undefined): Promise<DesktopRpcOutcome | undefined>;
	/** /gentle:profiles' "Use in this session" through its own apply (S12). */
	applyProfile?(name: string, confirmation: string | undefined): Promise<DesktopRpcOutcome | undefined>;
}

/** pi's built-in commands: the interactive editor runs them, so they stay in the terminal. */
const PI_BUILTIN_COMMANDS: ReadonlySet<string> = new Set([
	...DESKTOP_FEED_BUILTIN_COMMANDS.map((command) => command.name),
	"quit", "exit", "settings", "scoped-models", "hotkeys", "debug", "arminsayshi", "dementedelves",
]);
const TERMINAL_COMMAND = fail("terminal_command", "Open that session's terminal to run /commands.");
const TERMINAL_SHELL = fail("terminal_command", "Open that session's terminal to run ! shell commands.");
const QUESTION_OPEN = fail("question_open", "Answer the open question first.");
const NO_PROMPTS = fail("unsupported", "This session takes no prompts from the desktop. Update Gentle Shell and restart it.");
const SESSION_COMPACTING = fail("session_compacting", "Pi is compacting this session and already holds one prompt for after it; send this one when compaction ends.");
const ANSWER_IN_SESSION_TERMINAL = fail("answer_in_terminal", "Answer this question in that session's terminal.");

/** send_prompt (T11): plain text, prompt templates and skills, as the editor would submit them. */
function sendPrompt(text: string, owners: DesktopActionOwners): DesktopActionOutcome {
	if (!owners.sendPrompt) return NO_PROMPTS;
	if (owners.questionOpen?.() === true) return QUESTION_OPEN;
	const prompt = text.trim();
	if (prompt.startsWith("!")) return TERMINAL_SHELL;
	let expand = false;
	if (prompt.startsWith("/")) {
		const name = prompt.slice(1).split(/\s/, 1)[0] ?? "";
		const source = PI_BUILTIN_COMMANDS.has(name) ? "builtin" : name ? owners.commandSource?.(name) : undefined;
		if (source === "prompt" || source === "skill") expand = true;
		// Anything pi runs as code (a built-in, an extension command) stays in the terminal;
		// a "/word" no command owns is plain text, as in the editor.
		else if (source !== undefined) return TERMINAL_COMMAND;
	}
	const sent = owners.sendPrompt(prompt, expand);
	if ("compacting" in sent) return SESSION_COMPACTING;
	return { ok: true, data: { queued: sent.queued, ...(sent.after === "compaction" ? { after: sent.after } : {}) } };
}

// ---- Permission escalation ----

const PERMISSION_RANK: Record<string, number> = { normal: 0, auto: 1, yolo: 2, "super-yolo": 3 };

/** Whether `to` is less restrictive than `from`; an unknown current mode counts as `normal`. */
export function isPermissionEscalation(from: string | undefined, to: string): boolean {
	return (PERMISSION_RANK[to] ?? Number.POSITIVE_INFINITY) > (PERMISSION_RANK[from ?? "normal"] ?? 0);
}

export interface DesktopActivityTimeline {
	/** Records whether the session is busy now. */
	set(busy: boolean): void;
	/** Busy at `time`, or within the grace after; anything before the timeline started counts as busy. */
	busyAt(time: number): boolean;
}

/**
 * When the session's agent, background jobs or subagents could act, on the
 * file clock (`clock`, real time). Bounded: forgotten spans count as busy.
 */
export function createDesktopActivityTimeline(clock: () => number = Date.now, graceMs: number = DESKTOP_ACTION_LIMITS.activityGraceMs, lagMs: number = DESKTOP_ACTION_LIMITS.fileClockLagMs): DesktopActivityTimeline {
	const spans: Array<{ start: number; end: number | undefined }> = [];
	let knownFrom = clock();
	return {
		set(busy: boolean): void {
			const last = spans[spans.length - 1];
			const open = last !== undefined && last.end === undefined;
			if (busy === open) return;
			const now = clock();
			if (busy) spans.push({ start: now, end: undefined });
			else last!.end = now;
			while (spans.length > DESKTOP_ACTION_LIMITS.activitySpans) {
				const dropped = spans.shift()!;
				knownFrom = Math.max(knownFrom, (dropped.end ?? now) + graceMs + 1);
			}
		},
		busyAt(time: number): boolean {
			const now = clock();
			const at = Math.min(time, now);
			if (!Number.isFinite(at) || at < knownFrom) return true;
			// The real write happened between `at` and `at + lagMs` (never after now):
			// busy when any of that window meets a span or its grace.
			const latest = Math.min(at + lagMs, now);
			return spans.some((span) => latest >= span.start && (span.end === undefined || at <= span.end + graceMs));
		},
	};
}

const NO_OWNER = fail("unsupported", "This session cannot run this action. Update Gentle Shell and restart it.");

const ESCALATION_WHILE_BUSY = fail("escalation_while_busy", "Raising the permission mode is refused while the agent, a background job or a subagent is running, or within 2 s after; try again when the session is idle.");

const NEEDS_CONFIRMATION = fail("escalation_needs_confirmation", "Raising the permission mode needs your confirmation in the session's Terminal; it was not confirmed.");

const OWNER_FAILED = fail("owner_failed", "The session could not run this action");

function fromOwner(outcome: DesktopRpcOutcome | undefined): DesktopActionOutcome {
	if (!outcome) return OWNER_FAILED;
	if ("error" in outcome) return { ok: false, error: { code: clipText(outcome.error.code, 64), message: clipText(outcome.error.message) } };
	// The owner's event is for the RPC stream; the snapshot already follows the owner.
	return { ok: true, data: outcome.data };
}

/**
 * Runs a parsed action through the one owner its kind names. `writtenAt` is
 * when its file was last written (fstat, the file clock); without it the
 * session's state now decides. `onPending` runs before an escalation waits for
 * the human's confirmation.
 */
export async function runDesktopAction(action: DesktopAction, owners: DesktopActionOwners, writtenAt?: number, onPending?: () => void): Promise<DesktopActionOutcome> {
	try {
		switch (action.kind) {
			case "set_permission_mode": {
				const mode = action.args.mode as string;
				const from = owners.permissionMode();
				if (isPermissionEscalation(from, mode)) {
					if (owners.busyAt(writtenAt ?? Date.now())) return ESCALATION_WHILE_BUSY;
					if (!owners.confirmEscalation) return NEEDS_CONFIRMATION;
					onPending?.();
					if ((await owners.confirmEscalation(from, mode)) !== true) return NEEDS_CONFIRMATION;
				}
				return fromOwner(await owners.setPermissionMode(mode));
			}
			case "cancel_job":
				return fromOwner(await owners.cancelJob(action.args.id as string));
			case "cancel_subagent":
				return fromOwner(await owners.cancelSubagent(action.args.id as string));
			case "answer_question": {
				const open = owners.question();
				const toolCallId = action.args.toolCallId as string;
				if (!open || open.toolCallId !== toolCallId) return fail("question_mismatch", "That question is no longer open");
				const text = action.args.text as string | undefined;
				const option = action.args.option as number | undefined;
				const keys = answerKeys(open, { option, text });
				if ("error" in keys) return { ok: false, error: keys.error };
				if (action.args.via === "session") {
					// T11: no terminal to press keys in; the tool's own handle answers it.
					const answer = text !== undefined ? { text } : { option: option as number };
					if (owners.answerQuestion?.(toolCallId, answer) !== true) return ANSWER_IN_SESSION_TERMINAL;
					return { ok: true, data: { toolCallId, answered: true } };
				}
				return { ok: true, data: { toolCallId, keys: keys.keys, ...(text !== undefined ? { text } : {}) } };
			}
			case "abort_turn":
				if (!owners.working()) return fail("not_working", "The agent is not working");
				owners.abortTurn();
				return { ok: true, data: { aborted: true } };
			case "send_prompt":
				return sendPrompt(action.args.text as string, owners);
			case "refresh_usage":
				if (!owners.refreshUsage) return NO_OWNER;
				return fromOwner(await owners.refreshUsage(action.args.provider as string | undefined));
			case "apply_profile":
				// Same as /gentle:profiles in the TUI: allowed while the session works; the owner decides.
				if (!owners.applyProfile) return NO_OWNER;
				return fromOwner(await owners.applyProfile(action.args.name as string, action.args.confirmation as string | undefined));
		}
	} catch {
		return OWNER_FAILED;
	}
}

// ---- Inbox ----

export interface DesktopActionInboxOptions {
	agentDir: string;
	sessionId: string;
	owners: DesktopActionOwners;
	now: () => number;
	timers: DesktopFeedTimers;
	/** Calls `onChange` when the inbox folder changes; answers a closer. */
	watch: (dir: string, onChange: () => void) => () => void;
	/** Tells the person, once a start, that the refusals of an inbox set aside are held (Windows). */
	onRefusalDiagnostic?: (diagnostic: DesktopActionRefusalDiagnostic) => void;
}

/**
 * Why the refusals for an inbox set aside are held, never sent or guessed:
 * its record cannot be trusted. Reported at each session start until the
 * person acts on `message`, and kept durably as `<record>/diagnostic.json`;
 * nothing the folder holds is ever run.
 */
export interface DesktopActionRefusalDiagnostic {
	/** The inbox set aside (`<inbox>.untrusted-<uuid>`), absolute. */
	folder: string;
	/** This session's record folder for it (`<inbox>.refusals-<uuid>`), absolute. */
	record: string;
	code: "refusals_corrupt" | "refusals_oversized" | "refusals_unprotected";
	/** What happened and what the person can do, with both paths. */
	message: string;
}

function refusalDiagnosticMessage(code: DesktopActionRefusalDiagnostic["code"], folder: string, work: string): string {
	const record = join(work, REFUSALS_FILE);
	if (code === "refusals_unprotected") {
		return `Gentle Shell stopped answering the actions left in ${folder} before its inbox was private: the folder could not be made private (its owner is not trusted), so it cannot be sure it will answer every one of them and none of them will run. None more is sent and none is repeated. To try again, remove ${work}; or remove ${folder} once those actions are not needed.`;
	}
	const why = code === "refusals_oversized" ? "is larger than any this session writes" : "cannot be read";
	return `Gentle Shell stopped answering the actions left in ${folder} before its inbox was private: the record of the answers sent (${record}) ${why}, so none more is sent and none is repeated. None of them ran. To answer the rest, remove ${work} (answers already sent may be sent again), or remove ${folder} once those actions are not needed.`;
}

export interface DesktopActionInbox {
	inbox: string;
	outbox: string;
	start(): boolean;
	scan(): void;
	close(): void;
	/** The inboxes set aside whose refusals are held, as of the last pass. */
	refusalDiagnostics(): DesktopActionRefusalDiagnostic[];
}

/** fs.watch on the inbox folder; a failed watch leaves only the start scan. */
export function watchDesktopActionInbox(dir: string, onChange: () => void): () => void {
	try {
		const watcher = fs.watch(dir, { persistent: false }, () => onChange());
		watcher.on("error", () => { try { watcher.close(); } catch { /* already closed */ } });
		return () => { try { watcher.close(); } catch { /* already closed */ } };
	} catch {
		return () => {};
	}
}

const owned = (stat: fs.Stats) => process.platform === "win32" || stat.uid === process.getuid?.();

function privateDirectory(dir: string): void {
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const stat = fs.lstatSync(dir);
	if (!stat.isDirectory() || stat.isSymbolicLink() || !owned(stat)) throw Error("unsafe-directory");
	if ((stat.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
}

function safeDirectory(dir: string): void {
	const stat = fs.lstatSync(dir);
	if (!stat.isDirectory() || stat.isSymbolicLink() || !owned(stat)) throw Error("unsafe-directory");
}

/** A plain directory's device and file id; a link, a non-directory or an id of 0 is refused. */
function directoryIdentity(dir: string): string {
	const stat = fs.lstatSync(dir, { bigint: true });
	if (!stat.isDirectory() || stat.isSymbolicLink() || stat.ino === 0n) throw Error("unsafe-directory");
	return `${stat.dev}:${stat.ino}`;
}

// ---- Windows privacy ----
//
// Windows ignores the POSIX modes above: a new folder inherits its parent's
// DACL, which may grant other principals Modify. On Windows every folder the
// inbox makes private gets the same protected DACL as the candidate-view
// boundary (lib/review-candidate-view-owner.ts): full control for the current
// user, SYSTEM and Administrators only, nothing inherited. Files created in
// it inherit exactly that. Ownership is checked before any rewrite (an owner
// controls a DACL whatever it says) and the result is read back and validated
// here with the shared validators; any doubt fails closed.

/** Runs the ACL script (PowerShell) with `input` on stdin and answers its stdout. */
export type DesktopActionAclRunner = (script: string, input: string) => string;

const WINDOWS_SYSTEM_DIRECTORY = "\\\\?\\GLOBALROOT\\SystemRoot\\System32";
const DESKTOP_ACL_SCHEMA = "gentle-shell.desktop-action-acl/v1";
const DESKTOP_ACL_MAX_DIRECTORIES = 8;

const DESKTOP_ACL_SCRIPT = `$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::InputEncoding=[System.Text.Encoding]::UTF8
[object[]]$requests=ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
$user=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$descriptor=New-Object System.Security.AccessControl.RawSecurityDescriptor 'D:(A;;FA;;;LA)'
$administrator=$descriptor.DiscretionaryAcl[0].SecurityIdentifier.Value
$trusted=@($user,'S-1-5-18','S-1-5-32-544')
$sid=[System.Security.Principal.SecurityIdentifier]
$sections=[System.Security.AccessControl.AccessControlSections]::Owner -bor [System.Security.AccessControl.AccessControlSections]::Access
$access=[System.Security.AccessControl.AccessControlSections]::Access
$private="D:P(A;OICI;FA;;;$user)(A;OICI;FA;;;S-1-5-18)(A;OICI;FA;;;S-1-5-32-544)"
$entries=@(for($i=0;$i -lt $requests.Count;$i++) {
  $path=[string]$requests[$i].path
  $enforce=$requests[$i].enforce -eq $true
  $item=Get-Item -LiteralPath $path -Force
  if(-not $item.PSIsContainer -or ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { throw 'Not a plain directory' }
  $acl=[System.IO.Directory]::GetAccessControl($path,$sections)
  $owner=$acl.GetOwner($sid).Value
  $rewritten=$false
  if($enforce -and ($trusted -contains $owner)) {
    $rules=@($acl.GetAccessRules($true,$true,$sid))
    $names=@($rules | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique)
    $loose=@($rules | Where-Object { -not ($trusted -contains $_.IdentityReference.Value) -or $_.IsInherited -or $_.AccessControlType -ne 'Allow' -or $_.FileSystemRights -ne 'FullControl' -or $_.InheritanceFlags -ne 'ContainerInherit, ObjectInherit' -or $_.PropagationFlags -ne 'None' })
    if(-not $acl.AreAccessRulesProtected -or $rules.Count -ne 3 -or $names.Count -ne 3 -or $loose.Count -ne 0) {
      $next=New-Object System.Security.AccessControl.DirectorySecurity
      $next.SetSecurityDescriptorSddlForm($private,$access)
      [System.IO.Directory]::SetAccessControl($path,$next)
      $rewritten=$true
      $acl=[System.IO.Directory]::GetAccessControl($path,$sections)
      $owner=$acl.GetOwner($sid).Value
    }
  }
  [pscustomobject]@{index=$i;owner=$owner;dacl=$acl.GetSecurityDescriptorSddlForm($access);rewritten=$rewritten}
})
ConvertTo-Json -Compress -Depth 4 -InputObject @{schema='${DESKTOP_ACL_SCHEMA}';user=$user;localAdministrator=$administrator;entries=$entries}`;

const WINDOWS_SID = /^S-\d+(?:-\d+)+$/i;

function windowsSystemExecutable(name: string): string {
	try { return fs.realpathSync.native(join(WINDOWS_SYSTEM_DIRECTORY, name)); } catch { throw Error("unsafe-directory"); }
}

const powershellAclRunner: DesktopActionAclRunner = (script, input) => {
	const systemRoot = dirname(dirname(windowsSystemExecutable("whoami.exe")));
	return withWindowsSystemProbeRetry(() => execFileSync(windowsSystemExecutable("WindowsPowerShell\\v1.0\\powershell.exe"), ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { encoding: "utf8", input, timeout: resolveWindowsSystemProbeTimeoutMs(), maxBuffer: 65536, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: { ...process.env, SystemRoot: systemRoot } }));
};

type TestingAclRunner = (script: string, input: string, next: DesktopActionAclRunner) => string;
let testingAclRunner: TestingAclRunner | undefined;
/** Puts `runner` in front of the PowerShell runner (tests only; `next` is the real one); `undefined` restores it. */
export function setDesktopActionAclRunnerForTesting(runner?: TestingAclRunner): void {
	testingAclRunner = runner;
}
const aclRunner = (): DesktopActionAclRunner => {
	const testing = testingAclRunner;
	return testing ? (script, input) => testing(script, input, powershellAclRunner) : powershellAclRunner;
};

function decodeDesktopAcl(payload: string, count: number): { user: string; localAdministrator: string; entries: Array<{ owner: string; dacl: string; rewritten: boolean }> } {
	const invalid = () => Error("unsafe-directory");
	if (payload.length > 65536) throw invalid();
	let parsed: unknown;
	try { parsed = JSON.parse(payload); } catch { throw invalid(); }
	const value = record(parsed);
	if (!value || Object.keys(value).sort().join(",") !== "entries,localAdministrator,schema,user" || value.schema !== DESKTOP_ACL_SCHEMA
		|| typeof value.user !== "string" || !WINDOWS_SID.test(value.user) || typeof value.localAdministrator !== "string" || !WINDOWS_SID.test(value.localAdministrator)
		|| !Array.isArray(value.entries) || value.entries.length !== count) throw invalid();
	const entries = value.entries.map((entry: unknown, index) => {
		const item = record(entry);
		if (!item || Object.keys(item).sort().join(",") !== "dacl,index,owner,rewritten" || item.index !== index || typeof item.owner !== "string" || !WINDOWS_SID.test(item.owner)
			|| typeof item.dacl !== "string" || item.dacl.length === 0 || item.dacl.length > 16384 || typeof item.rewritten !== "boolean") throw invalid();
		return { owner: item.owner.toUpperCase(), dacl: item.dacl, rewritten: item.rewritten };
	});
	return { user: value.user.toUpperCase(), localAdministrator: value.localAdministrator.toUpperCase(), entries };
}

interface AclRequest { path: string; enforce: boolean }

/**
 * One PowerShell pass over `requests` (parents first). An `enforce` folder
 * gets the protected private DACL unless it already has it and must read
 * back private (else this throws); any other folder is only read, and
 * answers whether it already is private. A folder replaced meanwhile, or any
 * doubt about the answer, throws.
 */
function windowsAcl(requests: readonly AclRequest[], runner: DesktopActionAclRunner): Array<{ rewritten: boolean; private: boolean }> {
	if (requests.length < 1 || requests.length > DESKTOP_ACL_MAX_DIRECTORIES || requests.some(({ path }) => path.length === 0 || path.length > 32767 || path.includes("\0"))) throw Error("unsafe-directory");
	const before = requests.map(({ path }) => directoryIdentity(path));
	let output: string;
	try { output = runner(DESKTOP_ACL_SCRIPT, JSON.stringify(requests)); } catch { throw Error("unsafe-directory"); }
	const snapshot = decodeDesktopAcl(output, requests.length);
	const result = snapshot.entries.map((entry, index) => {
		try {
			validatePrivateWindowsOwner(entry.owner, snapshot.user);
			validatePrivateWindowsDacl(entry.dacl, snapshot.user, true, snapshot.localAdministrator);
		} catch (error) {
			if (requests[index]!.enforce) throw error;
			return { rewritten: false, private: false };
		}
		return { rewritten: entry.rewritten, private: true };
	});
	if (requests.some(({ path }, index) => directoryIdentity(path) !== before[index])) throw Error("unsafe-directory");
	return result;
}

/**
 * Gives each folder (parents first) the protected private DACL unless it
 * already has it, then validates owner and DACL as read back, and that no
 * folder was replaced meanwhile. Answers, per folder, whether it was
 * rewritten. Throws on any doubt.
 */
export function privateWindowsDirectories(dirs: readonly string[], runner: DesktopActionAclRunner = aclRunner()): boolean[] {
	return windowsAcl(dirs.map((path) => ({ path, enforce: true })), runner).map((entry) => entry.rewritten);
}

/** Makes `dir` in its existing parent; false when something is already there. */
function createdDirectory(dir: string): boolean {
	try { fs.mkdirSync(dir, { mode: 0o700 }); return true; } catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw error;
	}
}

/** Moves what is at `box` aside whole, without following it; an empty folder set aside is removed. */
function setAside(box: string): void {
	const aside = `${box}.untrusted-${randomUUID()}`;
	fs.renameSync(box, aside);
	try { if (fs.lstatSync(aside).isDirectory()) fs.rmdirSync(aside); } catch { /* holds something: kept */ }
}

const UNPRIVATE_ERROR: DesktopActionError = { code: "unsafe_file", message: "Refused an action file left in the inbox before it was private" };

const UUID_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * What a session box that was not private leaves in its parent, all kept and
 * never swept (what it holds is someone's data; session folder names never
 * hold a dot, so these never name a session):
 * - `<box>.untrusted-<uuid>`: the box, moved aside whole and unread, still to be
 *   protected and (an inbox) refused;
 * - `<box>.refusals-<uuid>`: this session's own record of the refusals for the
 *   inbox set aside under that uuid, and each refusal staged before it is sent;
 * - `<box>.refused-<uuid>`: an inbox set aside whose every action is answered;
 * - `<box>.kept-<uuid>`: an outbox set aside and protected (answers only).
 */
const SET_ASIDE = /\.(?:untrusted|refusals|refused|kept)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Refusals in the outbox at once: half of what it keeps, so none is pruned before it is read. */
const REFUSAL_SLOTS = DESKTOP_ACTION_LIMITS.results / 2;
/**
 * How soon refusals still to send are tried again (the outbox frees as the
 * desktop reads it): doubled after each pass that moves none, up to the most.
 */
const REFUSAL_RETRY_MS = 2_000;
const REFUSAL_RETRY_MAX_MS = 30_000;
/** A look through an inbox set aside reads at most this many entries a pass, then goes on this soon. */
const REFUSAL_SCAN_ENTRIES = 2048;
const REFUSAL_SCAN_MS = 50;
const REFUSALS_SCHEMA = "gentle-shell.desktop-action-refusals/v3";
const REFUSALS_FILE = "ledger.json";
const REFUSALS_DIAGNOSTIC_FILE = "diagnostic.json";
const REFUSALS_DIAGNOSTIC_SCHEMA = "gentle-shell.desktop-action-refusals-diagnostic/v1";
/** The most action names one chunk of a record holds; an inbox set aside with more is refused chunk by chunk. */
const REFUSALS_CHUNK = 1024;
/** A record of one chunk of ids of 64 characters, in its three lists, with room to spare. */
const REFUSALS_MAX_BYTES = 256 * 1024;

/** A record that is not this session's to trust: its refusals are held, never guessed. */
class UnusableRefusals extends Error {
	readonly code: DesktopActionRefusalDiagnostic["code"];
	constructor(code: DesktopActionRefusalDiagnostic["code"]) { super(code); this.code = code; }
}

/**
 * The record of one inbox set aside, refused in chunks of action names in
 * name order (the same order every time, so none is taken twice):
 * - `end`: the greatest action name seen when it was first looked through,
 *   after it was made private. No name after `end` is ever answered, so a
 *   writer who adds one later cannot extend the work, and nothing an
 *   untrusted writer adds can displace a name at or before `end`;
 * - `after`: every name up to it is answered, in earlier chunks;
 * - `names`: this chunk, the next names after `after` and up to `end`;
 * - `final`: set by the look: true once the whole range after `after` fit in
 *   one chunk (so once its refusals are sent and read, the folder is done).
 *   It is false with an empty `names` while the next look is pending, so a
 *   crash between moving past a chunk and scanning the next one resumes the
 *   look instead of mistaking the empty chunk for the end;
 * - `prepared`: refusals staged and not yet known sent; `sent`: those sent.
 */
interface Refusals {
	after: string | null;
	end: string | null;
	names: string[];
	final: boolean;
	prepared: string[];
	sent: string[];
}

/**
 * Reads a record. One that is not a small plain file, not valid JSON, or not
 * the exact shape this session writes (a chunk in name order after `after`
 * and up to `end`, `prepared` and `sent` apart and in it, counts that add up)
 * throws UnusableRefusals; a failure to read it at all throws as it is, to be
 * tried again.
 */
function readRefusals(file: string): Refusals {
	const corrupt = () => new UnusableRefusals("refusals_corrupt");
	const stat = fs.lstatSync(file);
	if (!stat.isFile() || stat.nlink !== 1) throw corrupt();
	if (stat.size > REFUSALS_MAX_BYTES) throw new UnusableRefusals("refusals_oversized");
	const text = fs.readFileSync(file, "utf8");
	if (Buffer.byteLength(text) > REFUSALS_MAX_BYTES) throw new UnusableRefusals("refusals_oversized");
	let value: Record<string, unknown> | undefined;
	try { value = record(JSON.parse(text)); } catch { throw corrupt(); }
	if (!value || value.schema !== REFUSALS_SCHEMA || Object.keys(value).sort().join(",") !== "after,end,final,names,prepared,schema,sent") throw corrupt();
	if (typeof value.final !== "boolean") throw corrupt();
	const id = (item: unknown): item is string => typeof item === "string" && SAFE_ID.test(item);
	const ids = (list: unknown): string[] => {
		if (!Array.isArray(list) || !list.every(id) || new Set(list).size !== list.length) throw corrupt();
		return list as string[];
	};
	const after = value.after === null ? null : id(value.after) ? value.after : undefined;
	const end = value.end === null ? null : id(value.end) ? value.end : undefined;
	if (after === undefined || end === undefined) throw corrupt();
	const names = ids(value.names);
	if (names.length > REFUSALS_CHUNK) throw new UnusableRefusals("refusals_oversized");
	const prepared = ids(value.prepared);
	const sent = ids(value.sent);
	const known = new Set(names);
	const sentSet = new Set(sent);
	if ((after !== null && end === null) || (after !== null && end !== null && after > end)
		|| (end === null && names.length !== 0)
		|| (names.length >= REFUSALS_CHUNK && value.final)
		|| names.some((name, index) => (index > 0 && name <= names[index - 1]!) || (after !== null && name <= after) || (end !== null && name > end))
		|| [...prepared, ...sent].some((name) => !known.has(name)) || prepared.some((name) => sentSet.has(name))) throw corrupt();
	return { after, end, names, final: value.final as boolean, prepared, sent };
}

/** Replaces `file` atomically: a complete, flushed copy, then a rename in its own folder. */
function writeJsonFile(file: string, value: unknown): void {
	const temporary = join(dirname(file), `.${randomUUID()}.tmp`);
	const fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
	try {
		try { fs.writeFileSync(fd, JSON.stringify(value)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
		fs.renameSync(temporary, file);
	} catch (error) {
		// Only this write's own temporary file; what `file` held stays as it was.
		try { fs.unlinkSync(temporary); } catch { /* gone */ }
		throw error;
	}
}

function writeRefusals(file: string, refusals: Refusals): void {
	writeJsonFile(file, { schema: REFUSALS_SCHEMA, ...refusals });
}

/**
 * A look through an inbox set aside for the next chunk of action names (from
 * the names alone, never a file's content): the `limit` least after `after`
 * and up to `end` (`undefined`: the first look, which also counts them and
 * finds the greatest). It goes on over passes, a bounded number of entries at
 * a time, with memory for one chunk.
 */
interface NameScan { dir: fs.Dir; after: string | null; end: string | null | undefined; limit: number; best: string[]; max: string | null }

function openNameScan(dir: string, after: string | null, end: string | null | undefined, limit: number): NameScan {
	return { dir: fs.opendirSync(dir, { bufferSize: 128 }), after, end, limit, best: [], max: null };
}

/** Reads up to `budget` entries more; answers how many it read and whether the look is through. */
function stepNameScan(scan: NameScan, budget: number): { read: number; done: boolean } {
	let read = 0;
	while (read < budget) {
		const entry = scan.dir.readSync();
		if (entry === null) return { read, done: true };
		read += 1;
		if (!entry.name.endsWith(".json") || entry.name.startsWith(".")) continue;
		const stem = entry.name.slice(0, -".json".length);
		if (!SAFE_ID.test(stem) || (scan.after !== null && stem <= scan.after)) continue;
		if (scan.end !== undefined && (scan.end === null || stem > scan.end)) continue;
		if (scan.max === null || stem > scan.max) scan.max = stem;
		const best = scan.best;
		if (scan.limit <= 0 || (best.length >= scan.limit && stem >= best[best.length - 1]!)) continue;
		let low = 0;
		let high = best.length;
		while (low < high) { const mid = (low + high) >> 1; if (best[mid]! < stem) low = mid + 1; else high = mid; }
		if (best[low] === stem) continue;
		best.splice(low, 0, stem);
		if (best.length > scan.limit) best.pop();
	}
	return { read, done: false };
}

const MOVE_SCHEMA = "gentle-shell.desktop-action-move/v1";
/** Moves each file to a name that must not exist yet: Windows' MoveFile never replaces one. */
const MOVE_SCRIPT = `$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::InputEncoding=[System.Text.Encoding]::UTF8
[object[]]$moves=ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
$results=@(foreach($move in $moves) {
  try { [System.IO.File]::Move([string]$move.from,[string]$move.to); 'moved' }
  catch {
    $e=$_.Exception; while($e.InnerException) { $e=$e.InnerException }
    $code=$e.HResult -band 0xFFFF
    if($code -eq 80 -or $code -eq 183) { 'exists' } else { 'failed' }
  }
})
ConvertTo-Json -Compress -InputObject @{schema='${MOVE_SCHEMA}';results=[object[]]$results}`;

type MoveResult = "moved" | "exists" | "failed";

function moveWithoutReplacing(moves: ReadonlyArray<{ from: string; to: string }>, runner: DesktopActionAclRunner): MoveResult[] {
	const output = runner(MOVE_SCRIPT, JSON.stringify(moves));
	const value = record(JSON.parse(output));
	let results = value?.results;
	if (moves.length === 1 && typeof results === "string") results = [results];
	if (!value || value.schema !== MOVE_SCHEMA || !Array.isArray(results) || results.length !== moves.length
		|| results.some((result) => result !== "moved" && result !== "exists" && result !== "failed")) throw Error("unsafe-move");
	return results as MoveResult[];
}

function exists(path: string): boolean {
	try { fs.lstatSync(path); return true; } catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

/**
 * Removes what a session folder holds, then the folder: links and files are
 * unlinked (never followed), owned subfolders are cleared the same way, a few
 * levels deep at most.
 */
function clearDirectory(dir: string, depth = 0): void {
	try {
		safeDirectory(dir);
		for (const name of fs.readdirSync(dir).slice(0, DESKTOP_ACTION_LIMITS.sweepEntries)) {
			try {
				const path = join(dir, name);
				const stat = fs.lstatSync(path);
				if (stat.isDirectory() && !stat.isSymbolicLink()) { if (depth < 3) clearDirectory(path, depth + 1); }
				else fs.unlinkSync(path);
			} catch { /* best effort */ }
		}
		fs.rmdirSync(dir);
	} catch { /* missing, unsafe or not empty */ }
}

/** The pid a session recorded in its inbox, if the marker is a small private file. */
function recordedPid(file: string): unknown {
	try {
		const stat = fs.lstatSync(file);
		if (!stat.isFile() || stat.nlink !== 1 || !owned(stat) || stat.size > 4096) return undefined;
		const value = JSON.parse(fs.readFileSync(file, "utf8")) as { pid?: unknown; identity?: { pid?: unknown } } | null;
		return value?.pid ?? value?.identity?.pid;
	} catch { return undefined; }
}

/**
 * A session killed without its shutdown leaves its inbox and outbox behind. A
 * later session start removes the folders that have not changed for
 * `orphanMs` and whose session is proven gone: the pid it recorded in its
 * inbox (or, for a folder without one, in its snapshot) no longer runs, or it
 * has neither. A live session's folders stay however long it is idle.
 */
export function sweepDesktopActionOrphans(agentDir: string, keepSessionId: string, now: number = Date.now()): void {
	const keep = desktopFeedName(keepSessionId);
	for (const box of ["inbox", "outbox"]) {
		const root = join(agentDir, "desktop", box);
		let names: string[];
		try {
			safeDirectory(root);
			names = fs.readdirSync(root).slice(0, DESKTOP_ACTION_LIMITS.sweepEntries);
		} catch { continue; }
		for (const name of names) {
			if (name === keep || SET_ASIDE.test(name)) continue;
			const dir = join(root, name);
			try {
				const stat = fs.lstatSync(dir);
				if (!stat.isDirectory() || stat.isSymbolicLink() || !owned(stat)) continue;
				if (now - stat.mtimeMs < DESKTOP_ACTION_LIMITS.orphanMs) continue;
				const marker = join(agentDir, "desktop", "inbox", name, DESKTOP_ACTION_OWNER_FILE);
				const snapshot = desktopFeedFile(agentDir, name);
				if (fs.existsSync(marker) || fs.existsSync(snapshot)) {
					const pid = recordedPid(fs.existsSync(marker) ? marker : snapshot);
					if (!desktopFeedProcessGone(pid)) continue;
				}
				clearDirectory(dir);
			} catch { /* never touch what cannot be proven an orphan */ }
		}
	}
}

/** mtime can be set back by its writer; ctime cannot: the later of the two. */
type Read = { kind: "text"; text: string; mtimeMs: number; writtenAt: number } | { kind: "rejected"; error: DesktopActionError } | { kind: "gone" };

/**
 * Windows has no `O_NOFOLLOW` (nor `O_NONBLOCK`): there `open` follows a link.
 * So every platform checks the entry itself first (a link is refused) and then
 * requires the opened file to be that same entry (device and file id); an entry
 * replaced in between is looked at again, a bounded number of times.
 */
const NOFOLLOW: number | undefined = fs.constants.O_NOFOLLOW;
const OPEN_ACTION = fs.constants.O_RDONLY | (NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
const OPEN_ATTEMPTS = 3;
const LINKED: Read = { kind: "rejected", error: { code: "unsafe_file", message: "Refused a linked or unreadable action file" } };

function readActionFile(path: string): Read {
	for (let attempt = 0; attempt < OPEN_ATTEMPTS; attempt += 1) {
		let entry: fs.BigIntStats;
		try {
			entry = fs.lstatSync(path, { bigint: true });
		} catch (error) {
			return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "gone" } : LINKED;
		}
		if (entry.isSymbolicLink()) return LINKED;
		// Without O_NOFOLLOW the file id is the only proof the open met this entry.
		if (NOFOLLOW === undefined && entry.ino === 0n) return LINKED;
		let fd: number;
		try {
			fd = fs.openSync(path, OPEN_ACTION);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "gone" };
			return LINKED;
		}
		try {
			const opened = fs.fstatSync(fd, { bigint: true });
			if (opened.dev !== entry.dev || opened.ino !== entry.ino) continue;
			const stat = fs.fstatSync(fd);
			if (!stat.isFile() || stat.nlink !== 1 || !owned(stat)) return { kind: "rejected", error: { code: "unsafe_file", message: "Refused an action file that is not a private regular file" } };
			if (stat.size > DESKTOP_ACTION_LIMITS.bytes) return { kind: "rejected", error: { code: "too_large", message: "Action file too large" } };
			const buffer = Buffer.alloc(DESKTOP_ACTION_LIMITS.bytes + 1);
			const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
			if (length > DESKTOP_ACTION_LIMITS.bytes) return { kind: "rejected", error: { code: "too_large", message: "Action file too large" } };
			return { kind: "text", text: buffer.subarray(0, length).toString("utf8"), mtimeMs: stat.mtimeMs, writtenAt: Math.max(stat.mtimeMs, stat.ctimeMs) };
		} finally {
			fs.closeSync(fd);
		}
	}
	// Replaced on every look: never read what the open met.
	return LINKED;
}

function boundedData(data: Record<string, unknown>): Record<string, unknown> | undefined {
	try {
		const text = JSON.stringify(data);
		return text.length <= DESKTOP_ACTION_LIMITS.resultData ? JSON.parse(text) as Record<string, unknown> : undefined;
	} catch { return undefined; }
}

/**
 * The per-session inbox. Files are handled one at a time, in name order, and
 * each is removed once read; a file that does not parse yet and is fresh is
 * left for one more look (the writer may still be filling it). It arms a timer
 * only for such a file.
 */
export function createDesktopActionInbox(options: DesktopActionInboxOptions): DesktopActionInbox {
	const inbox = desktopActionInboxDir(options.agentDir, options.sessionId);
	const outbox = desktopActionOutboxDir(options.agentDir, options.sessionId);
	const seen: string[] = [];
	/** Windows: the device and file id each box had once made private; another folder put in its place is refused. */
	const pinned = new Map<string, string>();
	const checkBox = (dir: string) => {
		safeDirectory(dir);
		const pin = pinned.get(dir);
		if (pin !== undefined && directoryIdentity(dir) !== pin) throw Error("unsafe-directory");
	};
	/** Entries that could not be removed (a non-empty folder): name → identity, skipped while unchanged. */
	const ignored = new Map<string, string>();
	const identity = (path: string): string | undefined => {
		try { const stat = fs.lstatSync(path); return `${stat.dev}:${stat.ino}:${stat.mtimeMs}`; } catch { return undefined; }
	};
	let closed = false;
	let started = false;
	let running = false;
	let again = false;
	let retry: unknown;
	let unwatch: (() => void) | undefined;

	const writeResult = (id: string, kind: string | null, outcome: DesktopActionOutcome) => {
		let temporary: string | undefined;
		try {
			checkBox(outbox);
			const body: Record<string, unknown> = { schema: DESKTOP_ACTION_RESULT_SCHEMA, id, sessionId: options.sessionId, kind, ok: outcome.ok };
			if ("error" in outcome) body.error = { code: clipText(outcome.error.code, 64), message: clipText(outcome.error.message) };
			else body.data = boundedData(outcome.data) ?? {};
			body.finishedAt = new Date(options.now()).toISOString();
			const target = join(outbox, `${id}.json`);
			try {
				const existing = fs.lstatSync(target);
				if (!existing.isFile() || existing.isSymbolicLink()) return;
			} catch { /* new answer */ }
			const candidate = join(outbox, `.${randomUUID()}.tmp`);
			const fd = fs.openSync(candidate, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
			temporary = candidate;
			try { fs.writeFileSync(fd, `${JSON.stringify(body)}\n`); } finally { fs.closeSync(fd); }
			fs.renameSync(candidate, target);
			temporary = undefined;
			prune();
		} catch { /* An answer is display data: never interrupt the session. */ }
		finally { if (temporary) { try { fs.unlinkSync(temporary); } catch { /* best effort */ } } }
	};

	// The mod removes each answer it read; anything left is pruned by age and count.
	const prune = () => {
		// File times are the real clock's.
		const now = Date.now();
		const answers: Array<{ path: string; mtime: number }> = [];
		for (const name of fs.readdirSync(outbox)) {
			// A refusal the desktop has not read yet is never pruned (at most REFUSAL_SLOTS at once).
			if (!name.endsWith(".json") || unreadRefusals.has(name)) continue;
			try {
				const stat = fs.lstatSync(join(outbox, name));
				if (stat.isFile()) answers.push({ path: join(outbox, name), mtime: stat.mtimeMs });
			} catch { /* gone */ }
		}
		answers.sort((a, b) => b.mtime - a.mtime);
		answers.forEach((answer, index) => {
			if (index >= DESKTOP_ACTION_LIMITS.results || now - answer.mtime > DESKTOP_ACTION_LIMITS.resultAgeMs) {
				try { fs.unlinkSync(answer.path); } catch { /* gone */ }
			}
		});
	};

	const remove = (path: string) => { try { fs.unlinkSync(path); } catch { /* gone */ } };

	// A refused entry is unlinked; an empty folder is removed; anything that
	// stays is remembered so the next scans skip it instead of answering again.
	const discard = (name: string, path: string) => {
		try { fs.unlinkSync(path); return; } catch { /* a folder, or gone */ }
		try { fs.rmdirSync(path); return; } catch { /* not empty, or gone */ }
		const id = identity(path);
		if (id === undefined) return;
		ignored.set(name, id);
		while (ignored.size > DESKTOP_ACTION_LIMITS.ignored) ignored.delete(ignored.keys().next().value!);
	};

	/**
	 * Windows: makes the three shared folders private, then keeps each session
	 * box only if it already was private (a protected private DACL and a
	 * trusted owner, which no parent's inheritance can produce). Any other box
	 * is moved aside whole, unread and kept (`<box>.untrusted-<uuid>`, inside
	 * the now private parent), and a fresh box is made in its place and made
	 * private. Nothing is made private where it is, so a start that fails half
	 * way never leaves an untrusted box that a later start would trust. Throws
	 * on any doubt: the inbox then stays shut.
	 */
	const windowsBoxes = (roots: string[]) => {
		const runner = aclRunner();
		const boxes = [inbox, outbox];
		const present = boxes.filter((box) => {
			try { fs.lstatSync(box); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
		});
		// As on every platform, a link or anything but a plain folder in a box's place refuses to start.
		for (const box of present) directoryIdentity(box);
		const first = windowsAcl([...roots.map((path) => ({ path, enforce: true })), ...present.map((path) => ({ path, enforce: false }))], runner);
		const kept = new Set(present.filter((_box, index) => first[roots.length + index]!.private));
		const fresh: string[] = [];
		for (const box of boxes) {
			if (kept.has(box)) continue;
			if (present.includes(box) || !createdDirectory(box)) {
				setAside(box);
				fs.mkdirSync(box, { mode: 0o700 });
			}
			fresh.push(box);
		}
		if (fresh.length > 0) windowsAcl(fresh.map((path) => ({ path, enforce: true })), runner);
	};

	/** The uuids of this session's `<box>.<state>-<uuid>` entries in the box's parent. */
	const setAsideIds = (box: string, state: string): string[] => {
		const prefix = `${basename(box)}.${state}-`;
		return fs.readdirSync(dirname(box)).filter((name) => name.startsWith(prefix) && UUID_NAME.test(name.slice(prefix.length))).map((name) => name.slice(prefix.length));
	};

	/** An outbox set aside holds answers only: it is protected, then marked `kept`. Retried at each start. */
	const keepSetAsideOutboxes = (runner: DesktopActionAclRunner) => {
		for (const id of setAsideIds(outbox, "untrusted")) {
			try {
				const aside = `${outbox}.untrusted-${id}`;
				windowsAcl([{ path: aside, enforce: true }], runner);
				fs.renameSync(aside, `${outbox}.kept-${id}`);
			} catch { /* an owner that is not trusted keeps its DACL; tried again at the next start */ }
		}
	};

	/** Outbox names holding this session's refusals not read yet (kept from the prune). */
	const unreadRefusals = new Set<string>();

	/** Whether `path` is still this session's own refusal, as it sent it. */
	const isRefusal = (path: string): boolean => {
		try {
			const stat = fs.lstatSync(path);
			if (!stat.isFile() || stat.size > 4096) return false;
			const value = record(JSON.parse(fs.readFileSync(path, "utf8")));
			const error = record(value?.error);
			return value?.schema === DESKTOP_ACTION_RESULT_SCHEMA && value.sessionId === options.sessionId && value.kind === null && value.ok === false
				&& error?.code === UNPRIVATE_ERROR.code && error.message === UNPRIVATE_ERROR.message;
		} catch { return false; }
	};

	/** The `.json` names in the outbox now: bounded by the prune, so a pass reads no more than that. */
	const outboxAnswers = (): Set<string> => new Set(fs.readdirSync(outbox).filter((name) => name.endsWith(".json") && !name.startsWith(".")));

	/** A record's sent refusals still in the outbox: kept from the prune, and taken back at close. */
	const unreadOf = (refusals: Refusals, answers: Set<string>): string[] =>
		refusals.sent.filter((name) => answers.has(`${name}.json`) && isRefusal(join(outbox, `${name}.json`)));

	/**
	 * At close the outbox is cleared: each refusal not read yet is taken back
	 * first, to be sent again by a later session. In this order, so a crash
	 * anywhere leaves it in the outbox or due again, never lost: the record
	 * marks it `prepared`, the inbox set aside is due again, then the refusal
	 * moves back to its staged name (a `prepared` refusal whose staged file is
	 * gone counts as sent). Answers whether every one was taken back; if not,
	 * the outbox is left as it is.
	 */
	const takeBackRefusals = (): boolean => {
		if (process.platform !== "win32") return true;
		// An outbox put in place of this session's is never cleared, so there is nothing to take back.
		try { checkBox(outbox); } catch { return true; }
		let complete = true;
		let ids: string[];
		let answers: Set<string>;
		try { ids = setAsideIds(inbox, "refusals"); answers = outboxAnswers(); } catch { return false; }
		for (const id of ids) {
			try {
				const work = `${inbox}.refusals-${id}`;
				const file = join(work, REFUSALS_FILE);
				if (!exists(file)) continue;
				let refusals: Refusals;
				// A record that cannot be trusted takes nothing back: the last check below keeps the outbox if it holds a refusal.
				try { refusals = readRefusals(file); } catch (error) { if (error instanceof UnusableRefusals) continue; throw error; }
				const unread = unreadOf(refusals, answers);
				if (unread.length === 0) continue;
				writeRefusals(file, { ...refusals, prepared: [...refusals.prepared, ...unread], sent: refusals.sent.filter((name) => !unread.includes(name)) });
				if (exists(`${inbox}.refused-${id}`)) fs.renameSync(`${inbox}.refused-${id}`, `${inbox}.untrusted-${id}`);
				for (const name of unread) {
					const staged = join(work, `${name}.tmp`);
					if (exists(staged)) { complete = false; continue; }
					try { fs.renameSync(join(outbox, `${name}.json`), staged); } catch { /* read meanwhile: it counts as sent */ }
				}
			} catch { complete = false; }
		}
		// The outbox is cleared only if no refusal is left in it, whatever record it came from.
		try {
			for (const name of outboxAnswers()) if (isRefusal(join(outbox, name))) complete = false;
		} catch { complete = false; }
		return complete;
	};

	/** Inboxes set aside whose refusals are held this session (until a later start), by uuid. */
	const held = new Map<string, DesktopActionRefusalDiagnostic>();

	/** Holds the refusals of `<inbox>.untrusted-<id>`: kept in its record's folder, and told to the person once. */
	const hold = (id: string, work: string, code: DesktopActionRefusalDiagnostic["code"]) => {
		const folder = `${inbox}.untrusted-${id}`;
		const diagnostic: DesktopActionRefusalDiagnostic = { folder, record: work, code, message: refusalDiagnosticMessage(code, folder, work) };
		held.set(id, diagnostic);
		try { writeJsonFile(join(work, REFUSALS_DIAGNOSTIC_FILE), { schema: REFUSALS_DIAGNOSTIC_SCHEMA, ...diagnostic }); } catch { /* still reported */ }
		try { options.onRefusalDiagnostic?.({ ...diagnostic }); } catch { /* the UI is gone */ }
	};

	/** The looks in progress through inboxes set aside, by uuid: each holds its folder open until it is through. */
	const scans = new Map<string, NameScan>();
	const closeScan = (id: string) => {
		const scan = scans.get(id);
		scans.delete(id);
		try { scan?.dir.closeSync(); } catch { /* already closed */ }
	};

	/** Inboxes set aside made private this session: looked through only once their DACL is trusted. */
	const privateAside = new Set<string>();

	/** Records read for what they sent, kept while unchanged: a pass reads each again only once it changed. */
	const readRecords = new Map<string, { key: string; refusals: Refusals }>();
	const readRecord = (file: string): Refusals => {
		const stat = fs.lstatSync(file, { bigint: true });
		const key = `${stat.ino}:${stat.size}:${stat.mtimeNs}`;
		const known = readRecords.get(file);
		if (known?.key === key) return known.refusals;
		const refusals = readRefusals(file);
		readRecords.set(file, { key, refusals });
		return refusals;
	};

	let refusalTimer: unknown;
	let refusing = false;
	/** Passes in a row that moved nothing: each doubles the wait for the next one. */
	let idle = 0;
	const armRefusals = (delay: number) => {
		if (refusalTimer !== undefined || closed || !started) return;
		refusalTimer = options.timers.set(() => { refusalTimer = undefined; refuseSetAside(); }, delay);
	};
	const stopRefusals = () => {
		if (refusalTimer !== undefined) { options.timers.clear(refusalTimer); refusalTimer = undefined; }
		for (const id of [...scans.keys()]) closeScan(id);
	};

	/**
	 * Answers `unsafe_file` for every action an inbox set aside held, never
	 * reading one, each exactly once and never over an answer already in the
	 * outbox. Per inbox set aside (`<inbox>.untrusted-<uuid>`):
	 * 1. it is made private first (its DACL made private, which never follows a
	 *    link; an owner that is not trusted keeps its DACL, so the folder is
	 *    held with a warning instead, none sent, none repeated); only then is
	 *    it looked through, a bounded number of entries a pass: the greatest
	 *    action name becomes `end` and the first chunk (the least
	 *    REFUSALS_CHUNK names) goes into this session's record
	 *    (`<inbox>.refusals-<uuid>/ledger.json`);
	 * 2. while the outbox has room, refusals are staged in that record's folder
	 *    and recorded `prepared`, then moved into the outbox by a move that
	 *    never replaces a file, tried only for a name free in the outbox: a
	 *    name taken by another answer waits, and costs no PowerShell run;
	 * 3. a `prepared` refusal whose staged file is gone was moved (only the
	 *    move removes it), so a crash anywhere neither loses nor repeats one;
	 * 4. once a chunk is sent and read, the record moves past it (`after`) and
	 *    the next look takes the next chunk, names after it only, so none is
	 *    taken twice; a chunk with fewer than REFUSALS_CHUNK names is the
	 *    last, so once its refusals are sent and read the inbox set aside is
	 *    marked `refused`. There is no fixed count to run out of: a name an
	 *    untrusted writer adds before the folder is private can only add
	 *    refusals or fall past `end`, never displace an original one.
	 * Anything left is tried again on a timer (soon while a look goes on, later
	 * after each pass that moves none) and at the next start. A record that
	 * cannot be trusted holds that inbox's refusals with a diagnostic (none
	 * sent, none repeated, nothing run) until a later start.
	 */
	const refuseSetAside = () => {
		if (process.platform !== "win32" || closed || !started || refusing) return;
		refusing = true;
		let left = false;
		let looking = false;
		let progress = false;
		try {
			const runner = aclRunner();
			const answers = outboxAnswers();
			unreadRefusals.clear();
			for (const id of setAsideIds(inbox, "refusals")) {
				if (held.has(id)) continue;
				try {
					const file = join(`${inbox}.refusals-${id}`, REFUSALS_FILE);
					if (exists(file)) for (const name of unreadOf(readRecord(file), answers)) unreadRefusals.add(`${name}.json`);
				} catch { /* read again next time */ }
			}
			let room = REFUSAL_SLOTS - answers.size;
			let budget = REFUSAL_SCAN_ENTRIES;
			/** Goes on with the look for `id`; answers it once through, closed. */
			const look = (id: string, open: () => NameScan): NameScan | undefined => {
				let scan = scans.get(id);
				if (!scan) { scan = open(); scans.set(id, scan); }
				if (budget <= 0) { looking = true; return undefined; }
				const step = stepNameScan(scan, budget);
				budget -= step.read;
				if (step.read > 0) progress = true;
				if (!step.done) { looking = true; return undefined; }
				closeScan(id);
				return scan;
			};
			for (const id of setAsideIds(inbox, "untrusted")) {
				if (held.has(id)) continue;
				const work = `${inbox}.refusals-${id}`;
				try {
					const aside = `${inbox}.untrusted-${id}`;
					const file = join(work, REFUSALS_FILE);
					const staged = (name: string) => join(work, `${name}.tmp`);
					directoryIdentity(aside);
					createdDirectory(work);
					directoryIdentity(work);
					// The folder must be private before any name is read from it: an untrusted owner
					// could otherwise add names during a look and displace an original one.
					if (!privateAside.has(id)) {
						let madePrivate = false;
						try { madePrivate = windowsAcl([{ path: aside, enforce: true }], runner)[0]!.private; } catch { madePrivate = false; }
						if (!madePrivate) { hold(id, work, "refusals_unprotected"); continue; }
						privateAside.add(id);
					}
					const refuse = () => {
						closeScan(id);
						fs.renameSync(aside, `${inbox}.refused-${id}`);
						progress = true;
						// A diagnostic from an earlier start no longer holds.
						try { fs.unlinkSync(join(work, REFUSALS_DIAGNOSTIC_FILE)); } catch { /* none */ }
					};
					let refusals: Refusals;
					if (!exists(file)) {
						const scan = look(id, () => openNameScan(aside, null, undefined, REFUSALS_CHUNK));
						if (!scan) continue;
						refusals = { after: null, end: scan.max, names: scan.best, final: scan.best.length < REFUSALS_CHUNK, prepared: [], sent: [] };
						writeRefusals(file, refusals);
						progress = true;
						try { fs.unlinkSync(join(work, REFUSALS_DIAGNOSTIC_FILE)); } catch { /* none */ }
					} else refusals = readRefusals(file);
					const chunkSent = () => { const all = new Set(refusals.sent); return refusals.names.every((name) => all.has(name)); };
					// `final` is set by the look: once the whole range after `after` fit in one chunk.
					if (chunkSent() && !refusals.final) {
						// The next chunk, once none of this one's refusals waits in the outbox (each stays in the record until read).
						if (refusals.sent.some((name) => unreadRefusals.has(`${name}.json`))) { left = true; continue; }
						if (refusals.names.length > 0) {
							// Move past this chunk. `final: false` with an empty `names` marks the next look as
							// pending, so a crash here resumes the look instead of mistaking the empty chunk for the end.
							refusals = { ...refusals, after: refusals.names[refusals.names.length - 1]!, names: [], prepared: [], sent: [], final: false };
							writeRefusals(file, refusals);
							progress = true;
						}
						const current = refusals;
						const scan = look(id, () => openNameScan(aside, current.after, current.end, REFUSALS_CHUNK));
						if (!scan) continue;
						refusals = { ...refusals, names: scan.best, final: scan.best.length < REFUSALS_CHUNK };
						writeRefusals(file, refusals);
						progress = true;
					}
					const sent = new Set(refusals.sent);
					const prepared = refusals.prepared.filter((name) => !sent.has(name));
					const moved = prepared.filter((name) => !exists(staged(name)));
					const waiting = prepared.filter((name) => !moved.includes(name));
					const fresh = refusals.names.filter((name) => !sent.has(name) && !prepared.includes(name)).slice(0, Math.max(0, room - waiting.length));
					for (const name of fresh) {
						// A staged file not recorded yet is this session's own, left by a crash: written again.
						try { fs.unlinkSync(staged(name)); } catch { /* none */ }
						const body = { schema: DESKTOP_ACTION_RESULT_SCHEMA, id: name, sessionId: options.sessionId, kind: null, ok: false, error: UNPRIVATE_ERROR, finishedAt: new Date(options.now()).toISOString() };
						const fd = fs.openSync(staged(name), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
						try { fs.writeFileSync(fd, `${JSON.stringify(body)}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
					}
					const toMove = [...waiting, ...fresh];
					refusals = { ...refusals, prepared: toMove, sent: [...refusals.sent, ...moved] };
					if (moved.length > 0 || fresh.length > 0) { writeRefusals(file, refusals); progress = true; }
					// Only to a name free in the outbox: one taken waits for the desktop to read it, with no PowerShell run.
					// The move itself still never replaces a file that appears meanwhile.
					const free = toMove.filter((name) => !exists(join(outbox, `${name}.json`)));
					if (free.length > 0) {
						checkBox(outbox);
						const results = moveWithoutReplacing(free.map((name) => ({ from: staged(name), to: join(outbox, `${name}.json`) })), runner);
						const done = free.filter((_name, index) => results[index] === "moved");
						for (const name of done) unreadRefusals.add(`${name}.json`);
						refusals = { ...refusals, prepared: toMove.filter((name) => !done.includes(name)), sent: [...refusals.sent, ...done] };
						if (done.length > 0) { writeRefusals(file, refusals); progress = true; }
					}
					room -= toMove.length;
					if (chunkSent() && refusals.final) refuse();
					else left = true;
				} catch (error) {
					closeScan(id);
					if (error instanceof UnusableRefusals) hold(id, work, error.code);
					else left = true;
				}
			}
		} catch { left = true; } finally { refusing = false; }
		idle = progress ? 0 : idle + 1;
		if (looking) armRefusals(REFUSAL_SCAN_MS);
		else if (left) armRefusals(Math.min(REFUSAL_RETRY_MS * 2 ** Math.min(idle, 8), REFUSAL_RETRY_MAX_MS));
	};

	const armRetry = () => {
		if (retry !== undefined || closed) return;
		retry = options.timers.set(() => { retry = undefined; scan(); }, DESKTOP_ACTION_LIMITS.retryMs);
	};

	const handle = async (name: string): Promise<void> => {
		const path = join(inbox, name);
		const stem = name.slice(0, -".json".length);
		const answerId = SAFE_ID.test(stem) ? stem : undefined;
		if (ignored.has(name)) {
			if (ignored.get(name) === identity(path)) return;
			ignored.delete(name);
		}
		const read = readActionFile(path);
		if (read.kind === "gone") return;
		if (read.kind === "rejected") {
			discard(name, path);
			if (answerId) writeResult(answerId, null, { ok: false, error: read.error });
			return;
		}
		const now = options.now();
		const parsed = parseDesktopAction(read.text, options.sessionId, now);
		if ("error" in parsed && parsed.error.code === "invalid_action" && Date.now() - read.mtimeMs < DESKTOP_ACTION_LIMITS.partialMs && !looksComplete(read.text)) {
			armRetry();
			return;
		}
		remove(path);
		if (!answerId) return;
		if ("error" in parsed) { writeResult(answerId, null, parsed); return; }
		const { action } = parsed;
		if (action.id !== answerId) { writeResult(answerId, null, INVALID("The action id does not match its file name")); return; }
		if (seen.includes(action.id)) { writeResult(answerId, action.kind, fail("duplicate", "This action already ran")); return; }
		seen.push(action.id);
		if (seen.length > DESKTOP_ACTION_LIMITS.seen) seen.shift();
		const outcome = await runDesktopAction(action, options.owners, read.writtenAt, () => writeResult(action.id, action.kind, { ok: true, data: { pending: "confirmation" } }));
		if (closed) return;
		writeResult(action.id, action.kind, outcome);
	};

	const scan = () => {
		if (closed || !started) return;
		if (running) { again = true; return; }
		running = true;
		void (async () => {
			try {
				do {
					again = false;
					let names: string[];
					try {
						checkBox(inbox);
						names = fs.readdirSync(inbox).filter((name) => name.endsWith(".json") && !name.startsWith(".")).sort().slice(0, DESKTOP_ACTION_LIMITS.perScan);
					} catch { return; }
					for (const name of names) {
						if (closed) return;
						try { await handle(name); } catch { /* one bad file never stops the inbox */ }
					}
				} while (again && !closed);
			} finally {
				running = false;
			}
		})();
	};

	return {
		inbox,
		outbox,
		start(): boolean {
			if (started || closed) return started;
			try {
				const roots = [join(options.agentDir, "desktop"), join(options.agentDir, "desktop", "inbox"), join(options.agentDir, "desktop", "outbox")];
				for (const dir of roots) privateDirectory(dir);
				if (process.platform === "win32") {
					windowsBoxes(roots);
					pinned.set(inbox, directoryIdentity(inbox));
					pinned.set(outbox, directoryIdentity(outbox));
					keepSetAsideOutboxes(aclRunner());
				} else {
					privateDirectory(inbox);
					privateDirectory(outbox);
				}
				writeOwnerMarker(inbox);
			} catch {
				// A start that fails leaves nothing armed: refusals are sent only by a session that started.
				stopRefusals();
				return false;
			}
			started = true;
			unwatch = options.watch(inbox, scan);
			scan();
			refuseSetAside();
			return true;
		},
		scan,
		refusalDiagnostics: () => [...held.values()].map((diagnostic) => ({ ...diagnostic })),
		close(): void {
			if (closed) return;
			closed = true;
			if (retry !== undefined) { options.timers.clear(retry); retry = undefined; }
			stopRefusals();
			try { unwatch?.(); } catch { /* owner teardown */ }
			if (!started) return;
			// A box replaced since start is not this session's to clear.
			// Refusals not read yet are taken back first; if any cannot be, the outbox is kept as it is.
			const outboxClear = takeBackRefusals();
			for (const box of [inbox, outbox]) {
				if (box === outbox && !outboxClear) continue;
				try { checkBox(box); } catch { continue; }
				clearDirectory(box);
			}
		},
	};
}

/** `{ pid }` of this process in the inbox (exclusive temp file, then rename), for the orphan sweep. */
function writeOwnerMarker(inbox: string): void {
	const candidate = join(inbox, `.${randomUUID()}.tmp`);
	const fd = fs.openSync(candidate, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
	try {
		try { fs.writeFileSync(fd, `${JSON.stringify({ pid: process.pid })}\n`); } finally { fs.closeSync(fd); }
		fs.renameSync(candidate, join(inbox, DESKTOP_ACTION_OWNER_FILE));
	} catch (error) {
		try { fs.unlinkSync(candidate); } catch { /* best effort */ }
		throw error;
	}
}

/** A complete JSON object ends with "}" (and a newline at most). */
function looksComplete(text: string): boolean {
	return /}\s*$/.test(text);
}
