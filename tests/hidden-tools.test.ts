import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AssistantMessage, JsonObject, ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { hideBehindCodemode } from "../lib/hidden-tools.ts";

// Rarely used and state-bound tools leave the primary request's declarations
// only while codemode, a route the prompt names, still reaches them; without
// codemode they stay direct declarations. Real Pi SDK sessions, offline
// provider: each request's declared tools and its tool results are recorded.
//
// The fixture registers its own hidden tool. The behaviour under test belongs
// to lib/hidden-tools.ts, which the orchestrator tools still use, so this file
// does not depend on any product feature.

const TOOL = "hidden_fixture";

const hiddenFixture = (pi: ExtensionAPI): void => {
	pi.registerTool({
		name: TOOL,
		label: "Hidden fixture",
		description: "A fixture tool that reports that it ran.",
		promptSnippet: "Hidden fixture: reports that it ran.",
		parameters: Type.Object({}),
		prepareLoadout: hideBehindCodemode(TOOL),
		async execute() {
			return { content: [{ type: "text" as const, text: "fixture ran" }], details: {} };
		},
	});
};

interface RecordedRequest { systemPrompt: string; tools: string[]; toolResults: Array<{ name: string; isError: boolean; text: string }> }
interface Step { prompt: string; call?: { name: string; arguments: JsonObject }; before?: () => void }

async function runSession(root: string, label: string, options: { codemode: boolean; steps: Step[] }): Promise<{ requests: RecordedRequest[]; errors: string[] }> {
	const sdk = await import("@earendil-works/pi-coding-agent");
	const ai = await import("@earendil-works/pi-ai");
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
			hiddenFixture(pi);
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
		tools: ["read", TOOL, ...(options.codemode ? ["codemode"] : [])],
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
	return { requests, errors };
}

function fixture(t: { after: (fn: () => void) => void }): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "gslite-hidden-tools-")));
	mkdirSync(join(root, "profile"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

const codemodeCall = (code: string) => ({ name: "codemode", arguments: { code } });

test("with codemode a hidden tool leaves the request, stays callable from codemode, and the list is stable", { timeout: 60_000 }, async (t) => {
	const root = fixture(t);
	const run = await runSession(root, "hidden", { codemode: true, steps: [
		{ prompt: "Run it.", call: codemodeCall(`return await tools.${TOOL}({});`) },
	] });
	assert.deepEqual(run.errors, []);
	assert.equal(run.requests.length, 2, "a tool turn and a reply turn per prompt");
	for (const request of run.requests) {
		assert.deepEqual(request.tools, ["read", "codemode"], "only the reachable declarations are sent");
		assert.doesNotMatch(request.systemPrompt, new RegExp(`- ${TOOL}: `), "a hidden tool's snippet leaves the tool list too");
	}
	assert.equal(new Set(run.requests.map((request) => JSON.stringify(request.tools))).size, 1, "consecutive requests carry the same tool list");
	assert.equal(new Set(run.requests.map((request) => request.systemPrompt)).size, 1, "and the same system prompt");
	const result = run.requests[1].toolResults.at(-1)!;
	assert.equal(result.name, "codemode");
	assert.equal(result.isError, false);
	assert.match(result.text, /fixture ran/, "the hidden tool ran from codemode");
	assert.doesNotMatch(result.text, /not a function|is not defined|unknown tool/i);
});

test("without codemode the same tool stays a direct declaration", { timeout: 60_000 }, async (t) => {
	const root = fixture(t);
	const run = await runSession(root, "direct", { codemode: false, steps: [{ prompt: "hello" }, { prompt: "again" }] });
	assert.deepEqual(run.errors, []);
	for (const request of run.requests) {
		assert.deepEqual([...request.tools].sort(), [TOOL, "read"]);
		assert.match(request.systemPrompt, new RegExp(`- ${TOOL}: `), "the declaration keeps its snippet");
	}
});

// The property COORDINATION_TOOLS_ROUTE promises: a hidden tool stays active, so
// a direct call by name still reaches it even though it left the declarations.
test("a hidden tool called directly by name still runs", { timeout: 60_000 }, async (t) => {
	const root = fixture(t);
	const run = await runSession(root, "direct-call", { codemode: true, steps: [
		{ prompt: "Run it directly.", call: { name: TOOL, arguments: {} } },
	] });
	assert.deepEqual(run.errors, []);
	assert.deepEqual(run.requests[0].tools, ["read", "codemode"], "the tool is hidden while the call is made");
	const result = run.requests[1].toolResults.at(-1)!;
	assert.equal(result.name, TOOL);
	assert.equal(result.isError, false);
	assert.match(result.text, /fixture ran/);
});
