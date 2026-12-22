export const QUIET_TOOLS_ENV = "GENTLE_PI_QUIET_TOOLS";

export function quietToolsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[QUIET_TOOLS_ENV] !== "0";
}
