import assert from "node:assert/strict";
import { test } from "node:test";
import { validateCandidateSpec } from "../lib/gslite-bundled-adapter.ts";
import {
	BundledResolveError,
	resolveBundledMainTarget,
	resolveBundledReleaseTarget,
	resolveBundledTarget,
	strictFetchText,
	type BundledFetch,
	type BundledFetchResponse,
	type BundledResolveErrorCode,
} from "../lib/gslite-bundled-resolve.ts";

// Offline only: every request goes to an in-memory fake. No network, process,
// package manager, home, PATH or configuration is touched.

const NPM_LATEST = "https://registry.npmjs.org/@zhalker%2Fgslite/latest";
const npmVersionUrl = (version: string) => `https://registry.npmjs.org/@zhalker%2Fgslite/${version}`;
const RELEASE_LATEST = "https://api.github.com/repos/zhalker/gslite/releases/latest";
const GSLITE_MAIN = "https://api.github.com/repos/zhalker/gslite/commits/main";
const GENTLE_AI_MAIN = "https://api.github.com/repos/Gentleman-Programming/gentle-ai/commits/main";
const tagRefUrl = (tag: string) => `https://api.github.com/repos/zhalker/gslite/git/ref/tags/${encodeURIComponent(tag)}`;
const tagObjectUrl = (sha: string) => `https://api.github.com/repos/zhalker/gslite/git/tags/${sha}`;
const contentsUrl = (sha: string) => `https://api.github.com/repos/zhalker/gslite/contents/package.json?ref=${sha}`;
const rawUrl = (sha: string) => `https://raw.githubusercontent.com/zhalker/gslite/${sha}/package.json`;

const COMMIT = "82c530a01d4d79f863db67cc2f61f9294b04d189";
const MAIN_COMMIT = "1111111111111111111111111111111111111111";
const GENTLE_COMMIT = "2222222222222222222222222222222222222222";
const TAG_OBJECT = "3333333333333333333333333333333333333333";

type Reply = Partial<BundledFetchResponse> & { body: string } | Error;

interface Fake {
	fetch: BundledFetch;
	calls: { url: string; headers: Readonly<Record<string, string>> }[];
}

function fake(routes: Record<string, Reply>): Fake {
	const calls: Fake["calls"] = [];
	const fetch: BundledFetch = async (url, headers) => {
		calls.push({ url, headers });
		const reply = routes[url];
		if (reply === undefined) throw new Error(`fake: no route for ${url}`);
		if (reply instanceof Error) throw reply;
		return { url, status: 200, redirected: false, ...reply };
	};
	return { fetch, calls };
}

const json = (value: unknown): Reply => ({ body: JSON.stringify(value) });
const text = (body: string): Reply => ({ body });
const offline = new Error("offline");

function base64Lines(content: string): string {
	return (Buffer.from(content, "utf8").toString("base64").match(/.{1,60}/g) ?? []).join("\n") + "\n";
}

function contents(sha: string, manifest: unknown, overrides: Record<string, unknown> = {}): Reply {
	const raw = typeof manifest === "string" ? manifest : JSON.stringify(manifest, null, "\t");
	return json({
		type: "file",
		encoding: "base64",
		size: Buffer.byteLength(raw),
		name: "package.json",
		path: "package.json",
		content: base64Lines(raw),
		sha: "4444444444444444444444444444444444444444",
		url: contentsUrl(sha),
		download_url: rawUrl(sha),
		...overrides,
	});
}

const manifest = (version: string, name = "@zhalker/gslite") => ({ name, version, type: "module" });
const lightweightRef = (tag: string, sha: string) => json({ ref: `refs/tags/${tag}`, object: { type: "commit", sha, url: `https://api.github.com/repos/zhalker/gslite/git/commits/${sha}` } });

function githubReleaseRoutes(extra: Record<string, Reply> = {}): Record<string, Reply> {
	return {
		[NPM_LATEST]: offline,
		[RELEASE_LATEST]: json({ tag_name: "v0.1.0" }),
		[tagRefUrl("v0.1.0")]: lightweightRef("v0.1.0", COMMIT),
		[contentsUrl(COMMIT)]: contents(COMMIT, manifest("0.1.0")),
		...extra,
	};
}

async function rejectsWith(promise: Promise<unknown>, code: BundledResolveErrorCode, pattern?: RegExp): Promise<BundledResolveError> {
	let caught: unknown;
	try {
		await promise;
	} catch (error) {
		caught = error;
	}
	assert.ok(caught instanceof BundledResolveError, `expected BundledResolveError, got ${String(caught)}`);
	assert.equal(caught.code, code, caught.message);
	if (pattern) assert.match(caught.message, pattern);
	return caught;
}

function assertNoMutableManifestRequest(calls: Fake["calls"]): void {
	for (const { url } of calls) {
		assert.ok(!url.startsWith("https://raw.githubusercontent.com/"), `raw manifest fetched: ${url}`);
		if (url.includes("/contents/")) assert.match(url, /\?ref=[0-9a-f]{40}$/, `manifest fetched from a mutable ref: ${url}`);
	}
}

// ---- release: npm ----

test("release from npm returns the exact registry version spec after checking the immutable version document", async () => {
	const { fetch, calls } = fake({
		[NPM_LATEST]: json({ name: "@zhalker/gslite", version: "0.2.0" }),
		[npmVersionUrl("0.2.0")]: json(manifest("0.2.0")),
	});
	const target = await resolveBundledReleaseTarget(fetch);
	assert.deepEqual(target, { channel: "release", source: "npm", ref: "0.2.0", spec: "@zhalker/gslite@0.2.0", expectedVersion: "0.2.0", fallbacks: [] });
	assert.equal(validateCandidateSpec(target.spec, target.expectedVersion), target.spec);
	assert.ok(Object.isFrozen(target));
	assert.deepEqual(calls.map((call) => call.url), [NPM_LATEST, npmVersionUrl("0.2.0")]);
	for (const call of calls) assert.equal(call.headers["User-Agent"], "gslite-upgrade");
});

test("release from npm fails closed when the version document names another package or version", async () => {
	for (const document of [manifest("0.2.0", "@evil/gslite"), manifest("0.2.1"), { version: "0.2.0" }, [manifest("0.2.0")]]) {
		const { fetch } = fake({
			[NPM_LATEST]: json({ version: "0.2.0" }),
			[npmVersionUrl("0.2.0")]: json(document),
		});
		await rejectsWith(resolveBundledReleaseTarget(fetch), Array.isArray(document) ? "malformed-response" : "invalid-manifest");
	}
});

test("an npm redirect, non-200 2xx, foreign final URL or oversized answer fails closed and stops every later request", async () => {
	for (const npmReply of [
		{ ...json({ version: "9.9.9" }), redirected: true },
		{ ...json({ version: "9.9.9" }), status: 203 },
		{ ...json({ version: "9.9.9" }), status: 302 },
		{ ...json({ version: "9.9.9" }), url: "https://registry.npmjs.org/evil/latest" },
		{ body: "x".repeat(1024 * 1024 + 1) },
	] as Reply[]) {
		const { fetch, calls } = fake(githubReleaseRoutes({ [NPM_LATEST]: npmReply }));
		await rejectsWith(resolveBundledReleaseTarget(fetch), "unexpected-response", /registry\.npmjs\.org/);
		assert.deepEqual(calls.map((call) => call.url), [NPM_LATEST]);
	}
});

test("malformed or unusable npm metadata fails closed instead of becoming a GitHub fallback", async () => {
	for (const npmReply of [text("not json"), json({ version: "1.0.0-beta.1" }), json({ version: "^1.0.0" }), json([])]) {
		const { fetch, calls } = fake(githubReleaseRoutes({ [NPM_LATEST]: npmReply }));
		await rejectsWith(resolveBundledReleaseTarget(fetch), "malformed-response", /npm/);
		assert.ok(!calls.some((call) => call.url.includes("/git/") || call.url.includes("/contents/")), "used GitHub after malformed npm metadata");
	}
});

test("genuinely unavailable npm metadata falls back to the GitHub release and the boundary is recorded", async () => {
	for (const [npmReply, reason] of [[offline, /offline/], [{ body: "", status: 404 }, /404/], [{ body: "", status: 503 }, /503/]] as [Reply, RegExp][]) {
		const { fetch } = fake(githubReleaseRoutes({ [NPM_LATEST]: npmReply }));
		const target = await resolveBundledReleaseTarget(fetch);
		assert.equal(target.source, "github-release");
		assert.equal(target.fallbacks.length, 1);
		assert.equal(target.fallbacks[0]?.source, "npm");
		assert.equal(target.fallbacks[0]?.url, NPM_LATEST);
		assert.match(target.fallbacks[0]?.reason ?? "", reason);
		assert.ok(Object.isFrozen(target.fallbacks) && Object.isFrozen(target.fallbacks[0]));
	}
});

test("an unavailable npm version document after a valid latest answer fails closed", async () => {
	const { fetch, calls } = fake(githubReleaseRoutes({ [NPM_LATEST]: json({ version: "0.2.0" }), [npmVersionUrl("0.2.0")]: { body: "", status: 404 } }));
	await rejectsWith(resolveBundledReleaseTarget(fetch), "unavailable");
	assert.ok(!calls.some((call) => call.url === RELEASE_LATEST));
});

// ---- release: GitHub tag ----

test("a GitHub release tag resolves to its commit and the manifest is read at that immutable commit", async () => {
	const { fetch, calls } = fake(githubReleaseRoutes());
	const target = await resolveBundledReleaseTarget(fetch);
	assert.deepEqual(target, { channel: "release", source: "github-release", ref: "v0.1.0", commit: COMMIT, spec: `github:zhalker/gslite#${COMMIT}`, expectedVersion: "0.1.0", fallbacks: [{ source: "npm", url: NPM_LATEST, reason: "offline" }] });
	assert.equal(validateCandidateSpec(target.spec, target.expectedVersion), target.spec);
	assert.ok(Object.isFrozen(target));
	assert.deepEqual(calls.map((call) => call.url), [NPM_LATEST, RELEASE_LATEST, tagRefUrl("v0.1.0"), contentsUrl(COMMIT)]);
	assertNoMutableManifestRequest(calls);
});

test("an annotated release tag is dereferenced to its commit", async () => {
	const { fetch, calls } = fake(githubReleaseRoutes({
		[tagRefUrl("v0.1.0")]: json({ ref: "refs/tags/v0.1.0", object: { type: "tag", sha: TAG_OBJECT } }),
		[tagObjectUrl(TAG_OBJECT)]: json({ sha: TAG_OBJECT, tag: "v0.1.0", object: { type: "commit", sha: COMMIT } }),
	}));
	const target = await resolveBundledReleaseTarget(fetch);
	assert.equal(target.spec, `github:zhalker/gslite#${COMMIT}`);
	assert.deepEqual(calls.map((call) => call.url), [NPM_LATEST, RELEASE_LATEST, tagRefUrl("v0.1.0"), tagObjectUrl(TAG_OBJECT), contentsUrl(COMMIT)]);
});

test("a tag without the v prefix matches a manifest version equal to the tag", async () => {
	const { fetch } = fake(githubReleaseRoutes({
		[RELEASE_LATEST]: json({ tag_name: "0.1.0" }),
		[tagRefUrl("0.1.0")]: lightweightRef("0.1.0", COMMIT),
	}));
	assert.equal((await resolveBundledReleaseTarget(fetch)).expectedVersion, "0.1.0");
});

test("a release tag that does not match the manifest version fails closed", async () => {
	const { fetch } = fake(githubReleaseRoutes({ [contentsUrl(COMMIT)]: contents(COMMIT, manifest("0.1.1")) }));
	await rejectsWith(resolveBundledReleaseTarget(fetch), "invalid-manifest", /v0\.1\.0.*0\.1\.1|0\.1\.1.*v0\.1\.0/);
});

test("a malformed tag reference or tag object fails closed without falling back to main", async () => {
	const annotated = json({ ref: "refs/tags/v0.1.0", object: { type: "tag", sha: TAG_OBJECT } });
	const cases: [Record<string, Reply>, BundledResolveErrorCode][] = [
		[{ [tagRefUrl("v0.1.0")]: lightweightRef("v0.1.0", COMMIT.toUpperCase()) }, "invalid-ref"],
		[{ [tagRefUrl("v0.1.0")]: lightweightRef("v0.1.0", COMMIT.slice(1)) }, "invalid-ref"],
		[{ [tagRefUrl("v0.1.0")]: lightweightRef("v0.1.1", COMMIT) }, "invalid-ref"],
		[{ [tagRefUrl("v0.1.0")]: json({ ref: "refs/tags/v0.1.0", object: { type: "tree", sha: COMMIT } }) }, "invalid-ref"],
		[{ [tagRefUrl("v0.1.0")]: json([{ ref: "refs/tags/v0.1.0", object: { type: "commit", sha: COMMIT } }]) }, "malformed-response"],
		[{ [tagRefUrl("v0.1.0")]: text("not json") }, "malformed-response"],
		[{ [tagRefUrl("v0.1.0")]: { body: "", status: 404 } }, "unavailable"],
		// A tag object that points at itself: bounded dereference.
		[{ [tagRefUrl("v0.1.0")]: annotated, [tagObjectUrl(TAG_OBJECT)]: json({ sha: TAG_OBJECT, tag: "v0.1.0", object: { type: "tag", sha: TAG_OBJECT } }) }, "invalid-ref"],
		// A tag object answer for another object.
		[{ [tagRefUrl("v0.1.0")]: annotated, [tagObjectUrl(TAG_OBJECT)]: json({ sha: COMMIT, tag: "v0.1.0", object: { type: "commit", sha: COMMIT } }) }, "invalid-ref"],
		// An annotated tag object that names another tag.
		[{ [tagRefUrl("v0.1.0")]: annotated, [tagObjectUrl(TAG_OBJECT)]: json({ sha: TAG_OBJECT, tag: "v9.9.9", object: { type: "commit", sha: COMMIT } }) }, "invalid-ref"],
	];
	for (const [extra, code] of cases) {
		const { fetch, calls } = fake(githubReleaseRoutes(extra));
		await rejectsWith(resolveBundledReleaseTarget(fetch), code);
		assert.ok(!calls.some((call) => call.url === GSLITE_MAIN), "fell back to main");
		assert.ok(!calls.some((call) => call.url.includes("/contents/")), "read a manifest without a verified commit");
	}
});

test("a tag accepted by the existing resolver but not a safe git ref is rejected before any request", async () => {
	for (const tag of ["v0..1", "v0.1.", "v0.1.lock"]) {
		const { fetch, calls } = fake({ [NPM_LATEST]: offline, [RELEASE_LATEST]: json({ tag_name: tag }) });
		await rejectsWith(resolveBundledReleaseTarget(fetch), "invalid-ref");
		assert.deepEqual(calls.map((call) => call.url), [NPM_LATEST, RELEASE_LATEST]);
	}
});

test("a tag with characters that need URL encoding is encoded into a single path segment", async () => {
	const tag = "v0.1.0+build";
	const { fetch, calls } = fake(githubReleaseRoutes({
		[RELEASE_LATEST]: json({ tag_name: tag }),
		[tagRefUrl(tag)]: lightweightRef(tag, COMMIT),
		[contentsUrl(COMMIT)]: contents(COMMIT, manifest("0.1.0+build")),
	}));
	const target = await resolveBundledReleaseTarget(fetch);
	assert.equal(target.expectedVersion, "0.1.0+build");
	assert.ok(calls.some((call) => call.url.endsWith("/git/ref/tags/v0.1.0%2Bbuild")));
});

// ---- release: GitHub main fallback ----

test("the GitHub main fallback pins the main commit and reads its manifest by commit", async () => {
	const { fetch, calls } = fake({
		[NPM_LATEST]: offline,
		[RELEASE_LATEST]: offline,
		[GSLITE_MAIN]: text(`${MAIN_COMMIT}\n`),
		[contentsUrl(MAIN_COMMIT)]: contents(MAIN_COMMIT, manifest("0.3.0")),
	});
	const target = await resolveBundledReleaseTarget(fetch);
	assert.deepEqual(target, {
		channel: "release",
		source: "github-commit",
		ref: MAIN_COMMIT,
		commit: MAIN_COMMIT,
		spec: `github:zhalker/gslite#${MAIN_COMMIT}`,
		expectedVersion: "0.3.0",
		fallbacks: [{ source: "npm", url: NPM_LATEST, reason: "offline" }, { source: "github-release", url: RELEASE_LATEST, reason: "offline" }],
	});
	assert.equal(validateCandidateSpec(target.spec, target.expectedVersion), target.spec);
	assert.deepEqual(calls.map((call) => call.url), [NPM_LATEST, RELEASE_LATEST, GSLITE_MAIN, contentsUrl(MAIN_COMMIT)]);
	assertNoMutableManifestRequest(calls);
});

test("an invalid or missing release tag never becomes a request and fails closed instead of using main", async () => {
	for (const release of [json({ tag_name: "v1/../main" }), json({ tag_name: null }), text("<html>")]) {
		const { fetch, calls } = fake({
			[NPM_LATEST]: offline,
			[RELEASE_LATEST]: release,
			[GSLITE_MAIN]: text(MAIN_COMMIT),
			[contentsUrl(MAIN_COMMIT)]: contents(MAIN_COMMIT, manifest("0.3.0")),
		});
		await rejectsWith(resolveBundledReleaseTarget(fetch), "malformed-response", /GitHub latest release/);
		assert.ok(!calls.some((call) => call.url.includes("v1/../main") || call.url.includes("v1%2F") || call.url.includes("/contents/")));
	}
});

test("a redirected GitHub release answer fails closed and stops the main fallback request", async () => {
	const { fetch, calls } = fake({ [NPM_LATEST]: offline, [RELEASE_LATEST]: { ...json({ tag_name: "v0.1.0" }), redirected: true }, [GSLITE_MAIN]: text(MAIN_COMMIT) });
	await rejectsWith(resolveBundledReleaseTarget(fetch), "unexpected-response", /releases\/latest/);
	assert.deepEqual(calls.map((call) => call.url), [NPM_LATEST, RELEASE_LATEST]);
});

test("when every release source fails nothing is resolved", async () => {
	const { fetch } = fake({ [NPM_LATEST]: offline, [RELEASE_LATEST]: offline, [GSLITE_MAIN]: text("not-a-commit") });
	await rejectsWith(resolveBundledReleaseTarget(fetch), "unresolved", /could not resolve the latest GSLite release/);
});

// ---- manifest validation ----

test("a malformed or out-of-scope commit manifest fails closed", async () => {
	const cases: [Reply, BundledResolveErrorCode][] = [
		[contents(COMMIT, manifest("0.1.0", "@evil/gslite")), "invalid-manifest"],
		[contents(COMMIT, manifest("^0.1.0")), "invalid-manifest"],
		[contents(COMMIT, manifest("latest")), "invalid-manifest"],
		[contents(COMMIT, manifest("v0.1.0")), "invalid-manifest"],
		[contents(COMMIT, "[1]"), "invalid-manifest"],
		[contents(COMMIT, "{"), "invalid-manifest"],
		[contents(COMMIT, manifest("0.1.0"), { type: "dir" }), "malformed-response"],
		[contents(COMMIT, manifest("0.1.0"), { path: "sub/package.json" }), "malformed-response"],
		[contents(COMMIT, manifest("0.1.0"), { encoding: "none" }), "malformed-response"],
		[contents(COMMIT, manifest("0.1.0"), { content: "!!!notbase64" }), "malformed-response"],
		[contents(COMMIT, manifest("0.1.0"), { size: 1 }), "malformed-response"],
		[contents(COMMIT, manifest("0.1.0"), { download_url: rawUrl(MAIN_COMMIT) }), "malformed-response"],
		[contents(COMMIT, manifest("0.1.0"), { download_url: "https://raw.githubusercontent.com/other/gslite/" + COMMIT + "/package.json" }), "malformed-response"],
		[text("<html>"), "malformed-response"],
	];
	for (const [reply, code] of cases) {
		const { fetch } = fake(githubReleaseRoutes({ [contentsUrl(COMMIT)]: reply }));
		await rejectsWith(resolveBundledReleaseTarget(fetch), code);
	}
});

test("a manifest response that was redirected, came from another URL or is oversized fails closed", async () => {
	const good = contents(COMMIT, manifest("0.1.0")) as BundledFetchResponse;
	for (const reply of [{ ...good, redirected: true }, { ...good, url: contentsUrl(MAIN_COMMIT) }, { ...good, status: 301 }, { body: "x".repeat(1024 * 1024 + 1) }] as Reply[]) {
		const { fetch } = fake(githubReleaseRoutes({ [contentsUrl(COMMIT)]: reply }));
		await rejectsWith(resolveBundledReleaseTarget(fetch), "unexpected-response");
	}
});

// ---- main ----

test("main resolves the GSLite and Gentle AI main commits separately and pins the GSLite manifest by commit", async () => {
	const { fetch, calls } = fake({
		[GSLITE_MAIN]: text(MAIN_COMMIT),
		[GENTLE_AI_MAIN]: text(`${GENTLE_COMMIT.toUpperCase()}\n`),
		[contentsUrl(MAIN_COMMIT)]: contents(MAIN_COMMIT, manifest("0.3.0-dev.1")),
	});
	const target = await resolveBundledMainTarget(fetch);
	assert.deepEqual(target, {
		channel: "main",
		source: "github-main",
		spec: `github:zhalker/gslite#${MAIN_COMMIT}`,
		expectedVersion: "0.3.0-dev.1",
		gsliteCommit: MAIN_COMMIT,
		gentleAiCommit: GENTLE_COMMIT,
		status: "incomplete",
		gentleAiBuild: "not-implemented",
	});
	assert.equal(validateCandidateSpec(target.spec, target.expectedVersion), target.spec);
	assert.ok(Object.isFrozen(target));
	assert.deepEqual(calls.map((call) => call.url), [GSLITE_MAIN, GENTLE_AI_MAIN, contentsUrl(MAIN_COMMIT)]);
	assert.equal(calls[0]?.headers.Accept, "application/vnd.github.sha");
	assertNoMutableManifestRequest(calls);
});

test("main fails closed on a malformed commit, a redirect or an out-of-scope manifest", async () => {
	const base: Record<string, Reply> = {
		[GSLITE_MAIN]: text(MAIN_COMMIT),
		[GENTLE_AI_MAIN]: text(GENTLE_COMMIT),
		[contentsUrl(MAIN_COMMIT)]: contents(MAIN_COMMIT, manifest("0.3.0")),
	};
	const cases: [Record<string, Reply>, BundledResolveErrorCode][] = [
		[{ [GSLITE_MAIN]: text("main") }, "invalid-ref"],
		[{ [GENTLE_AI_MAIN]: text(GENTLE_COMMIT.slice(2)) }, "invalid-ref"],
		[{ [GENTLE_AI_MAIN]: { ...text(GENTLE_COMMIT), redirected: true } }, "unexpected-response"],
		[{ [GSLITE_MAIN]: offline }, "unavailable"],
		[{ [contentsUrl(MAIN_COMMIT)]: contents(MAIN_COMMIT, manifest("0.3.0", "gslite")) }, "invalid-manifest"],
		[{ [contentsUrl(MAIN_COMMIT)]: contents(MAIN_COMMIT, manifest("0.3")) }, "invalid-manifest"],
	];
	for (const [extra, code] of cases) {
		const { fetch } = fake({ ...base, ...extra });
		await rejectsWith(resolveBundledMainTarget(fetch), code);
	}
});

// ---- dispatcher and strict fetch ----

test("resolveBundledTarget dispatches by channel and rejects invalid input before any request", async () => {
	const { fetch, calls } = fake({
		[GSLITE_MAIN]: text(MAIN_COMMIT),
		[GENTLE_AI_MAIN]: text(GENTLE_COMMIT),
		[contentsUrl(MAIN_COMMIT)]: contents(MAIN_COMMIT, manifest("0.3.0")),
	});
	assert.equal((await resolveBundledTarget({ channel: "main", fetch })).channel, "main");
	calls.length = 0;
	await rejectsWith(resolveBundledTarget({ channel: "beta" as never, fetch }), "invalid-input");
	await rejectsWith(resolveBundledTarget({ channel: "release", fetch: undefined as never }), "invalid-input");
	assert.equal(calls.length, 0);
});

test("strictFetchText rejects out-of-scope or non-canonical URLs before fetching", async () => {
	const { fetch, calls } = fake({});
	for (const url of [
		"https://evil.example/repos/zhalker/gslite/commits/main",
		"http://api.github.com/repos/zhalker/gslite/commits/main",
		"https://api.github.com/repos/zhalker/gslite/../other/commits/main",
		"https://api.github.com:8443/repos/zhalker/gslite/commits/main",
		"https://user@api.github.com/repos/zhalker/gslite/commits/main",
		"https://api.github.com/repos/zhalker/gslite/commits/main#x",
		"not a url",
	]) {
		await rejectsWith(strictFetchText(fetch)(url, {}), "request-rejected");
	}
	assert.equal(calls.length, 0);
});

test("strictFetchText returns the body only for an unredirected 200 answer from the requested URL", async () => {
	const { fetch } = fake({ [GSLITE_MAIN]: text("body") });
	assert.equal(await strictFetchText(fetch)(GSLITE_MAIN, {}), "body");
	const bad = fake({ [GSLITE_MAIN]: { body: 42 as unknown as string } });
	await rejectsWith(strictFetchText(bad.fetch)(GSLITE_MAIN, {}), "unexpected-response");
});
