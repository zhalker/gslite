import { isAbsolute, resolve as resolvePath } from "node:path";

// #1690: the gentle-shell launcher injects the gentle-pi package into the
// parent pi with `-e` instead of a settings declaration, so delegated children
// would otherwise start without it. The launcher records the exact extension
// set it injected in this variable; the subagent runner forwards that set to
// every child. Kept free of launcher imports so the runner can load it cheaply.
export const CHILD_PACKAGE_INJECTION_ENV = "GENTLE_SHELL_CHILD_PACKAGE_INJECTION";

const CHILD_PACKAGE_INJECTION_VERSION = 1;

export interface ChildPackageInjection {
	// True for a launcher takeover: the parent ran with --no-extensions, so the
	// child must too, or settings discovery would load a second gentle-pi.
	noExtensions: boolean;
	// Absolute extension paths, in the order the launcher passed them to `-e`.
	// A takeover also re-enables pi-rust built-in extensions, which
	// --no-extensions turns off, as exact `builtin:<name>` entries in the same
	// list (issue #45).
	extensionPaths: string[];
	// The working directory of the project whose settings the launcher checked
	// for a takeover. A delegated child may inherit the takeover only when it
	// starts in that same project; another project must keep its own settings
	// discovery (CodeRabbit review of #60).
	projectCwd?: string;
}

const BUILTIN_EXTENSION_ENTRY = /^builtin:[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function encodeChildPackageInjection(value: ChildPackageInjection): string {
	return JSON.stringify({
		version: CHILD_PACKAGE_INJECTION_VERSION,
		noExtensions: value.noExtensions,
		extensionPaths: value.extensionPaths,
		...(value.projectCwd === undefined ? {} : { projectCwd: value.projectCwd }),
	});
}

// Returns undefined for an absent or invalid value and never throws: a bad
// signal must degrade to "no forwarding", not break a child launch. The path
// flavor is injectable so tests can check Windows paths on any platform.
export function parseChildPackageInjection(
	env: Record<string, string | undefined>,
	pathFlavor: { isAbsolute(path: string): boolean } = { isAbsolute },
): ChildPackageInjection | undefined {
	const raw = env[CHILD_PACKAGE_INJECTION_ENV];
	if (raw === undefined || raw.length === 0) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
	const record = parsed as Record<string, unknown>;
	if (record.version !== CHILD_PACKAGE_INJECTION_VERSION) return undefined;
	if (typeof record.noExtensions !== "boolean") return undefined;
	const paths = record.extensionPaths;
	if (!Array.isArray(paths) || paths.length === 0) return undefined;
	const extensionPaths: string[] = [];
	for (const path of paths) {
		if (typeof path !== "string" || path.length === 0) return undefined;
		if (!BUILTIN_EXTENSION_ENTRY.test(path) && !pathFlavor.isAbsolute(path)) return undefined;
		extensionPaths.push(path);
	}
	const rawProjectCwd = record.projectCwd;
	let projectCwd: string | undefined;
	if (rawProjectCwd !== undefined) {
		if (typeof rawProjectCwd !== "string" || rawProjectCwd.length === 0 || !pathFlavor.isAbsolute(rawProjectCwd)) return undefined;
		projectCwd = rawProjectCwd;
	}
	return {
		noExtensions: record.noExtensions,
		extensionPaths,
		...(projectCwd === undefined ? {} : { projectCwd }),
	};
}

// Whether a delegated child starts in the project whose settings a takeover
// checked. Signals without a recorded project (package-root injection and
// older signals) keep applying everywhere.
export function childPackageInjectionAppliesToCwd(
	injection: ChildPackageInjection,
	cwd: string,
	pathFlavor: { resolve(path: string): string } = { resolve: resolvePath },
	platform: NodeJS.Platform = process.platform,
): boolean {
	if (injection.projectCwd === undefined) return true;
	const normalize = (value: string) => {
		const resolved = pathFlavor.resolve(value);
		return platform === "win32" ? resolved.toLowerCase() : resolved;
	};
	return normalize(cwd) === normalize(injection.projectCwd);
}

// Plain argv elements for a child pi: spawned without a shell, so no quoting.
export function childPackageExtensionArgs(injection: ChildPackageInjection): string[] {
	const args = injection.noExtensions ? ["--no-extensions"] : [];
	for (const path of injection.extensionPaths) args.push("--extension", path);
	return args;
}
