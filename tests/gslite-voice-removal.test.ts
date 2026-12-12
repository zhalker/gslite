import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { COMMAND_PALETTE_CATALOG } from "../lib/command-palette-catalog.ts";
import { GUIDE_STEPS } from "../lib/gentle-guide.ts";
import { requiredPaths } from "../scripts/verify-package-files.mjs";

test("the voice command and the Desktop voice bridge are absent", () => {
	for (const path of ["extensions/gentle-voice.ts", "lib/desktop-rpc-voice.ts"]) {
		assert.equal(existsSync(new URL(`../${path}`, import.meta.url)), false, `${path} must not ship`);
	}
	assert.equal(GUIDE_STEPS.some((step) => step.command === "gentle:voice"), false);
	assert.equal(COMMAND_PALETTE_CATALOG.some((group) => group.items.some((item) => item.command === "gentle:voice")), false);
	assert.deepEqual(requiredPaths.filter((path: string) => path.includes("voice")), []);
});

test("no active source imports a voice module", () => {
	for (const dir of ["lib", "extensions"]) {
		for (const entry of readdirSync(new URL(`../${dir}/`, import.meta.url)).filter((name) => name.endsWith(".ts"))) {
			const text = readFileSync(new URL(`../${dir}/${entry}`, import.meta.url), "utf8");
			assert.doesNotMatch(text, /[./](voice-[\w-]*|desktop-rpc-voice|gentle-voice)(\.ts)?["']/, `${dir}/${entry} must not import a voice module`);
		}
	}
});
