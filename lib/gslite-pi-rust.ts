import { createHash, randomBytes } from "node:crypto";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadGentleAiAsset, extractGentleAiArchive } from "../scripts/gentle-ai-installer.mjs";

// The pinned pi-rust host for the standalone `gslite` command (see
// docs/standalone.md): provisioned into `<home>/runtime/pi-rust/<tag>` on first
// use, verified against the pinned archive SHA-256 before extraction and never
// resolved from the user's PATH.

export const PI_RUST_VERSION = "0.12.56";
export const PI_RUST_TAG = `v${PI_RUST_VERSION}`;
export const PI_RUST_RELEASE_BASE_URL = `https://github.com/yannelli/pi-rust/releases/download/${PI_RUST_TAG}/`;

export interface PiRustAsset {
	target: string;
	archive: string;
	sha256: string;
	binary: string;
}

function asset(target: string, extension: string, sha256: string, binary: string): PiRustAsset {
	return Object.freeze({ target, archive: `pi-${PI_RUST_TAG}-${target}.${extension}`, sha256, binary });
}

export const PI_RUST_ASSETS: Readonly<Record<string, PiRustAsset>> = Object.freeze({
	"win32/x64": asset("x86_64-pc-windows-msvc", "zip", "f87bdf6a76c708f5d811f88e5baf8433b240b4e0cec481043cdaca669d3a0534", "pi.exe"),
	"win32/arm64": asset("aarch64-pc-windows-msvc", "zip", "47eef06228dbc4af90c8a1f5dea18ed6131100acc1f860f230b2e6073089565a", "pi.exe"),
	"darwin/x64": asset("x86_64-apple-darwin", "tar.gz", "4993883e2a531ebe10aa520b03c308c8e73db842e3e91b01167b8300e570999e", "pi"),
	"darwin/arm64": asset("aarch64-apple-darwin", "tar.gz", "ca85c6b8096dc1732df7632903dff717eb6e21fac1be94c5b38397b39b8503cc", "pi"),
	"linux/x64": asset("x86_64-unknown-linux-musl", "tar.gz", "03376322ab6bfc0cf1a3e05683c73db46116246cac46e4a71a04c66d0a858248", "pi"),
	"linux/arm64": asset("aarch64-unknown-linux-musl", "tar.gz", "ac1fd81e30eed1ffb51b7e42c07846b1df8e906145ad277b3b73481c6d80bcc9", "pi"),
});

export function resolvePiRustAsset(platform: string = process.platform, arch: string = process.arch): PiRustAsset {
	const resolved = Object.hasOwn(PI_RUST_ASSETS, `${platform}/${arch}`) ? PI_RUST_ASSETS[`${platform}/${arch}`] : undefined;
	if (!resolved) {
		throw new Error(`unsupported pi-rust platform/architecture: ${platform}/${arch}; pi-rust ${PI_RUST_VERSION} is pinned for ${Object.keys(PI_RUST_ASSETS).join(", ")}`);
	}
	return resolved;
}

export function piRustAssetUrl(value: PiRustAsset): string {
	return `${PI_RUST_RELEASE_BASE_URL}${value.archive}`;
}

export function piRustInstallDir(runtimeDir: string): string {
	return join(runtimeDir, PI_RUST_TAG);
}

export interface EnsurePiRustOptions {
	runtimeDir: string;
	platform?: string;
	arch?: string;
	asset?: PiRustAsset;
	download?: (url: string, destination: string) => Promise<void>;
	extract?: (archive: string, destination: string) => Promise<void>;
	log?: (message: string) => void;
	tempRoot?: string;
}

interface PiRustManifest {
	version: string;
	target: string;
	asset: string;
	sha256: string;
}

function manifestFor(value: PiRustAsset): PiRustManifest {
	return { version: PI_RUST_VERSION, target: value.target, asset: value.archive, sha256: value.sha256 };
}

async function isRegularFile(path: string): Promise<boolean> {
	try {
		return (await lstat(path)).isFile();
	} catch {
		return false;
	}
}

async function installed(installDir: string, value: PiRustAsset): Promise<boolean> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(await readFile(join(installDir, "manifest.json"), "utf8"));
	} catch {
		return false;
	}
	const expected = manifestFor(value) as unknown as Record<string, unknown>;
	if (typeof parsed !== "object" || parsed === null) return false;
	const record = parsed as Record<string, unknown>;
	if (!Object.keys(expected).every((key) => record[key] === expected[key])) return false;
	return isRegularFile(join(installDir, value.binary));
}

async function sha256File(path: string): Promise<string> {
	return createHash("sha256").update(await readFile(path)).digest("hex");
}

// Exactly one regular file with the binary's name anywhere in the archive: the
// Windows archives nest pi.exe, and a link or duplicate is never trusted.
async function findBinary(directory: string, name: string): Promise<string> {
	const found: string[] = [];
	async function visit(current: string): Promise<void> {
		for (const entry of await readdir(current, { withFileTypes: true })) {
			const path = join(current, entry.name);
			if (entry.name === name) {
				if (!(await lstat(path)).isFile()) throw new Error(`pi-rust archive contains a non-regular ${name}`);
				found.push(path);
			} else if (entry.isDirectory()) await visit(path);
		}
	}
	await visit(directory);
	if (found.length !== 1) throw new Error(`pi-rust archive must contain exactly one regular ${name} (found ${found.length})`);
	return found[0];
}

// Stage next to the destination and rename, so a reader never sees a partial file.
async function placeAtomically(destination: string, write: (staged: string) => Promise<void>): Promise<void> {
	const staged = `${destination}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		await write(staged);
		await rename(staged, destination);
	} catch (error) {
		await rm(staged, { force: true });
		throw error;
	}
}

function wrap(stage: string, source: string, error: unknown): Error {
	const detail = error instanceof Error ? error.message : String(error);
	return new Error(`pi-rust ${PI_RUST_VERSION} ${stage} failed (${source}): ${detail}`, { cause: error });
}

export async function ensurePiRust(options: EnsurePiRustOptions): Promise<string> {
	const platform = options.platform ?? process.platform;
	const value = options.asset ?? resolvePiRustAsset(platform, options.arch ?? process.arch);
	const installDir = piRustInstallDir(options.runtimeDir);
	const binary = join(installDir, value.binary);
	if (await installed(installDir, value)) return binary;

	const download = options.download ?? ((url: string, destination: string) => downloadGentleAiAsset(url, destination));
	const extract = options.extract ?? extractGentleAiArchive;
	const url = piRustAssetUrl(value);
	options.log?.(`downloading pi-rust ${PI_RUST_VERSION} (${value.target}) from ${url}`);
	const temp = await mkdtemp(join(options.tempRoot ?? tmpdir(), "gslite-pi-rust-"));
	try {
		const archive = join(temp, value.archive);
		try {
			await download(url, archive);
		} catch (error) {
			throw wrap("download", url, error);
		}
		const actual = await sha256File(archive);
		if (actual !== value.sha256) {
			throw new Error(`pi-rust archive checksum mismatch for ${value.archive}: expected ${value.sha256}, got ${actual}`);
		}
		const extracted = join(temp, "extract");
		try {
			await extract(archive, extracted);
		} catch (error) {
			throw wrap("extraction", value.archive, error);
		}
		const source = await findBinary(extracted, value.binary);
		await mkdir(installDir, { recursive: true, mode: 0o700 });
		await placeAtomically(binary, async (staged) => {
			await copyFile(source, staged);
			if (platform !== "win32") await chmod(staged, 0o755);
		});
		await placeAtomically(join(installDir, "manifest.json"), (staged) => writeFile(staged, `${JSON.stringify(manifestFor(value), null, "\t")}\n`, { mode: 0o600 }));
		options.log?.(`pi-rust ${PI_RUST_VERSION} installed at ${binary}`);
		return binary;
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
}
