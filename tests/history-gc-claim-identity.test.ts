import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { drainProject, gcProjectDir, projectHash } from "../extensions/history/store.ts";

// GC claims a merge candidate by renaming its name. A delete sweep may move
// that file aside at any moment and its owner then recreates the name by
// appending, so the name GC renames can reach a newer file than the one it
// looked at. GC must merge and remove only bytes it actually read: a claim
// whose descriptor reads one file while its name reaches another must never
// cost the other file's prompts. Each window is driven deterministically by
// fs hooks; fixtures live in OS temp dirs under a synthetic project cwd.
const WINDOWS_ONLY = process.platform === "win32" ? false : "the claim races are pinned on Windows";
const PROJECT = "/fixtures/pi-history/gc-claim-identity";
const GC = { fileThreshold: 1, lineThreshold: 1e6, keepNewest: 0 } as const;

function makeRoot(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-history-gcclaim-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function line(text: string): string {
  return `${JSON.stringify({ v: 1, text })}\n`;
}

function storeDir(root: string): string {
  return path.join(root, "projects", projectHash(PROJECT));
}

function storeFile(root: string, name: string, texts: string[], mtimeMs: number): string {
  const file = path.join(storeDir(root), name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, texts.map(line).join(""), "utf8");
  fs.utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
  return file;
}

function projectPrompts(root: string): string[] {
  const drained = drainProject(root, PROJECT, 1e6);
  assert.equal(drained.status, "ok");
  return drained.status === "ok" ? [...drained.prompts].sort() : [];
}

/** A sweep's aside name, as another live sweeper would create it. */
function asideOf(file: string): string {
  return `${file}.carry-sweep-${process.pid}-99-${Date.now()}-1.jsonl`;
}

type Hookable = "renameSync" | "openSync" | "rmSync" | "statSync" | "appendFileSync";

/** Replace `fs[name]` for the duration of `run`. */
function patched<K extends Hookable>(
  name: K,
  impl: (real: (typeof fs)[K]) => (typeof fs)[K],
  run: () => void,
): void {
  const real = fs[name];
  (fs as Record<K, unknown>)[name] = impl(real.bind(fs) as (typeof fs)[K]);
  try {
    run();
  } finally {
    (fs as Record<K, unknown>)[name] = real;
  }
}

const isClaim = (p: fs.PathLike) => /\.gc-\d+-\d+\.jsonl$/.test(String(p));
const same = (a: fs.PathLike, b: string) => path.resolve(String(a)) === path.resolve(b);

/**
 * Another sweeper moves `file` aside and its owner captures again, which
 * recreates the name holding only `late`. Returns the aside.
 */
function moveAsideAndRecreate(file: string, late: string): string {
  const aside = asideOf(file);
  fs.renameSync(file, aside);
  fs.appendFileSync(file, line(late));
  return aside;
}

// The verifier's reproduction: the race lands while GC's first "r" open of
// the candidate is held, before GC renames the name.
test("a name recreated while GC holds its first open of the file keeps its prompt", { skip: WINDOWS_ONLY }, (t) => {
  const root = makeRoot(t);
  const a = storeFile(root, "a.jsonl", ["a-0", "a-1"], 1000);
  storeFile(root, "b.jsonl", ["b-0"], 2000);
  const asideBytes = fs.readFileSync(a);
  let aside: string | null = null;
  let result;
  patched(
    "openSync",
    (real) =>
      ((p: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode | null) => {
        const fd = real(p, flags, mode);
        if (aside === null && same(p, a) && flags === "r") {
          aside = moveAsideAndRecreate(a, "LATE-PROMPT");
        }
        return fd;
      }) as typeof fs.openSync,
    () => {
      result = gcProjectDir(root, PROJECT, GC);
    },
  );
  assert.ok(aside !== null, "GC must open the candidate");
  assert.equal(result!.compacted, true);
  assert.deepEqual(projectPrompts(root), ["LATE-PROMPT", "a-0", "a-1", "b-0"]);
  // The sweeper's aside is not GC's to rewrite or remove.
  assert.deepEqual(fs.readFileSync(aside!), asideBytes);
});

// The same race one step later: right before GC renames the candidate.
test("a name recreated right before GC claims it keeps its prompt", { skip: WINDOWS_ONLY }, (t) => {
  const root = makeRoot(t);
  const a = storeFile(root, "a.jsonl", ["a-0", "a-1"], 1000);
  storeFile(root, "b.jsonl", ["b-0"], 2000);
  const asideBytes = fs.readFileSync(a);
  let aside: string | null = null;
  let result;
  patched(
    "renameSync",
    (real) =>
      ((from: fs.PathLike, to: fs.PathLike) => {
        if (aside === null && same(from, a) && isClaim(to)) {
          aside = moveAsideAndRecreate(a, "LATE-PROMPT");
        }
        return real(from, to);
      }) as typeof fs.renameSync,
    () => {
      result = gcProjectDir(root, PROJECT, GC);
    },
  );
  assert.ok(aside !== null, "GC must claim the candidate");
  assert.equal(result!.compacted, true);
  assert.deepEqual(projectPrompts(root), ["LATE-PROMPT", "a-0", "a-1", "b-0"]);
  assert.deepEqual(fs.readFileSync(aside!), asideBytes);
});

// After its merge read, GC removes each claim by name. If the claim's name
// then reaches a file GC never read, that file must stay.
test("a claim name that reaches a file GC never read is not removed", { skip: WINDOWS_ONLY }, (t) => {
  const root = makeRoot(t);
  storeFile(root, "a.jsonl", ["a-0", "a-1"], 1000);
  storeFile(root, "b.jsonl", ["b-0"], 2000);
  let swapped: string | null = null;
  let result;
  patched(
    "renameSync",
    (real) =>
      ((from: fs.PathLike, to: fs.PathLike) => {
        real(from, to);
        // The compact file has landed; GC is about to remove its claims.
        if (swapped === null && path.basename(String(to)).startsWith("compact-")) {
          const claim = fs.readdirSync(storeDir(root)).find((n) => n.startsWith("a.jsonl.gc-"));
          assert.ok(claim, "the candidate must be claimed");
          swapped = path.join(storeDir(root), claim);
          real(swapped, asideOf(swapped));
          fs.writeFileSync(swapped, line("UNREAD-PROMPT"), { flag: "wx" });
        }
      }) as typeof fs.renameSync,
    () => {
      result = gcProjectDir(root, PROJECT, GC);
    },
  );
  assert.ok(swapped !== null, "the compact file must land");
  assert.equal(result!.compacted, true);
  assert.deepEqual(projectPrompts(root), ["UNREAD-PROMPT", "a-0", "a-1", "b-0"]);
  assert.deepEqual(fs.readFileSync(swapped!, "utf8"), line("UNREAD-PROMPT"));
});

/**
 * Right as GC checks a claim's name, after its last carry: a sweep replaces
 * the name with its rewrite (`REPLACEMENT`), a writer still holding the
 * claimed file appends `LATE-PROMPT` to it, and the sweep's aside is then
 * removed, so only GC's descriptor still reaches those bytes (as on POSIX
 * once a rename replaces the name). Returns the claim name once replaced.
 */
function replaceClaimWithLateAppend(root: string, run: () => void): string | null {
  let replaced: string | null = null;
  patched(
    "statSync",
    (real) =>
      ((p: fs.PathLike, opts?: fs.StatSyncOptions) => {
        if (replaced === null && isClaim(p) && path.basename(String(p)).startsWith("a.jsonl.")) {
          replaced = String(p);
          const aside = asideOf(replaced);
          fs.renameSync(replaced, aside);
          fs.writeFileSync(replaced, line("REPLACEMENT"), { flag: "wx" });
          fs.appendFileSync(aside, line("LATE-PROMPT"));
          fs.unlinkSync(aside);
        }
        return real(p, opts);
      }) as typeof fs.statSync,
    run,
  );
  return replaced;
}

// The claim name is never written or removed once it reaches another file,
// but bytes only GC's descriptor still reaches must not vanish with it.
test("late bytes behind a replaced claim name reach the compact file", (t) => {
  const root = makeRoot(t);
  storeFile(root, "a.jsonl", ["a-0", "a-1"], 1000);
  storeFile(root, "b.jsonl", ["b-0"], 2000);
  let result;
  const replaced = replaceClaimWithLateAppend(root, () => {
    result = gcProjectDir(root, PROJECT, GC);
  });
  assert.ok(replaced !== null, "GC must check the claim's name");
  assert.deepEqual(result, { compacted: true, merged: 2 });
  assert.deepEqual(projectPrompts(root), ["LATE-PROMPT", "REPLACEMENT", "a-0", "a-1", "b-0"]);
  assert.equal(fs.readFileSync(replaced!, "utf8"), line("REPLACEMENT"));
  const names = fs.readdirSync(storeDir(root)).sort();
  assert.equal(names.length, 2, `only the compact file and the replacement remain: ${names}`);
  const compact = names.find((n) => /^compact-\d+-\d+\.jsonl$/.test(n));
  assert.ok(compact, `the compact file must land: ${names}`);
  assert.equal(
    fs.readFileSync(path.join(storeDir(root), compact), "utf8"),
    ["a-0", "a-1", "b-0", "LATE-PROMPT"].map(line).join(""),
  );
});

// If the compact file refuses that append, a fresh recovery file keeps the
// bytes; the replacement under the claim name still stays untouched.
test("late bytes behind a replaced claim name survive a failed compact append", (t) => {
  const root = makeRoot(t);
  storeFile(root, "a.jsonl", ["a-0", "a-1"], 1000);
  storeFile(root, "b.jsonl", ["b-0"], 2000);
  let refused = 0;
  let result;
  const replaced = replaceClaimWithLateAppend(root, () => {
    patched(
      "appendFileSync",
      (real) =>
        ((p: fs.PathOrFileDescriptor, data: string | Uint8Array, opts?: fs.WriteFileOptions) => {
          if (path.basename(String(p)).startsWith("compact-")) {
            refused += 1;
            throw Object.assign(new Error(`ENOSPC: no space left on device, write '${p}'`), { code: "ENOSPC" });
          }
          return real(p, data, opts);
        }) as typeof fs.appendFileSync,
      () => {
        result = gcProjectDir(root, PROJECT, GC);
      },
    );
  });
  assert.ok(replaced !== null, "GC must check the claim's name");
  assert.equal(refused, 1, "only the orphaned carry appends to the compact file");
  assert.deepEqual(result, { compacted: true, merged: 2 });
  assert.deepEqual(projectPrompts(root), ["LATE-PROMPT", "REPLACEMENT", "a-0", "a-1", "b-0"]);
  assert.equal(fs.readFileSync(replaced!, "utf8"), line("REPLACEMENT"));
  const names = fs.readdirSync(storeDir(root)).sort();
  assert.equal(names.length, 3, `compact, replacement and one recovery file remain: ${names}`);
  const recovery = names.find((n) => n.startsWith(`${path.basename(replaced!)}.carry-`));
  assert.ok(recovery, `a recovery file must hold the late bytes: ${names}`);
  assert.equal(fs.readFileSync(path.join(storeDir(root), recovery), "utf8"), line("LATE-PROMPT"));
});

// Replacement before the complete-line carry, with the compact append refused:
// the catch must route the unlinked descriptor to the recovery file too.
test("late bytes behind a replaced claim name survive a failed complete-line append", (t) => {
  const root = makeRoot(t);
  storeFile(root, "a.jsonl", ["a-0", "a-1"], 1000);
  storeFile(root, "b.jsonl", ["b-0"], 2000);
  let replaced: string | null = null;
  let refused = 0;
  let result;
  patched(
    "renameSync",
    (real) =>
      ((from: fs.PathLike, to: fs.PathLike) => {
        real(from, to);
        // The compact file has landed; replace the claim before its late carry.
        if (replaced === null && path.basename(String(to)).startsWith("compact-")) {
          const claim = fs.readdirSync(storeDir(root)).find((n) => n.startsWith("a.jsonl.gc-"));
          assert.ok(claim, "the candidate must be claimed");
          replaced = path.join(storeDir(root), claim);
          const aside = asideOf(replaced);
          real(replaced, aside);
          fs.writeFileSync(replaced, line("REPLACEMENT"), { flag: "wx" });
          fs.appendFileSync(aside, line("LATE-PROMPT"));
          fs.unlinkSync(aside);
        }
      }) as typeof fs.renameSync,
    () => {
      patched(
        "appendFileSync",
        (real) =>
          ((p: fs.PathOrFileDescriptor, data: string | Uint8Array, opts?: fs.WriteFileOptions) => {
            if (path.basename(String(p)).startsWith("compact-")) {
              refused += 1;
              throw Object.assign(new Error(`ENOSPC: no space left on device, write '${p}'`), { code: "ENOSPC" });
            }
            return real(p, data, opts);
          }) as typeof fs.appendFileSync,
        () => {
          result = gcProjectDir(root, PROJECT, GC);
        },
      );
    },
  );
  assert.ok(replaced !== null, "the compact file must land");
  assert.equal(refused, 2, "both complete-line and orphaned compact appends were refused");
  assert.deepEqual(result, { compacted: true, merged: 2 });
  assert.deepEqual(projectPrompts(root), ["LATE-PROMPT", "REPLACEMENT", "a-0", "a-1", "b-0"]);
  assert.equal(fs.readFileSync(replaced!, "utf8"), line("REPLACEMENT"));
  const names = fs.readdirSync(storeDir(root)).sort();
  assert.equal(names.length, 3, `compact, replacement and one recovery file remain: ${names}`);
  const recovery = names.find((n) => n.startsWith(`${path.basename(replaced!)}.carry-`));
  assert.ok(recovery, `a recovery file must hold the late bytes: ${names}`);
  assert.equal(fs.readFileSync(path.join(storeDir(root), recovery), "utf8"), line("LATE-PROMPT"));
});

// If building the compact file fails after a sweep replaced a claim name,
// bytes only the old descriptor reaches still go to a recovery store file.
test("failed compact build carries late bytes of a replaced claim", (t) => {
  const root = makeRoot(t);
  storeFile(root, "a.jsonl", ["a-0", "a-1"], 1000);
  storeFile(root, "b.jsonl", ["b-0"], 2000);
  let replaced: string | null = null;
  let result;
  patched(
    "renameSync",
    (real) =>
      ((from: fs.PathLike, to: fs.PathLike) => {
        if (replaced === null && path.basename(String(to)).startsWith("compact-")) {
          const claim = fs.readdirSync(storeDir(root)).find((n) => n.startsWith("a.jsonl.gc-"));
          assert.ok(claim, "the candidate must be claimed");
          replaced = path.join(storeDir(root), claim);
          const aside = asideOf(replaced);
          real(replaced, aside);
          fs.writeFileSync(replaced, ["a-0", "a-1"].map(line).join(""), { flag: "wx" });
          fs.appendFileSync(aside, line("LATE-PROMPT"));
          fs.unlinkSync(aside);
          throw Object.assign(new Error(`ENOSPC: no space left on device, rename '${to}'`), { code: "ENOSPC" });
        }
        return real(from, to);
      }) as typeof fs.renameSync,
    () => {
      result = gcProjectDir(root, PROJECT, GC);
    },
  );
  assert.ok(replaced !== null, "the compact rename must fail after replacing the claim");
  assert.deepEqual(result, { compacted: false, merged: 0 });
  assert.deepEqual(projectPrompts(root), ["LATE-PROMPT", "a-0", "a-1", "b-0"]);
  assert.equal(fs.readFileSync(replaced!, "utf8"), ["a-0", "a-1"].map(line).join(""));
  const names = fs.readdirSync(storeDir(root)).sort();
  assert.equal(names.length, 3, `compact, replacement and the untouched b claim remain: ${names}`);
  const compact = names.find((n) => /^compact-\d+-\d+\.jsonl$/.test(n));
  assert.ok(compact, `a compact/recovery store file must hold the late bytes: ${names}`);
  assert.equal(fs.readFileSync(path.join(storeDir(root), compact), "utf8"), line("LATE-PROMPT"));
});

// A claim another sweeper moves away before GC reads it belongs to that
// sweeper now: GC skips it and every byte stays under the aside.
test("a claim moved away before GC reads it is skipped, its bytes kept", { skip: WINDOWS_ONLY }, (t) => {
  const root = makeRoot(t);
  const a = storeFile(root, "a.jsonl", ["a-0", "a-1"], 1000);
  storeFile(root, "b.jsonl", ["b-0"], 2000);
  const bytes = fs.readFileSync(a);
  let aside: string | null = null;
  patched(
    "renameSync",
    (real) =>
      ((from: fs.PathLike, to: fs.PathLike) => {
        real(from, to);
        if (aside === null && same(from, a) && isClaim(to)) {
          aside = asideOf(String(to));
          real(to, aside);
        }
      }) as typeof fs.renameSync,
    () => {
      gcProjectDir(root, PROJECT, GC);
    },
  );
  assert.ok(aside !== null, "GC must claim the candidate");
  assert.deepEqual(projectPrompts(root), ["a-0", "a-1", "b-0"]);
  assert.deepEqual(fs.readFileSync(aside!), bytes);
});

// An owner's append opens the file by name and then writes. If GC claims
// the file between the two, the write lands in the claimed file whenever
// the owner is scheduled again, possibly after GC's last read of it.
test("an append opened before the claim and written after GC finishes is kept", { skip: WINDOWS_ONLY }, (t) => {
  const root = makeRoot(t);
  const a = storeFile(root, "a.jsonl", ["a-0", "a-1"], 1000);
  storeFile(root, "b.jsonl", ["b-0"], 2000);
  const append = fs.openSync(a, "a");
  let result;
  try {
    result = gcProjectDir(root, PROJECT, GC);
    fs.writeSync(append, line("DELAYED-APPEND"));
  } finally {
    fs.closeSync(append);
  }
  assert.deepEqual(result, { compacted: true, merged: 1 }, "GC must still merge what it can claim");
  assert.deepEqual(projectPrompts(root), ["DELAYED-APPEND", "a-0", "a-1", "b-0"]);
  // The held file is given back under its own name, every byte intact.
  assert.equal(fs.readFileSync(a, "utf8"), ["a-0", "a-1", "DELAYED-APPEND"].map(line).join(""));
  const names = fs.readdirSync(storeDir(root)).sort();
  assert.equal(names.length, 2, `no claim may be left behind: ${names}`);
});

// A claim that cannot be opened after the rename is put back untouched
// under its own name, as an unreadable candidate always was.
test("a claim that cannot be opened is restored under its name, untouched", { skip: WINDOWS_ONLY }, (t) => {
  const root = makeRoot(t);
  const a = storeFile(root, "a.jsonl", ["a-0", "a-1"], 1000);
  storeFile(root, "b.jsonl", ["b-0"], 2000);
  const bytes = fs.readFileSync(a);
  let denied = false;
  let result;
  patched(
    "openSync",
    (real) =>
      ((p: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode | null) => {
        if (isClaim(p) && path.basename(String(p)).startsWith("a.jsonl.")) {
          denied = true;
          throw Object.assign(new Error(`EACCES: permission denied, open '${p}'`), { code: "EACCES" });
        }
        return real(p, flags, mode);
      }) as typeof fs.openSync,
    () => {
      result = gcProjectDir(root, PROJECT, GC);
    },
  );
  assert.ok(denied, "GC must open the claim it renamed");
  // Only the readable candidate is merged; `a` is back as it was.
  assert.deepEqual(result, { compacted: true, merged: 1 });
  assert.deepEqual(fs.readFileSync(a), bytes);
  const names = fs.readdirSync(storeDir(root)).sort();
  assert.equal(names.length, 2, `no claim may be left behind: ${names}`);
  assert.equal(names[0], "a.jsonl");
  assert.match(names[1], /^compact-\d+-\d+\.jsonl$/);
  assert.deepEqual(projectPrompts(root), ["a-0", "a-1", "b-0"]);
});
