import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  deleteFromProject,
  drainProject,
  gcProjectDir,
  projectHash,
} from "../extensions/history/store.ts";

// A delete sweep and a GC compaction of the same project, interleaved
// deterministically: GC runs inside the sweep's open of a file it listed.
// The delete caller writes the tombstone only when the sweep removed or
// failed something, so a sweep that finds nothing because GC moved the
// prompt away must never report a clean no-op while a copy stays visible.
// Synthetic project cwds; fixtures live in OS temp dirs.
const PROJECT = "/fixtures/pi-history/gc-delete-project";

function makeRoot(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-history-gcdel-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function line(text: string): string {
  return `${JSON.stringify({ v: 1, text })}\n`;
}

function storeFile(root: string, name: string, texts: string[], mtimeMs: number): string {
  const file = path.join(root, "projects", projectHash(PROJECT), name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, texts.map(line).join(""), "utf8");
  fs.utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
  return file;
}

function prompts(root: string): string[] {
  const drained = drainProject(root, PROJECT);
  assert.equal(drained.status, "ok");
  return drained.status === "ok" ? [...drained.prompts].sort() : [];
}

/** Run a real GC of the project right before the sweep's first open of `file`. */
function withGcAtOpen(file: string, root: string, after: () => void, run: () => void): void {
  const real = fs.openSync;
  let armed = true;
  fs.openSync = ((p: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode | null) => {
    if (armed && String(p) === file && flags === "r") {
      armed = false;
      const gc = gcProjectDir(root, PROJECT, { fileThreshold: 1, lineThreshold: 1e6, keepNewest: 0 });
      assert.deepEqual(gc, { compacted: true, merged: 2 }, "GC must claim the listed files");
      after();
    }
    return real(p, flags, mode);
  }) as typeof fs.openSync;
  try {
    run();
  } finally {
    fs.openSync = real;
  }
  assert.equal(armed, false, "GC must run inside the sweep");
}

test("files a GC claimed after the delete listed them never yield a clean no-op", (t) => {
  const root = makeRoot(t);
  const a = storeFile(root, "a.jsonl", ["victim", "keeper"], 1000);
  storeFile(root, "b.jsonl", ["other"], 2000);
  let result;
  withGcAtOpen(a, root, () => {}, () => {
    result = deleteFromProject(root, PROJECT, "victim");
  });
  const after = prompts(root);
  assert.ok(!after.includes("victim"), "the moved copy must be swept or the delete reported");
  assert.deepEqual(after, ["keeper", "other"]);
  assert.ok(result!.removed + result!.failed > 0, `a clean no-op hides no tombstone: ${JSON.stringify(result)}`);
  // Files that vanished mid-delete moved somewhere: never a clean delete.
  assert.ok(result!.failed > 0, "vanished listed files are reported");
});

test("a copy moved by GC behind a recreated name is still swept", (t) => {
  const root = makeRoot(t);
  const a = storeFile(root, "a.jsonl", ["victim", "keeper"], 1000);
  const b = storeFile(root, "b.jsonl", ["other"], 2000);
  let result;
  withGcAtOpen(
    a,
    root,
    () => {
      // The owners capture again: both names are recreated by path.
      fs.appendFileSync(a, line("fresh-a"));
      fs.appendFileSync(b, line("fresh-b"));
    },
    () => {
      result = deleteFromProject(root, PROJECT, "victim");
    },
  );
  const after = prompts(root);
  assert.ok(!after.includes("victim"), "the compacted copy must be swept");
  assert.deepEqual(after, ["fresh-a", "fresh-b", "keeper", "other"]);
  assert.ok(result!.removed > 0, `the swept copy is reported: ${JSON.stringify(result)}`);
});

// Windows sweeps move the swept file to a `.carry-sweep-` aside, which GC
// lists like any store file. GC may claim it at either end of the protocol;
// no kept line may be lost and the delete must never report a clean no-op.
const WINDOWS_ONLY = process.platform === "win32" ? false : "the aside protocol exists only on Windows";
const EXCLUSIVE = 0x10000000;

for (const moment of ["before the exclusive open", "after publishing, before removal"] as const) {
  test(`a GC claiming the sweep's aside ${moment} loses no line`, { skip: WINDOWS_ONLY }, (t) => {
    const root = makeRoot(t);
    storeFile(root, "s.jsonl", ["victim", "keeper"], 1000);
    storeFile(root, "b.jsonl", ["other"], 2000);
    let ran = false;
    const gc = () => {
      ran = true;
      const r = gcProjectDir(root, PROJECT, { fileThreshold: 1, lineThreshold: 1e6, keepNewest: 0 });
      assert.equal(r.compacted, true, "GC must claim the aside");
    };
    const isAside = (p: fs.PathLike) => String(p).includes(".carry-sweep-");
    const realOpen = fs.openSync;
    const realStat = fs.statSync;
    const patchable = fs as unknown as { openSync: typeof fs.openSync; statSync: typeof fs.statSync };
    if (moment === "before the exclusive open") {
      patchable.openSync = ((p: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode | null) => {
        if (!ran && typeof flags === "number" && (flags & EXCLUSIVE) !== 0) gc();
        return realOpen(p, flags, mode);
      }) as typeof fs.openSync;
    } else {
      patchable.statSync = ((p: fs.PathLike, options?: fs.StatSyncOptions) => {
        if (!ran && isAside(p) && options?.bigint) gc();
        return realStat(p, options);
      }) as typeof fs.statSync;
    }
    let result;
    try {
      result = deleteFromProject(root, PROJECT, "victim");
    } finally {
      patchable.openSync = realOpen;
      patchable.statSync = realStat;
    }
    assert.ok(ran, "GC must run inside the sweep");
    const after = prompts(root);
    assert.ok(after.includes("keeper") && after.includes("other"), `a kept line was lost: ${after}`);
    assert.ok(result!.failed > 0, `the interrupted file is reported: ${JSON.stringify(result)}`);
    assert.ok(!after.includes("victim"), "the rescan sweeps the compacted copy");
  });
}

// An aside's owner pid can be reused by an unrelated live process. An aside
// older than any sweep in progress is then adopted instead of being left
// undeletable for that process's whole lifetime.
test("a stale aside whose pid is alive again is swept like any store file", (t) => {
  const root = makeRoot(t);
  const stale = Date.now() - 60 * 60 * 1000;
  const aside = storeFile(
    root,
    `s.jsonl.carry-sweep-${process.ppid}-0-${stale}-1.jsonl`,
    ["victim", "theirs"],
    stale,
  );
  const result = deleteFromProject(root, PROJECT, "victim");
  assert.deepEqual(result, { filesAffected: 1, removed: 1, failed: 0 });
  assert.deepEqual(prompts(root), ["theirs"]);
  assert.ok(!fs.readFileSync(aside, "utf8").includes("victim"));
});
