import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { requiredPaths } from "../scripts/verify-package-files.mjs";

test("the star prompt is not shipped or required by the package", () => {
	for (const path of ["extensions/gentle-star-prompt.ts", "lib/star-prompt.ts"]) {
		assert.equal(existsSync(new URL(`../${path}`, import.meta.url)), false, `${path} must not ship`);
		assert.equal(requiredPaths.includes(path), false, `${path} must not be required`);
	}
});
