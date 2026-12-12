import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isTokenCount, readCompactionThreshold } from "../lib/compaction-threshold.ts";
import { CONTEXT_HIGH_PERCENT, ContextHighLatch } from "../lib/context-threshold.ts";
import { resolveVisualSettings } from "../lib/visual-customization-policy.ts";

export interface NotificationExtensionDependencies {
	env?: NodeJS.ProcessEnv;
	visualNotice?: () => boolean;
}

type ContextWarningOwner = { retire?: () => void };
const OWNER = Symbol.for("gentle-pi.context-warning-owner.v1");
function sharedOwner(): ContextWarningOwner {
	const root = globalThis as typeof globalThis & { [OWNER]?: ContextWarningOwner };
	return root[OWNER] ??= {};
}

/** A session-bound visual context warning; stale owners and non-TUI hosts stay silent. */
export function createNotificationExtension(pi: ExtensionAPI, deps: NotificationExtensionDependencies = {}): () => void {
	const shared = sharedOwner();
	shared.retire?.();
	const nativeOff: (() => void)[] = [];
	const contextHigh = new ContextHighLatch();
	const env = deps.env ?? process.env;
	const visualNotice = deps.visualNotice ?? (() => resolveVisualSettings().settings.visibility.contextWarning);
	let active = true;
	let sessionId: string | undefined;
	let attached: ExtensionContext | undefined;
	const allowed = (ctx: ExtensionContext) => ctx.mode === "tui" && env.GENTLE_PI_AGENTS_CHILD !== "1";
	const valid = (ctx: ExtensionContext) => active && !!attached && !!sessionId && allowed(attached) && allowed(ctx)
		&& attached.sessionManager.getSessionId() === sessionId && ctx.sessionManager.getSessionId() === sessionId;
	const retire = () => {
		if (!active) return;
		active = false; attached = undefined; sessionId = undefined;
		for (const off of nativeOff.splice(0)) off();
		if (shared.retire === retire) shared.retire = undefined;
	};
	shared.retire = retire;
	const evaluateContextHigh = (ctx: ExtensionContext): void => {
		if (!valid(ctx)) return;
		const usage = ctx.getContextUsage?.();
		const threshold = readCompactionThreshold(pi, ctx.model, usage?.contextWindow ?? ctx.model?.contextWindow);
		const percent = usage?.percent ?? null;
		const high = typeof threshold === "number"
			? contextHigh.observe(isTokenCount(usage?.tokens) ? usage.tokens : null, threshold)
			: contextHigh.observe(percent);
		if (!high || !visualNotice()) return;
		const notice = typeof threshold === "number"
			? "Context usage has reached the auto-compaction threshold; Pi compacts when usage exceeds it."
			: `Context usage is at ${Math.round(percent ?? CONTEXT_HIGH_PERCENT)}% (\u2265 ${CONTEXT_HIGH_PERCENT}%); consider compacting before the next turn.`;
		try { ctx.ui.notify(notice, "warning"); }
		catch { /* A local visual diagnostic cannot fail a run. */ }
	};
	const remember = (off: unknown) => { if (typeof off === "function") nativeOff.push(off as () => void); };
	remember(pi.on("session_start", (_event, ctx) => {
		if (!active) return;
		const nextSession = ctx.sessionManager.getSessionId();
		if (nextSession !== sessionId) contextHigh.rearm();
		sessionId = nextSession;
		attached = allowed(ctx) ? ctx : undefined;
	}));
	remember(pi.on("agent_start", (_event, ctx) => evaluateContextHigh(ctx)));
	remember(pi.on("turn_end", (_event, ctx) => evaluateContextHigh(ctx)));
	remember(pi.on("model_select", (_event, ctx) => evaluateContextHigh(ctx)));
	remember(pi.on("session_compact", (_event, ctx) => { if (valid(ctx)) contextHigh.rearm(); }));
	remember(pi.on("session_shutdown", () => {
		if (!active) return;
		attached = undefined; sessionId = undefined;
	}));
	return retire;
}
export default function gentleNotifications(pi: ExtensionAPI): void { createNotificationExtension(pi); }
