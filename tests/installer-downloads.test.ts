import assert from "node:assert/strict";
import test from "node:test";
import * as downloads from "../scripts/installer-downloads.mjs";

// The standalone installer's download helpers were retired with the launcher.
// Only the Engram version lib/gentle-ai-binary.ts reads to locate a bundled
// prefix's Engram stays.
test("installer-downloads keeps only the Engram version a bundled prefix carries", () => {
	assert.equal(downloads.engramPinVersion, "3.7.2");
	assert.deepEqual(Object.keys(downloads).sort(), ["engramPinVersion"]);
});
