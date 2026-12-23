import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  deleteFromProject,
  drainProject,
  parseStoreLine,
  projectHash,
  type SweepResult,
} from "../extensions/history/store.ts";

// A Windows delete sweep moves the swept file to a `.carry-sweep-<pid>-...`
// aside while it works. Another process leaves a live owner's aside alone,
// unless the aside's timestamp is older than the stale bound: then it is
// adopted whatever its pid says (a reused pid must not block deletes
// forever). A live owner can still be mid-protocol at that point — it was
// suspended, or the clock jumped forward — so these tests pause a real
// sweep at each window of the protocol, let a second process adopt its
// aside, resume it, and check that no kept line is lost and that no delete
// reports success while its prompt stays visible. Fixtures live in OS temp
// dirs under a synthetic project cwd.
const WINDOWS_ONLY = process.platform === "win32" ? false : "the aside protocol exists only on Windows";
const PROJECT = "/fixtures/pi-history/aside-liveness-project";
const STORE_URL = new URL("../extensions/history/store.ts", import.meta.url).href;
/** libuv's UV_FS_O_EXLOCK: open with no sharing (Windows only). */
const EXCLUSIVE = 0x10000000;
/** Older than the store's stale-aside bound (10 minutes). */
const SKEW_MS = 11 * 60 * 1000;
const KEPT = ["keep-1", "keep-2", "keep-other"];
/** The real clock, which the other process reads while this one is skewed. */
const realNow = Date.now.bind(Date);

function makeRoot(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-history-aside-live-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function line(text: string): string {
  return `${JSON.stringify({ v: 1, text })}\n`;
}

function storeDir(root: string): string {
  return path.join(root, "projects", projectHash(PROJECT));
}

function storeFile(root: string, name: string, texts: string[]): string {
  const file = path.join(storeDir(root), name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, texts.map(line).join(""), "utf8");
  return file;
}

function projectPrompts(root: string): string[] {
  const drained = drainProject(root, PROJECT);
  assert.equal(drained.status, "ok");
  return drained.status === "ok" ? [...drained.prompts].sort() : [];
}

/** A second process deletes `text` with a real clock and returns its result. */
function otherProcessDelete(root: string, text: string): SweepResult {
  const child = `
    const store = await import(process.env.SWEEP_STORE);
    const result = store.deleteFromProject(process.env.SWEEP_ROOT, process.env.SWEEP_PROJECT, process.env.SWEEP_TEXT);
    process.stdout.write(JSON.stringify(result));
  `;
  const run = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", child],
    {
      env: {
        ...process.env,
        SWEEP_STORE: STORE_URL,
        SWEEP_ROOT: root,
        SWEEP_PROJECT: PROJECT,
        SWEEP_TEXT: text,
      },
      encoding: "utf8",
      timeout: 20_000,
    },
  );
  assert.equal(run.status, 0, `the other sweeper failed: ${run.status} ${run.error ?? ""} ${run.stderr}`);
  return JSON.parse(run.stdout) as SweepResult;
}

type Window = "openSync" | "fstatSync" | "statSync" | "linkSync" | "unlinkSync";

const isAside = (p: unknown) => String(p).includes(".carry-sweep-");

/**
 * Where this process's sweep is paused. `held` keeps a writer handle open
 * on the swept file across the delete, so the sweep cannot prove exclusive
 * access and puts the original back instead (restoreOriginal).
 */
const WINDOWS: ReadonlyArray<{
  name: string;
  hook: Window;
  held?: boolean;
  /** Both results: the other process adopted the aside unless it was held. */
  expect: { mine: SweepResult; other: SweepResult };
  matches: (args: unknown[]) => boolean;
}> = [
  {
    name: "after the move, before the exclusive open",
    expect: { mine: { filesAffected: 0, removed: 0, failed: 1 }, other: { filesAffected: 1, removed: 1, failed: 0 } },
    hook: "openSync",
    matches: ([, flags]) => typeof flags === "number" && (flags & EXCLUSIVE) !== 0,
  },
  {
    name: "while it holds the exclusive handle",
    expect: { mine: { filesAffected: 1, removed: 1, failed: 0 }, other: { filesAffected: 0, removed: 0, failed: 1 } },
    hook: "fstatSync",
    matches: ([, options]) => (options as { bigint?: boolean } | undefined)?.bigint === true,
  },
  {
    name: "after publishing, before the identity check",
    expect: { mine: { filesAffected: 0, removed: 0, failed: 1 }, other: { filesAffected: 2, removed: 2, failed: 0 } },
    hook: "statSync",
    matches: ([p, options]) =>
      isAside(p) && (options as { bigint?: boolean } | undefined)?.bigint === true,
  },
  {
    name: "after the identity check, before removing the aside",
    expect: { mine: { filesAffected: 1, removed: 1, failed: 0 }, other: { filesAffected: 2, removed: 2, failed: 0 } },
    hook: "unlinkSync",
    matches: ([p]) => isAside(p),
  },
  {
    name: "while restoring past a held handle, before relinking the original",
    expect: { mine: { filesAffected: 0, removed: 0, failed: 1 }, other: { filesAffected: 0, removed: 0, failed: 1 } },
    hook: "linkSync",
    held: true,
    matches: ([from]) => isAside(from),
  },
  {
    name: "while restoring past a held handle, before dropping the aside",
    expect: { mine: { filesAffected: 0, removed: 0, failed: 1 }, other: { filesAffected: 0, removed: 0, failed: 2 } },
    hook: "unlinkSync",
    held: true,
    matches: ([p]) => isAside(p),
  },
];

/**
 * Run this process's delete of `text` with its clock `SKEW_MS` behind, so its
 * aside looks stale to everyone else; `pause` runs once, at `window`, while
 * the sweep is suspended there.
 */
function pausedDelete(
  root: string,
  text: string,
  window: (typeof WINDOWS)[number],
  pause: () => void,
): SweepResult {
  const ownNow = Date.now;
  const real = fs[window.hook] as unknown as (...args: unknown[]) => unknown;
  let paused = false;
  // The sweep counts any throw as a failed file: keep the pause's own.
  let pauseError: unknown;
  Date.now = () => realNow() - SKEW_MS;
  (fs as unknown as Record<Window, unknown>)[window.hook] = (...args: unknown[]) => {
    if (!paused && window.matches(args)) {
      paused = true;
      try {
        pause();
      } catch (error) {
        pauseError = error;
      }
    }
    return real.apply(fs, args);
  };
  let result: SweepResult;
  try {
    result = deleteFromProject(root, PROJECT, text);
  } finally {
    (fs as unknown as Record<Window, unknown>)[window.hook] = real;
    Date.now = ownNow;
  }
  assert.ok(paused, `the sweep must reach the window: ${window.name}`);
  if (pauseError !== undefined) throw pauseError;
  return result;
}

for (const window of WINDOWS) {
  test(`a live sweep's stale-stamped aside adopted ${window.name} loses no kept line`, { skip: WINDOWS_ONLY }, (t) => {
    const root = makeRoot(t);
    const swept = storeFile(root, "s.jsonl", ["mine", "keep-1", "theirs", "keep-2"]);
    storeFile(root, "o.jsonl", ["keep-other"]);
    let writer = window.held ? fs.openSync(swept, "a") : null;
    t.after(() => {
      if (writer !== null) fs.closeSync(writer);
    });
    const paused: { other?: SweepResult } = {};
    const mine = pausedDelete(root, "mine", window, () => {
      // The scenario under test: this live process's aside, stamped older
      // than the stale bound, is what the other process finds.
      const asides = fs.readdirSync(storeDir(root)).filter((n) => n.includes(".carry-sweep-"));
      assert.equal(asides.length, 1, `one aside while paused: ${asides}`);
      const [, pid, , stamp] = /\.carry-sweep-(\d+)-(\d+)-(\d+)-\d+\.jsonl$/.exec(asides[0]) ?? [];
      assert.equal(Number(pid), process.pid, "the aside belongs to this live process");
      assert.ok(realNow() - Number(stamp) > 10 * 60 * 1000, "the aside looks stale");
      paused.other = otherProcessDelete(root, "theirs");
    });
    const other = paused.other;
    assert.ok(other, "the other process must run while the sweep is paused");
    const kept = [...KEPT];
    if (writer !== null) {
      // The held handle still reaches the original inode, wherever it is.
      fs.writeSync(writer, line("keep-late"));
      fs.closeSync(writer);
      writer = null;
      kept.push("keep-late");
    }
    const after = projectPrompts(root);
    for (const text of kept) {
      assert.ok(after.includes(text), `${text} was lost (${window.name}): ${JSON.stringify({ after, mine, other })}`);
    }
    // Each delete either removed its prompt or reported the copy it left.
    for (const [text, result] of [["mine", mine], ["theirs", other]] as const) {
      assert.ok(result.removed + result.failed > 0, `${text}: a clean no-op: ${JSON.stringify(result)}`);
      if (result.failed === 0) {
        assert.ok(!after.includes(text), `${text} reported clean but stays visible: ${JSON.stringify({ after, result })}`);
      }
    }
    for (const name of fs.readdirSync(storeDir(root)).filter((n) => n.endsWith(".jsonl"))) {
      const raw = fs.readFileSync(path.join(storeDir(root), name), "utf8");
      for (const l of raw.split("\n").filter((x) => x.length > 0)) {
        assert.notEqual(parseStoreLine(l), null, `${name} holds a corrupt line: ${l}`);
      }
    }
    // Pinned so the adoption is proven, not assumed: the other process
    // swept the aside unless this sweep held it or a handle did.
    assert.deepEqual({ mine, other }, window.expect);
  });
}
