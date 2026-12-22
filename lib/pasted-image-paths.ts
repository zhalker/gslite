import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { sniffImageMimeType, type ClipboardImage } from "./clipboard-image.ts";

// Some terminals hand an image over as a path instead of clipboard bytes.
// Herdr does this for a terminal on another machine: the desktop app and
// `herdr --remote` write the clipboard image to a temp file there and paste
// its path (`herdr-paste-*.png`, `client-N-clipboard-*.png`). Dropping an image
// on a Herdr pane, or copying files in a file manager, arrives the same way:
// quoted paths. A paste made only of image paths becomes chips like a
// clipboard image, so the model sees the picture instead of a path string.

const MAX_PASTED_PATHS = 8;
const MAX_PASTED_BYTES = 64 * 1024 * 1024;
const IMAGE_PATH_EXTENSIONS = [".png", ".jpg", ".jpeg", ".webp", ".gif"];

export interface PastedImagePathOptions {
	/** Test seam: read a file's bytes. */
	readFile?(path: string): Uint8Array;
	/** Test seam: does a regular file exist at this path? */
	isFile?(path: string): boolean;
	/** Test seam: the home directory `~/` expands to. */
	home?: string;
	/** Test seam: the platform whose path rules apply. */
	platform?: NodeJS.Platform;
}

export interface PathTokenOptions {
	/**
	 * Windows paths: a backslash separates directories, so it is literal both
	 * bare and inside double quotes. Only the single-quote `'\''` escape stays.
	 */
	windows?: boolean;
}

/**
 * Whitespace-separated shell-like tokens. Herdr quotes each dropped file with
 * single quotes and escapes an embedded quote as `'\''`; terminals that paste
 * several files quote them the same way. Newlines separate tokens too.
 * Outside Windows a backslash escapes the next character, as in a shell.
 */
export function parsePathTokens(text: string, { windows = false }: PathTokenOptions = {}): string[] {
	const tokens: string[] = [];
	let current = "";
	let started = false;
	for (let index = 0; index < text.length; index += 1) {
		const char = text[index];
		if (/\s/.test(char)) {
			if (started) { tokens.push(current); current = ""; started = false; }
			continue;
		}
		started = true;
		if (char === "'") {
			// Close, escaped quote, reopen (`'\''`) is one literal quote.
			for (index += 1; index < text.length; index += 1) {
				if (text[index] !== "'") { current += text[index]; continue; }
				if (text[index + 1] === "\\" && text[index + 2] === "'" && text[index + 3] === "'") {
					current += "'";
					index += 3;
					continue;
				}
				break;
			}
			continue;
		}
		if (char === '"') {
			for (index += 1; index < text.length; index += 1) {
				if (!windows && text[index] === "\\" && (text[index + 1] === '"' || text[index + 1] === "\\")) { current += text[index + 1]; index += 1; continue; }
				if (text[index] === '"') break;
				current += text[index];
			}
			continue;
		}
		if (!windows && char === "\\" && index + 1 < text.length) { current += text[index + 1]; index += 1; continue; }
		current += char;
	}
	if (started) tokens.push(current);
	return tokens;
}

/** Absolute path for one token, or undefined when it cannot name a local file. */
function resolveToken(token: string, home: string, windows: boolean, remote: boolean): string | undefined {
	if (/[\u0000-\u001f\u007f]/.test(token)) return undefined;
	let path = token;
	if (path.startsWith("file://")) {
		try { path = decodeURIComponent(path.slice("file://".length)); } catch { return undefined; }
	}
	if (path === "~") path = home;
	else if (path.startsWith("~/")) path = `${home}${path.slice(1)}`;
	if (!windows) return posix.isAbsolute(path) ? path : undefined;
	// A UNC (`\\host\share`, `//host/share`) or device (`\\?\`, `\\.\`) root
	// can reach the network or a device; only the shell-style reading may name one.
	if (!remote && /^[\\/]{2}/.test(path)) return undefined;
	return win32.isAbsolute(path) ? path : undefined;
}

/**
 * Images from a paste whose entire text is image paths, in paste order.
 * Anything else — text, a sentence that mentions a path, a missing or
 * unsupported file — returns [] so Pi's own paste handler runs unchanged.
 */
export function readPastedImagePaths(text: string, options: PastedImagePathOptions = {}): ClipboardImage[] {
	const windows = (options.platform ?? process.platform) === "win32";
	const images = readTokens(parsePathTokens(text), options, windows, true);
	if (images.length > 0 || !windows) return images;
	// Windows terminals paste native paths whose backslashes the shell-style
	// reading consumes as escapes. Read them literally only when that reading
	// found nothing, so every paste accepted before keeps its meaning, and never
	// let this second reading reach a UNC or device path the first did not name.
	return readTokens(parsePathTokens(text, { windows: true }), options, windows, false);
}

function readTokens(tokens: string[], options: PastedImagePathOptions, windows: boolean, remote: boolean): ClipboardImage[] {
	if (tokens.length === 0 || tokens.length > MAX_PASTED_PATHS) return [];
	const home = options.home ?? homedir();
	const readFile = options.readFile ?? ((path: string) => readFileSync(path));
	const isFile = options.isFile ?? ((path: string) => {
		try {
			const stat = statSync(path);
			return stat.isFile() && stat.size > 0 && stat.size <= MAX_PASTED_BYTES;
		} catch { return false; }
	});
	const images: ClipboardImage[] = [];
	for (const token of tokens) {
		const path = resolveToken(token, home, windows, remote);
		if (!path || !IMAGE_PATH_EXTENSIONS.some((extension) => path.toLowerCase().endsWith(extension))) return [];
		if (!isFile(path)) return [];
		let bytes: Uint8Array;
		try { bytes = readFile(path); } catch { return []; }
		if (bytes.length === 0 || bytes.length > MAX_PASTED_BYTES) return [];
		// The extension only narrows the candidates; the bytes decide the type.
		const mimeType = sniffImageMimeType(bytes);
		if (!mimeType) return [];
		images.push({ bytes, mimeType });
	}
	return images;
}
