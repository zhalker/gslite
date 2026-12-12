import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AssistantMessage, JsonObject, ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Rarely used and state-bound tools leave the primary request's declarations
// only while codemode, a route the prompt names, still reaches them; without
// codemode they stay direct declarations. Real Pi SDK sessions, offline
// provider: each request's declared tools and system prompt are recorded.

interface RecordedRequest { systemPrompt: string; tools: string[]; toolResults: Array<{ name: string; isError: boolean; text: string }> }
interface Step { prompt: string; call?: { name: string; arguments: JsonObject }; before?: () => void }

async function runSession(root: string, label: string, options: { codemode: boolean; env?: NodeJS.ProcessEnv; steps: Step[] }): Promise<{ requests: RecordedRequest[]; errors: string[]; cwd: string }> {
	const sdk = await import("@earendil-works/pi-coding-agent");
	const ai = await import("@earendil-works/pi-ai");
	const { default: gentleGuide } = await import("../extensions/gentle-guide.ts");
	const { registerCompactCodemode } = await import("../lib/codemode-renderer.ts");
	const cwd = join(root, `repo-${label}`);
	mkdirSync(cwd);
	const requests: RecordedRequest[] = [];
	const errors: string[] = [];
	const queue: Array<{ name: string; arguments: JsonObject } | undefined> = [];
	let calls = 0;
	const model = { id: "driver", name: "Local driver", provider: "hidden-fixture", api: "hidden-fixture", baseUrl: "http://invalid.local", reasoning: false, input: ["text"], contextWindow: 1_000_000, maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as const;
	const settings = sdk.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off", packages: [] });
	const runtime = await sdk.ModelRuntime.create({ credentials: new ai.InMemoryCredentialStore(), modelsPath: null, modelsStorePath: join(root, `models-${label}.json`), refreshOnCreate: false, allowModelNetwork: false });
	const loader = new sdk.DefaultResourceLoader({
		cwd, agentDir: join(root, "profile"), settingsManager: settings,
		noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		extensionFactories: [(pi: ExtensionAPI) => {
			gentleGuide(pi, options.env ?? {});
			registerCompactCodemode(pi);
			pi.registerProvider("hidden-fixture", {
				api: "hidden-fixture", apiKey: "fixture-only", baseUrl: "http://invalid.local",
				models: [{ id: model.id, name: model.name, reasoning: false, input: ["text"], cost: model.cost, contextWindow: model.contextWindow, maxTokens: model.maxTokens }],
				streamSimple(_model, context) {
					requests.push({
						systemPrompt: ai.getCurrentSystemPrompt(context.messages) ?? "",
						tools: (ai.getCurrentTools(context.messages) ?? []).map((tool) => tool.name),
						toolResults: context.messages.flatMap((message) => message.role === "toolResult"
							? [{ name: message.toolName, isError: message.isError, text: message.content.map((part) => part.type === "text" ? part.text : "").join("") }] : []),
					});
					const request = queue.shift();
					calls += 1;
					const stream = ai.createAssistantMessageEventStream();
					const message: AssistantMessage = { role: "assistant", api: model.api, provider: model.provider, model: model.id, content: [], stopReason: "pending" as never, timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
					queueMicrotask(() => {
						stream.push({ type: "start", partial: message });
						if (request) {
							const toolCall: ToolCall = { type: "toolCall", id: `call-${calls}`, ...request };
							message.content.push(toolCall);
							stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
							stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
						}
						message.stopReason = request ? "toolUse" : "stop";
						stream.push({ type: "done", reason: message.stopReason, message });
						stream.end();
					});
					return stream;
				},
			});
		}],
	});
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	const { session } = await sdk.createAgentSession({
		cwd, agentDir: join(root, "profile"), modelRuntime: runtime, model: model as never, thinkingLevel: "off", resourceLoader: loader,
		tools: ["read", "gentle_guide", ...(options.codemode ? ["codemode"] : [])],
		sessionManager: sdk.SessionManager.inMemory(cwd), settingsManager: settings,
	});
	try {
		await session.bindExtensions({ mode: "json", onError: (error) => errors.push(error.error) });
		for (const step of options.steps) {
			step.before?.();
			queue.push(step.call, undefined);
			await session.prompt(step.prompt, { source: "interactive" });
		}
	} finally {
		await session.abort();
		session.dispose();
	}
	return { requests, errors, cwd };
}

function fixture(t: { after: (fn: () => void) => void }): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "gentle-hidden-tools-")));
	mkdirSync(join(root, "profile"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

const codemodeCall = (code: string) => ({ name: "codemode", arguments: { code } });
const GUIDE_ROUTE = /gentle_guide is not declared: call it from codemode/;

test("with codemode the guide tool leaves the request, stays callable from codemode, and the list is stable", { timeout: 60_000 }, async (t) => {
	const root = fixture(t);
	const run = await runSession(root, "hidden", { codemode: true, steps: [
		{ prompt: "Start the tour.", call: codemodeCall('return await tools.gentle_guide({ action: "start" });') },
	] });
	assert.deepEqual(run.errors, []);
	assert.equal(run.requests.length, 2, "a tool turn and a reply turn per prompt");
	for (const request of run.requests) {
		assert.deepEqual(request.tools, ["read", "codemode"], "only the reachable declarations are sent");
		assert.match(request.systemPrompt, GUIDE_ROUTE);
		assert.doesNotMatch(request.systemPrompt, /- gentle_guide: /, "a hidden tool's snippet leaves the tool list too");
	}
	assert.equal(new Set(run.requests.map((request) => JSON.stringify(request.tools))).size, 1, "consecutive requests carry the same tool list");
	assert.equal(new Set(run.requests.map((request) => request.systemPrompt)).size, 1, "and the same system prompt");
	const [guide] = [run.requests[1].toolResults.at(-1)!];
	assert.equal(guide.name, "codemode");
	assert.equal(guide.isError, false);
	assert.match(guide.text, /Script completed[\s\S]*Tour steps: /, "the hidden guide tool ran from codemode");
	assert.doesNotMatch(guide.text, /not a function|is not defined|unknown tool/i);
});

test("without codemode the guide tool stays a direct declaration and no route is named", { timeout: 60_000 }, async (t) => {
	const root = fixture(t);
	const run = await runSession(root, "direct", { codemode: false, steps: [{ prompt: "hello" }, { prompt: "again" }] });
	assert.deepEqual(run.errors, []);
	for (const request of run.requests) {
		assert.deepEqual([...request.tools].sort(), ["gentle_guide", "read"]);
		assert.doesNotMatch(request.systemPrompt, GUIDE_ROUTE);
	}
});

// Verifier probe (mwb9y35y-23-1w1c): a model that calls a hidden tool by its
// own name still reaches it, because the tool stays active.
test("a hidden tool called directly by name still runs", { timeout: 60_000 }, async (t) => {
	const root = fixture(t);
	const run = await runSession(root, "direct-call", { codemode: true, steps: [
		{ prompt: "Start the tour.", call: { name: "gentle_guide", arguments: { action: "start" } } },
	] });
	assert.deepEqual(run.errors, []);
	assert.deepEqual(run.requests[0].tools, ["read", "codemode"], "the guide tool is hidden while the call is made");
	const [guide] = [run.requests[1].toolResults.at(-1)!];
	assert.equal(guide.name, "gentle_guide");
	assert.equal(guide.isError, false);
	assert.match(guide.text, /Tour steps: /);
});
