import assert from "node:assert/strict";
import test from "node:test";
import { herdrAgentLabel, metadataArgs } from "../lib/herdr-activity.ts";

// The Herdr activity reporter extension is gone (gslite); the agent label it
// shared with extensions/gentle-agent-status.ts stays in lib/herdr-activity.ts.
// With the launcher's reporter handoff gone the label is always `pi`.
test("activity metadata follows the agent label that owns the pane", () => {
	assert.equal(herdrAgentLabel({}), "pi");
	assert.equal(herdrAgentLabel({ GENTLE_SHELL_HERDR_REPORTER: "1" }), "pi");
	assert.deepEqual(metadataArgs("pane", "◐ one", 7, "gentle-shell"), ["pane", "report-metadata", "pane", "--source", "gentle:activity",
		"--agent", "gentle-shell", "--seq", "7", "--ttl-ms", "30000", "--token", "summary=◐ one", "--clear-token", "summary2"]);
	assert.deepEqual(metadataArgs("pane", null, 8), ["pane", "report-metadata", "pane", "--source", "gentle:activity",
		"--agent", "pi", "--seq", "8", "--ttl-ms", "30000", "--clear-token", "summary", "--clear-token", "summary2"]);
});
