import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { NOTIFICATION_ATTENTION_EVENT } from "../lib/notification-events.ts";

// Phase A of removing gentle-shell's reporting into the Herdr terminal app.
// Several "herdr" names are generic terminal-readable status and stay.
const DELETED_EXTENSIONS = ["gentle-herdr-agent", "gentle-herdr-activity", "gentle-herdr-desktop-status"] as const;
const DELETED_LIB_MODULES = ["herdr-desktop-events", "herdr-busy"] as const;

test("the Herdr reporting extensions and their lib modules are gone", () => {
	for (const name of DELETED_EXTENSIONS) {
		assert.equal(existsSync(new URL(`../extensions/${name}.ts`, import.meta.url)), false, `extensions/${name}.ts must be deleted`);
	}
	for (const name of DELETED_LIB_MODULES) {
		assert.equal(existsSync(new URL(`../lib/${name}.ts`, import.meta.url)), false, `lib/${name}.ts must be deleted`);
	}
});

function importSpecifiersIn(directoryUrl) {
	const specifiers = [];
	const stack = [directoryUrl];
	while (stack.length > 0) {
		const directory = stack.pop();
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			const entryUrl = new URL(entry.name + (entry.isDirectory() ? "/" : ""), directory);
			if (entry.isDirectory()) {
				stack.push(entryUrl);
			} else if (entry.name.endsWith(".ts")) {
				const text = readFileSync(entryUrl, "utf8");
				for (const match of text.matchAll(/from\s+["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)/g)) {
					const specifier = match[1] ?? match[2];
					if (specifier) specifiers.push(specifier);
				}
			}
		}
	}
	return specifiers;
}

test("lib/ and extensions/ no longer import any deleted Herdr module", () => {
	const specifiers = [
		...importSpecifiersIn(new URL("../lib/", import.meta.url)),
		...importSpecifiersIn(new URL("../extensions/", import.meta.url)),
	];
	const deletedImport = /(?:^|\/)(gentle-herdr-(agent|activity|desktop-status)|herdr-(desktop-events|busy))(?:\.ts|\.mjs)?$/;
	const offenders = specifiers.filter((specifier) => deletedImport.test(specifier));
	assert.deepEqual(offenders, [], "no deleted Herdr module may be imported from lib/ or extensions/");
});

test("Gentle Agents no longer publishes Herdr busy or Herdr desktop events", () => {
	const agents = readFileSync(new URL("../extensions/gentle-agents.ts", import.meta.url), "utf8");
	assert.equal(/herdr:busy|HERDR_BUSY_CHANNEL|herdr-desktop|HERDR_DESKTOP_/.test(agents), false, "extensions/gentle-agents.ts must not publish Herdr busy or desktop events");
});

test("the generic terminal-readable status pieces survive", () => {
	for (const path of ["../lib/herdr-activity.ts", "../lib/herdr-task-summary-policy.ts", "../lib/desktop-feed.ts", "../extensions/gentle-agent-status.ts"]) {
		assert.equal(existsSync(new URL(path, import.meta.url)), true, `${path.slice(3)} must stay`);
	}
	assert.equal(NOTIFICATION_ATTENTION_EVENT, "herdr:blocked", "the herdr:blocked attention event stays for the Desktop feed and confirmation guards");
	const agentStatus = readFileSync(new URL("../extensions/gentle-agent-status.ts", import.meta.url), "utf8");
	assert.match(agentStatus, /from "\.\.\/lib\/herdr-activity\.ts"/, "agent status keeps its generic activity label");
	assert.match(agentStatus, /from "\.\.\/lib\/herdr-task-summary-policy\.ts"/, "agent status keeps its task summary policy");
});

// Phase B: the Herdr desktop app (assets, installer, `desktop` command) and the
// launcher's Herdr reporter handoff. bin/gentle-shell.mjs is read as text only:
// importing it starts the launcher.
const root = new URL("../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");

test("the Herdr desktop app, its installer and the last OSC 7501 writer are gone", () => {
	for (const path of ["lib/gentle-shell-desktop.ts", "lib/herdr-desktop-status.ts", "runtime/gentle-shell-desktop.mjs", "herdr", "docs/gentle-shell-desktop.md"]) {
		assert.equal(existsSync(new URL(path, root)), false, `${path} must be deleted`);
	}
	const manifest = JSON.parse(read("package.json"));
	assert.deepEqual(manifest.files.filter((entry: string) => /herdr/i.test(entry)), [], "package.json files must not ship herdr/");
	assert.doesNotMatch(read("scripts/verify-package-files.mjs"), /gentle-shell-desktop|herdr\//, "the package check must not require the desktop app");
	assert.doesNotMatch(read("scripts/build-runtime-modules.mjs"), /gentle-shell-desktop/, "no generated desktop runtime module");
});

test("no source imports the desktop installer or the Herdr desktop status writer", () => {
	const specifiers = ["lib/", "extensions/", "scripts/", "tests/"].flatMap((dir) => importSpecifiersIn(new URL(dir, root)));
	const offenders = specifiers.filter((specifier) => /(?:^|\/)(gentle-shell-desktop|herdr-desktop-status)(?:\.ts|\.mjs)?$/.test(specifier));
	assert.deepEqual(offenders, []);
});

test("the standalone launcher that carried the Herdr handoff is gone", () => {
	for (const path of ["bin/gentle-shell.mjs", "lib/gentle-shell-launcher.ts", "runtime/gentle-shell-launcher.mjs"]) {
		assert.equal(existsSync(new URL(path, root)), false, `${path} must be deleted with the launcher`);
	}
});

test("the agent label no longer depends on a Herdr reporter variable", async () => {
	const { herdrAgentLabel } = await import("../lib/herdr-activity.ts");
	assert.equal(herdrAgentLabel({ GENTLE_SHELL_HERDR_REPORTER: "1" }), "pi");
	assert.equal(herdrAgentLabel({}), "pi");
	assert.doesNotMatch(read("lib/herdr-activity.ts"), /gentle-shell-launcher|HERDR_REPORTER_ENV/);
});

test("phase B keeps the generic status pieces, the Desktop feed and RPC, and the user's artboards", () => {
	for (const path of ["lib/herdr-activity.ts", "lib/herdr-task-summary-policy.ts", "lib/desktop-feed.ts", "lib/desktop-rpc.ts",
		"extensions/gentle-agent-status.ts", "docs/desktop-feed.md", "docs/agent-status.md", "design/herdr-gentle-shell", "design/herdr-desktop"]) {
		assert.equal(existsSync(new URL(path, root)), true, `${path} must stay`);
	}
	assert.match(read("lib/herdr-task-summary-policy.ts"), /herdr-task-summary\.json/, "the task summary store stays");
	assert.match(read("lib/desktop-feed.ts"), /herdr: herdrIdentity\(/, "the feed keeps identity.herdr");
	assert.equal(NOTIFICATION_ATTENTION_EVENT, "herdr:blocked");
	assert.match(read("docs/readme-reference.md"), /`herdr:blocked` interval/, "herdr:blocked stays documented as the attention signal");
	// Pi's native OSC 7501 root identity (gentle-program-identity) stays; the activity sub-records had no other writer.
	assert.doesNotMatch(read("docs/gentle-shell.md"), /OSC 7501 activity record contract|sub-records/, "nothing emits the OSC 7501 activity records any more");
});
