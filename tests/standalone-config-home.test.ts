import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gentlePiConfigHome } from "../lib/agent-home.ts";
import { gentleAiDevBinaryRegistrationPath, gentleAiIsolationEnv } from "../lib/gentle-ai-binary.ts";
import { GENTLE_SHELL_CONFIG_HOME_ENV, setBundledInstallForTesting } from "../lib/gentle-shell-bundled.ts";
import { createActiveProfileReader } from "../extensions/gentle-shell.ts";
import { readBannerConfig } from "../extensions/startup-banner.ts";

// The retained config-home resolution (S9 + Path B). The standalone launcher
// (phase 3) that used to own the isolated home and the GENTLE_SHELL_CONFIG_HOME
// marker is gone; the resolver, the marker name and the bundled install still
// keep these rules, so the tests here cover only the retained surface.

const MARKER = "GENTLE_SHELL_CONFIG_HOME";

function scratch(): string {
	return realpathSync(mkdtempSync(join(tmpdir(), "standalone-config-home-")));
}

test("the config-home marker keeps its name, never GENTLE_PI_CONFIG_HOME", () => {
	assert.equal(GENTLE_SHELL_CONFIG_HOME_ENV, MARKER);
});

test("config home precedence: explicit GENTLE_PI_CONFIG_HOME > config-home marker > ~/.pi/gentle-ai; empty counts as unset", () => {
	const home = scratch();
	const env = (extra: Record<string, string>) => ({ HOME: home, USERPROFILE: home, ...extra });
	const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	try {
		assert.equal(gentlePiConfigHome(env({})), join(home, ".pi", "gentle-ai"));
		assert.equal(gentlePiConfigHome(env({ [MARKER]: "/shell/gentle-ai" })), "/shell/gentle-ai");
		assert.equal(gentlePiConfigHome(env({ [MARKER]: "/shell/gentle-ai", GENTLE_PI_CONFIG_HOME: "/explicit" })), "/explicit");
		assert.equal(gentlePiConfigHome(env({ [MARKER]: "/shell/gentle-ai", GENTLE_PI_CONFIG_HOME: "" })), "/shell/gentle-ai");
		assert.equal(gentlePiConfigHome(env({ [MARKER]: "" })), join(home, ".pi", "gentle-ai"));
		assert.equal(gentlePiConfigHome(env({ [MARKER]: "relative/gentle-ai" })), join(home, ".pi", "gentle-ai"), "a relative marker is ignored");
	} finally {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
});

test("a bundled prefix still outranks the explicit override and the marker", (t) => {
	const prefix = scratch();
	setBundledInstallForTesting({ root: prefix });
	t.after(() => setBundledInstallForTesting(undefined));
	assert.equal(
		gentlePiConfigHome({ GENTLE_SHELL_PREFIX: prefix, GENTLE_PI_CONFIG_HOME: "/explicit", [MARKER]: "/shell/gentle-ai" }),
		join(prefix, "config", "gentle-ai"),
	);
});

test("the banner and profile readers follow the same resolver, including an empty GENTLE_PI_CONFIG_HOME", async (t) => {
	const root = scratch();
	const config = join(root, "shell", "gentle-ai");
	mkdirSync(config, { recursive: true });
	writeFileSync(join(config, "banner.json"), JSON.stringify({ showTextLogo: false }));
	writeFileSync(join(config, "profiles.json"), JSON.stringify({ kind: "gentle-pi.agent_model_profiles", version: 1, active: "fast", profiles: { fast: {} } }));
	const previous = { marker: process.env[MARKER], explicit: process.env.GENTLE_PI_CONFIG_HOME };
	process.env[MARKER] = config;
	process.env.GENTLE_PI_CONFIG_HOME = "";
	t.after(() => {
		if (previous.marker === undefined) delete process.env[MARKER];
		else process.env[MARKER] = previous.marker;
		if (previous.explicit === undefined) delete process.env.GENTLE_PI_CONFIG_HOME;
		else process.env.GENTLE_PI_CONFIG_HOME = previous.explicit;
	});
	assert.equal((await readBannerConfig()).showTextLogo, false);
	assert.equal(createActiveProfileReader({ [MARKER]: config, GENTLE_PI_CONFIG_HOME: "" })(), "fast");
});

test("Gentle AI processes started with the config-home marker get the bundled-style config pair", () => {
	const env = gentleAiIsolationEnv({ PATH: "/bin", [MARKER]: "/os-home/.gentle-shell/gentle-ai" });
	assert.equal(env.GENTLE_AI_PI_CONFIG_DIR, "/os-home/.gentle-shell/gentle-ai");
	assert.equal(env.GENTLE_PI_CONFIG_HOME, "/os-home/.gentle-shell", "Gentle AI 4.0.0 reads it as the parent of its gentle-ai folder");
	assert.equal(env.PATH, "/bin");
	assert.equal(env.GENTLE_AI_HOME, undefined, "outside a bundled prefix Gentle AI keeps its own state where it was");
});

test("without the marker, or with an explicit GENTLE_PI_CONFIG_HOME, Gentle AI's environment is unchanged", () => {
	const plain = { PATH: "/bin" };
	assert.equal(gentleAiIsolationEnv(plain), plain);
	const explicit = { PATH: "/bin", GENTLE_PI_CONFIG_HOME: "/explicit", [MARKER]: "/os-home/.gentle-shell/gentle-ai" };
	assert.equal(gentleAiIsolationEnv(explicit), explicit);
});

test("the main-channel dev-binary registration ignores the marker and an empty GENTLE_PI_CONFIG_HOME", () => {
	assert.equal(
		gentleAiDevBinaryRegistrationPath({ env: { [MARKER]: "/os-home/.gentle-shell/gentle-ai", GENTLE_PI_CONFIG_HOME: "" }, home: "/os-home" }),
		join("/os-home", ".pi", "gentle-ai", "dev-binary.json"),
	);
	assert.equal(gentleAiDevBinaryRegistrationPath({ env: { GENTLE_PI_CONFIG_HOME: "/explicit" }, home: "/os-home" }), join("/explicit", "dev-binary.json"));
});
