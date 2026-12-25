import assert from "node:assert/strict";
import { posix, win32 } from "node:path";
import test from "node:test";
import {
	CHILD_PACKAGE_INJECTION_ENV,
	childPackageExtensionArgs,
	childPackageInjectionAppliesToCwd,
	encodeChildPackageInjection,
	parseChildPackageInjection,
} from "../lib/child-package-injection.ts";

const envWith = (value: string | undefined) => ({ [CHILD_PACKAGE_INJECTION_ENV]: value });

test("the env name follows the GENTLE_SHELL_* launcher naming", () => {
	assert.equal(CHILD_PACKAGE_INJECTION_ENV, "GENTLE_SHELL_CHILD_PACKAGE_INJECTION");
});

test("encode and parse round-trip both launcher shapes", () => {
	for (const value of [
		{ noExtensions: false, extensionPaths: ["/pkg"] },
		{ noExtensions: true, extensionPaths: ["/agent/npm/node_modules/other", "/agent/extensions/a.ts", "/pkg"] },
		{ noExtensions: true, extensionPaths: ["/opt/gslite/extensions", "builtin:mcp"], projectCwd: "/work/project" },
	]) {
		const encoded = encodeChildPackageInjection(value);
		assert.deepEqual(JSON.parse(encoded), { version: 1, ...value });
		assert.deepEqual(parseChildPackageInjection(envWith(encoded)), value);
	}
});

test("parse returns undefined when the value is absent or empty", () => {
	assert.equal(parseChildPackageInjection({}), undefined);
	assert.equal(parseChildPackageInjection(envWith(undefined)), undefined);
	assert.equal(parseChildPackageInjection(envWith("")), undefined);
});

test("parse rejects malformed values without throwing", () => {
	const rejected = [
		"{not json",
		"null",
		"[]",
		"42",
		JSON.stringify({ noExtensions: false, extensionPaths: ["/pkg"] }),
		JSON.stringify({ version: 2, noExtensions: false, extensionPaths: ["/pkg"] }),
		JSON.stringify({ version: "1", noExtensions: false, extensionPaths: ["/pkg"] }),
		JSON.stringify({ version: 1, extensionPaths: ["/pkg"] }),
		JSON.stringify({ version: 1, noExtensions: "false", extensionPaths: ["/pkg"] }),
		JSON.stringify({ version: 1, noExtensions: false }),
		JSON.stringify({ version: 1, noExtensions: false, extensionPaths: "/pkg" }),
		JSON.stringify({ version: 1, noExtensions: false, extensionPaths: [] }),
		JSON.stringify({ version: 1, noExtensions: false, extensionPaths: [42] }),
		JSON.stringify({ version: 1, noExtensions: false, extensionPaths: [null] }),
		JSON.stringify({ version: 1, noExtensions: false, extensionPaths: [""] }),
		JSON.stringify({ version: 1, noExtensions: false, extensionPaths: ["pkg"] }),
		JSON.stringify({ version: 1, noExtensions: true, extensionPaths: ["/pkg", "./extensions/a.ts"] }),
		JSON.stringify({ version: 1, noExtensions: true, extensionPaths: ["/pkg"], projectCwd: "" }),
		JSON.stringify({ version: 1, noExtensions: true, extensionPaths: ["/pkg"], projectCwd: "relative/project" }),
		JSON.stringify({ version: 1, noExtensions: true, extensionPaths: ["/pkg"], projectCwd: 42 }),
		JSON.stringify({ version: 1, noExtensions: true, extensionPaths: ["/pkg"], projectCwd: null }),
	];
	for (const value of rejected) {
		assert.doesNotThrow(() => parseChildPackageInjection(envWith(value)), value);
		assert.equal(parseChildPackageInjection(envWith(value)), undefined, value);
	}
});

test("projectCwd round-trips and checks absoluteness with the injected path flavor", () => {
	const posixEncoded = encodeChildPackageInjection({ noExtensions: true, extensionPaths: ["/pkg"], projectCwd: "/work/project" });
	assert.deepEqual(parseChildPackageInjection(envWith(posixEncoded)), { noExtensions: true, extensionPaths: ["/pkg"], projectCwd: "/work/project" });
	const windows = encodeChildPackageInjection({ noExtensions: true, extensionPaths: ["C:\\gslite\\extensions"], projectCwd: "C:\\work\\Project" });
	assert.deepEqual(parseChildPackageInjection(envWith(windows), win32), { noExtensions: true, extensionPaths: ["C:\\gslite\\extensions"], projectCwd: "C:\\work\\Project" });
	assert.equal(parseChildPackageInjection(envWith(windows), posix), undefined);
	const driveRelative = encodeChildPackageInjection({ noExtensions: true, extensionPaths: ["C:\\gslite\\extensions"], projectCwd: "C:work\\project" });
	assert.equal(parseChildPackageInjection(envWith(driveRelative), win32), undefined);
});

test("childPackageInjectionAppliesToCwd matches the checked project and ignores case only on Windows", () => {
	const injection = { noExtensions: true, extensionPaths: ["/pkg"], projectCwd: "C:\\Work\\Project" };
	assert.equal(childPackageInjectionAppliesToCwd(injection, "c:\\work\\project", win32, "win32"), true);
	assert.equal(childPackageInjectionAppliesToCwd(injection, "C:\\Work\\Other", win32, "win32"), false);
	const positional = { noExtensions: true, extensionPaths: ["/pkg"], projectCwd: "/Work/Project" };
	assert.equal(childPackageInjectionAppliesToCwd(positional, "/Work/Project", posix, "linux"), true);
	assert.equal(childPackageInjectionAppliesToCwd(positional, "/work/project", posix, "linux"), false);
	assert.equal(childPackageInjectionAppliesToCwd({ noExtensions: false, extensionPaths: ["/pkg"] }, "/any", posix, "linux"), true);
});

test("parse checks absoluteness with the injected path flavor, so Windows paths are accepted", () => {
	const windows = encodeChildPackageInjection({ noExtensions: false, extensionPaths: ["C:\\x\\gentle-pi"] });
	assert.deepEqual(parseChildPackageInjection(envWith(windows), win32), { noExtensions: false, extensionPaths: ["C:\\x\\gentle-pi"] });
	assert.equal(parseChildPackageInjection(envWith(windows), posix), undefined);
	const driveRelative = encodeChildPackageInjection({ noExtensions: false, extensionPaths: ["C:x"] });
	assert.equal(parseChildPackageInjection(envWith(driveRelative), win32), undefined);
});

// Issue #45: a linked takeover runs pi-rust with --no-extensions, so the
// launcher re-enables the enabled built-in extensions as `builtin:<name>`
// entries; children must receive them too, in the launcher's order.
test("parse accepts exact builtin:<name> entries beside absolute paths and keeps their order", () => {
	const value = { noExtensions: true, extensionPaths: ["/opt/gslite/extensions", "/agent/extensions", "builtin:llama.cpp", "builtin:codemode", "builtin:tool-search", "builtin:mcp"] };
	assert.deepEqual(parseChildPackageInjection(envWith(encodeChildPackageInjection(value))), value);
	const windows = { noExtensions: true, extensionPaths: ["C:\\gslite\\extensions", "builtin:mcp"] };
	assert.deepEqual(parseChildPackageInjection(envWith(encodeChildPackageInjection(windows)), win32), windows);
	assert.deepEqual(childPackageExtensionArgs(value), ["--no-extensions", "--extension", "/opt/gslite/extensions", "--extension", "/agent/extensions", "--extension", "builtin:llama.cpp", "--extension", "builtin:codemode", "--extension", "builtin:tool-search", "--extension", "builtin:mcp"]);
});

test("parse rejects malformed builtin entries and still rejects relative paths", () => {
	for (const entry of ["builtin:", "builtin:-x", "builtin:.x", "builtin:a/b", "builtin:a\\b", "builtin:../x", "builtin: mcp", "builtin:mcp ", " builtin:mcp", "Builtin:mcp", "builtin:mc p", "builtin", "builtin:a:b", "", "extensions", "./extensions"]) {
		const value = encodeChildPackageInjection({ noExtensions: true, extensionPaths: ["/opt/gslite/extensions", entry] });
		assert.equal(parseChildPackageInjection(envWith(value)), undefined, JSON.stringify(entry));
		assert.equal(parseChildPackageInjection(envWith(value), win32), undefined, `win32 ${JSON.stringify(entry)}`);
	}
});

test("childPackageExtensionArgs emits plain argv elements, with --no-extensions first for a takeover", () => {
	assert.deepEqual(childPackageExtensionArgs({ noExtensions: false, extensionPaths: ["/pkg"] }), ["--extension", "/pkg"]);
	assert.deepEqual(
		childPackageExtensionArgs({ noExtensions: true, extensionPaths: ["/other dir/pkg", "C:\\x y\\a.ts", "/pkg"] }),
		["--no-extensions", "--extension", "/other dir/pkg", "--extension", "C:\\x y\\a.ts", "--extension", "/pkg"],
	);
});
