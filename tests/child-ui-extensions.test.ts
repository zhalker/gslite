import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import startupBanner from "../extensions/startup-banner.ts";

// gentle-shell#3386 phase 2: delegated children (GENTLE_PI_AGENTS_CHILD=1) have no
// terminal, so the UI-only entrypoints register nothing there. Parents are unchanged.

function asChild(t: TestContext, child: boolean) {
	const previous = process.env.GENTLE_PI_AGENTS_CHILD;
	if (child) process.env.GENTLE_PI_AGENTS_CHILD = "1";
	else delete process.env.GENTLE_PI_AGENTS_CHILD;
	t.after(() => {
		if (previous === undefined) delete process.env.GENTLE_PI_AGENTS_CHILD;
		else process.env.GENTLE_PI_AGENTS_CHILD = previous;
	});
}

function recorder() {
	const events: string[] = [];
	const commands: string[] = [];
	const handlers = new Map<string, (...args: any[]) => unknown>();
	const pi = {
		on: (name: string, handler: (...args: any[]) => unknown) => { events.push(name); handlers.set(name, handler); },
		registerCommand: (name: string) => { commands.push(name); },
		registerShortcut: (name: string) => { commands.push(`shortcut:${String(name)}`); },
		getCommands: () => [],
		getAllTools: () => [],
	} as unknown as ExtensionAPI;
	return { pi, events, commands, handlers };
}

test("S1: a child session registers no startup-banner commands or hooks", (t) => {
	asChild(t, true);
	const r = recorder();
	startupBanner(r.pi);
	assert.deepEqual([r.events, r.commands], [[], []]);
});

test("S4: a parent session still gets the startup-banner commands and hooks", (t) => {
	asChild(t, false);
	const r = recorder();
	startupBanner(r.pi);
	assert.deepEqual(r.commands, ["gentle:banner", "gentle:toggle-rose", "gentle:toggle-text-logo", "gentle:banner-color"]);
	assert.deepEqual([...new Set(r.events)].sort(), ["session_shutdown", "session_start"]);
});
