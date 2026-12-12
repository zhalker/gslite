import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { COMMAND_PALETTE_CATALOG } from "../lib/command-palette-catalog.ts";
import { GUIDE_STEPS } from "../lib/gentle-guide.ts";
import { KEYMAP_ACTIONS } from "../lib/keymaps.ts";
import { requiredPaths } from "../scripts/verify-package-files.mjs";

test("the palette, the guide and the keymaps no longer offer Gentle Tower", () => {
	assert.equal(COMMAND_PALETTE_CATALOG.some((group) => group.items.some((item) => item.command === "gentle:tower")), false);
	assert.equal(GUIDE_STEPS.some((step) => step.command === "gentle:tower" || step.id === "tower" || step.keymap === "tower"), false);
	assert.equal(KEYMAP_ACTIONS.some((action) => action.id === "tower" || action.command === "gentle:tower"), false);
});

test("the Desktop RPC allowlist has no gentle:tower entry", () => {
	const commandRpc = readFileSync(new URL("../lib/desktop-command-rpc.ts", import.meta.url), "utf8");
	assert.equal(/["']gentle:tower["']/.test(commandRpc), false, "the Desktop RPC allowlist has no gentle:tower entry");
});

test("the package no longer registers gentle:tower because its file is gone", () => {
	assert.equal(existsSync(new URL("../extensions/gentle-tower.ts", import.meta.url)), false, "extensions/gentle-tower.ts must be deleted");
});

test("the package required paths no longer require the tower extension", () => {
	assert.equal(requiredPaths.includes("extensions/gentle-tower.ts"), false, "extensions/gentle-tower.ts is not required");
});

const TOWER_MODULES = [
	"tower-actions",
	"tower-hub",
	"tower-launch",
	"tower-open",
	"tower-presence",
	"tower-server",
	"tower-snapshot",
] as const;

test("the deleted tower modules, runtime modules and web app are gone", () => {
	for (const name of TOWER_MODULES) {
		assert.equal(existsSync(new URL(`../lib/${name}.ts`, import.meta.url)), false, `lib/${name}.ts must be deleted`);
		assert.equal(existsSync(new URL(`../runtime/${name}.mjs`, import.meta.url)), false, `runtime/${name}.mjs must be deleted`);
	}
	assert.equal(existsSync(new URL("../web/tower/", import.meta.url)), false, "web/tower/ must be deleted");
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

test("lib/ and extensions/ no longer import any tower module", () => {
	const specifiers = [
		...importSpecifiersIn(new URL("../lib/", import.meta.url)),
		...importSpecifiersIn(new URL("../extensions/", import.meta.url)),
	];
	const towerImport = /(?:^|\/)tower-(actions|hub|launch|open|presence|server|snapshot)(?:\.ts|\.mjs)?$/;
	const offenders = specifiers.filter((specifier) => towerImport.test(specifier));
	assert.deepEqual(offenders, [], "no tower module may be imported from lib/ or extensions/");
});

test("the user's design/herdr-gentle-shell artboards are untouched", () => {
	const artboardRoot = new URL("../design/herdr-gentle-shell/", import.meta.url);
	assert.equal(existsSync(artboardRoot), true, "design/herdr-gentle-shell/ must stay");
	for (const name of ["10-tower.html", "11-tower-painted.html"]) {
		assert.equal(existsSync(new URL(`../design/herdr-gentle-shell/${name}`, import.meta.url)), true, `${name} is project data and must stay`);
	}
});

test("the launcher that dispatched a standalone tower command is gone", () => {
	for (const path of ["bin/gentle-shell.mjs", "lib/gentle-shell-launcher.ts", "runtime/gentle-shell-launcher.mjs"]) {
		assert.equal(existsSync(new URL(`../${path}`, import.meta.url)), false, `${path} must be deleted with the launcher`);
	}
});

test("the package manifest no longer builds or ships the Tower web app", () => {
	const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	assert.equal(manifest.scripts?.["build:tower"], undefined, "no build:tower script");
	assert.equal(/\bbuild:tower\b/.test(manifest.scripts?.prepack ?? ""), false, "prepack must not build tower");
	assert.equal(/\bbuild:tower\b/.test(manifest.scripts?.prepublishOnly ?? ""), false, "prepublishOnly must not build tower");
	assert.equal((manifest.files ?? []).includes("web/tower/dist/"), false, "files must not ship web/tower/dist");
});

test("the main channel packs the Shell without building the Tower web app", () => {
	const mainChannel = readFileSync(new URL("../scripts/main-channel.mjs", import.meta.url), "utf8");
	assert.equal(/build:tower|main-shell-tower-build-failed|web\/tower\/dist/.test(mainChannel), false, "main-channel.mjs must not build Tower");
});

