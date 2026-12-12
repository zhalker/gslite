import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { COMMAND_PALETTE_CATALOG } from "../lib/command-palette-catalog.ts";
import { extensionCommandWorksOverRpc } from "../lib/desktop-command-rpc.ts";
import { DESKTOP_STATUS_METHODS, DESKTOP_STATUS_SERVICE_CHANNEL } from "../lib/desktop-rpc-status.ts";
import { GUIDE_STEPS } from "../lib/gentle-guide.ts";
import { NOTIFICATION_ATTENTION_EVENT } from "../lib/notification-events.ts";

// Removal of the Gentle diagnostic commands (MASTER_PLAN.md:20, decision L36).
// The Desktop RPC `status` domain (`get_status`) is a different surface and stays.
const REMOVED = ["gentle:status", "gentle:doctor"] as const;
const root = new URL("../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");

function extensionSources(): Array<{ path: string; text: string }> {
	const out: Array<{ path: string; text: string }> = [];
	const stack = [new URL("extensions/", root)];
	while (stack.length > 0) {
		const directory = stack.pop()!;
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			const url = new URL(entry.name + (entry.isDirectory() ? "/" : ""), directory);
			if (entry.isDirectory()) stack.push(url);
			else if (entry.name.endsWith(".ts")) out.push({ path: url.pathname, text: readFileSync(url, "utf8") });
		}
	}
	return out;
}

test("the command palette offers neither diagnostic command, and no empty Diagnostics group", () => {
	const catalogCommands = COMMAND_PALETTE_CATALOG.flatMap((group) => group.items.map((item) => item.command));
	for (const command of REMOVED) assert.ok(!catalogCommands.includes(command), `${command} must not appear in the palette`);
	assert.equal(COMMAND_PALETTE_CATALOG.some((group) => group.title === "Diagnostics"), false, "the emptied Diagnostics group must go");
});

test("the Desktop RPC command allowlist declares neither diagnostic command", () => {
	for (const command of REMOVED) assert.equal(extensionCommandWorksOverRpc(command), false, `${command} must not be RPC-capable`);
});

test("no extension registers a diagnostic command, and the guide does not point at one", () => {
	const registration = /registerCommand\(\s*["'`]gentle:(status|doctor)["'`]/;
	const offenders = extensionSources().filter(({ text }) => registration.test(text)).map(({ path }) => path);
	assert.deepEqual(offenders, [], "no registerCommand(\"gentle:status\"|\"gentle:doctor\") may remain in extensions/");
	for (const step of GUIDE_STEPS) {
		for (const command of REMOVED) {
			assert.notEqual(step.command, command, `guide step ${step.id} must not open ${command}`);
			assert.notEqual(step.requires, command, `guide step ${step.id} must not require ${command}`);
		}
	}
});

test("the doctor-only Herdr task-summary check and its test are gone", () => {
	assert.equal(existsSync(new URL("tests/gentle-ai-doctor-herdr.test.ts", root)), false, "tests/gentle-ai-doctor-herdr.test.ts must be deleted");
	assert.doesNotMatch(read("extensions/gentle-ai.ts"), /herdrSetupHint/, "gentle-ai must not run the Herdr doctor check");
	assert.doesNotMatch(read("lib/herdr-activity.ts"), /herdrSetupHint/, "the doctor-only Herdr setup hint must be gone");
	assert.doesNotMatch(read("docs/agent-status.md"), /doctor/i, "agent status docs must not claim a doctor verification");
});

test("the Desktop RPC status domain, the agent-status extension and the herdr:blocked event stay", () => {
	assert.deepEqual([...DESKTOP_STATUS_METHODS], ["get_status"], "the Desktop `get_status` method stays");
	assert.equal(existsSync(new URL("lib/desktop-status-service.ts", root)), true, "the Desktop status bridge stays");
	assert.match(read("extensions/gentle-desktop-rpc.ts"), /DESKTOP_STATUS_METHODS/, "the Desktop RPC host still advertises the status domain");
	const gentleAi = read("extensions/gentle-ai.ts");
	assert.match(gentleAi, /pi\.events\.on\(DESKTOP_STATUS_SERVICE_CHANNEL/, "gentle-ai still owns the Desktop status read");
	assert.equal(DESKTOP_STATUS_SERVICE_CHANNEL, "gentle:desktop:status-service");
	assert.match(gentleAi, /registerCommand\("gentle:dev-binary"/, "the dev-binary command that shared the override description stays");
	assert.equal(existsSync(new URL("extensions/gentle-agent-status.ts", root)), true, "the agent-status extension stays");
	assert.equal(NOTIFICATION_ATTENTION_EVENT, "herdr:blocked", "the herdr:blocked attention event stays");
});
