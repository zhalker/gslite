import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import desktopRpc from "../extensions/gentle-desktop-rpc.ts";
import { DESKTOP_RPC_SCHEMA } from "../lib/desktop-rpc.ts";
import { INTERACTIVE_HOST_ENV } from "../lib/rpc-host.ts";
import { requiredPaths } from "../scripts/verify-package-files.mjs";

// The retired Gentle Shell launcher stays absent. GSLite's own standalone
// command is bin/gslite.mjs — a separate pi-rust launcher — while `pi install`
// remains a supported package path.
const root = new URL("../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");
const exists = (path: string) => existsSync(new URL(path, root));

test("the launcher binary, module, generated runtime and launcher-only modules are absent", () => {
	for (const path of [
		"bin/gentle-shell.mjs",
		"lib/gentle-shell-launcher.ts",
		"runtime/gentle-shell-launcher.mjs",
		// Launcher-only modules whose shared pieces were relocated or were never shared.
		"lib/gentle-shell-import-pi.ts",
		"runtime/gentle-shell-import-pi.mjs",
		"lib/gentle-shell-startup-update.ts",
		"runtime/gentle-shell-startup-update.mjs",
		"lib/gentle-shell-update-panel.ts",
		"runtime/gentle-shell-update-panel.mjs",
		"lib/gentle-shell-startup-flow.ts",
		"runtime/gentle-shell-startup-flow.mjs",
		// Generated only for the launcher; nothing retained imports it.
		"runtime/gentle-shell-resume-hint.mjs",
		// The `memory migrate` implementation, reachable only from the launcher.
		"scripts/bundled-engram-migration.mjs",
	]) {
		assert.equal(exists(path), false, `${path} must be deleted`);
	}
});

test("package.json exposes the gslite launcher instead of the retired gentle-shell one", () => {
	const manifest = JSON.parse(read("package.json"));
	assert.deepEqual(manifest.bin, { gslite: "bin/gslite.mjs" }, "package.json exposes only the gslite launcher");
	assert.equal(requiredPaths.includes("bin/gentle-shell.mjs"), false, "bin/gentle-shell.mjs is no longer required");
	assert.equal(requiredPaths.includes("bin/gslite.mjs"), true, "bin/gslite.mjs is required");
});

test("the shared helpers live in their new home and are still imported by the retained extensions", () => {
	const banner = read("extensions/startup-banner.ts");
	assert.match(banner, /export const PI_SUBCOMMANDS = \["install", "remove", "uninstall", "update", "list", "config", "auth", "mcp"\] as const/, "PI_SUBCOMMANDS lives in startup-banner.ts");
	assert.doesNotMatch(banner, /gentle-shell-launcher/, "startup-banner.ts no longer imports the launcher");

	const stats = read("extensions/gentle-stats.ts");
	assert.match(stats, /export const USER_PI_HOME_ENV = "GENTLE_SHELL_USER_PI_HOME"/, "USER_PI_HOME_ENV lives in gentle-stats.ts");
	assert.doesNotMatch(stats, /gentle-shell-launcher/, "gentle-stats.ts no longer imports the launcher");

	const resumeHint = read("lib/gentle-shell-resume-hint.ts");
	assert.match(resumeHint, /export function shellQuote\(value: string\)/, "shellQuote lives in gentle-shell-resume-hint.ts");
	assert.doesNotMatch(resumeHint, /gentle-shell-launcher/, "gentle-shell-resume-hint.ts no longer imports the launcher");

	// The retained extension still consumes the relocated helper.
	assert.match(banner, /PI_SUBCOMMANDS as readonly string\[\]/, "startup-banner still uses PI_SUBCOMMANDS");
	assert.match(stats, /env\[USER_PI_HOME_ENV\]/, "gentle-stats still uses USER_PI_HOME_ENV");
});

test("installation as a Pi package stays structurally intact", () => {
	const manifest = JSON.parse(read("package.json"));
	assert.equal(typeof manifest.pi, "object", "package.json keeps its pi section");
	assert.deepEqual(manifest.pi.extensions, ["./extensions"], "Pi still loads the package extensions");
	assert.equal(manifest.scripts.postinstall, "node scripts/install-gentle-ai.mjs", "postinstall still installs the Gentle AI binary native review needs");
	assert.equal(exists("scripts/install-gentle-ai.mjs"), true, "scripts/install-gentle-ai.mjs stays");
	// The retained extensions and the runtime modules their scripts need stay.
	for (const path of [
		"extensions/gentle-ai.ts",
		"extensions/gentle-shell.ts",
		"extensions/gentle-stats.ts",
		"extensions/startup-banner.ts",
		"extensions/resume-hint.ts",
		"extensions/gentle-desktop-rpc.ts",
		"lib/gentle-shell-bundled.ts",
		"lib/agent-home.ts",
		"lib/gentle-ai-binary.ts",
		"lib/gentle-shell-resume-hint.ts",
		"runtime/gentle-ai-binary.mjs",
		"runtime/gentle-shell-bundled.mjs",
		"runtime/child-package-injection.mjs",
		"scripts/installer-downloads.mjs",
	]) {
		assert.equal(exists(path), true, `${path} must stay`);
	}
});

// --- Desktop RPC: the updates domain stays gone (phase 1) --------------------

function desktopHarness(t: test.TestContext) {
	const previous = process.env[INTERACTIVE_HOST_ENV];
	process.env[INTERACTIVE_HOST_ENV] = "1";
	t.after(() => {
		if (previous === undefined) delete process.env[INTERACTIVE_HOST_ENV];
		else process.env[INTERACTIVE_HOST_ENV] = previous;
	});
	const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
	const handlers = new Map<string, Array<(event: unknown, ctx: any) => unknown>>();
	const pi = {
		registerCommand(name: string, command: any) { commands.set(name, command); },
		registerShortcut() {},
		on(name: string, handler: any) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
		events: { on() { return () => {}; }, emit() {} },
	} as unknown as ExtensionAPI;
	desktopRpc(pi, { watch: () => () => {} });
	const widgets: string[] = [];
	const ctx = {
		mode: "rpc",
		cwd: "/unused",
		sessionManager: { getCwd: () => "/unused", getSessionId: () => "session-a", getEntries: () => [] },
		ui: { setWidget(_key: string, lines: string[]) { widgets.push(...lines); } },
	};
	for (const handler of handlers.get("session_start") ?? []) handler({}, ctx);
	t.after(() => { for (const handler of handlers.get("session_shutdown") ?? []) handler({}, ctx); });
	return {
		async request(requestId: string, method: string, params: Record<string, unknown> = {}) {
			await commands.get("gentle:desktop")!.handler(JSON.stringify({ schema: DESKTOP_RPC_SCHEMA, requestId, method, params }), ctx);
			return JSON.parse(widgets.at(-1)!);
		},
	};
}

test("the Desktop router advertises no updates method or event, and answers get_update_status as unsupported", async (t) => {
	const app = desktopHarness(t);
	const capabilities = await app.request("cap-1", "capabilities");
	assert.equal(capabilities.ok, true);
	const methods: string[] = capabilities.data.methods;
	const events: string[] = capabilities.data.events;
	assert.equal(methods.includes("get_update_status"), false, "get_update_status must not be advertised");
	assert.deepEqual(methods.filter((method) => /update_status|^updates?_/.test(method)), [], "no updates-domain method may be advertised");
	assert.deepEqual(events.filter((event) => /update_status|^updates?_/.test(event)), [], "no updates-domain event may be advertised");
	for (const method of ["get_snapshot", "list_jobs", "cancel_job", "apply_profile", "list_sessions", "switch_session", "get_status", "get_usage_stats"]) {
		assert.ok(methods.includes(method), `${method} stays advertised`);
	}
	assert.ok(events.includes("jobs_update"), "jobs_update stays advertised");
	const removed = await app.request("upd-1", "get_update_status");
	assert.equal(removed.ok, false);
	assert.equal(removed.error.code, "unsupported_method");
	const source = read("extensions/gentle-desktop-rpc.ts");
	assert.doesNotMatch(source, /desktop-rpc-updates|desktop-updates-service|DesktopUpdatesBridge|updateSources/, "the Desktop host must not wire the updates domain");
});

// --- phase 2: the web installer stays gone -----------------------------------

const phase2Deleted = [
	"bin/gentle-shell-install.mjs",
	"scripts/installer-server.mjs",
	"scripts/install-wizard-preview.mjs",
	"scripts/bootstrap.sh",
	"scripts/bootstrap.cmd",
	"scripts/build-installer-bundles.mjs",
	"scripts/test-installer-acceptance.sh",
	"scripts/verify-installer-tap.mjs",
	"assets/install-wizard/index.html",
	"assets/install-wizard/wizard.js",
	"assets/install-wizard/wizard.css",
	"docs/install-wizard.md",
	"tests/install-wizard.test.ts",
	"tests/installer-server.test.ts",
	"tests/installer-posix-bootstrap.test.ts",
	"tests/installer-windows-bootstrap.test.ts",
	"tests/installer-bundles.test.ts",
	"tests/verify-installer-tap.test.ts",
];

test("the web installer entry, bootstrap and wizard assets are absent", () => {
	for (const path of phase2Deleted) {
		assert.equal(exists(path), false, `${path} must be deleted`);
	}
});

test("verify-package-files no longer requires the web installer paths", () => {
	for (const path of [
		"bin/gentle-shell-install.mjs",
		"scripts/installer-server.mjs",
		"scripts/bootstrap.sh",
		"scripts/bootstrap.cmd",
		"assets/install-wizard/index.html",
		"assets/install-wizard/wizard.js",
		"assets/install-wizard/wizard.css",
	]) {
		assert.equal(requiredPaths.includes(path), false, `${path} must no longer be required`);
	}
	assert.equal(requiredPaths.includes("scripts/installer-downloads.mjs"), true, "the retained download pins stay required");
	for (const path of [
		"scripts/installer-runner.mjs",
		"scripts/installer-preflight.mjs",
		"scripts/installer-probes.mjs",
		"scripts/installer-windows.mjs",
		"scripts/bundled-wizard.mjs",
		"scripts/bundled-install.mjs",
		"scripts/main-channel.mjs",
	]) {
		assert.equal(requiredPaths.includes(path), false, `${path} is retired with the standalone launcher`);
	}
});

test("`pi install` stays the documented installation path", () => {
	const reference = read("docs/readme-reference.md");
	const manifest = JSON.parse(read("package.json"));
	assert.ok(reference.includes(`pi install npm:${manifest.name}`), "pi install stays the documented installation path");
	assert.doesNotMatch(reference, /install-wizard\.md/, "the web installer path is no longer documented");
	assert.doesNotMatch(reference, /## gentle-shell launcher/, "the launcher's own reference section is gone");
});
