import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePathTokens, readPastedImagePaths } from "../lib/pasted-image-paths.ts";

// Herdr hands a clipboard image to a terminal on another machine as a temp-file
// path, and dropped or file-manager-copied images arrive as quoted paths. Those
// pastes must become chips instead of text.

const PNG_2X1 = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
	0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
	0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x01,
	0x08, 0x06, 0x00, 0x00, 0x00,
]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x20, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);

type Files = Record<string, Uint8Array>;

function filesystem(files: Files, home = "/home/devel") {
	return {
		home,
		readFile: (path: string) => {
			const bytes = files[path];
			if (!bytes) throw new Error(`ENOENT: ${path}`);
			return bytes;
		},
		isFile: (path: string) => path in files,
	};
}

test("a bare image path from Herdr's clipboard bridge becomes an image", () => {
	const options = filesystem({ "/tmp/client-1-clipboard-99.png": PNG_2X1 });
	assert.deepEqual(
		readPastedImagePaths("/tmp/client-1-clipboard-99.png", options).map((image) => image.mimeType),
		["image/png"],
	);
});

test("Herdr's quoted paths keep spaces and become one chip per file", () => {
	const options = filesystem({
		"/tmp/herdr paste/a.png": PNG_2X1,
		"/tmp/herdr paste/b.jpg": JPEG,
	});
	const images = readPastedImagePaths("'/tmp/herdr paste/a.png' '/tmp/herdr paste/b.jpg' ", options);
	assert.deepEqual(images.map((image) => image.mimeType), ["image/png", "image/jpeg"]);
});

test("an escaped quote inside a quoted path stays part of the name", () => {
	const options = filesystem({ "/tmp/it's/one.gif": GIF });
	assert.deepEqual(readPastedImagePaths("'/tmp/it'\\''s/one.gif'", options).map((image) => image.mimeType), ["image/gif"]);
});

test("newline-separated paths, ~ and file:// URLs resolve", () => {
	const options = filesystem({
		"/home/devel/shot.webp": WEBP,
		"/tmp/other.png": PNG_2X1,
	});
	const pasted = `${"/tmp/other.png"}\n~/shot.webp`;
	assert.deepEqual(readPastedImagePaths(pasted, options).map((image) => image.mimeType), ["image/png", "image/webp"]);
	assert.deepEqual(
		readPastedImagePaths("file:///tmp/other.png", options).map((image) => image.mimeType),
		["image/png"],
	);
});

test("text, a sentence mentioning a path, or a mix with it stays Pi's paste", () => {
	const options = filesystem({ "/tmp/shot.png": PNG_2X1 });
	assert.deepEqual(readPastedImagePaths("", options), []);
	assert.deepEqual(readPastedImagePaths("look at /tmp/shot.png please", options), []);
	assert.deepEqual(readPastedImagePaths("/tmp/shot.png and more", options), []);
	assert.deepEqual(readPastedImagePaths("/tmp/shot.png\n/tmp/missing.png", options), []);
});

test("missing files, non-image extensions and foreign bytes are not images", () => {
	const notAnImage = new Uint8Array([0x00, 0x01, 0x02, 0x03]);
	const options = filesystem({
		"/tmp/missing.png": PNG_2X1,
		"/tmp/notes.txt": PNG_2X1,
		"/tmp/fake.png": notAnImage,
		"relative/shot.png": PNG_2X1,
	});
	assert.deepEqual(readPastedImagePaths("/tmp/absent.png", options), []);
	assert.deepEqual(readPastedImagePaths("/tmp/notes.txt", options), []);
	assert.deepEqual(readPastedImagePaths("/tmp/fake.png", options), []);
	assert.deepEqual(readPastedImagePaths("relative/shot.png", options), []);
});

test("a paste of more than eight paths stays Pi's paste", () => {
	const files: Files = {};
	const tokens: string[] = [];
	for (let index = 0; index < 9; index += 1) {
		files[`/tmp/${index}.png`] = PNG_2X1;
		tokens.push(`/tmp/${index}.png`);
	}
	assert.deepEqual(readPastedImagePaths(tokens.join(" "), filesystem(files)), []);
	assert.equal(readPastedImagePaths(tokens.slice(0, 8).join(" "), filesystem(files)).length, 8);
});

test("token parsing handles single quotes, double quotes, escapes and newlines", () => {
	assert.deepEqual(parsePathTokens("'a b.png' \"c d.png\" e\\ f.png"), ["a b.png", "c d.png", "e f.png"]);
	assert.deepEqual(parsePathTokens("\n/tmp/a.png\n\n/tmp/b.png\r\n"), ["/tmp/a.png", "/tmp/b.png"]);
	assert.deepEqual(parsePathTokens("'/tmp/it'\\''s.png'"), ["/tmp/it's.png"]);
});

// Windows terminals paste native paths: backslashes separate directories, so on
// Windows a backslash is part of the path, never an escape.

function windowsFilesystem(files: Files) {
	const checked: string[] = [];
	const base = filesystem(files, "C:\\Users\\devel");
	return { checked, options: { ...base, platform: "win32" as const, isFile: (path: string) => { checked.push(path); return base.isFile(path); } } };
}

test("a bare Windows temp-file path keeps its backslashes and becomes an image", () => {
	const path = "C:\\Users\\devel\\AppData\\Local\\Temp\\gentle-paste-1\\herdr-paste-1.png";
	const { options, checked } = windowsFilesystem({ [path]: PNG_2X1 });
	assert.deepEqual(readPastedImagePaths(`${path}\n`, options).map((image) => image.mimeType), ["image/png"]);
	assert.deepEqual(checked, [path]);
});

test("quoted Windows paths keep spaces and backslashes, one chip per file", () => {
	const first = "C:\\Users\\devel\\My Pictures\\a.png";
	const second = "D:\\drop\\it's\\b.jpg";
	const { options } = windowsFilesystem({ [first]: PNG_2X1, [second]: JPEG });
	assert.deepEqual(
		readPastedImagePaths(`"${first}" '${second.replace("'", "'\\''")}'`, options).map((image) => image.mimeType),
		["image/png", "image/jpeg"],
	);
});

// UNC and device paths are only mocked here: isFile records the path and no
// test touches the network or a device.

test("Windows UNC and device paths that the shell-style reading named still resolve unchanged", () => {
	const unc = "\\\\srv\\share\\a.png";
	const rooted = "\\srv\\share\\a.png";
	const device = "\\\\?\\C:\\a.png";
	const cases: Array<[string, string]> = [
		[`'${unc}'`, unc],
		["\"\\\\\\\\srv\\\\share\\\\a.png\"", unc],
		[`"${unc}"`, rooted],
		["//srv/share/a.png", "//srv/share/a.png"],
		["file:////srv/share/a.png", "//srv/share/a.png"],
		[`'${device}'`, device],
	];
	for (const [pasted, path] of cases) {
		const { options, checked } = windowsFilesystem({ [path]: PNG_2X1 });
		assert.deepEqual(readPastedImagePaths(pasted, options).map((image) => image.mimeType), ["image/png"], pasted);
		assert.deepEqual(checked, [path], pasted);
	}
});

test("bare backslash UNC and device pastes still never reach a UNC or device path", () => {
	const cases: Array<[string, string]> = [
		["\\\\srv\\share\\a.png", "\\srvsharea.png"],
		["\\\\?\\C:\\a.png", "\\?C:a.png"],
		["\\\\.\\C:\\a.png", "\\.C:a.png"],
		["file://\\\\srv\\share\\a.png", "\\srvsharea.png"],
	];
	for (const [pasted, shellStyle] of cases) {
		const literal = parsePathTokens(pasted, { windows: true })[0].replace(/^file:\/\//, "");
		const { options, checked } = windowsFilesystem({ [literal]: PNG_2X1 });
		assert.deepEqual(readPastedImagePaths(pasted, options), [], pasted);
		// Only the local rooted path the shell-style reading always produced is checked.
		assert.deepEqual(checked, [shellStyle], pasted);
	}
});

test("a Windows paste the shell-style reading accepts keeps that meaning", () => {
	const shellStyle = "C:\\My Pictures\\a.png";
	const { options, checked } = windowsFilesystem({ [shellStyle]: PNG_2X1, "C:\\My Pictures\\\\a.png": JPEG });
	assert.deepEqual(readPastedImagePaths("\"C:\\My Pictures\\\\a.png\"", options).map((image) => image.mimeType), ["image/png"]);
	assert.deepEqual(checked, [shellStyle]);
});

test("Windows relative, drive-relative and control-character paths stay Pi's paste", () => {
	const { options, checked } = windowsFilesystem({
		"shots\\a.png": PNG_2X1,
		"C:a.png": PNG_2X1,
		"C:\\a\u0007.png": PNG_2X1,
		"C:\\shot.png": PNG_2X1,
	});
	assert.deepEqual(readPastedImagePaths("shots\\a.png", options), []);
	assert.deepEqual(readPastedImagePaths("C:a.png", options), []);
	assert.deepEqual(readPastedImagePaths("\"C:\\a\u0007.png\"", options), []);
	assert.deepEqual(readPastedImagePaths("look at C:\\shot.png", options), []);
	assert.deepEqual(checked, []);
});

test("on POSIX a backslash still escapes and a drive path is not absolute", () => {
	const options = { ...filesystem({ "/tmp/e f.png": PNG_2X1, "C:\\shot.png": PNG_2X1 }), platform: "linux" as const };
	assert.deepEqual(readPastedImagePaths("/tmp/e\\ f.png", options).map((image) => image.mimeType), ["image/png"]);
	assert.deepEqual(readPastedImagePaths("C:\\shot.png", options), []);
	assert.deepEqual(readPastedImagePaths("\"/tmp/e f.png\"", options).map((image) => image.mimeType), ["image/png"]);
});

test("Windows token parsing keeps backslashes literal outside the '\\'' quote escape", () => {
	assert.deepEqual(
		parsePathTokens("C:\\a\\b.png \"C:\\c d\\e.png\" '\\\\host\\it'\\''s.png'", { windows: true }),
		["C:\\a\\b.png", "C:\\c d\\e.png", "\\\\host\\it's.png"],
	);
});

test("a paste of more than eight Windows paths stays Pi's paste", () => {
	const files: Files = {};
	const tokens: string[] = [];
	for (let index = 0; index < 9; index += 1) {
		files[`C:\\t\\${index}.png`] = PNG_2X1;
		tokens.push(`C:\\t\\${index}.png`);
	}
	assert.deepEqual(readPastedImagePaths(tokens.join(" "), windowsFilesystem(files).options), []);
	assert.equal(readPastedImagePaths(tokens.slice(0, 8).join(" "), windowsFilesystem(files).options).length, 8);
});

test("an oversized file is rejected before its bytes are read", () => {
	// A sparse file keeps this cheap while still exceeding the 64 MiB cap.
	const directory = mkdtempSync(join(tmpdir(), "gentle-pasted-path-"));
	const path = join(directory, "huge.png");
	writeFileSync(path, PNG_2X1);
	truncateSync(path, 64 * 1024 * 1024 + 1);
	assert.deepEqual(readPastedImagePaths(path, {}), []);
	rmSync(directory, { recursive: true, force: true });
});
