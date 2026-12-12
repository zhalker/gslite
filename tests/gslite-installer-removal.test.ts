import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

const root = new URL("../", import.meta.url);
const exists = (path: string) => existsSync(new URL(path, root));
const read = (path: string) => readFileSync(new URL(path, root), "utf8");

// T6: the standalone installer, its updater, the main channel and the release
// distribution existed only to install and update the retired launcher. A
// Pi-managed install uses `pi install`, so these paths are gone for good.
const RETIRED = [
	"bin/engram-guard",
	"scripts/bundled-install.mjs",
	"scripts/bundled-wizard.mjs",
	"scripts/build-distribution.mjs",
	"scripts/installer-preflight.mjs",
	"scripts/installer-probes.mjs",
	"scripts/installer-runner.mjs",
	"scripts/installer-windows.mjs",
	"scripts/installer-windows-artifacts.json",
	"scripts/main-channel.mjs",
	"scripts/pi-update.mjs",
];

test("the standalone installer, updater and release distribution are gone", () => {
	for (const path of RETIRED) assert.equal(exists(path), false, `${path} must stay deleted`);
});

test("only the Engram pin survives of the installer downloads", () => {
	const downloads = read("scripts/installer-downloads.mjs");
	assert.match(downloads, /export const engramPinVersion = "/, "the retained Engram pin stays");
	for (const symbol of ["artifactFor", "acquireGo", "installedGo", "goPinVersion", "uvPinVersion", "launchWizard"])
		assert.equal(downloads.includes(`export function ${symbol}`) || downloads.includes(`export const ${symbol}`), false, `${symbol} belonged to the retired installer`);
});

test("the package scripts and the workflows never call a retired path", () => {
	const manifest = JSON.parse(read("package.json"));
	const scripts = Object.entries(manifest.scripts ?? {}) as Array<[string, string]>;
	for (const [name, command] of scripts)
		for (const path of RETIRED) assert.equal(command.includes(path), false, `package.json script ${name} calls ${path}`);
	const folder = new URL("../.github/workflows/", import.meta.url);
	for (const name of ["ci.yml", "publish.yml", "windows-session-bootstrap.yml"]) {
		const source = readFileSync(new URL(name, folder), "utf8");
		for (const path of RETIRED) assert.equal(source.includes(path), false, `${name} runs ${path}`);
	}
});

test("the release publishes the npm package and no standalone distribution", () => {
	const workflow = read(".github/workflows/publish.yml");
	assert.doesNotMatch(workflow, /^ {2}distribution(-verify|-assets)?:$/m, "the distribution jobs are retired");
	assert.doesNotMatch(workflow, /gslite-distribution|build-distribution\.mjs/, "nothing builds or uploads the standalone distribution");
	assert.match(workflow, /npm publish --provenance --access public/, "the npm publication stays");
});

test("a Pi-managed install still has what it needs", () => {
	for (const path of ["scripts/install-gentle-ai.mjs", "scripts/installer-downloads.mjs", "scripts/download-progress.mjs", "scripts/verify-package-files.mjs"])
		assert.equal(exists(path), true, `${path} must stay`);
	assert.match(read("package.json"), /"postinstall": "node scripts\/install-gentle-ai\.mjs"/, "postinstall installs the Gentle AI binary");
});
