import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { validatePrivateWindowsDacl, validatePrivateWindowsOwner } from "../lib/review-candidate-view-owner.ts";
import {
	DEFAULT_HERDR_TASK_SUMMARY_SETTINGS, HERDR_SUMMARY_COLORS, HERDR_TASK_SUMMARY_SCHEMA,
	resolveHerdrTaskSummarySettings, writeHerdrTaskSummarySettings,
	type HerdrTaskSummarySettings,
} from "../lib/herdr-task-summary-policy.ts";

// Fixtures live under the system temp directory, never inside the worktree.
// fs.rmSync (not the named export) because one test mocks it on the fs object.
const root = mkdtempSync(join(tmpdir(), "gentle-herdr-task-summary-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));

function fixture() {
	const home = mkdtempSync(join(root, "case-"));
	return { options: { gentlePiConfigHome: home }, home, file: join(home, "herdr-task-summary.json") };
}

// Windows has no POSIX mode bits (Node reports 0o666 for any writable file), so the
// privacy proof there is the DACL. writeHerdrTaskSummarySettings sets no DACL itself: the
// file only inherits the config home's DACL. The test gives its own temp home an
// owner-only protected DACL and proves the atomic write keeps exactly that, with no
// explicit or broader ACE. It does not prove privacy under a broader real config home.
function windowsAcl(path: string): { user: string; localAdministrator: string; owner: string; dacl: string } {
	const system32 = realpathSync.native("\\\\?\\GLOBALROOT\\SystemRoot\\System32");
	const script = "$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';$p=$env:GENTLE_TEST_ACL_PATH;$s=[System.Security.AccessControl.AccessControlSections]::Owner -bor [System.Security.AccessControl.AccessControlSections]::Access;$a=if([System.IO.Directory]::Exists($p)){[System.IO.Directory]::GetAccessControl($p,$s)}else{[System.IO.File]::GetAccessControl($p,$s)};@{user=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value;localAdministrator=(New-Object System.Security.AccessControl.RawSecurityDescriptor 'D:(A;;FA;;;LA)').DiscretionaryAcl[0].SecurityIdentifier.Value;owner=$a.GetOwner([System.Security.Principal.SecurityIdentifier]).Value;dacl=$a.GetSecurityDescriptorSddlForm([System.Security.AccessControl.AccessControlSections]::Access)}|ConvertTo-Json -Compress";
	return JSON.parse(execFileSync(join(system32, "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env: { ...process.env, SystemRoot: dirname(system32), GENTLE_TEST_ACL_PATH: path } }));
}
function privateWindowsHome(home: string): void {
	const system32 = realpathSync.native("\\\\?\\GLOBALROOT\\SystemRoot\\System32");
	execFileSync(join(system32, "icacls.exe"), [home, "/inheritance:r", "/grant:r", `*${windowsAcl(home).user}:(OI)(CI)F`, "*S-1-5-18:(OI)(CI)F", "*S-1-5-32-544:(OI)(CI)F"], { timeout: 30_000, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
	const acl = windowsAcl(home);
	validatePrivateWindowsOwner(acl.owner, acl.user);
	validatePrivateWindowsDacl(acl.dacl, acl.user, true, acl.localAdministrator);
}
function assertPrivateSettingsFile(path: string): void {
	if (process.platform !== "win32") { assert.equal(statSync(path).mode & 0o777, 0o600); return; }
	const acl = windowsAcl(path);
	validatePrivateWindowsOwner(acl.owner, acl.user);
	validatePrivateWindowsDacl(acl.dacl, acl.user, false, acl.localAdministrator);
}

test("missing settings preserve legacy defaults and return independent values", () => {
	const { options, file } = fixture();
	assert.deepEqual(resolveHerdrTaskSummarySettings(options), {
		settings: DEFAULT_HERDR_TASK_SUMMARY_SETTINGS, malformed: false, readError: false,
		source: "default", globalFile: file,
	});
	resolveHerdrTaskSummarySettings(options).settings.enabled = false;
	assert.equal(resolveHerdrTaskSummarySettings(options).settings.enabled, true);
});

test("all semantic roles persist atomically at 0600; visibility preserves both colors", () => {
	const { options, file, home } = fixture();
	if (process.platform === "win32") privateWindowsHome(home);
	assert.deepEqual(HERDR_SUMMARY_COLORS, ["accent", "text", "muted", "dim", "success", "warning", "error"]);
	let writes = 0;
	const total = HERDR_SUMMARY_COLORS.length * HERDR_SUMMARY_COLORS.length * 2;
	for (const summaryColor of HERDR_SUMMARY_COLORS) {
		for (const continuationColor of HERDR_SUMMARY_COLORS) {
			for (const enabled of [false, true]) {
				writes++;
				const settings = { enabled, summaryColor, continuationColor };
				assert.equal(writeHerdrTaskSummarySettings(settings, options), file);
				assert.deepEqual(resolveHerdrTaskSummarySettings(options), {
					settings, malformed: false, readError: false, source: "global_file", globalFile: file,
				});
				assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { schema: HERDR_TASK_SUMMARY_SCHEMA, ...settings });
				// POSIX checks the mode of every write. Each Windows ACL read is a PowerShell
				// process, so there the first (create) and last (replace) writes are proven.
				if (process.platform !== "win32" || writes === 1 || writes === total) assertPrivateSettingsFile(file);
				assert.deepEqual(readdirSync(home), ["herdr-task-summary.json"]);
			}
		}
	}
});

test("strict writer rejects wrong types, unknown roles and extra/missing fields without effects", () => {
	const { options, file, home } = fixture();
	const valid = { ...DEFAULT_HERDR_TASK_SUMMARY_SETTINGS };
	writeHerdrTaskSummarySettings(valid, options);
	const original = readFileSync(file, "utf8");
	for (const invalid of [null, [], {}, { ...valid, enabled: "false" }, { ...valid, summaryColor: "#abcdef" },
		{ ...valid, continuationColor: "blue" }, { ...valid, summaryColor: 1 }, { ...valid, extra: true },
		{ enabled: true, summaryColor: "accent" }]) {
		assert.throws(() => writeHerdrTaskSummarySettings(invalid as HerdrTaskSummarySettings, options), TypeError);
		assert.equal(readFileSync(file, "utf8"), original);
		assert.deepEqual(readdirSync(home), ["herdr-task-summary.json"]);
	}
});

test("malformed existing settings never get silently overwritten", () => {
	const { options, file, home } = fixture();
	const valid = DEFAULT_HERDR_TASK_SUMMARY_SETTINGS;
	for (const raw of ["{", "null", "[]", "{}", JSON.stringify({ ...valid, schema: "wrong" }),
		JSON.stringify({ schema: HERDR_TASK_SUMMARY_SCHEMA, ...valid, enabled: 0 }),
		JSON.stringify({ schema: HERDR_TASK_SUMMARY_SCHEMA, ...valid, summaryColor: "red" }),
		JSON.stringify({ schema: HERDR_TASK_SUMMARY_SCHEMA, ...valid, continuationColor: null }),
		JSON.stringify({ schema: HERDR_TASK_SUMMARY_SCHEMA, ...valid, unknown: true })]) {
		writeFileSync(file, raw);
		assert.deepEqual(resolveHerdrTaskSummarySettings(options), {
			settings: valid, malformed: true, readError: false, source: "global_file", globalFile: file,
		});
		assert.throws(() => writeHerdrTaskSummarySettings(valid, options), /Refusing/);
		assert.equal(readFileSync(file, "utf8"), raw);
		assert.deepEqual(readdirSync(home), ["herdr-task-summary.json"]);
	}
});

test("unreadable non-file and bounded oversized stores refuse writes without effects", () => {
	for (const directory of [true, false]) {
		const { options, file, home } = fixture();
		if (directory) mkdirSync(file); else writeFileSync(file, " ".repeat(4097));
		assert.deepEqual(resolveHerdrTaskSummarySettings(options), {
			settings: DEFAULT_HERDR_TASK_SUMMARY_SETTINGS, malformed: false, readError: true,
			source: "global_file", globalFile: file,
		});
		assert.throws(() => writeHerdrTaskSummarySettings(DEFAULT_HERDR_TASK_SUMMARY_SETTINGS, options), /Refusing/);
		assert.equal(statSync(file).isDirectory(), directory);
		if (!directory) assert.equal(readFileSync(file, "utf8"), " ".repeat(4097));
		assert.deepEqual(readdirSync(home), ["herdr-task-summary.json"]);
	}
});

for (const step of ["writeFileSync", "renameSync"] as const) test(`a failed ${step} removes the temporary file and keeps the previous store`, t => {
	const { options, file, home } = fixture();
	writeHerdrTaskSummarySettings({ ...DEFAULT_HERDR_TASK_SUMMARY_SETTINGS, enabled: false }, options);
	const before = readFileSync(file, "utf8");
	const original = fs[step];
	const failure = Object.assign(new Error(`controlled ${step} failure`), { code: "ENOSPC" });
	t.mock.method(fs, step, (...args: unknown[]) => {
		// The temporary file exists when the failure happens, as with a full disk.
		if (step === "writeFileSync") Reflect.apply(original, fs, [args[0], "", { flag: "wx", mode: 0o600 }]);
		throw failure;
	});
	syncBuiltinESMExports();
	try {
		assert.throws(() => writeHerdrTaskSummarySettings(DEFAULT_HERDR_TASK_SUMMARY_SETTINGS, options), failure);
	} finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
	assert.deepEqual(readdirSync(home).filter(name => name.endsWith(".tmp")), []);
	assert.equal(readFileSync(file, "utf8"), before);
	assert.equal(resolveHerdrTaskSummarySettings(options).settings.enabled, false);
});

test("a failed cleanup never masks the original write failure", t => {
	const { options } = fixture();
	const original = fs.writeFileSync;
	const failure = Object.assign(new Error("controlled write failure"), { code: "ENOSPC" });
	t.mock.method(fs, "writeFileSync", (...args: unknown[]) => {
		Reflect.apply(original, fs, [args[0], "", { flag: "wx", mode: 0o600 }]);
		throw failure;
	});
	t.mock.method(fs, "rmSync", () => { throw Object.assign(new Error("controlled cleanup failure"), { code: "EACCES" }); });
	syncBuiltinESMExports();
	try {
		assert.throws(() => writeHerdrTaskSummarySettings(DEFAULT_HERDR_TASK_SUMMARY_SETTINGS, options), failure);
	} finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});
