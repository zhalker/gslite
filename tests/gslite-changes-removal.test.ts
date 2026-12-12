import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import desktopRpc from "../extensions/gentle-desktop-rpc.ts";
import gentleShell from "../extensions/gentle-shell.ts";
import { COMMAND_PALETTE_CATALOG } from "../lib/command-palette-catalog.ts";
import { DESKTOP_RPC_SCHEMA } from "../lib/desktop-rpc.ts";
import { GUIDE_STEPS } from "../lib/gentle-guide.ts";
import { KEYMAP_ACTIONS } from "../lib/keymaps.ts";
import { INTERACTIVE_HOST_ENV } from "../lib/rpc-host.ts";
import { renderShellStatusSections } from "../lib/shell-bar.ts";
import { DEFAULT_VISUAL_SETTINGS, VISUAL_SCHEMA, VISUAL_SECTION_KEYS, resolveVisualSettings } from "../lib/visual-customization-policy.ts";

function scratch(t: test.TestContext, prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

const DELETED_CHANGES_MODULES = [
	"lib/shell-changes-view.ts",
	"lib/shell-idle-changes.ts",
	"lib/change-diff.ts",
	"lib/desktop-rpc-changes.ts",
	"lib/desktop-changes-service.ts",
	"lib/shell-git-worker.ts",
	"lib/shell-untracked-lines.ts",
];

const DELETED_CHANGES_TESTS = [
	"tests/change-diff.test.ts",
	"tests/desktop-rpc-changes.test.ts",
	"tests/shell-changes-view.test.ts",
	"tests/shell-changes-idle-start.test.ts",
	"tests/shell-git-worker-fallback.test.ts",
	"tests/shell-git-worker-lifetime.test.ts",
	"tests/shell-untracked-cache.test.ts",
	"tests/shell-git-runner-stall.test.ts",
	"tests/shell-changes-untracked-bound.test.ts",
];

test("the palette, the guide and the default keymaps no longer offer the Changes view", () => {
	assert.equal(COMMAND_PALETTE_CATALOG.some((group) => group.items.some((item) => item.command === "gentle:changes")), false);
	assert.equal(GUIDE_STEPS.some((step) => step.command === "gentle:changes" || step.keymap === "changes"), false);
	assert.equal(KEYMAP_ACTIONS.some((action) => action.id === "changes" || action.command === "gentle:changes"), false);
});

test("Gentle Shell registers no gentle:changes command nor its shortcut", (t) => {
	const commands = new Set<string>();
	const shortcuts = new Map<string, string>();
	const pi = new Proxy({}, {
		get(_target, key) {
			if (key === "registerCommand") return (name: string) => { commands.add(name); };
			if (key === "registerShortcut") return (shortcut: string, registration: { description?: string }) => { shortcuts.set(shortcut, registration.description ?? ""); };
			if (key === "events") return { on: () => () => {}, emit() {} };
			if (key === "getCommands") return () => [];
			return () => undefined;
		},
	});
	gentleShell(pi as never, { GENTLE_PI_CONFIG_HOME: scratch(t, "gslite-changes-shell-") }, { devBinary: () => undefined });
	assert.ok(commands.has("gentle:commands"), "the shell itself still registers its commands");
	assert.equal(commands.has("gentle:changes"), false);
	assert.equal(shortcuts.has("alt+g"), false, `no shortcut opens Changes: ${JSON.stringify([...shortcuts])}`);
	assert.equal([...shortcuts.values()].some((description) => /uncommitted Git changes/.test(description)), false);
});

test("the Desktop RPC router no longer advertises the changes domain", async (t) => {
	const previous = process.env[INTERACTIVE_HOST_ENV];
	process.env[INTERACTIVE_HOST_ENV] = "1";
	t.after(() => {
		if (previous === undefined) delete process.env[INTERACTIVE_HOST_ENV];
		else process.env[INTERACTIVE_HOST_ENV] = previous;
	});
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const events = new Map<string, (event: unknown, ctx: unknown) => void>();
	const pi = { registerCommand(name: string, command: never) { commands.set(name, command); }, on(name: string, handler: never) { events.set(name, handler); } };
	const telemetryRoot = scratch(t, "gslite-changes-telemetry-");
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
	for (const method of ["get_changes", "get_change_diff"]) {
		assert.equal(capabilities.data.methods.includes(method), false, `${method} is not advertised`);
		const answer = await call(method, method === "get_change_diff" ? { rootId: "root-1", path: "a.ts" } : {});
		assert.equal(answer.ok, false);
		assert.equal(answer.error.code, "unsupported_method");
	}
	const source = readFileSync(new URL("../extensions/gentle-desktop-rpc.ts", import.meta.url), "utf8");
	assert.equal(/desktop-rpc-changes|desktop-changes-service/.test(source), false, "the router imports no changes bridge");
});

test("the shell no longer wires the Changes view, its idle scans or the Desktop changes seam", () => {
	const source = readFileSync(new URL("../extensions/gentle-shell.ts", import.meta.url), "utf8");
	assert.equal(/shell-changes-view|shell-idle-changes|desktop-rpc-changes|DESKTOP_CHANGES_SERVICE/.test(source), false, "the shell imports no Changes view, idle scan or Desktop seam");
	assert.equal(source.includes('"gentle:changes"'), false, "the shell names no gentle:changes command");
});

test("the rail Status has no Changes section and Customize no Changes switch", () => {
	assert.equal((VISUAL_SECTION_KEYS as readonly string[]).includes("changes"), false);
	assert.equal(Object.hasOwn(DEFAULT_VISUAL_SETTINGS.visibility, "changes"), false);
	const theme = { fg: (_role: string, text: string) => text, bold: (text: string) => text };
	const model = { cwd: "~", modelId: "m", contextPercent: null, contextWindow: 0, costTotal: 0, subscription: false, statuses: [] } as never;
	const view = renderShellStatusSections(model, theme as never, 46);
	assert.doesNotMatch(view.lines.join("\n"), /CHANGES|gentle:changes/i);
	assert.deepEqual(view.targets.map((target) => target.kind === "toggle" ? target.section : target.kind), ["integrations"]);
});

test("a saved visual file that still stores the retired changes switch keeps loading", (t) => {
	const home = scratch(t, "gslite-changes-visual-");
	const visibility = { changes: false, rdd: false, agents: true, todo: false, usageCost: true, modelDetails: true, contextWarning: true, stats: true };
	writeFileSync(join(home, "visual-customization.json"), JSON.stringify({ schema: VISUAL_SCHEMA, statusPlacement: "bottom", headerPlacement: "split", density: "compact", visibility }));
	const resolution = resolveVisualSettings({ gentlePiConfigHome: home });
	assert.equal(resolution.malformed, false);
	assert.equal(resolution.settings.statusPlacement, "bottom");
	assert.deepEqual(resolution.settings.visibility, { rdd: false, agents: true, todo: false, usageCost: true, modelDetails: true, contextWarning: true, stats: true });
});

test("the shared session, worktree, changes and feed modules stay", () => {
	for (const path of ["lib/session-worktree-registry.ts", "lib/session-changes.ts", "lib/session-change-capture.ts", "lib/desktop-feed.ts", "lib/shell-changes.ts"]) {
		assert.equal(existsSync(new URL(`../${path}`, import.meta.url)), true, `${path} must stay`);
	}
});

test("the deleted change/diff modules and their tests are gone", () => {
	for (const path of [...DELETED_CHANGES_MODULES, ...DELETED_CHANGES_TESTS]) {
		assert.equal(existsSync(new URL(`../${path}`, import.meta.url)), false, `${path} must be deleted`);
	}
});

test("no lib/ or extensions/ source imports a deleted change/diff module", () => {
	const moduleNames = DELETED_CHANGES_MODULES.map((path) => path.split("/").pop()!.replace(/\.ts$/, ""));
	for (const dir of ["lib", "extensions"]) {
		const dirUrl = new URL(`../${dir}/`, import.meta.url);
		for (const entry of readdirSync(dirUrl)) {
			if (!entry.endsWith(".ts")) continue;
			const source = readFileSync(new URL(entry, dirUrl), "utf8");
			for (const name of moduleNames) {
				assert.equal(source.includes(`${name}.ts`), false, `${dir}/${entry} must not import ${name}`);
			}
		}
	}
});
