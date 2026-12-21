import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadGentleAiAsset, extractGentleAiArchive } from "../scripts/gentle-ai-installer.mjs";

// The pinned pi-rust host for the standalone `gslite` command (see
// docs/standalone.md): provisioned into `<home>/runtime/pi-rust/<tag>` on first
// use, verified against the pinned archive SHA-256 before extraction and never
// resolved from the user's PATH.

export const PI_RUST_VERSION = "0.12.77";
export const PI_RUST_TAG = `v${PI_RUST_VERSION}`;
export const PI_RUST_RELEASES_BASE_URL = "https://github.com/yannelli/pi-rust/releases";
export const PI_RUST_RELEASE_BASE_URL = `${PI_RUST_RELEASES_BASE_URL}/download/${PI_RUST_TAG}/`;
export const PI_RUST_RELEASES_API_URL = "https://api.github.com/repos/yannelli/pi-rust/releases/latest";
export const PI_RUST_ACTIVE_FILE = "current.json";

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
	"win32/x64": asset("x86_64-pc-windows-msvc", "zip", "d884dd3d0da6cc726725f453bd60723a3ccbc54a097ccd53c0a9bd30d9701d6a", "pi.exe"),
	"win32/arm64": asset("aarch64-pc-windows-msvc", "zip", "1d20581283a3c13f193bc0a396c55564916b58020e1b74e242b47d93e25e853a", "pi.exe"),
	"darwin/x64": asset("x86_64-apple-darwin", "tar.gz", "bd80251293e8cc4f868c9419607193b9b15e9b03f7940910b360e856067d74be", "pi"),
	"darwin/arm64": asset("aarch64-apple-darwin", "tar.gz", "ce36959468dd43d9ee44b0ef9d3a189b9c3c316d2d6e6eb187f4d21805da746a", "pi"),
	"linux/x64": asset("x86_64-unknown-linux-musl", "tar.gz", "2526af5c476e316aaff9bab6aca44db558b05e0cc560f062972c4470a6ca7a6c", "pi"),
	"linux/arm64": asset("aarch64-unknown-linux-musl", "tar.gz", "abeead8268f632eff9adc6bbca7f95521c3b19bd027163cc88d4409881db7dca", "pi"),
});

export function resolvePiRustAsset(platform: string = process.platform, arch: string = process.arch): PiRustAsset {
	const resolved = Object.hasOwn(PI_RUST_ASSETS, `${platform}/${arch}`) ? PI_RUST_ASSETS[`${platform}/${arch}`] : undefined;
	if (!resolved) {
		throw new Error(`unsupported pi-rust platform/architecture: ${platform}/${arch}; pi-rust ${PI_RUST_VERSION} is pinned for ${Object.keys(PI_RUST_ASSETS).join(", ")}`);
	}
	return resolved;
}

export function normalizePiRustVersion(input: string): string {
	const value = input.trim().replace(/^v/, "");
	if (!/^[0-9A-Za-z][0-9A-Za-z._+-]*$/.test(value)) {
		throw new Error(`invalid pi-rust version: ${JSON.stringify(input)}`);
	}
	return value;
}

export function piRustReleaseBaseUrl(version: string = PI_RUST_VERSION): string {
	return `${PI_RUST_RELEASES_BASE_URL}/download/v${normalizePiRustVersion(version)}/`;
}

export function piRustAssetUrl(value: PiRustAsset, version: string = PI_RUST_VERSION): string {
	return `${piRustReleaseBaseUrl(version)}${value.archive}`;
}

export function piRustInstallDir(runtimeDir: string, version: string = PI_RUST_VERSION): string {
	return join(runtimeDir, `v${normalizePiRustVersion(version)}`);
}

export function piRustBinaryPath(runtimeDir: string, platform: string = process.platform, version: string = PI_RUST_VERSION): string {
	return join(piRustInstallDir(runtimeDir, version), platform === "win32" ? "pi.exe" : "pi");
}

export function parsePiRustChecksums(text: string, archiveName: string): string {
	for (const line of text.split(/\r?\n/)) {
		const match = /^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/.exec(line.trim());
		if (match && match[2] === archiveName) return match[1].toLowerCase();
	}
	throw new Error(`pi-rust SHA256SUMS has no entry for ${archiveName}`);
}

function assetForVersion(version: string, platform: string, arch: string): PiRustAsset {
	const pinned = resolvePiRustAsset(platform, arch);
	const extension = pinned.archive.endsWith(".zip") ? "zip" : "tar.gz";
	return {
		target: pinned.target,
		archive: `pi-v${version}-${pinned.target}.${extension}`,
		sha256: "",
		binary: pinned.binary,
	};
}

export interface EnsurePiRustOptions {
	runtimeDir: string;
	version?: string;
	platform?: string;
	arch?: string;
	asset?: PiRustAsset;
	download?: (url: string, destination: string) => Promise<void>;
	extract?: (archive: string, destination: string) => Promise<void>;
	log?: (message: string) => void;
	tempRoot?: string;
}

export interface PiRustUpgradeOptions extends EnsurePiRustOptions {
	version?: string;
	releasesApiUrl?: string;
	fetchText?: (url: string) => Promise<string>;
}

export interface PiRustUpgradeResult {
	version: string;
	previousVersion?: string;
	binaryPath: string;
	changed: boolean;
}

interface PiRustManifest {
	version: string;
	target: string;
	asset: string;
	sha256: string;
}

function manifestFor(value: PiRustAsset, version: string): PiRustManifest {
	return { version, target: value.target, asset: value.archive, sha256: value.sha256 };
}

async function isRegularFile(path: string): Promise<boolean> {
	try {
		return (await lstat(path)).isFile();
	} catch {
		return false;
	}
}

async function isRunnableBinary(path: string, platform: string = process.platform): Promise<boolean> {
	if (!(await isRegularFile(path))) return false;
	if (platform === "win32") return true;
	try {
		await access(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

async function installed(installDir: string, value: PiRustAsset, version: string, platform: string): Promise<boolean> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(await readFile(join(installDir, "manifest.json"), "utf8"));
	} catch {
		return false;
	}
	const expected = manifestFor(value, version) as unknown as Record<string, unknown>;
	if (typeof parsed !== "object" || parsed === null) return false;
	const record = parsed as Record<string, unknown>;
	if (!Object.keys(expected).every((key) => record[key] === expected[key])) return false;
	return isRunnableBinary(join(installDir, value.binary), platform);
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

function wrap(version: string, stage: string, source: string, error: unknown): Error {
	const detail = error instanceof Error ? error.message : String(error);
	return new Error(`pi-rust ${version} ${stage} failed (${source}): ${detail}`, { cause: error });
}

export async function readActivePiRustVersion(runtimeDir: string): Promise<string | undefined> {
	try {
		const parsed = JSON.parse(await readFile(join(runtimeDir, PI_RUST_ACTIVE_FILE), "utf8"));
		if (typeof parsed !== "object" || parsed === null || typeof (parsed as Record<string, unknown>).version !== "string") return undefined;
		return normalizePiRustVersion((parsed as Record<string, string>).version);
	} catch {
		return undefined;
	}
}

export async function writeActivePiRustVersion(runtimeDir: string, version: string): Promise<void> {
	const normalized = normalizePiRustVersion(version);
	await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
	await placeAtomically(join(runtimeDir, PI_RUST_ACTIVE_FILE), (staged) =>
		writeFile(staged, `${JSON.stringify({ version: normalized }, null, "\t")}\n`, { mode: 0o600 }));
}

export async function installedPiRustPath(
	runtimeDir: string,
	version: string,
	platform: string = process.platform,
	arch: string = process.arch,
): Promise<string | undefined> {
	let normalized: string;
	let expected: PiRustAsset;
	try {
		normalized = normalizePiRustVersion(version);
		expected = assetForVersion(normalized, platform, arch);
	} catch {
		return undefined;
	}
	const installDir = piRustInstallDir(runtimeDir, normalized);
	const binary = join(installDir, expected.binary);
	if (!(await isRunnableBinary(binary, platform))) return undefined;
	try {
		const parsed = JSON.parse(await readFile(join(installDir, "manifest.json"), "utf8")) as Record<string, unknown>;
		if (parsed.version !== normalized || parsed.target !== expected.target || parsed.asset !== expected.archive) return undefined;
	} catch {
		return undefined;
	}
	return binary;
}

interface ProvisionedPiRust {
	binaryPath: string;
	changed: boolean;
}

async function provisionPiRust(options: EnsurePiRustOptions): Promise<ProvisionedPiRust> {
	const platform = options.platform ?? process.platform;
	const version = normalizePiRustVersion(options.version ?? PI_RUST_VERSION);
	const value = options.asset ?? (version === PI_RUST_VERSION ? resolvePiRustAsset(platform, options.arch ?? process.arch) : undefined);
	if (!value) throw new Error(`pi-rust ${version} has no pinned asset; upgrade it from its release SHA256SUMS`);
	const installDir = piRustInstallDir(options.runtimeDir, version);
	const binary = join(installDir, value.binary);
	if (await installed(installDir, value, version, platform)) return { binaryPath: binary, changed: false };

	const download = options.download ?? ((url: string, destination: string) => downloadGentleAiAsset(url, destination));
	const extract = options.extract ?? extractGentleAiArchive;
	const url = piRustAssetUrl(value, version);
	options.log?.(`downloading pi-rust ${version} (${value.target}) from ${url}`);
	const temp = await mkdtemp(join(options.tempRoot ?? tmpdir(), "gslite-pi-rust-"));
	try {
		const archive = join(temp, value.archive);
		try {
			await download(url, archive);
		} catch (error) {
			throw wrap(version, "download", url, error);
		}
		const actual = await sha256File(archive);
		if (actual !== value.sha256) {
			throw new Error(`pi-rust archive checksum mismatch for ${value.archive}: expected ${value.sha256}, got ${actual}`);
		}
		const extracted = join(temp, "extract");
		try {
			await extract(archive, extracted);
		} catch (error) {
			throw wrap(version, "extraction", value.archive, error);
		}
		const source = await findBinary(extracted, value.binary);
		await mkdir(installDir, { recursive: true, mode: 0o700 });
		await placeAtomically(binary, async (staged) => {
			await copyFile(source, staged);
			if (platform !== "win32") await chmod(staged, 0o755);
		});
		await placeAtomically(join(installDir, "manifest.json"), (staged) => writeFile(staged, `${JSON.stringify(manifestFor(value, version), null, "\t")}\n`, { mode: 0o600 }));
		options.log?.(`pi-rust ${version} installed at ${binary}`);
		return { binaryPath: binary, changed: true };
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
}

export async function ensurePiRust(options: EnsurePiRustOptions): Promise<string> {
	return (await provisionPiRust(options)).binaryPath;
}

export interface PiRustRuntimeSelection {
	version: string;
	binaryPath?: string;
	invalidActiveVersion?: string;
}

export async function selectPiRustRuntime(
	runtimeDir: string,
	platform: string = process.platform,
	arch: string = process.arch,
): Promise<PiRustRuntimeSelection> {
	const active = await readActivePiRustVersion(runtimeDir);
	if (active !== undefined && active !== PI_RUST_VERSION) {
		const binaryPath = await installedPiRustPath(runtimeDir, active, platform, arch);
		if (binaryPath !== undefined) return { version: active, binaryPath };
		return { version: PI_RUST_VERSION, invalidActiveVersion: active };
	}
	return { version: PI_RUST_VERSION };
}

export async function ensureActivePiRust(options: EnsurePiRustOptions): Promise<string> {
	const platform = options.platform ?? process.platform;
	const arch = options.arch ?? process.arch;
	if (options.version === undefined) {
		const selection = await selectPiRustRuntime(options.runtimeDir, platform, arch);
		if (selection.binaryPath !== undefined) return selection.binaryPath;
		if (selection.invalidActiveVersion !== undefined) {
			options.log?.(`active pi-rust v${selection.invalidActiveVersion} is missing or invalid; falling back to pinned v${PI_RUST_VERSION}`);
		}
	}
	return ensurePiRust(options);
}

export async function upgradePiRust(options: PiRustUpgradeOptions): Promise<PiRustUpgradeResult> {
	const platform = options.platform ?? process.platform;
	const arch = options.arch ?? process.arch;
	const previousVersion = await readActivePiRustVersion(options.runtimeDir);
	const fetchText = options.fetchText ?? (async (url: string) => {
		const temp = await mkdtemp(join(options.tempRoot ?? tmpdir(), "gslite-pi-rust-meta-"));
		try {
			const destination = join(temp, "response");
			if (options.download) await options.download(url, destination);
			else await downloadGentleAiAsset(url, destination);
			return await readFile(destination, "utf8");
		} catch (error) {
			throw wrap("latest", "request", url, error);
		} finally {
			await rm(temp, { recursive: true, force: true });
		}
	});

	let version: string;
	if (options.version !== undefined) {
		version = normalizePiRustVersion(options.version);
	} else {
		const url = options.releasesApiUrl ?? PI_RUST_RELEASES_API_URL;
		const body = await fetchText(url);
		let tag: unknown;
		try {
			tag = (JSON.parse(body) as { tag_name?: unknown }).tag_name;
		} catch (error) {
			throw wrap("latest", "release lookup", url, error);
		}
		if (typeof tag !== "string" || tag.length === 0) throw new Error(`pi-rust release lookup failed (${url}): response has no tag_name`);
		version = normalizePiRustVersion(tag);
	}

	let asset: PiRustAsset;
	if (version === PI_RUST_VERSION) {
		asset = resolvePiRustAsset(platform, arch);
	} else {
		const base = assetForVersion(version, platform, arch);
		const sums = await fetchText(`${piRustReleaseBaseUrl(version)}SHA256SUMS`);
		asset = { ...base, sha256: parsePiRustChecksums(sums, base.archive) };
	}
	const installedNow = await provisionPiRust({ ...options, version, asset, platform, arch });
	await writeActivePiRustVersion(options.runtimeDir, version);
	return { version, previousVersion, binaryPath: installedNow.binaryPath, changed: installedNow.changed || previousVersion !== version };
}
