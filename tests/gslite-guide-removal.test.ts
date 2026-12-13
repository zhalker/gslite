import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import test from "node:test";

const root = new URL("../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");
const exists = (path: string) => existsSync(new URL(path, root));

test("the guided tour is gone", () => {
	for (const path of ["extensions/gentle-guide.ts", "lib/gentle-guide.ts", "tests/gentle-guide.test.ts"])
		assert.equal(exists(path), false, `${path} must stay deleted`);
});

test("nothing left registers the guide command or its banner reminder", () => {
	for (const path of ["extensions/gentle-guide.ts", "lib/gentle-guide.ts"]) {
		assert.equal(exists(path), false, `${path} carried the tour`);
	}
	const banner = read("extensions/startup-banner.ts");
	assert.equal(banner.includes("gentle:guide"), false, "the banner must not offer the tour");
	assert.equal(/GUIDE_REMINDER|GUIDE_COMMAND/.test(banner), false, "the banner must not keep a reminder for a command that no longer exists");
	const palette = read("lib/command-palette-catalog.ts");
	assert.equal(/gentle:guide|Guided tour/.test(palette), false, "the palette must not list the tour");
});

test("no source file imports the removed guide module", () => {
	const offenders: string[] = [];
	for (const dir of ["extensions", "lib", "scripts", "tests"]) {
		const folder = new URL(`../${dir}/`, import.meta.url);
		if (!existsSync(folder)) continue;
		for (const name of readdirSync(folder, { recursive: true }) as string[]) {
			if (!/\.(ts|mjs)$/.test(name)) continue;
			const path = `${dir}/${name.split("\\").join("/")}`;
			if (path === "tests/gslite-guide-removal.test.ts") continue;
			const source = read(path);
			if (/from "\.[./]*[^"]*gentle-guide(\.ts)?"/.test(source) || /GUIDE_STEPS/.test(source))
				offenders.push(path);
		}
	}
	assert.deepEqual(offenders, [], "no file may import the removed guide module");
});

test("the retained palette and banner still work", () => {
	const palette = read("lib/command-palette-catalog.ts");
	for (const command of ["gentle:agents", "gentle:jobs", "gentle:usage", "gentle:customize"])
		assert.ok(palette.includes(command), `the palette keeps ${command}`);
	const banner = read("extensions/startup-banner.ts");
	assert.match(banner, /export const PI_SUBCOMMANDS/, "the banner keeps the Pi subcommand list");
});
