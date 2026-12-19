import { validateCandidateSpec } from "./gslite-bundled-adapter.ts";
import {
	GENTLE_AI_REPOSITORY,
	GSLITE_GITHUB_RELEASE_URL,
	GSLITE_NPM_LATEST_URL,
	GSLITE_PACKAGE_NAME,
	GSLITE_REPOSITORY,
	resolveGithubMainCommit,
	resolveLatestGsliteRelease,
	type GsliteReleaseTarget,
	type UpgradeFetchText,
} from "./gslite-upgrade.ts";

/**
 * Read-only target metadata for a GSLite bundled candidate (prerequisite of T5/T6).
 * It answers "which immutable candidate spec and exact version would an upgrade
 * stage?" and nothing else: no install, no process, no filesystem, no PATH, no
 * channel file, no CLI wiring. The result feeds withBundledStageOperations
 * (lib/gslite-bundled-adapter.ts), whose validateCandidateSpec accepts it.
 *
 * Network access is the injected BundledFetch. Contract for that fetch: it must
 * not follow redirects silently (report `redirected: true`, or resolve with the
 * 3xx status), it resolves for every HTTP response and rejects only when no
 * response was obtained (transport failure, timeout). Timeouts and TLS belong to
 * it. strictFetchText wraps it: only https://registry.npmjs.org and
 * https://api.github.com, canonical URLs (no credentials, fragment, port or dot
 * segments), exactly one request per URL asked for, status 200, the same final
 * URL, not redirected, and a body of at most MAX_BODY_CHARS.
 *
 * Boundaries:
 * - "unavailable": the fetch rejected, or the server answered 4xx/5xx.
 * - "rejected": any other answer that is not an unredirected 200 from the
 *   requested URL, or an oversized/invalid envelope. A rejection stops the whole
 *   resolution: every later request fails with the same error without fetching.
 *
 * Release channel: the established resolveLatestGsliteRelease picks the source
 * (npm latest, else the GitHub latest release tag, else the GitHub main commit).
 * Its fallback is kept only for genuinely unavailable metadata, and every source
 * that was skipped is recorded in `fallbacks`. A skipped source that answered
 * (malformed JSON, no stable version, an unusable tag) or was rejected fails the
 * resolution closed instead of becoming a fallback.
 * - npm: the immutable version document `/@zhalker%2Fgslite/<version>` must name
 *   @zhalker/gslite with that exact version. Spec `@zhalker/gslite@<version>`.
 * - GitHub release tag: `git/ref/tags/<tag>` (exact ref, never a branch), with
 *   annotated tags dereferenced through `git/tags/<sha>` (bounded), gives a
 *   commit; package.json is then read through the contents API at that commit
 *   only, never at a branch or tag. The tag must be `<version>` or `v<version>`.
 *   Spec `github:zhalker/gslite#<commit>`.
 * - GitHub main fallback: the main commit, then package.json at that commit.
 *
 * Main channel: the GSLite and Gentle AI main commits are resolved separately and
 * the GSLite manifest is read at the GSLite commit. The result is explicitly
 * `status: "incomplete"` with `gentleAiBuild: "not-implemented"`: a main upgrade
 * must not be staged or activated from it until the Gentle AI main build is
 * implemented in the bundled path.
 *
 * Limits (no stronger claim is made):
 * - No cryptographic authentication of any source. Trust in these answers is the
 *   TLS of the injected fetch plus the strict shape checks here.
 * - No tarball digest or integrity check. The npm version document and the GitHub
 *   manifest are metadata; the bytes a package manager later fetches for the spec
 *   are not bound to them by this module. A commit spec only pins a git object name.
 * - The GitHub main fallback of the release channel is the head of main, not a
 *   release; `source: "github-commit"` says so and the caller decides.
 * - Unauthenticated GitHub API limits (HTTP 403/429) surface as "unavailable".
 */

export type BundledResolveErrorCode =
	| "invalid-input"
	| "request-rejected"
	| "unavailable"
	| "unexpected-response"
	| "malformed-response"
	| "invalid-ref"
	| "invalid-manifest"
	| "unresolved";

export class BundledResolveError extends Error {
	readonly code: BundledResolveErrorCode;
	constructor(code: BundledResolveErrorCode, message: string, cause?: unknown) {
		super(message, cause === undefined ? undefined : { cause });
		this.code = code;
		this.name = "BundledResolveError";
	}
}

export interface BundledFetchResponse {
	/** Final URL of the response; must equal the requested URL. */
	url: string;
	status: number;
	redirected: boolean;
	body: string;
}

/** Injected network access; see the contract in the module comment. */
export type BundledFetch = (url: string, headers: Readonly<Record<string, string>>) => Promise<BundledFetchResponse>;

export type BundledFallbackSource = "npm" | "github-release";

export interface BundledFallback {
	readonly source: BundledFallbackSource;
	readonly url: string;
	readonly reason: string;
}

export interface BundledReleaseTarget {
	readonly channel: "release";
	readonly source: GsliteReleaseTarget["source"];
	/** The npm version, the release tag, or the main commit the source answered. */
	readonly ref: string;
	/** The immutable commit, for GitHub sources only. */
	readonly commit?: string;
	readonly spec: string;
	readonly expectedVersion: string;
	/** Sources skipped because their metadata was unavailable, in order. */
	readonly fallbacks: readonly BundledFallback[];
}

export interface BundledMainTarget {
	readonly channel: "main";
	readonly source: "github-main";
	readonly spec: string;
	readonly expectedVersion: string;
	readonly gsliteCommit: string;
	readonly gentleAiCommit: string;
	/** Never activatable as is: the Gentle AI main build is not implemented in the bundled path. */
	readonly status: "incomplete";
	readonly gentleAiBuild: "not-implemented";
}

export type BundledTarget = BundledReleaseTarget | BundledMainTarget;

export const MAX_BODY_CHARS = 1024 * 1024;
const MAX_MANIFEST_BYTES = 512 * 1024;
const MAX_TAG_HOPS = 3;
const ALLOWED_ORIGINS: ReadonlySet<string> = new Set(["https://registry.npmjs.org", "https://api.github.com"]);
const USER_AGENT = "gslite-upgrade";
const NPM_HEADERS = Object.freeze({ Accept: "application/json", "User-Agent": USER_AGENT });
const GITHUB_JSON_HEADERS = Object.freeze({ Accept: "application/vnd.github+json", "User-Agent": USER_AGENT });
const COMMIT = /^[0-9a-f]{40}$/;
// Exact semver: no ranges, tags or a leading "v" (the adapter's own rule).
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const STABLE_VERSION = /^\d+\.\d+\.\d+$/;
// The established resolver's tag rule, plus git ref rules it does not enforce.
const RELEASE_TAG = /^[0-9A-Za-z][0-9A-Za-z._+-]*$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const GITHUB_REPO_API = `https://api.github.com/repos/${GSLITE_REPOSITORY}`;
const NPM_LATEST_SUFFIX = "/latest";
const NPM_PACKAGE_URL = GSLITE_NPM_LATEST_URL.endsWith(NPM_LATEST_SUFFIX) ? GSLITE_NPM_LATEST_URL.slice(0, -NPM_LATEST_SUFFIX.length) : undefined;

const FALLBACK_STAGES: readonly { source: BundledFallbackSource; url: string; label: string }[] = [
	{ source: "npm", url: GSLITE_NPM_LATEST_URL, label: "the npm registry" },
	{ source: "github-release", url: GSLITE_GITHUB_RELEASE_URL, label: "the GitHub latest release" },
];

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function fail(code: BundledResolveErrorCode, text: string, cause?: unknown): never {
	throw new BundledResolveError(code, text, cause);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonRecord(text: string, origin: string): Record<string, unknown> {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch (error) {
		return fail("malformed-response", `${origin} did not return valid JSON`, error);
	}
	if (!isRecord(value)) fail("malformed-response", `${origin} did not return a JSON object`);
	return value;
}

function checkRequestUrl(url: string): void {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch (error) {
		return fail("request-rejected", `refusing to request ${JSON.stringify(url)}: not a URL`, error);
	}
	if (parsed.href !== url) fail("request-rejected", `refusing to request ${url}: not a canonical URL (normalizes to ${parsed.href})`);
	if (!ALLOWED_ORIGINS.has(parsed.origin)) fail("request-rejected", `refusing to request ${url}: only ${[...ALLOWED_ORIGINS].join(" and ")} are in scope`);
	if (parsed.username || parsed.password || parsed.hash) fail("request-rejected", `refusing to request ${url}: credentials and fragments are not allowed`);
}

type Outcome = { kind: "unavailable" | "rejected" | "delivered"; detail: string };

/** One resolution: records each request's outcome and stops after any rejection. */
class RequestSession {
	readonly outcomes = new Map<string, Outcome>();
	rejection: BundledResolveError | undefined;
	readonly fetchText: UpgradeFetchText;

	constructor(fetch: BundledFetch) {
		this.fetchText = async (url, headers) => {
			if (this.rejection) throw this.rejection;
			try {
				checkRequestUrl(url);
			} catch (error) {
				this.rejection = error as BundledResolveError;
				this.outcomes.set(url, { kind: "rejected", detail: message(error) });
				throw error;
			}
			let response: unknown;
			try {
				response = await fetch(url, { ...headers });
			} catch (error) {
				this.outcomes.set(url, { kind: "unavailable", detail: message(error) });
				return fail("unavailable", `${url} is unavailable: ${message(error)}`, error);
			}
			const reject = (detail: string): never => {
				const error = new BundledResolveError("unexpected-response", `${url} ${detail}; nothing from it is trusted and the resolution stops`);
				this.rejection = error;
				this.outcomes.set(url, { kind: "rejected", detail });
				throw error;
			};
			if (!isRecord(response) || typeof response.url !== "string" || typeof response.status !== "number" || typeof response.redirected !== "boolean" || typeof response.body !== "string") {
				return reject("did not produce a valid response envelope");
			}
			if (response.redirected || response.url !== url) return reject(`was redirected (final URL ${JSON.stringify(response.url)})`);
			if (response.status !== 200) {
				if (Number.isInteger(response.status) && response.status >= 400 && response.status <= 599) {
					const detail = `HTTP ${response.status}`;
					this.outcomes.set(url, { kind: "unavailable", detail });
					return fail("unavailable", `${url} is unavailable: ${detail}`);
				}
				return reject(`answered unexpected HTTP status ${response.status}`);
			}
			if (response.body.length > MAX_BODY_CHARS) return reject(`answered more than ${MAX_BODY_CHARS} characters`);
			this.outcomes.set(url, { kind: "delivered", detail: "HTTP 200" });
			return response.body;
		};
	}
}

function requireFetch(fetch: unknown): asserts fetch is BundledFetch {
	if (typeof fetch !== "function") fail("invalid-input", "an injected fetch function is required");
}

/** The strict UpgradeFetchText over an injected fetch (one resolution; it stops after the first rejection). */
export function strictFetchText(fetch: BundledFetch): UpgradeFetchText {
	requireFetch(fetch);
	return new RequestSession(fetch).fetchText;
}

function safeTag(tag: string): boolean {
	return RELEASE_TAG.test(tag) && !tag.includes("..") && !tag.endsWith(".") && !tag.endsWith(".lock");
}

function candidateSpec(spec: string, version: string): string {
	try {
		return validateCandidateSpec(spec, version);
	} catch (error) {
		return fail("invalid-manifest", `the resolved candidate ${spec} (version ${version}) is not accepted by the bundled adapter: ${message(error)}`, error);
	}
}

/** The commit a release tag names, through the exact tag ref and bounded annotated-tag dereference. */
async function resolveTagCommit(session: RequestSession, tag: string): Promise<string> {
	const refUrl = `${GITHUB_REPO_API}/git/ref/tags/${encodeURIComponent(tag)}`;
	const ref = parseJsonRecord(await session.fetchText(refUrl, GITHUB_JSON_HEADERS), refUrl);
	if (ref.ref !== `refs/tags/${tag}`) fail("invalid-ref", `${refUrl} answered ref ${JSON.stringify(ref.ref ?? null)} instead of refs/tags/${tag}`);
	let object: unknown = ref.object;
	const seen = new Set<string>();
	for (let hop = 0; ; hop += 1) {
		if (!isRecord(object) || typeof object.sha !== "string" || !COMMIT.test(object.sha)) {
			return fail("invalid-ref", `tag ${tag} does not point at a 40-hex lowercase object (got ${JSON.stringify(isRecord(object) ? object.sha ?? null : object ?? null)})`);
		}
		if (object.type === "commit") return object.sha;
		if (object.type !== "tag") fail("invalid-ref", `tag ${tag} points at a ${JSON.stringify(object.type ?? null)} object, not a commit`);
		if (hop >= MAX_TAG_HOPS || seen.has(object.sha)) fail("invalid-ref", `tag ${tag} does not reach a commit within ${MAX_TAG_HOPS} annotated tag objects`);
		seen.add(object.sha);
		const tagUrl = `${GITHUB_REPO_API}/git/tags/${object.sha}`;
		const tagObject = parseJsonRecord(await session.fetchText(tagUrl, GITHUB_JSON_HEADERS), tagUrl);
		if (tagObject.sha !== object.sha) fail("invalid-ref", `${tagUrl} answered object ${JSON.stringify(tagObject.sha ?? null)}`);
		if (hop === 0 && tagObject.tag !== tag) fail("invalid-ref", `${tagUrl} names tag ${JSON.stringify(tagObject.tag ?? null)} instead of ${tag}`);
		object = tagObject.object;
	}
}

function decodeBase64(content: string, origin: string): Buffer {
	const compact = content.replace(/\n/g, "");
	if (compact.length % 4 !== 0 || !BASE64.test(compact)) fail("malformed-response", `${origin} did not return valid base64 content`);
	const bytes = Buffer.from(compact, "base64");
	if (bytes.toString("base64") !== compact) fail("malformed-response", `${origin} did not return canonical base64 content`);
	return bytes;
}

/** The exact version declared by @zhalker/gslite's package.json at an immutable commit. */
async function commitManifestVersion(session: RequestSession, commit: string): Promise<string> {
	if (!COMMIT.test(commit)) fail("invalid-ref", `refusing to read a manifest at ${JSON.stringify(commit)}: not a 40-hex lowercase commit`);
	const url = `${GITHUB_REPO_API}/contents/package.json?ref=${commit}`;
	const record = parseJsonRecord(await session.fetchText(url, GITHUB_JSON_HEADERS), url);
	if (record.type !== "file" || record.name !== "package.json" || record.path !== "package.json") fail("malformed-response", `${url} did not describe the root package.json file`);
	const expectedDownload = `https://raw.githubusercontent.com/${GSLITE_REPOSITORY}/${commit}/package.json`;
	if (record.download_url !== expectedDownload) fail("malformed-response", `${url} describes ${JSON.stringify(record.download_url ?? null)}, not ${expectedDownload}`);
	if (record.encoding !== "base64" || typeof record.content !== "string") fail("malformed-response", `${url} did not return base64 file content`);
	const bytes = decodeBase64(record.content, url);
	if (record.size !== bytes.length) fail("malformed-response", `${url} declares size ${JSON.stringify(record.size ?? null)} but its content has ${bytes.length} bytes`);
	if (bytes.length > MAX_MANIFEST_BYTES) fail("malformed-response", `${url} returned a package.json over ${MAX_MANIFEST_BYTES} bytes`);
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch (error) {
		return fail("malformed-response", `${url} returned a package.json that is not UTF-8`, error);
	}
	let manifest: unknown;
	try {
		manifest = JSON.parse(text);
	} catch (error) {
		return fail("invalid-manifest", `package.json at ${commit} is not valid JSON`, error);
	}
	if (!isRecord(manifest)) fail("invalid-manifest", `package.json at ${commit} is not a JSON object`);
	if (manifest.name !== GSLITE_PACKAGE_NAME) fail("invalid-manifest", `package.json at ${commit} names ${JSON.stringify(manifest.name ?? null)}, not ${GSLITE_PACKAGE_NAME}`);
	if (typeof manifest.version !== "string" || !EXACT_VERSION.test(manifest.version)) fail("invalid-manifest", `package.json at ${commit} declares ${JSON.stringify(manifest.version ?? null)}, not an exact version`);
	return manifest.version;
}

async function npmVersionDocument(session: RequestSession, version: string): Promise<void> {
	if (!NPM_PACKAGE_URL || !STABLE_VERSION.test(version)) fail("invalid-manifest", `refusing npm version ${JSON.stringify(version)}`);
	const url = `${NPM_PACKAGE_URL}/${encodeURIComponent(version)}`;
	const document = parseJsonRecord(await session.fetchText(url, NPM_HEADERS), url);
	if (document.name !== GSLITE_PACKAGE_NAME) fail("invalid-manifest", `${url} names ${JSON.stringify(document.name ?? null)}, not ${GSLITE_PACKAGE_NAME}`);
	if (document.version !== version) fail("invalid-manifest", `${url} declares version ${JSON.stringify(document.version ?? null)}, not ${version}`);
}

/** Skipped sources must have been unavailable; anything else fails closed. */
function fallbacksBefore(session: RequestSession, skipped: number, chosen: string): BundledFallback[] {
	const fallbacks: BundledFallback[] = [];
	for (const stage of FALLBACK_STAGES.slice(0, skipped)) {
		const outcome = session.outcomes.get(stage.url);
		if (outcome?.kind === "unavailable") {
			fallbacks.push(Object.freeze({ source: stage.source, url: stage.url, reason: outcome.detail }));
			continue;
		}
		if (outcome?.kind === "delivered") fail("malformed-response", `${stage.label} answered ${stage.url} with metadata the release resolver could not use; refusing to fall back to ${chosen}`);
		fail("unresolved", `${stage.label} (${stage.url}) was skipped without an observed unavailable answer; refusing to fall back to ${chosen}`);
	}
	return fallbacks;
}

function deliveredStageFailure(session: RequestSession): BundledResolveError | undefined {
	for (const stage of FALLBACK_STAGES) {
		if (session.outcomes.get(stage.url)?.kind === "delivered") {
			return new BundledResolveError("malformed-response", `${stage.label} answered ${stage.url} with metadata the release resolver could not use; nothing was resolved`);
		}
	}
	return undefined;
}

export async function resolveBundledReleaseTarget(fetch: BundledFetch): Promise<BundledReleaseTarget> {
	requireFetch(fetch);
	const session = new RequestSession(fetch);
	let picked: GsliteReleaseTarget;
	try {
		picked = await resolveLatestGsliteRelease(session.fetchText);
	} catch (error) {
		if (session.rejection) throw session.rejection;
		throw deliveredStageFailure(session) ?? new BundledResolveError("unresolved", message(error), error);
	}
	if (session.rejection) throw session.rejection;

	if (picked.source === "npm") {
		const version = picked.ref;
		await npmVersionDocument(session, version);
		const spec = candidateSpec(`${GSLITE_PACKAGE_NAME}@${version}`, version);
		return Object.freeze({ channel: "release", source: "npm", ref: version, spec, expectedVersion: version, fallbacks: Object.freeze([]) });
	}

	if (picked.source === "github-release") {
		const fallbacks = fallbacksBefore(session, 1, "the GitHub release");
		const tag = picked.ref;
		if (!safeTag(tag)) fail("invalid-ref", `the GitHub latest release tag ${JSON.stringify(tag)} is not a safe git tag name`);
		const commit = await resolveTagCommit(session, tag);
		const version = await commitManifestVersion(session, commit);
		if (tag !== version && tag !== `v${version}`) fail("invalid-manifest", `release tag ${tag} does not match the manifest version ${version} at commit ${commit}`);
		const spec = candidateSpec(`github:${GSLITE_REPOSITORY}#${commit}`, version);
		return Object.freeze({ channel: "release", source: "github-release", ref: tag, commit, spec, expectedVersion: version, fallbacks: Object.freeze(fallbacks) });
	}

	const fallbacks = fallbacksBefore(session, 2, "the GitHub main commit");
	const commit = picked.ref;
	const version = await commitManifestVersion(session, commit);
	const spec = candidateSpec(`github:${GSLITE_REPOSITORY}#${commit}`, version);
	return Object.freeze({ channel: "release", source: "github-commit", ref: commit, commit, spec, expectedVersion: version, fallbacks: Object.freeze(fallbacks) });
}

async function mainCommit(session: RequestSession, repository: string): Promise<string> {
	try {
		return await resolveGithubMainCommit(session.fetchText, repository);
	} catch (error) {
		if (error instanceof BundledResolveError) throw error;
		return fail("invalid-ref", message(error), error);
	}
}

/** Main-channel metadata only; the result is incomplete and must not be activated (see the module comment). */
export async function resolveBundledMainTarget(fetch: BundledFetch): Promise<BundledMainTarget> {
	requireFetch(fetch);
	const session = new RequestSession(fetch);
	const gsliteCommit = await mainCommit(session, GSLITE_REPOSITORY);
	const gentleAiCommit = await mainCommit(session, GENTLE_AI_REPOSITORY);
	const version = await commitManifestVersion(session, gsliteCommit);
	const spec = candidateSpec(`github:${GSLITE_REPOSITORY}#${gsliteCommit}`, version);
	return Object.freeze({ channel: "main", source: "github-main", spec, expectedVersion: version, gsliteCommit, gentleAiCommit, status: "incomplete", gentleAiBuild: "not-implemented" });
}

export async function resolveBundledTarget(input: { channel: "release" | "main"; fetch: BundledFetch }): Promise<BundledTarget> {
	if (!isRecord(input)) fail("invalid-input", "resolveBundledTarget needs { channel, fetch }");
	requireFetch(input.fetch);
	if (input.channel === "release") return resolveBundledReleaseTarget(input.fetch);
	if (input.channel === "main") return resolveBundledMainTarget(input.fetch);
	return fail("invalid-input", `unknown channel ${JSON.stringify(input.channel)}; expected "release" or "main"`);
}
