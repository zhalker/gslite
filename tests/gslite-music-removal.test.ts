import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { GUIDE_STEPS } from "../lib/gentle-guide.ts";

const root = new URL("../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");

test("the music extension and its guide step are absent", () => {
	assert.equal(existsSync(new URL("../extensions/gentle-music.ts", import.meta.url)), false);
	assert.equal(GUIDE_STEPS.some((step) => step.command === "gentle:music"), false);
});

test("no installer module carries the music or uv provisioning any more", () => {
	for (const path of ["scripts/bundled-install.mjs", "scripts/bundled-wizard.mjs", "scripts/installer-runner.mjs"]) assert.equal(existsSync(new URL(`../${path}`, import.meta.url)), false, `${path} is retired`);
	const downloads = read("scripts/installer-downloads.mjs");
	for (const symbol of ["uvPinVersion", "astral-sh/uv", 'name === "uv"']) {
		assert.equal(downloads.includes(symbol), false, `scripts/installer-downloads.mjs still carries ${symbol}`);
	}
	assert.doesNotMatch(downloads, /uv-\w+\.tar\.gz|uv\.version|uv\.redirectHosts/, "scripts/installer-downloads.mjs must not pin the uv release");
});

test("the retained installer module still exports the Engram pin", () => {
	const downloads = read("scripts/installer-downloads.mjs");
	assert.ok(downloads.includes("export const engramPinVersion"), "scripts/installer-downloads.mjs must still export engramPinVersion");
	assert.doesNotMatch(downloads, /export function artifactFor|export async function download\b/, "the standalone download machinery is retired");
});
