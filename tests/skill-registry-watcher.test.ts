import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const extensionUrl = pathToFileURL(join(import.meta.dirname, "..", "extensions", "skill-registry.ts")).href;

/** The slice of a spawned test host that bounded cleanup touches; a fake can stand in. */
interface OwnedChild {
	readonly pid?: number;
	readonly exitCode: number | null;
	readonly signalCode: NodeJS.Signals | null;
	readonly connected: boolean;
	disconnect(): void;
	kill(): boolean;
	once(event: "exit", listener: () => void): unknown;
	removeListener(event: "exit", listener: () => void): unknown;
}

/**
 * Stop one test-owned host within a hard bound: disconnect and wait up to
 * `graceMs` for a graceful exit, then signal only this child and wait up to
 * `killGraceMs`. If it still has not exited, reject so the caller keeps the
 * directory the child may still hold. Every timer and listener is released on
 * every path.
 */
async function stopOwnedChild(child: OwnedChild, { graceMs = 5000, killGraceMs = 2000 } = {}): Promise<void> {
	const exited = () => child.exitCode !== null || child.signalCode !== null;
	if (exited()) return;
	let onExit!: () => void;
	const exit = new Promise<void>((resolve) => { onExit = resolve; });
	child.once("exit", onExit);
	const waitForExit = async (ms: number) => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([exit.then(() => true), new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(exited()), ms); })]);
		} finally {
			clearTimeout(timer);
		}
	};
	try {
		if (child.connected) try { child.disconnect(); } catch { /* already gone: the exit wait decides */ }
		if (await waitForExit(graceMs)) return;
		try { child.kill(); } catch { /* the bounded wait below reports a child that survives */ }
		if (await waitForExit(killGraceMs)) return;
		throw new Error(`test-owned host pid ${child.pid ?? "unknown"} did not exit within ${graceMs} ms after disconnect plus ${killGraceMs} ms after kill; its directory was left in place`);
	} finally {
		child.removeListener("exit", onExit);
	}
}

test("#3143: idle scanning is bounded while silent watchers retain fallback and event refresh", { timeout: 25_000 }, t => {
	const root = mkdtempSync(join(tmpdir(), "gentle-skill-idle-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
		import assert from 'node:assert/strict';
		import fs from 'node:fs';
		import fsp from 'node:fs/promises';
		import { EventEmitter } from 'node:events';
		import { syncBuiltinESMExports } from 'node:module';
		import { join } from 'node:path';
		const root = ${JSON.stringify(root)}, cwd = join(root, 'project'), home = join(root, 'home');
		process.env.HOME = home; process.env.USERPROFILE = home;
		delete process.env.CODEX_HOME; delete process.env.GENTLE_PI_AGENTS_CHILD; delete process.env.GENTLE_PI_NO_SKILL_REGISTRY;
		fs.mkdirSync(home, {recursive:true});
		for(let i=0;i<375;i++) {
			const dir=join(cwd,'skills','skill-'+i); fs.mkdirSync(dir,{recursive:true});
			fs.writeFileSync(join(dir,'SKILL.md'),'---\\nname: skill-'+i+'\\ndescription: Original skill.\\n---\\n');
		}
		const listeners=[];
		fs.watch=(_path,_options,listener)=>{ listeners.push(listener); const watcher=new EventEmitter(); watcher.close=()=>{}; return watcher; };
		let skillReads=0;
		const read=fsp.readFile;
		fsp.readFile=async (path,...args)=>{ if(String(path).endsWith('SKILL.md')) skillReads++; return read(path,...args); };
		syncBuiltinESMExports();
		const interval=globalThis.setInterval;
		let poll, period;
		globalThis.setInterval=(callback,ms,...args)=>{ poll=callback; period=ms; return interval(callback,3600000,...args); };
		const {default: extension,__testing}=await import(${JSON.stringify(extensionUrl)});
		const events=new Map();
		extension({on:(name,fn)=>events.set(name,fn),registerCommand(){},registerFlag(){},getFlag:()=>false});
		const ctx={cwd,hasUI:true,ui:{notify(){}}};
		const registry=join(cwd,'.atl','skill-registry.md'), skill=join(cwd,'skills','skill-0','SKILL.md');
		const waitFor=async text=>{const end=Date.now()+8000; while(Date.now()<end){if(fs.existsSync(registry)&&fs.readFileSync(registry,'utf8').includes(text))return; await new Promise(r=>setTimeout(r,20));} assert.fail('refresh did not publish '+text);};
		try {
			await events.get('session_start')(undefined,ctx); await __testing.startupSettled();
			assert.ok(listeners.length>0); assert.ok(poll);
			skillReads=0;
			fs.writeFileSync(skill,'---\\nname: skill-0\\ndescription: Fallback detects missed event.\\n---\\n');
			poll(); await waitFor('Fallback detects missed event.');
			assert.equal(skillReads,375,'one fallback scan reads each fixture skill exactly once');
			console.log(JSON.stringify({skills:375,poll_ms:period,skill_reads_per_poll:skillReads,projected_idle_skill_reads_per_minute:skillReads*60000/period}));
			assert.ok(period>=30000 && period<=60000,'idle full scans must be at most twice per minute, with bounded missed-event recovery');
			fs.writeFileSync(skill,'---\\nname: skill-0\\ndescription: Watcher detects new event.\\n---\\n');
			listeners[0](); await waitFor('Watcher detects new event.');
		} finally {await events.get('session_shutdown')(undefined,ctx);}
	`], { encoding: "utf8", timeout: 23_000, env: { ...process.env, GIT_CEILING_DIRECTORIES: root, GIT_CONFIG_NOSYSTEM: "1" } });
	t.diagnostic(child.stdout.trim());
	assert.equal(child.error, undefined, `${child.error?.message}\n${child.stderr}`);
	assert.equal(child.status, 0, child.stderr);
});

test("independent extension hosts share disk bytes without sharing runtime captures", { timeout: 15_000 }, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "gentle-skill-two-hosts-"));
	const cwd = join(root, "project"), home = join(root, "home");
	mkdirSync(join(cwd, "skills", "disk"), { recursive: true });
	mkdirSync(home, { recursive: true });
	writeFileSync(join(cwd, "skills", "disk", "SKILL.md"), "---\nname: disk\ndescription: Disk skill.\n---\n");
	// Pi lists each host's capture itself; a same-name user-root copy shows which capture a host holds.
	const alphaCopy = join(home, ".agents", "skills", "alpha-copy", "SKILL.md"), betaCopy = join(home, ".agents", "skills", "beta-copy", "SKILL.md");
	for (const [path, name] of [[alphaCopy, "alpha"], [betaCopy, "beta"]]) {
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, `---\nname: ${name}\ndescription: User-root copy.\n---\n`);
	}
	const source = `
		const { default: extension, __testing } = await import(${JSON.stringify(extensionUrl)});
		const events = new Map(), commands = new Map();
		extension({ on: (name, fn) => events.set(name, fn), registerCommand: (name, command) => commands.set(name, command), registerFlag() {}, getFlag: () => false });
		const ctx = { cwd: ${JSON.stringify(cwd)}, hasUI: false, ui: { notify() {} } };
		const options = { skills: [], appendSystemPrompt: 'existing' };
		process.on('message', async message => {
			try {
				if (message.action === 'start') { await events.get('session_start')(undefined, ctx); await __testing.startupSettled(); }
				if (message.action === 'event') { options.skills = message.skills; await events.get('before_agent_start')({ systemPromptOptions: options }, ctx); }
				if (message.action === 'refresh') await commands.get('skill-registry:refresh').handler('', ctx);
				if (message.action === 'shutdown') await events.get('session_shutdown')(undefined, ctx);
				process.send({ prompt: options.appendSystemPrompt });
				if (message.action === 'shutdown') process.disconnect();
			} catch (error) { process.send({ error: String(error && error.stack || error) }); }
		});
		process.on('disconnect', () => process.exit(0));
	`;
	const createHost = () => {
		const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", source], {
			cwd, env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, CODEX_HOME: "", GIT_CEILING_DIRECTORIES: root, GIT_CONFIG_NOSYSTEM: "1", SYSTEMROOT: process.env.SYSTEMROOT },
			stdio: ["ignore", "pipe", "pipe", "ipc"],
		});
		let stderr = "";
		child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
		const send = (message: Record<string, unknown>) => new Promise<string>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`host failed to reply: ${stderr}`)), 5000);
			child.once("message", (reply: { prompt: string; error?: string }) => {
				clearTimeout(timer);
				if (reply.error) reject(new Error(reply.error)); else resolve(reply.prompt);
			});
			child.send(message);
		});
		return { child, send };
	};
	const a = createHost(), b = createHost();
	t.after(async () => {
		// Windows refuses to remove `root` while a host may still be running (seen as
		// intermittent EPERM), so stop both hosts within a bound before removing it.
		const stops = await Promise.allSettled([a, b].map(({ child }) => stopOwnedChild(child)));
		const failures = stops.flatMap((stop) => stop.status === "rejected" ? [String(stop.reason?.message ?? stop.reason)] : []);
		if (failures.length > 0) throw new Error(`cleanup kept ${root}: ${failures.join("; ")}`);
		rmSync(root, { recursive: true, force: true });
	});
	await Promise.all([a.send({ action: "start" }), b.send({ action: "start" })]);
	const registry = join(cwd, ".atl", "skill-registry.md");
	const bytes = readFileSync(registry), mtime = statSync(registry).mtimeMs;
	const alpha = join(root, "alpha", "SKILL.md"), beta = join(root, "beta", "SKILL.md");
	const [first, second] = await Promise.all([
		a.send({ action: "event", skills: [{ name: "alpha", description: "Alpha", filePath: alpha }] }),
		b.send({ action: "event", skills: [{ name: "beta", description: "Beta", filePath: beta }] }),
	]);
	assert.ok(!first.includes(alpha) && !first.includes(alphaCopy) && first.includes(betaCopy));
	assert.ok(!second.includes(beta) && !second.includes(betaCopy) && second.includes(alphaCopy));
	await Promise.all([a.send({ action: "refresh" }), b.send({ action: "refresh" })]);
	assert.deepEqual(readFileSync(registry), bytes);
	assert.equal(statSync(registry).mtimeMs, mtime);
	assert.ok((await a.send({ action: "event", skills: [] })).includes(alphaCopy));
	assert.ok(!(await b.send({ action: "event" })).includes(betaCopy));
	await Promise.all([a.send({ action: "shutdown" }), b.send({ action: "shutdown" })]);
});

test("bounded host cleanup waits for exit, signals only its child, and rejects without hanging", async () => {
	const fake = (onDisconnect: (child: FakeHost) => void, onKill: (child: FakeHost) => void) => new FakeHost(onDisconnect, onKill);
	class FakeHost extends EventEmitter implements OwnedChild {
		readonly pid = 4242;
		exitCode: number | null = null;
		signalCode: NodeJS.Signals | null = null;
		connected = true;
		disconnects = 0;
		kills = 0;
		readonly onDisconnect: (child: FakeHost) => void;
		readonly onKill: (child: FakeHost) => void;
		constructor(onDisconnect: (child: FakeHost) => void, onKill: (child: FakeHost) => void) { super(); this.onDisconnect = onDisconnect; this.onKill = onKill; }
		disconnect() { this.disconnects++; this.connected = false; this.onDisconnect(this); }
		kill() { this.kills++; this.onKill(this); return true; }
		exit(code: number | null, signal: NodeJS.Signals | null) { this.exitCode = code; this.signalCode = signal; this.emit("exit", code, signal); }
	}
	// Long bounds on the paths that settle: a leaked timer would keep this file alive past its hard timeout.
	const graceful = fake((child) => setImmediate(() => child.exit(0, null)), () => assert.fail("a graceful exit must not be signalled"));
	await stopOwnedChild(graceful, { graceMs: 60_000, killGraceMs: 60_000 });
	assert.deepEqual([graceful.disconnects, graceful.kills, graceful.listenerCount("exit")], [1, 0, 0]);

	const signalled = fake(() => {}, (child) => setImmediate(() => child.exit(null, "SIGTERM")));
	await stopOwnedChild(signalled, { graceMs: 20, killGraceMs: 60_000 });
	assert.deepEqual([signalled.disconnects, signalled.kills, signalled.listenerCount("exit")], [1, 1, 0]);

	const stuck = fake(() => {}, () => {});
	const started = Date.now();
	await assert.rejects(stopOwnedChild(stuck, { graceMs: 20, killGraceMs: 20 }), {
		message: "test-owned host pid 4242 did not exit within 20 ms after disconnect plus 20 ms after kill; its directory was left in place",
	});
	assert.ok(Date.now() - started < 5000, "a stuck child must be reported within the bounds");
	assert.deepEqual([stuck.disconnects, stuck.kills, stuck.listenerCount("exit")], [1, 1, 0]);

	const throwingKill = fake(() => {}, () => { throw new Error("EPERM: kill refused"); });
	await assert.rejects(stopOwnedChild(throwingKill, { graceMs: 20, killGraceMs: 20 }), /pid 4242 did not exit/);
	assert.equal(throwingKill.listenerCount("exit"), 0);

	const done = fake(() => assert.fail("an exited child is not disconnected"), () => assert.fail("an exited child is not signalled"));
	done.exitCode = 0;
	await stopOwnedChild(done);
	assert.equal(done.listenerCount("exit"), 0);
});

test("a watcher refresh pending at session shutdown neither regenerates nor touches the stale ctx", (t) => {
	const root = mkdtempSync(join(tmpdir(), "gentle-skill-watch-stale-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
		import assert from "node:assert/strict";
		import fs from "node:fs";
		import { syncBuiltinESMExports } from "node:module";
		import { join } from "node:path";
		const root = ${JSON.stringify(root)};
		const cwd = join(root, "workspace");
		const home = join(root, "home");
		process.env.HOME = home;
		process.env.USERPROFILE = home;
		delete process.env.CODEX_HOME;
		delete process.env.GENTLE_PI_AGENTS_CHILD;
		delete process.env.GENTLE_PI_NO_SKILL_REGISTRY;
		const failures = [];
		process.on("unhandledRejection", (error) => { failures.push("unhandledRejection: " + String(error)); process.exitCode = 1; console.error("unhandledRejection", error); });
		process.on("uncaughtException", (error) => { failures.push("uncaughtException: " + String(error)); process.exitCode = 1; console.error("uncaughtException", error); });
		const skill = join(cwd, "skills", "local", "SKILL.md");
		const writeSkill = (description) => fs.writeFileSync(skill, "---\\nname: local\\ndescription: " + description + "\\n---\\n");
		fs.mkdirSync(join(cwd, "skills", "local"), { recursive: true });
		fs.mkdirSync(home, { recursive: true });
		writeSkill("Initial skill.");
		// Capture the watcher listener so the debounce is armed deterministically,
		// independent of whether the OS delivers recursive-watch events in time.
		const nativeWatch = fs.watch;
		let refreshListener;
		fs.watch = function (path, options, listener) {
			refreshListener = listener;
			return nativeWatch(path, options, listener);
		};
		syncBuiltinESMExports();
		const { default: skillRegistry, __testing } = await import(${JSON.stringify(extensionUrl)});
		const events = new Map();
		skillRegistry({ on: (name, handler) => events.set(name, handler), registerCommand() {}, registerFlag() {}, getFlag: () => false });
		// Pi's runner throws on any ctx access once the session is replaced or reloaded.
		const makeCtx = () => {
			const notices = [];
			let stale = false;
			const guard = () => { if (stale) throw new Error("This extension ctx is stale after session replacement or reload"); };
			const ctx = {
				cwd,
				get hasUI() { guard(); return true; },
				get ui() { guard(); return { notify: (message, level) => notices.push({ message, level }) }; },
				get sessionManager() { guard(); return {}; },
			};
			return { ctx, notices, expire() { stale = true; } };
		};
		const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
		const registry = join(cwd, ".atl", "skill-registry.md");

		const old = makeCtx();
		await events.get("session_start")(undefined, old.ctx);
		await __testing.startupSettled();
		assert.ok(refreshListener, "fixture must start a recursive watcher");
		assert.match(fs.readFileSync(registry, "utf8"), /Initial skill/);
		const noticesBeforeShutdown = old.notices.length;
		refreshListener("change", "local/SKILL.md"); // Arms the debounced refresh.
		await events.get("session_shutdown")(undefined, old.ctx);
		old.expire();
		writeSkill("Changed after shutdown.");
		await sleep(1500); // Well past the 500 ms debounce and its regeneration.
		assert.deepEqual(failures, [], "a stale ctx must never escape as an unhandled error");
		assert.equal(old.notices.length, noticesBeforeShutdown, "no notify after shutdown");
		assert.doesNotMatch(fs.readFileSync(registry, "utf8"), /Changed after shutdown/, "no regeneration after shutdown");

		refreshListener = undefined;
		const live = makeCtx();
		await events.get("session_start")(undefined, live.ctx);
		await __testing.startupSettled();
		assert.ok(refreshListener, "a later session must rewatch");
		live.notices.length = 0;
		writeSkill("Live session change.");
		refreshListener("change", "local/SKILL.md");
		const deadline = Date.now() + 5000;
		while (!live.notices.some(({ message }) => message.startsWith("Skill registry refreshed")) && Date.now() < deadline) await sleep(25);
		assert.ok(live.notices.some(({ message, level }) => level === "info" && message.startsWith("Skill registry refreshed")), JSON.stringify(live.notices));
		assert.match(fs.readFileSync(registry, "utf8"), /Live session change/);
		await events.get("session_shutdown")(undefined, live.ctx);
		assert.deepEqual(failures, []);
		console.log("STALE CTX SAFE");
	`], {
		encoding: "utf8",
		timeout: 15_000,
		env: { ...process.env, GIT_CEILING_DIRECTORIES: root },
	});
	assert.equal(child.error, undefined, `${child.error?.message}\n${child.stderr}`);
	assert.equal(child.status, 0, child.stderr);
	assert.match(child.stdout, /STALE CTX SAFE/);
});

for (const code of ["ENOENT", "EMFILE"]) {
	test(`registered skill watcher survives asynchronous ${code} and preserves other roots`, (t) => {
		const root = mkdtempSync(join(tmpdir(), "gentle-skill-watch-error-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
			import assert from "node:assert/strict";
			import fs from "node:fs";
			import { syncBuiltinESMExports } from "node:module";
			import { join, sep } from "node:path";
			const root = ${JSON.stringify(root)};
			const cwd = join(root, "workspace");
			const home = join(root, "home");
			process.env.HOME = home;
			process.env.USERPROFILE = home;
			delete process.env.CODEX_HOME;
			delete process.env.GENTLE_PI_AGENTS_CHILD;
			delete process.env.GENTLE_PI_NO_SKILL_REGISTRY;
			const userRoot = join(home, ".codex", "skills");
			const assets = join(userRoot, "imagegen", "assets");
			const projectSkill = join(cwd, "skills", "local", "SKILL.md");
			const userSkill = join(userRoot, "imagegen", "SKILL.md");
			fs.mkdirSync(assets, { recursive: true });
			fs.mkdirSync(join(cwd, "skills", "local"), { recursive: true });
			fs.writeFileSync(projectSkill, "---\\nname: local\\ndescription: Initial project skill.\\n---\\n");
			fs.writeFileSync(userSkill, "---\\nname: imagegen\\ndescription: Initial user skill.\\n---\\n");
			const nativeWatch = fs.watch;
			let userWatcher;
			fs.watch = function (path, options, listener) {
				const watcher = nativeWatch(path, options, listener);
				if (path === userRoot && options?.recursive) userWatcher = watcher;
				return watcher;
			};
			syncBuiltinESMExports();
			const { default: skillRegistry, __testing } = await import(${JSON.stringify(extensionUrl)});
			const events = new Map();
			const commands = new Map();
			const notices = [];
			skillRegistry({
				on: (name, handler) => events.set(name, handler),
				registerCommand: (name, command) => commands.set(name, command),
				registerFlag: () => {},
				getFlag: () => false,
			});
			const ctx = { cwd, hasUI: true, ui: { notify: (message, level) => notices.push({ message, level }) } };
			const waitFor = async (predicate) => {
				// Must stay well below the parent's spawnSync timeout so a missed
				// outcome fails with this assertion instead of an opaque ETIMEDOUT.
				const deadline = Date.now() + 5000;
				while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
				assert.ok(predicate(), "timed out waiting for watcher outcome");
			};
			try {
				await events.get("session_start")(undefined, ctx);
				await __testing.startupSettled(); // Startup regeneration runs after session_start returns.
				assert.ok(userWatcher, "fixture must start the real recursive user watcher");
				const initialWatchers = __testing.activeWatcherCount();
				assert.equal(initialWatchers, 2);
				const code = ${JSON.stringify(code)};
				if (code === "ENOENT" && process.platform !== "darwin" && process.platform !== "win32") {
					// Force the transient missing-directory race at Node's real recursive
					// readdir boundary, after watcher creation, not in our refresh callback.
					// Older Node rescans the parent folder; Node 24.22+ resolves new files
					// via lstat and only readdirs a newly added directory, so trigger with
					// a directory and fail whichever readdir lands under assets.
					const nativeReaddir = fs.readdirSync;
					let reachedRescan = false;
					fs.readdirSync = function (path, options) {
						if (typeof path === "string" && (path === assets || path.startsWith(assets + sep))) {
							fs.readdirSync = nativeReaddir;
							reachedRescan = true;
							throw Object.assign(new Error("ENOENT: transient skill assets disappeared"), { code, syscall: "scandir", path });
						}
						return nativeReaddir(path, options);
					};
					fs.mkdirSync(join(assets, "trigger"));
					// The rescan race needs live recursive-watch events. Where the OS
					// cannot deliver them (an exhausted inotify budget, some WSL2
					// setups), waiting the full waitFor budget is pointless: settle
					// briefly for the natural race, then exercise the public error
					// listener directly, as the manual fallback below always did.
					const raceDeadline = Date.now() + 2000;
					while (!reachedRescan && Date.now() < raceDeadline) await new Promise((resolve) => setTimeout(resolve, 25));
					fs.readdirSync = nativeReaddir;
					// Newer Node versions swallow rescan ENOENT themselves. Still
					// exercise our public error listener without requiring Node's bug.
					if (!notices.some(({ message, level }) => level === "warning" && message.includes(code))) {
						userWatcher.emit("error", Object.assign(new Error("ENOENT: skill watcher failed"), { code }));
					}
				} else {
					// Native Darwin/Windows recursion has no JS readdir boundary;
					// inject its public error event, as for asynchronous resource errors.
					setImmediate(() => userWatcher.emit("error", Object.assign(new Error(code + ": skill watcher failed"), { code })));
				}
				await waitFor(() => notices.some(({ message, level }) => level === "warning" && message.includes(code)));
				assert.equal(__testing.activeWatcherCount(), initialWatchers - 1, "only the failed root must stop");
				assert.ok(notices.some(({ message }) => message.includes("/skill-registry:refresh")));
				fs.writeFileSync(projectSkill, "---\\nname: local\\ndescription: Changed project skill.\\n---\\n");
				const registry = join(cwd, ".atl", "skill-registry.md");
				await waitFor(() => fs.readFileSync(registry, "utf8").includes("Changed project skill"));
				fs.writeFileSync(userSkill, "---\\nname: imagegen\\ndescription: Manually changed user skill.\\n---\\n");
				await commands.get("skill-registry:refresh").handler("", ctx);
				assert.match(fs.readFileSync(registry, "utf8"), /Manually changed user skill/);
			} finally {
				await events.get("session_shutdown")(undefined, ctx);
			}
			assert.equal(__testing.activeWatcherCount(), 0);
			await events.get("session_start")(undefined, ctx);
			await __testing.startupSettled();
			assert.equal(__testing.activeWatcherCount(), 2, "a later session must rewatch the failed root");
			await events.get("session_shutdown")(undefined, ctx);
			assert.equal(__testing.activeWatcherCount(), 0);
			console.log("SURVIVED ${code}");
		`], {
			encoding: "utf8",
			timeout: 15_000,
			env: { ...process.env, GIT_CEILING_DIRECTORIES: root },
		});
		assert.equal(child.error, undefined, `${child.error?.message}\n${child.stderr}`);
		assert.equal(child.status, 0, child.stderr);
		assert.match(child.stdout, new RegExp(`SURVIVED ${code}`));
	});
}
