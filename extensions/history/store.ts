// SPDX-FileCopyrightText: 2026 ExoPro. Inspired by @jasonish/pi-prompt-history
// SPDX-License-Identifier: MIT

// Consolidated multi-concurrency store (v2), slices 1+2+4: project paths
// and identity, the advisory registry, entry primitives, the per-instance
// session writer, the scope drain/reader/query section (ordering, dedup,
// tombstone filter, project/global drains), legacy migration, and the
// project seed bootstrap, scope deletes (slice 5), and GC/compaction
// (slice 6). Formerly store-paths.ts + registry.ts + multi-store.ts (+ v1
// primitives).

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { threadId } from "node:worker_threads";
import {
  isPromptHidden,
  promptIdentity,
  readHiddenPrompts,
} from "./hide-prompts.ts";
import {
  extractPromptsFromFile,
  listSessionFiles,
  type ExtractedPrompt,
} from "./session-scan.ts";

// Prompts can carry anything pasted into the composer, so the store keeps its
// files private and the directories it creates owner-only, like the package's
// other state files. Modes apply on creation; rewrites recreate the file.
const PRIVATE_DIR = 0o700;
const PRIVATE_FILE = { encoding: "utf8", mode: 0o600 } as const;

// ===========================================================================
// Paths (formerly store-paths.ts)
// ===========================================================================

/**
 * Project identity for the multi-concurrency store (design v2).
 *
 * The cwd is canonicalized through realpath — the same resolution pi's
 * session-manager applies — so symlinked or differently-spelled paths to one
 * project merge into a single identity. A failed resolution (deleted cwd)
 * falls back to hashing the raw string: identity degrades, never throws.
 */
export function projectHash(cwd: string): string {
  let canonical = cwd;
  try {
    canonical = fs.realpathSync(cwd);
  } catch {
    // fall back to the raw path
  }
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

/** The project's directory under the store root. */
export function projectDir(root: string, cwd: string): string {
  return path.join(root, "projects", projectHash(cwd));
}

/** The capture file owned by one pi instance (per session/process). */
export function sessionFilePath(
  root: string,
  cwd: string,
  instanceId: string,
): string {
  return path.join(projectDir(root, cwd), `${instanceId}.jsonl`);
}

/** The rebuildable bootstrap output for a project. */
export function seedFilePath(root: string, cwd: string): string {
  return path.join(projectDir(root, cwd), "seed.jsonl");
}

/** The one-time legacy/global seed (never GC'd). */
export function globalSeedPath(root: string): string {
  return path.join(root, "history-global.jsonl");
}

/** Advisory hash → cwd map for display labels. */
export function registryPath(root: string): string {
  return path.join(root, "registry.json");
}

// ===========================================================================
// Registry (formerly registry.ts)
// ===========================================================================

export interface RegistryEntryResult {
  hash: string;
  created: boolean;
}

type RegistryData = Record<string, string>;

function readRegistry(root: string): RegistryData {
  try {
    const raw = fs.readFileSync(registryPath(root), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: RegistryData = {};
    for (const [key, value] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (typeof value === "string") out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function writeRegistryAtomic(root: string, data: RegistryData): void {
  const target = registryPath(root);
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  fs.mkdirSync(root, { recursive: true, mode: PRIVATE_DIR });
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", PRIVATE_FILE);
  fs.renameSync(tmp, target);
}

/**
 * Ensure the advisory registry maps this project's hash to its cwd.
 * Idempotent: an existing identical entry writes nothing. A hash mapped to a
 * DIFFERENT cwd is a (practically unreachable) collision — the entry is
 * re-keyed at 24 hash chars so both identities coexist.
 */
export function ensureRegistryEntry(
  root: string,
  cwd: string,
): RegistryEntryResult {
  const hash = projectHash(cwd);
  const data = readRegistry(root);
  if (data[hash] === cwd) return { hash, created: false };
  // An earlier collision may have re-keyed THIS cwd to a long key.
  // Return the existing mapping unchanged so collision assignments stay
  // stable across calls instead of flipping the other occupant's key.
  const existingKey = Object.keys(data).find((k) => data[k] === cwd);
  if (existingKey !== undefined) return { hash: existingKey, created: false };
  if (data[hash] !== undefined) {
    // Collision: re-key the EXISTING occupant at 24 hash chars so both
    // identities coexist; the incoming cwd keeps the short hash — the
    // key shape projectDir/sessionFilePath/drains derive.
    const existing = data[hash];
    data[projectHashLong(existing)] = existing;
    data[hash] = cwd;
    writeRegistryAtomic(root, data);
    return { hash, created: true };
  }
  data[hash] = cwd;
  writeRegistryAtomic(root, data);
  return { hash, created: true };
}

function projectHashLong(cwd: string): string {
  // Reuse the same canonicalization as projectHash but keep 24 chars.
  let canonical = cwd;
  try {
    canonical = fs.realpathSync(cwd);
  } catch {
    // fall back to the raw path
  }
  return createHash("sha256").update(canonical).digest("hex").slice(0, 24);
}

// ===========================================================================
// Entry primitives (from v1 history-store.ts)
// ===========================================================================

/** One line of `editor-history.jsonl`. */
export interface StoreEntry {
  /** Schema version; 1 when absent in the source line. */
  v: number;
  text: string;
  /** Capture epoch-ms; optional, line order is authoritative for recency. */
  ts?: number;
}

/**
 * Parse one JSONL line. Returns null for malformed lines (bad JSON,
 * non-string or whitespace-only text) so callers can skip them; a torn
 * last line from a crash is handled the same way.
 */
export function parseStoreLine(raw: string): StoreEntry | null {
  if (raw.length === 0) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object") return null;
    const record = value as { v?: unknown; text?: unknown; ts?: unknown };
    if (typeof record.text !== "string") return null;
    if (record.text.trim().length === 0) return null;
    const entry: StoreEntry = { v: 1, text: record.text };
    if (typeof record.v === "number" && Number.isFinite(record.v)) {
      entry.v = record.v;
    }
    if (typeof record.ts === "number" && Number.isFinite(record.ts)) {
      entry.ts = record.ts;
    }
    return entry;
  } catch {
    return null;
  }
}

// ===========================================================================
// Instance writer (formerly multi-store.ts)
// ===========================================================================

/** Mutable state of ONE pi instance's exclusive capture file. */
export interface SessionWriterState {
  filePath: string;
  /** Logical line count of this instance's file. */
  lineCount: number;
}

/** Command-like prompts (`/name ...`) are UI commands, not prompts. */
function isLikelyCommand(text: string): boolean {
  return /^\/[A-Za-z]/.test(text.trim());
}

function serializeEntry(entry: StoreEntry): string {
  const out: { v: number; text: string; ts?: number } = {
    v: entry.v,
    text: entry.text,
  };
  if (entry.ts !== undefined) out.ts = entry.ts;
  return JSON.stringify(out);
}

/**
 * Open the writer for this pi instance. The file is created LAZILY by the
 * first capture — starting pi must not litter empty files. Only this
 * instance ever appends here (design v2: zero shared writes).
 */
export function openSessionWriter(
  root: string,
  cwd: string,
  instanceId: string,
): SessionWriterState {
  return {
    filePath: sessionFilePath(root, cwd, instanceId),
    lineCount: 0,
  };
}

/**
 * Append one prompt line to the instance's own file (write-through).
 * Skips empty/whitespace-only and command-like prompts. When the file ends
 * mid-line — an append killed half-way, by this instance or by a delete
 * sweep's carry-over — the record starts on a fresh line, so the fragment
 * stays a separate line that readers skip instead of fusing with (and
 * costing) this record.
 */
export function appendSessionCapture(
  state: SessionWriterState,
  text: string,
  ts?: number,
): void {
  if (typeof text !== "string" || text.trim().length === 0) return;
  if (isLikelyCommand(text)) return;

  const entry: StoreEntry = { v: 1, text };
  if (ts !== undefined) entry.ts = ts;
  fs.mkdirSync(path.dirname(state.filePath), { recursive: true, mode: PRIVATE_DIR });
  const separator = endsMidLine(state.filePath) ? "\n" : "";
  fs.appendFileSync(state.filePath, `${separator}${serializeEntry(entry)}\n`, PRIVATE_FILE);
  state.lineCount += 1;
}

/**
 * Whether `file` exists and its last byte is not a newline. A file that
 * cannot be read answers false: the append then behaves as before.
 */
function endsMidLine(file: string): boolean {
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return false;
  }
  try {
    const size = fs.fstatSync(fd).size;
    if (size === 0) return false;
    const last = Buffer.alloc(1);
    return fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
  } catch {
    return false;
  } finally {
    fs.closeSync(fd);
  }
}


// ---------------------------------------------------------------------------
// Multi-file reader (design v2: k-way backward merge)
// ---------------------------------------------------------------------------

/** UI-level prompt identity: whitespace-collapsed, case-insensitive. */
const promptKey = promptIdentity;

function fileMtimeMs(file: string): number {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

function listProjectFiles(dir: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isFile() && e.name.endsWith(".jsonl"))
    .map((e) => path.join(dir, e.name))
    .sort((a, b) => fileMtimeMs(b) - fileMtimeMs(a));
}

/** Read one file's valid entries (chronological). */
function readFileEntries(file: string): StoreEntry[] {
  let raw = "";
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const entries: StoreEntry[] = [];
  for (const lineText of raw.split("\n")) {
    const parsed = parseStoreLine(lineText);
    if (parsed) entries.push(parsed);
  }
  return entries;
}

/**
 * Sort key = the newest entry ts in the file (fallback: file mtime).
 * ts-based keys are STABLE under atomic rewrites (deletes/compaction
 * bump mtime, which used to reshuffle the drain order).
 */
function fileSortKey(file: string, entries: StoreEntry[]): number {
  let maxTs = 0;
  for (const entry of entries) {
    if (entry.ts !== undefined && entry.ts > maxTs) maxTs = entry.ts;
  }
  return maxTs > 0 ? maxTs : fileMtimeMs(file);
}

/**
 * Sequential backward drain over PRE-SORTED files: each file fully,
 * newest-line-first, deduped by UI-level identity, capped at `limit`.
 */
function drainFiles(
  files: string[],
  limit: number,
  hidden: Set<string> = new Set(),
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const file of files) {
    const entries = readFileEntries(file);
    for (let i = entries.length - 1; i >= 0; i--) {
      const key = promptKey(entries[i].text);
      if (seen.has(key)) continue;
      if (isPromptHidden(hidden, entries[i].text)) continue;
      seen.add(key);
      out.push(entries[i].text);
      if (out.length >= limit) return out;
    }
  }
  return out;
}

/** Sort files for draining: ts-keyed, newest first, empty files dropped. */
function sortFilesForDrain(files: string[]): string[] {
  return files
    .map((file) => ({ file, entries: readFileEntries(file) }))
    .filter((f) => f.entries.length > 0)
    .sort(
      (a, b) =>
        fileSortKey(b.file, b.entries) - fileSortKey(a.file, a.entries),
    )
    .map((f) => f.file);
}

/**
 * Result of a scope drain: `ok` with the drained prompts, or `blocked`
 * when the tombstone file is untrusted (fail-closed READ half). The
 * blocked shape carries NO prompts field, so a caller cannot accidentally
 * render prompts that may include hidden ones.
 */
export type DrainResult =
  | { status: "ok"; prompts: string[] }
  | { status: "blocked"; message: string };

/**
 * Shared drain tail: without a `stateDir` the raw drain semantics hold (no
 * filter). With one, the tombstone filter applies and fails CLOSED: an
 * untrusted hidden.json (unreadable, corrupt, wrong shape) blocks the
 * whole drain with the recovery message instead of resurfacing hidden
 * prompts; a missing file is the safe empty tombstone set and drains
 * normally.
 */
function drainWithHidden(
  files: string[],
  limit: number,
  stateDir?: string,
): DrainResult {
  if (!stateDir) return { status: "ok", prompts: drainFiles(files, limit) };
  const read = readHiddenPrompts(stateDir);
  if (read.status === "untrusted") {
    return { status: "blocked", message: read.message };
  }
  return { status: "ok", prompts: drainFiles(files, limit, read.keys) };
}

/**
 * Drain the PROJECT scope: all .jsonl files in the project dir (seed.jsonl
 * included), mtime-newest-first, deduped, capped at `limit` (default 1000).
 * With a `stateDir`, the tombstone filter applies and fails closed: an
 * untrusted hidden.json blocks the drain (see DrainResult).
 */
export function drainProject(
  root: string,
  cwd: string,
  limit: number = 1000,
  stateDir?: string,
): DrainResult {
  return drainWithHidden(
    sortFilesForDrain(listProjectFiles(path.join(root, "projects", projectHash(cwd)))),
    limit,
    stateDir,
  );
}

/**
 * Carry siblings a failed sweep carry-over wrote next to the global seed
 * (`history-global.jsonl.carry-*.jsonl`, see carryIntoRewrite). They live
 * in the store root, outside every project dir, so the global drain and
 * delete list them explicitly.
 */
function listGlobalSeedCarries(root: string): string[] {
  const prefix = `${path.basename(globalSeedPath(root))}.carry-`;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter(
      (e) =>
        e.isFile() && e.name.startsWith(prefix) && e.name.endsWith(".jsonl"),
    )
    .map((e) => path.join(root, e.name));
}

/**
 * Drain the GLOBAL scope: every project dir's files, mtime-newest-first,
 * deduped, capped — with the legacy global seed appended LAST (deliberate:
 * it is the least specific, migrated source, so per-project entries win
 * recency and keep-first dedup favors them). The seed's carry siblings hold
 * bytes appended to it after a sweep's read, so they drain right before
 * it. With a `stateDir`, the tombstone filter applies and fails closed: an
 * untrusted hidden.json blocks the drain (see DrainResult).
 */
export function drainGlobal(
  root: string,
  limit: number = 1000,
  stateDir?: string,
): DrainResult {
  const files: string[] = [];
  const globalSeed = globalSeedPath(root);

  let projectDirs: fs.Dirent[];
  try {
    projectDirs = fs.readdirSync(path.join(root, "projects"), {
      withFileTypes: true,
    });
  } catch {
    projectDirs = [];
  }
  for (const dirEntry of projectDirs) {
    if (!dirEntry.isDirectory()) continue;
    files.push(
      ...listProjectFiles(path.join(root, "projects", dirEntry.name)),
    );
  }
  const sorted = sortFilesForDrain(files);
  sorted.push(...sortFilesForDrain(listGlobalSeedCarries(root)));
  if (fs.existsSync(globalSeed)) sorted.push(globalSeed); // legacy last
  return drainWithHidden(sorted, limit, stateDir);
}

// ---------------------------------------------------------------------------
// Scope delete (design v2)
// ---------------------------------------------------------------------------

export interface SweepResult {
  /** Files rewritten without the prompt. */
  filesAffected: number;
  /** Lines removed across those files. */
  removed: number;
  /**
   * Files that could not be read or rewritten. They may still hold a copy,
   * so callers must never report such a delete as clean.
   */
  failed: number;
}

const NEWLINE = 0x0a;

/** Read every byte of `fd` from `position` to its current end. */
function readFrom(fd: number, position: number): Buffer {
  const chunks: Buffer[] = [];
  const chunk = Buffer.alloc(64 * 1024);
  for (;;) {
    const read = fs.readSync(fd, chunk, 0, chunk.length, position);
    if (read === 0) break;
    chunks.push(Buffer.from(chunk.subarray(0, read)));
    position += read;
  }
  return Buffer.concat(chunks);
}

/**
 * Rewrite ONE file without the lines whose prompt identity is `key`, via
 * tmp + rename; returns the number of removed lines (0 leaves the file
 * untouched). Other pi instances append to their own files by path at any
 * moment, so only COMPLETE lines (up to the last newline) are filtered, and
 * the descriptor kept open on the replaced inode supplies everything
 * appended after the read — including a torn last line — which is carried
 * over verbatim into the new file after the rename. Kept lines are copied
 * byte-for-byte. If that carry-over append fails, the raced bytes are
 * written to a sibling `<file>.carry-<pid>-<ts>.jsonl` store file instead
 * of vanishing with the replaced inode. On failure the tmp file is removed,
 * the original stays in place unless the rename already happened, and the
 * error is rethrown.
 *
 * Windows refuses to replace a file while any descriptor is open on it,
 * and its rename replaces whatever file holds the name at that moment —
 * possibly one recreated after another sweeper moved this file away, which
 * this sweep never read. There the sweep closes its descriptor and rewrites
 * through sweepExclusive, which never replaces a name.
 */
function sweepFile(file: string, key: string): number {
  let fd: number | null = fs.openSync(file, "r");
  let tmp: string | null = null;
  try {
    const snapshot = readFrom(fd, 0);
    const complete = snapshot.lastIndexOf(NEWLINE) + 1;
    const kept: string[] = [];
    let removed = 0;
    const lines = snapshot.subarray(0, complete).toString("utf8").split("\n");
    for (const lineText of lines) {
      if (lineText.length === 0) continue;
      const parsed = parseStoreLine(lineText);
      if (parsed && promptKey(parsed.text) === key) {
        removed += 1;
      } else {
        kept.push(lineText);
      }
    }
    if (removed === 0) return 0;
    const rewrite = kept.length > 0 ? kept.join("\n") + "\n" : "";
    if (process.platform === "win32") {
      // This descriptor would itself defeat the exclusive open.
      fs.closeSync(fd);
      fd = null;
      try {
        sweepExclusive(file, snapshot.subarray(0, complete), rewrite);
      } catch (error) {
        // The file was open and read: a name missing now means it moved
        // mid-rewrite and may still hold a copy, not that it vanished.
        throw (error as NodeJS.ErrnoException).code === "ENOENT"
          ? new Error(`history sweep: ${file} moved during the rewrite`, { cause: error })
          : error;
      }
      return removed;
    }
    tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, rewrite, PRIVATE_FILE);
    fs.renameSync(tmp, file);
    tmp = null;
    // Lines another instance appended to the replaced inode since the read.
    const carried = readFrom(fd, complete);
    if (carried.length > 0) carryIntoRewrite(file, carried);
    return removed;
  } catch (error) {
    if (tmp !== null) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // best effort: the tmp name never matches a *.jsonl store file
      }
    }
    throw error;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/**
 * libuv's UV_FS_O_EXLOCK (Windows only; Node does not export it): open with
 * no sharing. Where honoured, it fails with EBUSY while any other handle is
 * open and, while held, makes every other open of the file fail. Nothing
 * here assumes a runtime honours it: openExclusive proves it on each use.
 */
const EXCLUSIVE_OPEN = 0x10000000;
/** Waits before each exclusive-open attempt: an append in flight ends fast. */
const EXCLUSIVE_WAITS_MS = [0, 1, 2, 5, 10, 20, 50, 100] as const;
/** Sibling suffixes this store creates; stripped so names never stack up. */
const SIBLING_SUFFIXES = /(\.carry-[0-9a-z-]+\.jsonl)+$/i;
/** An in-progress sweep's aside: `.carry-sweep-<pid>-<thread>-<ts>-<seq>.jsonl`. */
const SWEEP_ASIDE = /\.carry-sweep-(\d+)-(\d+)-(\d+)-\d+\.jsonl$/;
/** Older asides are adopted whatever their pid says (see isLiveSweepAside). */
const STALE_ASIDE_MS = 10 * 60 * 1000;

let siblingSequence = 0;
/** Sibling names created by the scope delete in progress (see sweepScope). */
const createdSiblings = new Set<string>();

/**
 * A fresh `.jsonl` sibling of `file`: `sweep` for the moved original while a
 * sweep works on it, `kept` for a rewrite published beside a recreated
 * name. Drains read both like any store file, and the `.carry-` prefix
 * keeps the global seed's siblings listed. Sibling suffixes already on
 * `file` are stripped first, so names keep a bounded length.
 */
function siblingName(file: string, kind: "sweep" | "kept"): string {
  siblingSequence += 1;
  const base = file.replace(SIBLING_SUFFIXES, "");
  const name = `${base}.carry-${kind}-${process.pid}-${threadId}-${Date.now()}-${siblingSequence}.jsonl`;
  createdSiblings.add(path.resolve(name));
  return name;
}

/**
 * Whether `file` is the aside of a sweep that may still be running: one of
 * another live process, or of another thread of this one. Sweeps are
 * synchronous, so this thread's own asides are never in progress here, and
 * a dead owner's aside is an ordinary store file. A reused pid makes a dead
 * owner look alive; the age bound (STALE_ASIDE_MS) then adopts the aside.
 * Adopting one whose owner is in fact still mid-protocol loses no kept
 * line: the owner holds it exclusively (every move fails), or has already
 * published its rewrite before it removes the aside.
 */
function isLiveSweepAside(file: string): boolean {
  const match = SWEEP_ASIDE.exec(file);
  if (!match) return false;
  // A sweep holds its aside for about a second; an older aside belongs to
  // no sweep in progress, even if its pid now names an unrelated process.
  const age = Date.now() - Number(match[3]);
  if (age > STALE_ASIDE_MS) return false;
  const pid = Number(match[1]);
  if (pid === process.pid) return Number(match[2]) !== threadId;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Whether `file` may hold a line of prompt `key`; unreadable means maybe. */
function mayHoldPrompt(file: string, key: string): boolean {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
  return raw.split("\n").some((lineText) => {
    const parsed = parseStoreLine(lineText);
    return parsed !== null && promptKey(parsed.text) === key;
  });
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Open `file` exclusively; null when another handle stays open throughout.
 * Each success is proven before it is trusted: a second open must then be
 * refused with EBUSY. A runtime that ignores the flag fails here (fail
 * closed) instead of letting a held handle pass as absent.
 */
function openExclusive(file: string): number | null {
  for (const wait of EXCLUSIVE_WAITS_MS) {
    if (wait > 0) sleepSync(wait);
    let fd: number;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | EXCLUSIVE_OPEN);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EBUSY") continue;
      throw error;
    }
    let probe: number;
    try {
      probe = fs.openSync(file, "r");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EBUSY") return fd;
      fs.closeSync(fd);
      throw error;
    }
    fs.closeSync(probe);
    fs.closeSync(fd);
    throw new Error("history sweep: this runtime does not enforce exclusive opens");
  }
  return null;
}

/**
 * Windows rewrite of `file` (see sweepFile). `read` holds the complete
 * lines the sweep filtered; `rewrite` is what replaces them. Every byte
 * stays under a `.jsonl` name at each step, no name is ever replaced, and
 * no live name is ever written partially:
 *
 * 1. Rename whatever holds the name to a fresh `sweep` sibling. A writer
 *    appending by path now creates a new file under the original name;
 *    only a handle opened before the rename still reaches the moved one.
 *    A refused rename moved nothing.
 * 2. Open the moved file exclusively, waiting out an append in flight. A
 *    proven exclusive open means no other handle is open and none can open
 *    it while held, so its bytes are final. If a handle stays open (a
 *    long-lived writer), or exclusivity cannot be proven, the original is
 *    restored and the sweep fails.
 * 3. Its bytes must start with `read`. Anything else (another sweeper
 *    moved the file this sweep read, and the name now held a file it never
 *    read) is restored untouched and the sweep fails.
 * 4. Write `rewrite` to a private tmp file, then publish it with a hard
 *    link, which never replaces a file and is atomic: a kill leaves either
 *    no file or the whole rewrite under the name. If a writer recreated
 *    the name, the tmp file is renamed to a fresh `kept` sibling instead.
 * 5. Carry the final bytes past `read` into the rewrite (carryIntoRewrite).
 * 6. Remove the moved original, only while its name still reaches the
 *    inode the sweep read; then drop the tmp name.
 *
 * Another live sweep's aside is never moved (see sweepFiles), so no other
 * sweep publishes under this aside's name while this one removes it. Any
 * throw leaves a copy of the deleted prompt or the tmp link, so the caller
 * counts the file as failed; no byte is lost on any path.
 */
function sweepExclusive(file: string, read: Buffer, rewrite: string): void {
  const aside = siblingName(file, "sweep");
  fs.renameSync(file, aside);
  let exclusive: number | null = null;
  let tmp: string | null = null;
  let published = false;
  try {
    exclusive = openExclusive(aside);
    if (exclusive === null) {
      throw new Error(`history sweep: ${file} is held open by another handle`);
    }
    const final = readFrom(exclusive, 0);
    const identity = fs.fstatSync(exclusive, { bigint: true });
    if (final.length < read.length || !final.subarray(0, read.length).equals(read)) {
      throw new Error(`history sweep: ${file} changed during the rewrite`);
    }
    tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, rewrite, PRIVATE_FILE);
    let target = file;
    try {
      fs.linkSync(tmp, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      target = siblingName(file, "kept");
      fs.renameSync(tmp, target);
      tmp = null;
    }
    published = true;
    const raced = final.subarray(read.length);
    if (raced.length > 0) carryIntoRewrite(target, raced);
    fs.closeSync(exclusive);
    exclusive = null;
    const named = fs.statSync(aside, { bigint: true });
    if (named.ino !== identity.ino || named.dev !== identity.dev) {
      throw new Error(`history sweep: ${aside} no longer names the swept file`);
    }
    fs.unlinkSync(aside);
    if (tmp !== null) fs.unlinkSync(tmp);
  } catch (error) {
    if (exclusive !== null) fs.closeSync(exclusive);
    if (tmp !== null) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // a tmp link only repeats the published rewrite, under no .jsonl name
      }
    }
    if (!published) restoreOriginal(file, aside);
    throw error;
  }
}

/**
 * Put the moved original back under `file` without replacing anything: a
 * hard link, then the sibling name is dropped. When `file` was recreated,
 * or links are unsupported, the original stays readable as the sibling.
 */
function restoreOriginal(file: string, aside: string): void {
  try {
    fs.linkSync(aside, file);
  } catch {
    return;
  }
  try {
    fs.unlinkSync(aside);
  } catch {
    // both names reach the same inode; drains dedupe its lines
  }
}

/**
 * Append raced bytes to the rewritten file; if that fails, keep them in a
 * sibling store file (read like any other) so they are never lost. A failed
 * append may have written part of the bytes: that fragment is trimmed back
 * to the last newline first, so the owner's next append cannot merge with
 * it into one corrupt line (the sibling holds every carried byte). A torn
 * last line is completed so the sibling stays parseable. Throws only when
 * both writes fail.
 */
function carryIntoRewrite(file: string, carried: Buffer): void {
  try {
    fs.appendFileSync(file, carried, { mode: 0o600 });
  } catch {
    trimTornTail(file);
    const text = carried.toString("utf8");
    fs.writeFileSync(
      `${file}.carry-${process.pid}-${Date.now()}.jsonl`,
      text.endsWith("\n") ? text : `${text}\n`,
      { flag: "wx", mode: 0o600 },
    );
  }
}

/**
 * Truncate `file` after its last newline, dropping a newline-less fragment
 * left by a partially written append. Bytes before the last newline are
 * complete lines and are never touched. Best effort: never throws.
 */
function trimTornTail(file: string): void {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, "r+");
    const bytes = readFrom(fd, 0);
    const complete = bytes.lastIndexOf(NEWLINE) + 1;
    if (complete < bytes.length) fs.ftruncateSync(fd, complete);
  } catch {
    // the carry sibling still keeps every raced byte
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/**
 * Remove every line whose prompt identity matches `text` from each file of
 * a scope, one atomic rewrite per affected file (see sweepFile). Files whose
 * every line matched are kept as empty files (never removed — the instance
 * owning a session file may still append to it). A file that cannot be
 * read or rewritten is counted in `failed` and the sweep moves on. The
 * aside of a sweep that may still be running (isLiveSweepAside) is never
 * touched; it counts as failed when it may hold the prompt.
 *
 * Store files only disappear by moving: a GC claim or compaction, or
 * another sweep's aside. So a listed file gone when opened counts as
 * failed (its copy may live on under a new name, and the caller must then
 * still write the tombstone), and `list` is read once more after the first
 * pass to sweep every name that appeared meanwhile — the claim, compact or
 * aside now holding the moved lines. Names this delete created itself (its
 * asides and kept siblings) are not swept again: a failure on them is
 * already counted, and a kept sibling holds no copy.
 */
function sweepScope(list: () => string[], text: string): SweepResult {
  const key = promptKey(text);
  const result: SweepResult = { filesAffected: 0, removed: 0, failed: 0 };
  const swept = new Set<string>();
  createdSiblings.clear();
  for (let pass = 0; pass < 2; pass += 1) {
    for (const id of createdSiblings) swept.add(id);
    for (const file of list()) {
      const id = path.resolve(file);
      if (swept.has(id)) continue;
      swept.add(id);
      sweepListedFile(file, key, result);
    }
  }
  return result;
}

function sweepListedFile(file: string, key: string, result: SweepResult): void {
  // Another live sweep may be mid-protocol on its aside: never move it. A
  // copy of the prompt in it means this delete is not clean.
  if (isLiveSweepAside(file)) {
    if (mayHoldPrompt(file, key)) result.failed += 1;
    return;
  }
  try {
    const removed = sweepFile(file, key);
    if (removed > 0) {
      result.filesAffected += 1;
      result.removed += removed;
    }
  } catch {
    // Unreadable, not rewritten, or moved away after it was listed.
    result.failed += 1;
  }
}

/** Delete every copy of a prompt from the CURRENT project's scope. */
export function deleteFromProject(
  root: string,
  cwd: string,
  text: string,
): SweepResult {
  const dir = path.join(root, "projects", projectHash(cwd));
  return sweepScope(() => listProjectFiles(dir), text);
}

/**
 * Delete every copy of a prompt from the GLOBAL scope (all projects, the
 * seed, and the seed's carry siblings).
 */
export function deleteFromGlobal(root: string, text: string): SweepResult {
  return sweepScope(() => listGlobalScope(root), text);
}

/** Every store file of the global scope: the seed, its carries, all projects. */
function listGlobalScope(root: string): string[] {
  const files: string[] = [];
  const globalSeed = globalSeedPath(root);
  if (fs.existsSync(globalSeed)) files.push(globalSeed);
  files.push(...listGlobalSeedCarries(root));
  let projectDirs: fs.Dirent[];
  try {
    projectDirs = fs.readdirSync(path.join(root, "projects"), {
      withFileTypes: true,
    });
  } catch {
    projectDirs = [];
  }
  for (const dirEntry of projectDirs) {
    if (!dirEntry.isDirectory()) continue;
    files.push(
      ...listProjectFiles(path.join(root, "projects", dirEntry.name)),
    );
  }
  return files;
}

// ---------------------------------------------------------------------------
// Legacy migration (design v2: one-time, gated)
// ---------------------------------------------------------------------------

export interface MigrationResult {
  migrated: number;
  ran: boolean;
}

function readValidLines(file: string): StoreEntry[] {
  // A read failure must abort the entire migration: archiving a source
  // whose prompts were not imported would make the loss permanent.
  const raw = fs.readFileSync(file, "utf8");
  const entries: StoreEntry[] = [];
  for (const lineText of raw.split("\n")) {
    const parsed = parseStoreLine(lineText);
    if (parsed) entries.push(parsed);
  }
  return entries;
}

/**
 * One-time migration from the v1 stores into the v2 global seed:
 * - `~/.pi/agent/editor-history.jsonl` (v1 single-file store)
 * - `~/.pi/agent/editor-history.json` (pre-v1 array, newest-first)
 * Content lands in `pi-history/history-global.jsonl` chronologically; only
 * after the seed write succeeds is the array source renamed `.imported`.
 * Keep the v1 JSONL path live: older processes may still append to it, and
 * later opens import new prompts without replacing the complete seed.
 */
export function migrateLegacyStores(
  root: string,
  agentDir: string,
): MigrationResult {
  const seed = globalSeedPath(root);
  fs.mkdirSync(root, { recursive: true, mode: PRIVATE_DIR });
  const lock = `${seed}.migration-lock`;
  try {
    fs.mkdirSync(lock, { mode: PRIVATE_DIR });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return { migrated: 0, ran: false };
    }
    throw error;
  }
  try {
    return migrateLegacyStoresLocked(seed, agentDir);
  } finally {
    fs.rmdirSync(lock);
  }
}

function migrateLegacyStoresLocked(seed: string, agentDir: string): MigrationResult {
  // Re-read under the exclusive lock: another process may have published a
  // complete seed while this one waited. Never replace a published seed.
  const existing = fs.existsSync(seed) ? readValidLines(seed) : [];
  const known = new Set(existing.map((entry) => promptKey(entry.text)));
  const collected: StoreEntry[] = [];
  const collect = (entry: StoreEntry) => {
    const key = promptKey(entry.text);
    if (!known.has(key)) {
      known.add(key);
      collected.push(entry);
    }
  };

  // Pre-v1 array (newest-first) → reverse to chronological.
  const legacyArray = path.join(agentDir, "editor-history.json");
  if (fs.existsSync(legacyArray)) {
    // Unlike the tolerant UI reader, migration must not archive a source
    // whose bytes could not be read or parsed. Read exactly once.
    const values: unknown = JSON.parse(fs.readFileSync(legacyArray, "utf8"));
    if (!Array.isArray(values)) throw new Error("Invalid legacy history array");
    for (let i = values.length - 1; i >= 0; i--) {
      const item: unknown = values[i];
      const text = typeof item === "string" ? item :
        item && typeof item === "object" && "text" in item &&
        typeof item.text === "string" ? item.text : null;
      if (text && text.length > 0) collect({ v: 1, text });
    }
  }

  // v1 single-file store — already chronological.
  const v1File = path.join(agentDir, "editor-history.jsonl");
  for (const source of [`${v1File}.imported`, v1File]) {
    // Older migrations may have renamed a file still open for appends.
    if (fs.existsSync(source)) {
      for (const entry of readValidLines(source)) collect(entry);
    }
  }

  if (collected.length === 0) return { migrated: 0, ran: false };

  const tmp = `${seed}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(
    tmp,
    [...existing, ...collected].map((e) => JSON.stringify(e)).join("\n") + "\n",
    PRIVATE_FILE,
  );
  fs.renameSync(tmp, seed);

  // Array sources are immutable; the v1 JSONL path remains live for writers
  // opened by older processes, and is checked again on later migrations.
  try {
    if (fs.existsSync(legacyArray)) fs.renameSync(legacyArray, `${legacyArray}.imported`);
  } catch {
    // A failed archive is harmless: already seeded entries are deduplicated.
  }
  return { migrated: collected.length, ran: true };
}

// ---------------------------------------------------------------------------
// Project bootstrap (design v2: seed.jsonl)
// ---------------------------------------------------------------------------

export interface SeedResult {
  seeded: number;
  ran: boolean;
}

/**
 * Seed `projects/<hash>/seed.jsonl` from the project's pi transcripts when
 * the project dir holds fewer than `target` entries. Existing session files
 * are counted; their prompts are NOT re-seeded (dedupe by UI-level key).
 * The seed is a rebuildable cache — rewritten only when the dir is empty.
 */
export function bootstrapProjectSeed(
  root: string,
  cwd: string,
  sessionsRoot: string,
  target: number,
  stateDir?: string,
): SeedResult {
  const dir = path.join(root, "projects", projectHash(cwd));

  // Count existing entries and collect their identities.
  const existingKeys = new Set<string>();
  let existingCount = 0;
  for (const file of listProjectFiles(dir)) {
    let raw = "";
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const lineText of raw.split("\n")) {
      const parsed = parseStoreLine(lineText);
      if (parsed) {
        existingCount += 1;
        existingKeys.add(promptKey(parsed.text));
      }
    }
  }
  if (existingCount >= target) return { seeded: 0, ran: false };
  // The seed is written ONCE: an existing seed is never regenerated, so a
  // deleted prompt cannot be resurrected from transcripts on a new session.
  if (fs.existsSync(seedFilePath(root, cwd))) {
    return { seeded: 0, ran: false };
  }
  // Tombstones (user deletions) suppress transcript prompts from seeding.
  // Fail closed (spec C4): an untrusted hidden.json leaves the tombstone
  // set unknown, and a wrongly seeded prompt would be permanent (the seed
  // is written once, never regenerated) — skip the bootstrap instead; a
  // later open retries once the file is trusted again or deleted.
  let hidden = new Set<string>();
  if (stateDir !== undefined) {
    const read = readHiddenPrompts(stateDir);
    if (read.status === "untrusted") return { seeded: 0, ran: false };
    hidden = read.keys;
  }

  // Scan transcripts: session files of THIS project's dir, newest first.
  let files: string[] = [];
  try {
    const dirName = cwd
      .replace(/^[/\\]/, "")
      .replace(/[/\\:]/g, "-");
    files = listSessionFiles(sessionsRoot).filter((file) =>
      file.includes(`${path.sep}--${dirName}--${path.sep}`),
    );
  } catch {
    return { seeded: 0, ran: false };
  }
  files.sort((a, b) => fileMtimeMs(b) - fileMtimeMs(a));

  const collected: StoreEntry[] = [];
  outer: for (const file of files) {
    let prompts: ExtractedPrompt[] = [];
    try {
      prompts = extractPromptsFromFile(file).prompts;
    } catch {
      continue;
    }
    for (let i = prompts.length - 1; i >= 0; i--) {
      const text = prompts[i].text;
      if (/^\/[A-Za-z]/.test(text.trim())) continue;
      if (isPromptHidden(hidden, text)) continue;
      const key = promptKey(text);
      if (existingKeys.has(key)) continue;
      existingKeys.add(key);
      const entry: StoreEntry = { v: 1, text };
      if (Number.isFinite(prompts[i].ts)) entry.ts = prompts[i].ts;
      collected.push(entry);
      if (collected.length >= target - existingCount) break outer;
    }
  }
  if (collected.length === 0) return { seeded: 0, ran: false };

  collected.reverse(); // chronological (oldest first)
  const seed = seedFilePath(root, cwd);
  fs.mkdirSync(path.dirname(seed), { recursive: true, mode: PRIVATE_DIR });
  const tmp = `${seed}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(
    tmp,
    collected.map((e) => JSON.stringify(e)).join("\n") + "\n",
    PRIVATE_FILE,
  );
  fs.renameSync(tmp, seed);
  return { seeded: collected.length, ran: true };
}

// ---------------------------------------------------------------------------
// GC / compaction (design v2, slice 6)
// ---------------------------------------------------------------------------

/** Compact when a project dir holds MORE than this many store files... */
const GC_FILE_THRESHOLD = 50;
/** ...or MORE than this many valid entries across them. */
const GC_LINE_THRESHOLD = 5000;
/** The newest files (by fileSortKey) are never merged. */
const GC_KEEP_NEWEST = 10;

export interface GcResult {
  compacted: boolean;
  /** Store files merged into the compact file. */
  merged: number;
}

export interface GcOptions {
  fileThreshold?: number;
  lineThreshold?: number;
  keepNewest?: number;
  /**
   * Files that are never merge candidates — the calling instance's own
   * capture file, which it may still append to.
   */
  keepFiles?: readonly string[];
  /** Tombstone state dir (hidden.json); defaults to the store root. */
  stateDir?: string;
}

/**
 * Threshold check + compaction entry point (wired at session_shutdown).
 * Compaction consolidates files: it merges the oldest store files of ONE
 * project into a single `compact-<pid>-<ts>.jsonl` and removes the merged
 * originals. It is not a retention limit — every visible prompt is copied;
 * only tombstoned prompts (already deleted by the user) are dropped. It
 * runs only when at least two files can be merged, so a repeated GC over
 * an already compacted dir rewrites nothing.
 *
 * Never merged: `seed.jsonl` (its presence is the bootstrap gate, so
 * removing it would re-seed deleted prompts from transcripts), the files
 * in `keepFiles`, and the newest `keepNewest` files. The global seed lives
 * outside the project dir and is never touched. An untrusted hidden.json
 * skips compaction (fail closed), and any failure leaves every original
 * readable: GC never throws.
 */
export function gcProjectDir(
  root: string,
  cwd: string,
  opts: GcOptions = {},
): GcResult {
  const none: GcResult = { compacted: false, merged: 0 };
  try {
    const dir = path.join(root, "projects", projectHash(cwd));
    const files = listProjectFiles(dir).map((file) => ({
      file,
      entries: readFileEntries(file),
    }));
    if (files.length === 0) return none;
    const totalEntries = files.reduce((sum, f) => sum + f.entries.length, 0);
    if (
      files.length <= (opts.fileThreshold ?? GC_FILE_THRESHOLD) &&
      totalEntries <= (opts.lineThreshold ?? GC_LINE_THRESHOLD)
    ) {
      return none;
    }
    const hidden = readHiddenPrompts(opts.stateDir ?? root);
    if (hidden.status === "untrusted") return none;

    const excluded = new Set(
      [seedFilePath(root, cwd), ...(opts.keepFiles ?? [])].map((file) =>
        path.resolve(file),
      ),
    );
    // Newest first by the stable ts-based key (mtime is bumped by delete
    // rewrites); ties break by name so the pick is deterministic.
    const candidates = files
      .filter((f) => !excluded.has(path.resolve(f.file)))
      .map((f) => ({ file: f.file, key: fileSortKey(f.file, f.entries) }))
      .sort((a, b) => b.key - a.key || a.file.localeCompare(b.file));
    const tail = candidates
      .slice(opts.keepNewest ?? GC_KEEP_NEWEST)
      .reverse() // oldest first: the merged output is chronological
      .map((c) => c.file);
    // Merging a single file cannot reduce the file count: rewriting it
    // would repeat on every shutdown while a threshold stays exceeded
    // (compaction never lowers the entry count), so GC stays idempotent.
    if (tail.length < 2) return none;
    return compactFiles(dir, tail, hidden.keys);
  } catch {
    return none;
  }
}

/** One merge candidate after its claim: the open descriptor + read cursor. */
interface ClaimedFile {
  claim: string;
  fd: number;
  /** Bytes consumed so far (complete lines only). */
  consumed: number;
}

/**
 * Keep every non-empty line except tombstoned entries; malformed lines are
 * kept verbatim, as the delete sweep does. Each kept line ends in "\n".
 */
function keepVisibleLines(text: string, hidden: ReadonlySet<string>): string {
  let out = "";
  for (const lineText of text.split("\n")) {
    if (lineText.length === 0) continue;
    const parsed = parseStoreLine(lineText);
    if (parsed && isPromptHidden(hidden, parsed.text)) continue;
    out += `${lineText}\n`;
  }
  return out;
}

/**
 * Claim a merge candidate: rename it to a claim name that still ends in
 * `.jsonl`, so drains keep reading it until the compact file lands, and
 * read it only through the claim name. An unreadable candidate is skipped
 * untouched: it is probed before the rename, and a claim that cannot be
 * opened is put back under its name (restoreOriginal).
 *
 * The descriptor is opened AFTER the rename on purpose. A delete sweep may
 * move the candidate aside at any moment and its owner then recreates the
 * name by appending, so a descriptor opened before the rename can read one
 * file while the rename claims another, which GC would then remove unread.
 * Opened after it, the descriptor reads whatever the rename claimed; a
 * claim moved away in between is another sweeper's now and is skipped.
 * After the rename, a live writer appending by path creates a fresh file
 * under the original name; a write through a descriptor opened before the
 * rename lands in the claimed inode. On POSIX the kept descriptor reads
 * it until the claim is removed (carryCompleteLines, carryOver). Windows
 * removes a file even while such a descriptor is open, and its write could
 * land after GC's last read, so there the claim is first proven free of
 * every other handle (settleClaim): the descriptor is then the only way
 * left to write to it, since writers open by the original name only.
 */
function claimFile(file: string): ClaimedFile | null {
  try {
    fs.closeSync(fs.openSync(file, "r"));
  } catch {
    return null;
  }
  const claim = `${file}.gc-${process.pid}-${Date.now()}.jsonl`;
  try {
    fs.renameSync(file, claim);
  } catch {
    return null;
  }
  let fd: number;
  try {
    if (process.platform === "win32") settleClaim(claim);
    fd = fs.openSync(claim, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      restoreOriginal(file, claim);
    }
    return null;
  }
  return { claim, fd, consumed: 0 };
}

/**
 * Windows: wait out an append that opened the claimed file before its
 * rename, and prove no other handle stays open (openExclusive). A handle
 * that stays open, or exclusivity that cannot be proven, throws: the
 * caller then gives the file back under its name.
 */
function settleClaim(claim: string): void {
  const exclusive = openExclusive(claim);
  if (exclusive === null) {
    throw new Error(`history gc: ${claim} is held open by another handle`);
  }
  fs.closeSync(exclusive);
}

/**
 * Whether `name` still reaches the file `fd` reads. A file system that
 * reports no file identity cannot prove it, so the answer is then no.
 */
function namesDescriptor(name: string, fd: number): boolean {
  const held = fs.fstatSync(fd, { bigint: true });
  const named = fs.statSync(name, { bigint: true });
  return held.ino !== 0n && named.ino === held.ino && named.dev === held.dev;
}

/**
 * Merge the claimed tail (oldest first) into one compact file, written
 * atomically (tmp + rename) BEFORE any claim is removed. A failure before
 * the compact file lands leaves every claim in place (still a readable
 * store file); a claim that cannot be removed survives as a harmless
 * duplicate (drains dedupe by identity). A claim is removed only while its
 * name still reaches the file its descriptor read (namesDescriptor): one
 * moved away meanwhile leaves whatever now holds the name untouched.
 * On Windows nothing can publish a different file under a claim name while
 * its descriptor is open (a sweep must first open it exclusively), so the
 * check and the removal reach the same file. On POSIX a sweep may replace
 * the name in between with its rewrite, which holds only bytes of the
 * claimed file that the descriptor still reads. Complete lines that reached a
 * claim after its read are appended to the compact file BEFORE the claim
 * is removed — if that fails, the claim stays with every byte. After the
 * removal the descriptor is drained once more for a write that landed in
 * between (written back under the claim name if its append fails). A claim
 * whose name no longer reaches its descriptor's file is never written or
 * removed, but its descriptor may hold the only copy of bytes written after
 * the last carry (the replaced file is gone on POSIX): they are carried out
 * before the descriptor closes (carryOrphaned).
 */
function compactFiles(
  dir: string,
  tail: readonly string[],
  hidden: ReadonlySet<string>,
): GcResult {
  const claimed = tail
    .map(claimFile)
    .filter((c): c is ClaimedFile => c !== null);
  if (claimed.length === 0) return { compacted: false, merged: 0 };
  const compact = path.join(dir, `compact-${process.pid}-${Date.now()}.jsonl`);
  const tmp = `${compact}.tmp-${process.pid}-${Date.now()}`;
  try {
    let merged = "";
    for (const c of claimed) {
      const snapshot = readFrom(c.fd, 0);
      c.consumed = snapshot.lastIndexOf(NEWLINE) + 1;
      merged += keepVisibleLines(
        snapshot.subarray(0, c.consumed).toString("utf8"),
        hidden,
      );
    }
    fs.writeFileSync(tmp, merged, "utf8");
    fs.renameSync(tmp, compact);
  } catch {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // the tmp name never matches a *.jsonl store file
    }
    for (const c of claimed) {
      let named = false;
      try {
        named = namesDescriptor(c.claim, c.fd);
      } catch {
        // a name gone or unprovable does not reach this descriptor
      }
      if (named) fs.closeSync(c.fd);
      else carryOrphaned(c, compact, hidden);
    }
    return { compacted: false, merged: 0 };
  }
  for (const c of claimed) {
    try {
      carryCompleteLines(c, compact, hidden);
    } catch {
      let named = false;
      try {
        named = namesDescriptor(c.claim, c.fd);
      } catch {
        // a name gone or unprovable does not reach this descriptor
      }
      if (named) {
        // the claim keeps every byte; it is merged again by a later GC
        fs.closeSync(c.fd);
      } else carryOrphaned(c, compact, hidden);
      continue;
    }
    let owned = false;
    try {
      owned = namesDescriptor(c.claim, c.fd);
    } catch {
      // a name gone or unprovable is not this claim's to remove
    }
    if (!owned) {
      carryOrphaned(c, compact, hidden);
      continue;
    }
    try {
      fs.rmSync(c.claim);
    } catch {
      // the claim keeps every byte; it is merged again by a later GC
      fs.closeSync(c.fd);
      continue;
    }
    carryOver(c, compact, hidden);
  }
  return { compacted: true, merged: claimed.length };
}

/**
 * Keep the bytes past a claim's cursor when its name no longer reaches the
 * file its descriptor reads: a sweep may have replaced the name, unlinking
 * that file, while a writer still appends to it through an older
 * descriptor. They go to the compact file or, if that append fails, to a
 * fresh recovery store file; the claim name itself now holds another file
 * and is never written. A torn last line is completed so the copy stays
 * parseable. Bytes still in a file that lives on elsewhere are duplicates
 * that drains dedupe by identity. Never throws; always closes the
 * descriptor.
 */
function carryOrphaned(
  c: ClaimedFile,
  compact: string,
  hidden: ReadonlySet<string>,
): void {
  try {
    const late = readFrom(c.fd, c.consumed);
    if (late.length === 0) return;
    const text = late.toString("utf8");
    const kept = keepVisibleLines(text.endsWith("\n") ? text : `${text}\n`, hidden);
    if (kept.length === 0) return;
    try {
      fs.appendFileSync(compact, kept);
    } catch {
      trimTornTail(compact);
      fs.writeFileSync(`${c.claim}.carry-${process.pid}-${Date.now()}.jsonl`, kept, {
        flag: "wx",
        mode: 0o600,
      });
    }
  } catch {
    // nothing else can hold these bytes; no free name could be written
  } finally {
    fs.closeSync(c.fd);
  }
}

/**
 * Append the complete lines that reached a still-present claim after it
 * was read, advancing its cursor; a torn last line waits for the final
 * drain. Throws when the append fails, so the caller keeps the claim.
 */
function carryCompleteLines(
  c: ClaimedFile,
  compact: string,
  hidden: ReadonlySet<string>,
): void {
  const late = readFrom(c.fd, c.consumed);
  const complete = late.lastIndexOf(NEWLINE) + 1;
  if (complete === 0) return;
  fs.appendFileSync(
    compact,
    keepVisibleLines(late.subarray(0, complete).toString("utf8"), hidden),
  );
  c.consumed += complete;
}

/** Move bytes that reached a claim between its last carry and its removal. */
function carryOver(
  c: ClaimedFile,
  compact: string,
  hidden: ReadonlySet<string>,
): void {
  let late: Buffer = Buffer.alloc(0);
  try {
    late = readFrom(c.fd, c.consumed);
    if (late.length === 0) return;
    // A torn last line is completed so the next append stays parseable.
    const text = late.toString("utf8");
    fs.appendFileSync(
      compact,
      keepVisibleLines(text.endsWith("\n") ? text : `${text}\n`, hidden),
    );
  } catch {
    try {
      if (late.length > 0) fs.writeFileSync(c.claim, late, { flag: "wx" });
    } catch {
      // nothing else can hold these bytes; the claim name is taken
    }
  } finally {
    fs.closeSync(c.fd);
  }
}
