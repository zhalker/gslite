import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

test("the notification audio implementation is not shipped", () => {
	for (const path of ["lib/notification-service.ts", "lib/notification-audio.ts", "lib/notification-customize.ts", "lib/notification-ui.ts"]) {
		assert.equal(existsSync(new URL(`../${path}`, import.meta.url)), false, `${path} must not ship`);
	}
	assert.equal(existsSync(new URL("../lib/notification-policy.ts", import.meta.url)), true, "desktop config policy stays available");
});

test("no active source imports removed notification internals", () => {
	const removed = ["notification-service", "notification-scheduler", "notification-ui", "notification-customize", "notification-audio", "notification-pulse"];
	for (const dir of ["lib", "extensions"]) {
		for (const entry of readdirSync(new URL(`../${dir}/`, import.meta.url)).filter((name) => name.endsWith(".ts"))) {
			const text = readFileSync(new URL(`../${dir}/${entry}`, import.meta.url), "utf8");
			for (const name of removed) assert.doesNotMatch(text, new RegExp(`[./]${name}[\\w-]*(\\.ts)?["']`), `${dir}/${entry} must not import ${name}`);
		}
	}
});
