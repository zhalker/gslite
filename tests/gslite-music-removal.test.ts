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

test("the residual music and uv provisioning symbols are absent from the installer scripts", () => {
	const bundled = read("scripts/bundled-install.mjs");
	for (const symbol of ["installMusicPlayer", "ensureUv", "uvExecutable", "musicEnvironment", "installedMusicPlayer", "MUSIC_PLAYER_ARCHIVE", "MUSIC_PYTHON", "MUSIC_MARKER", "musicSpec", "gentleStream", "uvDir", "uvPinVersion"]) {
		assert.equal(bundled.includes(symbol), false, `scripts/bundled-install.mjs still carries ${symbol}`);
	}
	assert.doesNotMatch(bundled, /gentle:music|gentle-stream|pyfluidsynth|\buv\b|\bmusic\b/, "scripts/bundled-install.mjs must not reference the music offer or uv");

	const downloads = read("scripts/installer-downloads.mjs");
	for (const symbol of ["uvPinVersion", "astral-sh/uv", 'name === "uv"']) {
		assert.equal(downloads.includes(symbol), false, `scripts/installer-downloads.mjs still carries ${symbol}`);
	}
	assert.doesNotMatch(downloads, /uv-\w+\.tar\.gz|uv\.version|uv\.redirectHosts/, "scripts/installer-downloads.mjs must not pin the uv release");
});

test("the retained download helpers and installer functions still exist", () => {
	const downloads = read("scripts/installer-downloads.mjs");
	for (const symbol of ["export function artifactFor", "export async function download", "export async function verifiedDownload", "export async function acquireGo", "export function installedGo", "export const engramPinVersion", "export const goPinVersion", "export function compatibleEngine", "export function nodeRequirementSatisfied", "export function pinnedPnpmCompatible"]) {
		assert.ok(downloads.includes(symbol), `scripts/installer-downloads.mjs must still export ${symbol}`);
	}
	const bundled = read("scripts/bundled-install.mjs");
	for (const symbol of ["export function prefixLayout", "export async function ensureRuntime", "export async function ensureEngram", "export async function installVersion", "export function distributionFiles", "export function pnpmEnvironment", "export function nodeExecutable", "export function engramExecutable", "export async function publishedPi", "export async function upgradeBundled"]) {
		assert.ok(bundled.includes(symbol), `scripts/bundled-install.mjs must still export ${symbol}`);
	}
});
