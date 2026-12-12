import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { COMMAND_PALETTE_CATALOG } from "../lib/command-palette-catalog.ts";
import { extensionCommandWorksOverRpc } from "../lib/desktop-command-rpc.ts";
import { GUIDE_STEPS } from "../lib/gentle-guide.ts";

test("the Vim prompt editing entry points are absent", () => {
	assert.equal(COMMAND_PALETTE_CATALOG.some((group) => group.items.some((item) => item.command === "gentle:vim")), false);
	assert.equal(extensionCommandWorksOverRpc("gentle:vim"), false);
	const rpcSource = readFileSync(new URL("../lib/desktop-command-rpc.ts", import.meta.url), "utf8");
	assert.doesNotMatch(rpcSource, /["']gentle:vim["']/);
	for (const step of GUIDE_STEPS) assert.doesNotMatch(step.body, /\bvim\b/i, `guide step ${step.id} must not mention Vim`);
	const shell = readFileSync(new URL("../extensions/gentle-shell.ts", import.meta.url), "utf8");
	assert.doesNotMatch(shell, /registerCommand\(\s*["'`]gentle:vim["'`]/);
	assert.doesNotMatch(shell, /resolveVimPolicy\(|writeVimPolicy\(|setVimPolicy\(vimPolicy\)/, "no startup, command or customize Vim policy wiring");
});

test("the Vim editor internals are absent", () => {
	for (const name of ["vim-policy", "vim-editor-adapter", "vim-normal-engine", "vim-operator-engine", "vim-visual-engine"]) {
		assert.equal(existsSync(new URL(`../lib/${name}.ts`, import.meta.url)), false, `lib/${name}.ts must be deleted`);
	}
	for (const dir of ["lib", "extensions"]) {
		for (const file of readdirSync(new URL(`../${dir}/`, import.meta.url))) {
			if (!file.endsWith(".ts")) continue;
			const source = readFileSync(new URL(`../${dir}/${file}`, import.meta.url), "utf8");
			assert.doesNotMatch(source, /from\s+["'][^"']*\/vim-[^"']*["']|import\(\s*["'][^"']*\/vim-[^"']*["']/, `${dir}/${file} must not import a vim-* module`);
		}
	}
	const shell = readFileSync(new URL("../extensions/gentle-shell.ts", import.meta.url), "utf8");
	assert.doesNotMatch(shell, /\b(vimPolicy|VimNormalEngine|resolveVimRuntime)\b/);
});
