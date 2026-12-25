#!/usr/bin/env node
// The verifier's non-Git scratch copy helper, in two steps of the Bash copy command:
//   node copy-scratch.mjs check <scratch>        before any write, on every platform
//   node copy-scratch.mjs links <scratch>/work   after tar, on Git Bash for Windows
//
// `check` admits only a fresh scratch the caller just made: an absolute path without `.` or `..` segments,
// strictly below a system temp directory, reached through real directories only (no link or junction
// below the temp directory), an empty real directory, and on POSIX owned by the caller and writable by
// nobody else. It reads nothing else and writes nothing; the command then creates `work` exclusively.
//
// A tar archive does not record whether a Windows link is a file or a directory link, and Git Bash's tar
// (`MSYS=winsymlinks:nativestrict`) types each link by what exists when it is created, so a link that
// arrives before its target directory (any link of a chain) becomes a file link Windows cannot follow.
// This helper finds every symlink in the copy without following any, resolves each one hop by hop inside
// the copy (lstat and readlink only), and recreates as directory links those that resolve to a directory.
//
// Scope: it never reads the workspace (tar did that) and addresses only paths under `work`. A link whose target,
// or any hop of whose chain, is absolute (junctions included) or leaves `work` is refused: the copy fails
// before anything changes, since such a link would let probes reach the workspace or the real filesystem.
// Unresolvable links (dangling, provable cycles) are kept as they are. A chain longer than MAX_HOPS that is
// not a provable cycle fails the copy before anything changes: its type and containment cannot be decided,
// and Windows may still follow it (up to 63 reparse points). Any error exits non-zero, so the Bash copy
// command stops before probes; a partial copy stays in the scratch, which the runtime deletes.
//
// Threat model: these are path re-checks, not confinement. Node has no directory-handle-relative, no-follow
// API (openat, O_NOFOLLOW directories, handle-relative creation on Windows), so a concurrent local process
// that replaces the scratch or an ancestor (for example with a junction) between a check and a write can
// redirect `mkdir`, tar or the repair here outside the scratch, even with exit 0. Such a process is outside
// this tool's threat model and the copy is not claimed safe against it. On Windows `check` does not inspect
// the DACL: mktemp scratch inherits the temp directory's ACL, which may grant other principals write.
import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, readlinkSync, realpathSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";

const MAX_ENTRIES = 1_000_000, MAX_HOPS = 40, MAX_MS = 300_000, started = performance.now();
const LSTAT_ATTEMPTS = 5, LSTAT_DELAY_MS = 20;
const TRANSIENT_LSTAT = new Set(["ENOENT", "EBUSY", "EPERM", "EAGAIN", "EMFILE", "ENFILE"]);
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const win32 = process.platform === "win32";
const fail = (reason) => { throw new Error(reason); };
const inside = (root, path) => { const rel = relative(root, path); return rel !== "" && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`); };
const realpath = (path) => realpathSync.native(path);
const realDirectory = (path) => { const stat = lstatSync(path); return stat.isDirectory() && !stat.isSymbolicLink(); };
// Windows also treats `\x`, `C:x` and `\\?\` forms as rooted; refuse them like POSIX absolute targets.
const absoluteTarget = (target) => isAbsolute(target) || /^[\\/]/.test(target) || /^[A-Za-z]:/.test(target);
const parts = (target) => target.split(/[\\/]+/).filter((part) => part !== "" && part !== ".");

const USAGE = "usage: copy-scratch.mjs check <scratch> | links <scratch>/work";
// The system temp directories, as named and as resolved (8.3 names, macOS /tmp -> /private/tmp). Links
// above them belong to the system; nothing below them may be a link. BSD mktemp may ignore TMPDIR (#3385).
function tempRoots() {
	const darwin = () => { try { return [execFileSync("getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8", timeout: 5000 }).trim()].filter(Boolean); } catch { return []; } };
	const named = [tmpdir(), ...(win32 ? [] : ["/tmp", "/var/tmp"]), ...(process.platform === "darwin" ? darwin() : [])];
	return [...new Set(named.flatMap((root) => { try { return [root, realpath(root)]; } catch { return []; } }))];
}

function checkScratch(arg, { fresh }) {
	if (typeof arg !== "string" || !isAbsolute(arg)) fail("scratch must be an absolute path");
	if (arg.split(/[\\/]+/).some((part) => part === "." || part === "..")) fail("scratch must not contain . or .. segments");
	const roots = tempRoots();
	const root = roots.find((candidate) => inside(candidate, arg));
	if (!root) fail(`scratch must be under the system temp directory (arg=${arg}; tmpdir=${tmpdir()}; roots=${roots.join("|")})`);
	let current = root;
	for (const part of relative(root, arg).split(sep)) {
		current = join(current, part);
		let stat;
		for (let attempt = 0; ; attempt++) {
			try { stat = lstatSync(current); break; }
			catch (error) {
				const retry = win32 && TRANSIENT_LSTAT.has(error?.code) && attempt < LSTAT_ATTEMPTS - 1;
				if (retry) { sleep(LSTAT_DELAY_MS * (attempt + 1)); continue; }
				fail(`scratch must be an existing directory (${current}: ${error?.code ?? error}) [arg=${arg}; env.s=${process.env.s ?? ""}; tmpdir=${tmpdir()}]`);
			}
		}
		if (stat.isSymbolicLink()) fail("scratch must not pass through a link below the temp directory");
		if (!stat.isDirectory()) fail(`scratch must be an existing directory (${current}: not a directory) [arg=${arg}; env.s=${process.env.s ?? ""}; tmpdir=${tmpdir()}]`);
	}
	const scratch = realpath(current);
	if (!roots.some((candidate) => inside(realpath(candidate), scratch))) fail(`scratch must be under the system temp directory (arg=${arg}; realpath=${scratch}; roots=${roots.join("|")})`);
	if (!win32) {
		const stat = lstatSync(scratch);
		if (stat.uid !== process.getuid() || (stat.mode & 0o022) !== 0) fail("scratch must be owned by you and writable by nobody else");
	}
	if (fresh) {
		const entries = readdirSync(scratch);
		if (entries.includes("work")) fail("scratch already has a work entry");
		if (entries.length) fail("scratch must be a fresh empty directory");
	}
	return scratch;
}

function checkWork(arg) {
	if (typeof arg !== "string" || !isAbsolute(arg)) fail("scratch must be an absolute path");
	if (basename(arg) !== "work") fail("links needs the <scratch>/work directory");
	const scratch = checkScratch(dirname(arg), { fresh: false });
	const stat = lstatSync(join(scratch, "work"));
	if (stat.isSymbolicLink() || !stat.isDirectory()) fail("work must be a real directory, not a link");
	return join(scratch, "work");
}

// Every symlink under work, by path relative to work; directories are entered only when they are real ones.
function findLinks(work) {
	const links = [];
	let entries = 0;
	const walk = (dir) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (++entries > MAX_ENTRIES || performance.now() - started > MAX_MS) fail(`copy exceeds the link check limit (${MAX_ENTRIES} entries / ${MAX_MS}ms)`);
			const path = join(dir, entry.name);
			if (entry.isSymbolicLink()) links.push(relative(work, path));
			else if (entry.isDirectory()) walk(path);
		}
	};
	walk(work);
	return links;
}

// Resolves one link inside work without following anything: "dir" | "file" | "missing" | "absolute" | "escapes"
// | "limit". A resolution state seen again at a link is a cycle ("missing"); more than MAX_HOPS hops without
// one is "limit". Physical model (Cygwin and POSIX): each hop is read before the `..` that follows it.
function resolvePhysical(work, link) {
	const current = parts(dirname(link)), seen = new Set();
	let pending = [link.split(sep).at(-1)], hops = 0;
	while (pending.length) {
		const part = pending.shift();
		if (part === "..") {
			if (!current.length) return "escapes";
			current.pop();
			continue;
		}
		let stat;
		try { stat = lstatSync(join(work, ...current, part)); } catch (error) { if (error.code === "ENOENT" || error.code === "ENOTDIR") return "missing"; throw error; }
		if (stat.isSymbolicLink()) {
			const state = JSON.stringify([current, part, pending]);
			if (seen.has(state)) return "missing";
			seen.add(state);
			if (++hops > MAX_HOPS) return "limit";
			const target = readlinkSync(join(work, ...current, part));
			if (absoluteTarget(target)) return "absolute";
			pending = [...parts(target), ...pending];
		} else if (stat.isDirectory()) current.push(part);
		else return pending.length ? "missing" : "file";
	}
	return "dir";
}

// Lexical model (Windows): `..` collapses before any link is read, and each link target is spliced into the
// remaining path and collapsed again, so `a -> b/../..` may leave work here while staying inside physically.
const collapse = (list) => { const out = []; for (const part of list) { if (part !== "..") out.push(part); else if (!out.length) return undefined; else out.pop(); } return out; };
function resolveLexical(work, link) {
	let path = collapse(link.split(sep)), hops = 0;
	const seen = new Set();
	if (!path) return "escapes";
	for (let index = 0; index < path.length; index++) {
		const at = join(work, ...path.slice(0, index + 1));
		let stat;
		try { stat = lstatSync(at); } catch (error) { if (error.code === "ENOENT" || error.code === "ENOTDIR") return "missing"; throw error; }
		if (stat.isSymbolicLink()) {
			const state = JSON.stringify([index, path]);
			if (seen.has(state)) return "missing";
			seen.add(state);
			if (++hops > MAX_HOPS) return "limit";
			const target = readlinkSync(at);
			if (absoluteTarget(target)) return "absolute";
			path = collapse([...path.slice(0, index), ...parts(target), ...path.slice(index + 1)]);
			if (!path) return "escapes";
			index = -1;
		} else if (!stat.isDirectory()) return index === path.length - 1 ? "file" : "missing";
	}
	return "dir";
}

// A link is refused when either model makes it absolute or leaves work, and fails the copy when either model
// hits the hop limit (its containment is then unproven); otherwise the platform's own model decides.
function resolveLink(work, link) {
	const physical = resolvePhysical(work, link), lexical = resolveLexical(work, link);
	for (const kind of ["absolute", "escapes", "limit"]) if (physical === kind || lexical === kind) return kind;
	return win32 ? lexical : physical;
}

function repairLinks(work) {
	const links = findLinks(work).map((link) => ({ link, target: readlinkSync(join(work, link)), kind: resolveLink(work, link) }));
	const refused = links.filter(({ kind }) => kind === "absolute" || kind === "escapes");
	if (refused.length) fail(`refused symlinks that leave the copy: ${refused.slice(0, 20).map(({ link, kind }) => `${link} (${kind === "absolute" ? "absolute target" : "escapes the copy"})`).join(", ")}${refused.length > 20 ? `, and ${refused.length - 20} more` : ""}`);
	const limited = links.filter(({ kind }) => kind === "limit");
	if (limited.length) fail(`symlink chains exceed the ${MAX_HOPS}-hop limit: ${limited.slice(0, 20).map(({ link }) => link).join(", ")}${limited.length > 20 ? `, and ${limited.length - 20} more` : ""}`);
	let repaired = 0;
	for (const { link, target, kind } of links) {
		if (kind !== "dir") continue;
		const path = join(work, link);
		let resolves = false;
		try { resolves = statSync(path).isDirectory(); } catch { /* a file link Windows cannot follow */ }
		if (resolves) continue;
		for (let dir = dirname(path); dir !== work; dir = dirname(dir)) if (!realDirectory(dir)) fail(`copy changed during the link check: ${relative(work, dir)}`);
		if (!lstatSync(path).isSymbolicLink() || readlinkSync(path) !== target) fail(`copy changed during the link check: ${link}`);
		unlinkSync(path);
		symlinkSync(target, path, "dir");
		repaired++;
	}
	const wrong = links.filter(({ link, target, kind }) => {
		const path = join(work, link);
		try {
			if (!lstatSync(path).isSymbolicLink() || readlinkSync(path) !== target) return true;
			if (kind === "missing") return false;
			return statSync(path).isDirectory() !== (kind === "dir");
		} catch { return true; }
	});
	if (wrong.length) fail(`could not reproduce symlinks: ${wrong.slice(0, 20).map(({ link }) => link).join(", ")}`);
	process.stdout.write(`${JSON.stringify({ links: links.length, repaired })}\n`);
}

try {
	const [mode, path, ...extra] = process.argv.slice(2);
	if (extra.length || path === undefined || (mode !== "check" && mode !== "links")) fail(USAGE);
	if (mode === "check") checkScratch(path, { fresh: true });
	else repairLinks(checkWork(path));
} catch (error) {
	process.stderr.write(`copy-scratch: ${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 1;
}
