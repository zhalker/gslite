import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import desktopRpc from "../extensions/gentle-desktop-rpc.ts";
import { COMMAND_PALETTE_CATALOG } from "../lib/command-palette-catalog.ts";
import { DESKTOP_RPC_SCHEMA } from "../lib/desktop-rpc.ts";
import { GUIDE_STEPS } from "../lib/gentle-guide.ts";
import { KEYMAP_ACTIONS } from "../lib/keymaps.ts";
import { INTERACTIVE_HOST_ENV } from "../lib/rpc-host.ts";

test("the palette, the guide and the keymaps no longer offer Gentle Design", () => {
	assert.equal(COMMAND_PALETTE_CATALOG.some((group) => group.items.some((item) => item.command === "gentle:design")), false);
	assert.equal(GUIDE_STEPS.some((step) => step.command === "gentle:design" || step.id === "design" || step.keymap === "design"), false);
	assert.equal(KEYMAP_ACTIONS.some((action) => action.id === "design" || action.command === "gentle:design"), false);
});

test("the Desktop RPC router no longer advertises the design domain", async (t) => {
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
	assert.equal(capabilities.data.methods.includes("get_design_canvas"), false, "get_design_canvas is not advertised");
	assert.equal(capabilities.data.events.includes("design_canvas"), false, "design_canvas is not advertised");
	const answer = await call("get_design_canvas", {});
	assert.equal(answer.ok, false);
	assert.equal(answer.error.code, "unsupported_method");
	const source = readFileSync(new URL("../extensions/gentle-desktop-rpc.ts", import.meta.url), "utf8");
	assert.equal(/desktop-rpc-design|desktop-design-service/.test(source), false, "the router imports no design bridge");
});

test("the package extension no longer registers gentle_design because its file is gone", () => {
	assert.equal(existsSync(new URL("../extensions/gentle-design.ts", import.meta.url)), false, "extensions/gentle-design.ts must be deleted");
});

test("the deleted design tests are gone", () => {
	for (const path of ["tests/gentle-design.test.ts", "tests/desktop-rpc-design.test.ts"]) {
		assert.equal(existsSync(new URL(`../${path}`, import.meta.url)), false, `${path} must be deleted`);
	}
});

test("the kept design skills stay and the docs reference no removed design command", () => {
	for (const path of ["skills/gentle-ui-design/SKILL.md", "skills/tui-design/SKILL.md", "skills/cognitive-doc-design/SKILL.md"]) {
		assert.equal(existsSync(new URL(`../${path}`, import.meta.url)), true, `${path} must stay`);
	}
	for (const path of ["docs/gentle-shell.md", "docs/readme-reference.md"]) {
		const doc = readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
		assert.equal(doc.includes("/gentle:design"), false, `${path} must not reference the design command`);
		assert.equal(doc.includes("gentle_design"), false, `${path} must not reference the design tools`);
	}
});

const DELETED_DESIGN_FILES = [
	"lib/gentle-design.ts",
	"lib/desktop-rpc-design.ts",
	"lib/desktop-design-service.ts",
	"lib/design-canvas-server.ts",
	"lib/design-canvas-assets.ts",
	"lib/design-comments.ts",
	"lib/design-handoffs.ts",
	"lib/design-layout.ts",
	"lib/design-open-browser.ts",
	"lib/design-parts.ts",
	"lib/design-sources.ts",
	"lib/design-system-tokens.ts",
	"runtime/design-canvas-assets.mjs",
	"skills/design/SKILL.md",
	"tests/support/design-canvas-dom.ts",
];

test("the Gentle Design backend, canvas assets, generated runtime module and skill are gone", () => {
	for (const path of DELETED_DESIGN_FILES) {
		assert.equal(existsSync(new URL(`../${path}`, import.meta.url)), false, `${path} must be deleted`);
	}
	assert.equal(existsSync(new URL("../assets/design-canvas/", import.meta.url)), false, "assets/design-canvas/ must be deleted");
});

function listTypeScriptFiles(dirUrl: URL): string[] {
	const entries = readdirSync(dirUrl, { withFileTypes: true });
	return entries.flatMap((entry) => {
		const child = new URL(`${entry.name}${entry.isDirectory() ? "/" : ""}`, dirUrl);
		if (entry.isDirectory()) return listTypeScriptFiles(child);
		return entry.isFile() && entry.name.endsWith(".ts") ? [fileURLToPath(child)] : [];
	});
}

test("no TypeScript module under lib/ or extensions/ imports a design module", () => {
	const designModule = /(?:gentle-design|desktop-rpc-design|desktop-design-service|design-canvas-server|design-canvas-assets|design-comments|design-handoffs|design-layout|design-open-browser|design-parts|design-sources|design-system-tokens)/;
	const offenders: string[] = [];
	for (const dir of ["lib", "extensions"]) {
		for (const path of listTypeScriptFiles(new URL(`../${dir}/`, import.meta.url))) {
			const source = readFileSync(path, "utf8");
			const specifiers = source.match(/(?:from\s+|import\s*\()\s*["'][^"']*["']/g) ?? [];
			if (specifiers.some((specifier) => designModule.test(specifier))) offenders.push(path);
		}
	}
	assert.deepEqual(offenders, [], "no live module may import a design module");
});

test("no advertised surface still lists the design command or its hidden tools", () => {
	const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
	const commandRpc = read("lib/desktop-command-rpc.ts");
	assert.equal(/["']gentle:design["']/.test(commandRpc), false, "the Desktop RPC allowlist has no gentle:design entry");
	const hiddenTools = read("lib/hidden-tools.ts");
	assert.equal(/DESIGN_TOOLS_ROUTE|gentle_design/.test(hiddenTools), false, "hidden-tools keeps no design route");
});
