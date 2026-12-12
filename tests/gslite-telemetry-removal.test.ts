import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import desktopRpc from "../extensions/gentle-desktop-rpc.ts";
import { COMMAND_PALETTE_CATALOG } from "../lib/command-palette-catalog.ts";
import { DESKTOP_RPC_SCHEMA } from "../lib/desktop-rpc.ts";
import { GUIDE_STEPS } from "../lib/gentle-guide.ts";
import { KEYMAP_ACTIONS } from "../lib/keymaps.ts";
import { INTERACTIVE_HOST_ENV } from "../lib/rpc-host.ts";

test("the palette, the guide and the default keymaps no longer offer Telemetry", () => {
	assert.equal(COMMAND_PALETTE_CATALOG.some((group) => group.items.some((item) => item.command === "gentle:telemetry")), false);
	assert.equal(GUIDE_STEPS.some((step) => step.command === "gentle:telemetry" || step.keymap === "telemetry"), false);
	assert.equal(KEYMAP_ACTIONS.some((action) => action.id === "telemetry" || action.command === "gentle:telemetry"), false);
});

test("Gentle AI registers no gentle:telemetry command", () => {
	const source = readFileSync(new URL("../extensions/gentle-ai.ts", import.meta.url), "utf8");
	assert.equal(source.includes('"gentle:telemetry"'), false, "gentle-ai.ts names no gentle:telemetry command");
});

test("the Desktop RPC router no longer advertises the telemetry domain", async (t) => {
	const previous = process.env[INTERACTIVE_HOST_ENV];
	process.env[INTERACTIVE_HOST_ENV] = "1";
	t.after(() => {
		if (previous === undefined) delete process.env[INTERACTIVE_HOST_ENV];
		else process.env[INTERACTIVE_HOST_ENV] = previous;
	});
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const events = new Map<string, (event: unknown, ctx: unknown) => void>();
	const pi = { registerCommand(name: string, command: never) { commands.set(name, command); }, on(name: string, handler: never) { events.set(name, handler); } };
	desktopRpc(pi as never, { watch: () => () => {} });
	const widgets: string[][] = [];
	const ctx = { mode: "rpc", ui: { setWidget(_key: string, lines: string[]) { widgets.push(lines); } } };
	events.get("session_start")?.({}, ctx);
	const call = async (method: string, params: Record<string, unknown> = {}) => {
		await commands.get("gentle:desktop")!.handler(JSON.stringify({ schema: DESKTOP_RPC_SCHEMA, requestId: method, method, params }), ctx);
		return JSON.parse(widgets.at(-1)![0]!);
	};
	const capabilities = await call("capabilities");
	assert.ok(capabilities.data.methods.includes("list_sessions"), "the other domains stay advertised");
	for (const method of ["get_telemetry", "set_telemetry"]) {
		assert.equal(capabilities.data.methods.includes(method), false, `${method} is not advertised`);
		const answer = await call(method, {});
		assert.equal(answer.ok, false);
		assert.equal(answer.error.code, "unsupported_method");
	}
	assert.equal(capabilities.data.events.includes("telemetry_changed"), false, "telemetry_changed is not advertised");
	const source = readFileSync(new URL("../extensions/gentle-desktop-rpc.ts", import.meta.url), "utf8");
	assert.equal(/desktop-rpc-telemetry|desktop-telemetry-service/.test(source), false, "the router imports no telemetry bridge");
});

test("the retained usage and feed modules stay", () => {
	for (const path of ["lib/desktop-rpc-usage.ts", "lib/desktop-feed.ts"]) {
		assert.equal(existsSync(new URL(`../${path}`, import.meta.url)), true, `${path} must stay`);
	}
});

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function listTsFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir)) {
		const full = join(dir, entry);
		if (statSync(full).isDirectory()) out.push(...listTsFiles(full));
		else if (entry.endsWith(".ts")) out.push(full);
	}
	return out;
}

test("the runtime-metrics sender modules and mirrored schema are gone", () => {
	for (const path of [
		"extensions/runtime-metrics.ts",
		"lib/runtime-metrics.ts",
		"lib/runtime-metrics-children.ts",
		"lib/runtime-metrics-delivery.ts",
		"lib/runtime-metrics-native.ts",
		"lib/runtime-metrics-policy.ts",
		"contracts/telemetry/runtime-aggregate-v1.schema.json",
	]) {
		assert.equal(existsSync(join(ROOT, path)), false, `${path} must be removed`);
	}
});

test("no lib/ or extensions/ TypeScript module imports a runtime-metrics module", () => {
	const offenders = [
		...listTsFiles(join(ROOT, "lib")),
		...listTsFiles(join(ROOT, "extensions")),
	].filter((file) => /runtime-metrics/.test(readFileSync(file, "utf8")));
	assert.deepEqual(offenders, [], "no retained module may import or reference runtime-metrics");
});

test("the retained Desktop usage projection still exists (accumulateTaskUsage, collectResponseObservations)", () => {
	const desktop = readFileSync(join(ROOT, "lib/desktop-rpc-agents.ts"), "utf8");
	assert.equal(/export function accumulateTaskUsage/.test(desktop), true, "accumulateTaskUsage (Desktop per-helper usage) must stay");
	const agents = readFileSync(join(ROOT, "extensions/gentle-agents.ts"), "utf8");
	assert.equal(agents.includes("collectResponseObservations"), true, "child response observation collection still feeds the Desktop usage projection");
	assert.equal(agents.includes("accumulateTaskUsage"), true, "the retained usage projection is still wired into the agents owner");
});

test("the phase-B telemetry modules, generated runtime module and docs are gone", () => {
	for (const path of [
		"lib/desktop-rpc-telemetry.ts",
		"lib/desktop-telemetry-service.ts",
		"lib/desktop-telemetry-watcher.ts",
		"lib/telemetry-trigger.ts",
		"runtime/telemetry-trigger.mjs",
		"docs/telemetry.md",
	]) {
		assert.equal(existsSync(join(ROOT, path)), false, `${path} must be removed`);
	}
});

test("the Desktop RPC extension and gentle-ai no longer carry telemetry seams", () => {
	const desktopRpc = readFileSync(join(ROOT, "extensions/gentle-desktop-rpc.ts"), "utf8");
	assert.equal(/telemetryExec|telemetryResolveBinary|telemetryStateDirectory/.test(desktopRpc), false, "gentle-desktop-rpc.ts declares no telemetry seams");
	const gentleAi = readFileSync(join(ROOT, "extensions/gentle-ai.ts"), "utf8");
	assert.equal(/telemetry-trigger|spawnTelemetryTrigger|TelemetryTriggerSpawn|resolveTelemetryTriggerBinary|telemetryTriggerSpawn|processTelemetryTriggerAttempted/.test(gentleAi), false, "gentle-ai.ts wires no telemetry trigger");
});

test("subagent observation collection no longer waits for a telemetry policy", () => {
	// The Desktop per-helper usage projection stays, so observations must be
	// collected unconditionally instead of behind the removed consent gate.
	const agents = readFileSync(join(ROOT, "extensions/gentle-agents.ts"), "utf8");
	assert.match(agents, /collectResponseObservations: true/, "observations are collected without a telemetry consent gate");
	assert.equal(/runtimeMetricsEnvAllows|runtime-metrics/.test(agents), false, "gentle-agents.ts consults no telemetry policy");
});
