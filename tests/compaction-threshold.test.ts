import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readCompactionThreshold } from "../lib/compaction-threshold.ts";

// Issue #26: pi.getSettings() is a synchronous JS→host round trip. The footer
// digest calls readCompactionThreshold on every render pass, so the read must
// be memoized per (settings provider, model identity, window) and never repeat
// the host call when those inputs are unchanged.

const model = { provider: "probe", id: "offline" } as ExtensionContext["model"];

type SettingsPi = Parameters<typeof readCompactionThreshold>[0];
const settingsPi = (getSettings: () => unknown): SettingsPi => ({ getSettings: getSettings as SettingsPi["getSettings"] });

test("readCompactionThreshold reads settings once for the same model and window", () => {
	let reads = 0;
	const pi = settingsPi(() => {
		reads++;
		return { compaction: { reserveTokens: 8_000 } };
	});
	const first = readCompactionThreshold(pi, model, 100_000);
	const second = readCompactionThreshold(pi, model, 100_000);
	assert.equal(first, 92_000);
	assert.equal(second, 92_000);
	assert.equal(reads, 1);
});

test("readCompactionThreshold re-reads settings when the window changes", () => {
	let reads = 0;
	const pi = settingsPi(() => {
		reads++;
		return { compaction: { reserveTokens: 8_000 } };
	});
	assert.equal(readCompactionThreshold(pi, model, 100_000), 92_000);
	assert.equal(readCompactionThreshold(pi, model, 200_000), 192_000);
	assert.equal(reads, 2);
});

test("readCompactionThreshold re-reads settings when the model changes", () => {
	let reads = 0;
	const pi = settingsPi(() => {
		reads++;
		return { compaction: { reserveTokens: 8_000 } };
	});
	const other = { provider: "probe", id: "other" } as ExtensionContext["model"];
	assert.equal(readCompactionThreshold(pi, model, 100_000), 92_000);
	assert.equal(readCompactionThreshold(pi, other, 100_000), 92_000);
	assert.equal(reads, 2);
});

test("readCompactionThreshold still resolves disabled compaction and invalid settings", () => {
	const pi = settingsPi(() => ({ compaction: { enabled: false } }));
	assert.equal(readCompactionThreshold(pi, model, 100_000), "off");

	const invalid = settingsPi(() => ({ compaction: { reserveTokens: "bad" } }));
	assert.equal(readCompactionThreshold(invalid, model, 100_000), null);
});

test("readCompactionThreshold does not cache a throwing settings read", () => {
	let throws = true;
	const pi = settingsPi(() => {
		if (throws) throw new Error("transient");
		return { compaction: { reserveTokens: 8_000 } };
	});
	assert.equal(readCompactionThreshold(pi, model, 100_000), null);
	throws = false;
	assert.equal(readCompactionThreshold(pi, model, 100_000), 92_000);
});
