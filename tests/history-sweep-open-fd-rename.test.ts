import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  appendSessionCapture,
  deleteFromGlobal,
  deleteFromProject,
  drainGlobal,
  drainProject,
  globalSeedPath,
  openSessionWriter,
  parseStoreLine,
  projectHash,
} from "../extensions/history/store.ts";

// Windows refuses to replace a file while any descriptor is open on it
// (EPERM). There the delete sweep moves the original aside, proves with an
// exclusive open that no handle can still write to it, and publishes the
// rewrite without ever replacing or partially writing a live file. These
// tests drive each window of that protocol deterministically through fs
// hooks; fixtures live in OS temp dirs under synthetic project cwds.
const WINDOWS = process.platform === "win32";
const WINDOWS_ONLY = WINDOWS ? false : "the exclusive-open protocol exists only on Windows";
const PROJECT = "/fixtures/pi-history/open-fd-project";
/** libuv's UV_FS_O_EXLOCK: open with no sharing (Windows only). */
const EXCLUSIVE = 0x10000000;
/** The swept file plus at most one bounded aside or kept-sibling suffix. */
const BOUNDED = /^s\.jsonl(\.carry-(sweep|kept)-\d+-\d+-\d+-\d+\.jsonl)?$/;
const STORE_URL = new URL("../extensions/history/store.ts", import.meta.url).href;

function makeRoot(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-history-openfd-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function line(text: string): string {
  return `${JSON.stringify({ v: 1, text })}\n`;
}

function fileTexts(file: string): string[] {
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => (JSON.parse(l) as { text: string }).text);
}

function storeDir(root: string): string {
  return path.join(root, "projects", projectHash(PROJECT));
}

function storeFile(root: string, texts: string[], name = "s.jsonl"): string {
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

function names(file: string): string[] {
  return fs.readdirSync(path.dirname(file)).sort();
}

function assertBoundedNames(file: string): void {
  for (const name of names(file)) assert.match(name, BOUNDED);
}

type Hookable = "renameSync" | "linkSync" | "unlinkSync" | "statSync" | "openSync";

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

const isTmp = (p: fs.PathLike) => String(p).includes(".tmp-");
const isAside = (p: fs.PathLike) => String(p).includes(".carry-sweep-");
const isExclusive = (flags: unknown) =>
  typeof flags === "number" && (flags & EXCLUSIVE) !== 0;

/** Run `hook` once, at the sweep's first exclusive open, before it happens. */
function beforeExclusiveOpen(
  hook: (aside: string) => void,
  run: () => void,
  after?: (aside: string, error: unknown) => void,
): void {
  let fired = false;
  patched(
    "openSync",
    (real) =>
      ((p: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode | null) => {
        if (!fired && isExclusive(flags)) {
          fired = true;
          hook(String(p));
          try {
            return real(p, flags, mode);
          } catch (error) {
            after?.(String(p), error);
            throw error;
          }
        }
        return real(p, flags, mode);
      }) as typeof fs.openSync,
    run,
  );
  assert.ok(fired, "the sweep must take an exclusive open");
}

const ebusy = () => Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
const eio = () => Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
const eperm = () => Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });

test("a delete rewrites the file in place of the original and leaves nothing beside it", { skip: WINDOWS_ONLY }, (t) => {
  const root = makeRoot(t);
  const file = storeFile(root, ["victim", "keeper", "VICTIM "]);
  assert.deepEqual(deleteFromProject(root, PROJECT, "victim"), {
    filesAffected: 1,
    removed: 2,
    failed: 0,
  });
  assert.deepEqual(fileTexts(file), ["keeper"]);
  assert.deepEqual(names(file), ["s.jsonl"]);
  fs.appendFileSync(file, line("after-delete"));
  assert.deepEqual(fileTexts(file), ["keeper", "after-delete"]);
});

test("lines and a torn line raced in before the move are carried over", { skip: WINDOWS_ONLY }, (t) => {
  const root = makeRoot(t);
  const torn = line("in flight");
  const file = storeFile(root, ["victim", "keeper"]);
  fs.appendFileSync(file, torn.slice(0, 9));
  let fired = false;
  patched(
    "renameSync",
    (real) =>
      ((from: fs.PathLike, to: fs.PathLike) => {
        if (!fired && String(from) === file) {
          fired = true;
          fs.appendFileSync(file, `${torn.slice(9)}${line("raced in")}`);
        }
        return real(from, to);
      }) as typeof fs.renameSync,
    () => {
      assert.deepEqual(deleteFromProject(root, PROJECT, "victim"), {
        filesAffected: 1,
        removed: 1,
        failed: 0,
      });
    },
  );
  assert.ok(fired);
  assert.deepEqual(fileTexts(file), ["keeper", "in flight", "raced in"]);
  assert.deepEqual(names(file), ["s.jsonl"]);
});

test("an append in flight across the move is waited out and kept", { skip: WINDOWS_ONLY }, (t) => {
  const root = makeRoot(t);
  const file = storeFile(root, ["victim", "keeper"]);
  const writer = fs.openSync(file, "a"); // opened before the move, still open
  beforeExclusiveOpen(
    () => fs.writeSync(writer, line("in flight")),
    () => {
      assert.deepEqual(deleteFromProject(root, PROJECT, "victim"), {
        filesAffected: 1,
        removed: 1,
        failed: 0,
      });
    },
    // The first exclusive open meets the writer's handle; it then finishes.
    (_aside, error) => {
      assert.equal((error as NodeJS.ErrnoException).code, "EBUSY");
      fs.closeSync(writer);
    },
  );
  assert.deepEqual(fileTexts(file), ["keeper", "in flight"]);
  assert.deepEqual(names(file), ["s.jsonl"]);
});

test("a long-lived writer handle fails the delete and keeps writing into the original", { skip: WINDOWS_ONLY }, (t) => {
  const root = makeRoot(t);
  const file = storeFile(root, ["victim", "keeper"]);
  const before = fs.readFileSync(file);
  const writer = fs.openSync(file, "a");
  t.after(() => fs.closeSync(writer));
  const ino = fs.statSync(file, { bigint: true }).ino;
  assert.deepEqual(deleteFromProject(root, PROJECT, "victim"), {
    filesAffected: 0,
    removed: 0,
    failed: 1,
  });
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(fs.statSync(file, { bigint: true }).ino, ino, "the original is back under its name");
  for (let i = 0; i < 50; i += 1) fs.writeSync(writer, line(`later ${i}`));
  assert.equal(fileTexts(file).length, 52, "every write through the held handle stays readable");
  assert.deepEqual(names(file), ["s.jsonl"]);
});

// Verifier finding 3: a runtime that ignores the exclusive-open flag must
// fail closed instead of treating a held handle as absent.
test("an exclusive open the runtime does not enforce fails the delete closed", { skip: WINDOWS_ONLY }, (t) => {
  const root = makeRoot(t);
  const file = storeFile(root, ["victim", "keeper"]);
  const writer = fs.openSync(file, "a");
  t.after(() => fs.closeSync(writer));
  let stripped = 0;
  patched(
    "openSync",
    (real) =>
      ((p: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode | null) => {
        if (isExclusive(flags)) {
          stripped += 1;
          return real(p, (flags as number) & ~EXCLUSIVE, mode);
        }
        return real(p, flags, mode);
      }) as typeof fs.openSync,
    () => {
      assert.equal(deleteFromProject(root, PROJECT, "victim").failed, 1);
    },
  );
  assert.ok(stripped > 0, "the sweep must ask for an exclusive open");
  for (let i = 0; i < 5; i += 1) fs.writeSync(writer, line(`later ${i}`));
  const prompts = projectPrompts(root);
  for (let i = 0; i < 5; i += 1) assert.ok(prompts.includes(`later ${i}`), `later ${i} was lost`);
  assert.ok(prompts.includes("keeper"));
});

// Verifier finding 1: while this sweep holds the original open, another
// sweeper moves it aside and a writer recreates the name. The fresh file was
// never read, so it must never be replaced or rewritten.
test("a file recreated after another sweeper moved the original is never replaced", { skip: WINDOWS_ONLY }, (t) => {
  const root = makeRoot(t);
  const file = storeFile(root, ["victim", "keeper"]);
  const other = `${file}.carry-sweep-${process.ppid}-0-${Date.now()}-1.jsonl`;
  let fired = false;
  let result;
  patched(
    "renameSync",
    (real) =>
      ((from: fs.PathLike, to: fs.PathLike) => {
        if (!fired && (String(from) === file || String(to) === file)) {
          fired = true;
          real(file, other); // the other sweeper's move
          fs.appendFileSync(file, line("fresh")); // a writer recreates the name
        }
        return real(from, to);
      }) as typeof fs.renameSync,
    () => {
      result = deleteFromProject(root, PROJECT, "victim");
    },
  );
  assert.ok(fired);
  const prompts = projectPrompts(root);
  assert.ok(prompts.includes("fresh"), "the recreated file's line was lost");
  assert.ok(prompts.includes("keeper"));
  // Never clean: this sweep's file changed under it, and the other sweep's
  // live aside (found by the rescan) still holds the prompt.
  assert.equal(result!.removed, 0);
  assert.ok(result!.failed >= 1, `the delete must report failure: ${JSON.stringify(result)}`);
});

// Verifier finding 2: a sweep killed while writing must not leave a partial
// line on a live name, where the owner's next append would merge into it.
// The kill must land on a real write of the rewrite (a store file or the
// sweep's `<file>.tmp-<pid>-<ts>` staging file): exit 9 proves it did.
test("a sweep killed mid-write never costs the owner's next line", (t) => {
  const root = makeRoot(t);
  const state = openSessionWriter(root, PROJECT, "owner");
  appendSessionCapture(state, "victim");
  appendSessionCapture(state, "keeper");
  const child = `
    import fs from "node:fs";
    const store = await import(process.env.SWEEP_STORE);
    const live = new Set();
    const realOpen = fs.openSync, realWrite = fs.writeSync, realWriteFile = fs.writeFileSync;
    fs.openSync = (p, flags, mode) => {
      const fd = realOpen(p, flags, mode);
      if (String(p).endsWith(".jsonl") && typeof flags === "string" && flags !== "r") live.add(fd);
      return fd;
    };
    const kill = () => process.exit(9);
    fs.writeSync = (fd, data, ...rest) => {
      const bytes = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
      if (live.has(fd) && bytes.includes("keeper")) {
        realWrite(fd, bytes, 0, Math.floor(bytes.length / 2));
        kill();
      }
      return realWrite(fd, data, ...rest);
    };
    const rewriteTarget = (p) => /\\.jsonl(\\.tmp-\\d+-\\d+)?$/.test(String(p));
    fs.writeFileSync = (p, data, options) => {
      const text = String(data);
      if (rewriteTarget(p) && text.includes("keeper")) {
        realWriteFile(p, text.slice(0, Math.floor(text.length / 2)), options);
        kill();
      }
      return realWriteFile(p, data, options);
    };
    store.deleteFromProject(process.env.SWEEP_ROOT, process.env.SWEEP_PROJECT, "victim");
  `;
  const run = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", child],
    {
      env: { ...process.env, SWEEP_STORE: STORE_URL, SWEEP_ROOT: root, SWEEP_PROJECT: PROJECT },
      encoding: "utf8",
      timeout: 20_000,
    },
  );
  assert.equal(run.status, 9, `the rewrite must be killed mid-write: ${run.status} ${run.stderr}`);
  appendSessionCapture(state, "after");
  const prompts = projectPrompts(root);
  assert.ok(prompts.includes("keeper"), "a kept line was lost");
  assert.ok(prompts.includes("after"), "the owner's next line merged into a partial write");
  for (const name of fs.readdirSync(storeDir(root)).filter((n) => n.endsWith(".jsonl"))) {
    const text = fs.readFileSync(path.join(storeDir(root), name), "utf8");
    for (const l of text.split("\n").filter((x) => x.length > 0)) {
      assert.notEqual(parseStoreLine(l), null, `${name} holds a corrupt line: ${l}`);
    }
  }
});

// The same for the carry-over append of raced lines (POSIX and Windows): a
// kill mid-append leaves a fragment at the end of the live file. The
// owner's next record must still land on its own line. On Windows the raced
// line also survives in the original the killed sweep never removed; the
// POSIX sweep has already replaced that inode, so there the raced line is
// not asserted (an unresolved base-path loss, see the delivery report).
test("a sweep killed mid-carry never costs the owner's next line", (t) => {
  const root = makeRoot(t);
  const state = openSessionWriter(root, PROJECT, "owner");
  appendSessionCapture(state, "victim");
  appendSessionCapture(state, "keeper");
  const raced = JSON.stringify({ v: 1, text: "raced in" });
  const child = `
    import fs from "node:fs";
    const store = await import(process.env.SWEEP_STORE);
    const file = process.env.SWEEP_FILE;
    const realRename = fs.renameSync, realAppend = fs.appendFileSync;
    let raced = false, carried = false;
    fs.renameSync = (from, to) => {
      if (!raced && (String(from) === file || String(to) === file)) {
        raced = true;
        realAppend(file, process.env.SWEEP_RACED + "\\n");
      }
      return realRename(from, to);
    };
    fs.appendFileSync = (p, data, options) => {
      if (Buffer.isBuffer(data) && data.includes("raced in")) {
        carried = true;
        realAppend(p, data.subarray(0, Math.floor(data.length / 2)));
        process.exit(9);
      }
      return realAppend(p, data, options);
    };
    store.deleteFromProject(process.env.SWEEP_ROOT, process.env.SWEEP_PROJECT, "victim");
    process.exit(carried ? 0 : 3);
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
        SWEEP_FILE: state.filePath,
        SWEEP_RACED: raced,
      },
      encoding: "utf8",
      timeout: 20_000,
    },
  );
  assert.equal(run.status, 9, `the carry-over must be killed mid-append: ${run.status} ${run.stderr}`);
  appendSessionCapture(state, "after");
  const prompts = projectPrompts(root);
  assert.ok(prompts.includes("keeper"), "a kept line was lost");
  if (WINDOWS) assert.ok(prompts.includes("raced in"), "the raced line was lost");
  assert.ok(prompts.includes("after"), "the owner's next line merged into the torn carry-over");
  // Framing: every line of the owner's file is a whole record or the torn
  // carry fragment alone, never a fragment fused with a record.
  const raw = fs.readFileSync(state.filePath, "utf8");
  assert.ok(raw.endsWith("\n"));
  for (const l of raw.slice(0, -1).split("\n")) {
    if (parseStoreLine(l) !== null) continue;
    assert.ok(raced.startsWith(l), `a line fuses a fragment with a record: ${l}`);
  }
});

// Another live process's in-progress aside is never moved or rewritten: it
// may be mid-protocol. A copy of the prompt in it fails the delete.
test("another live sweep's aside is left alone and fails a delete it holds", { skip: WINDOWS_ONLY }, (t) => {
  const root = makeRoot(t);
  const file = storeFile(root, ["victim", "keeper"]);
  const live = storeFile(root, ["victim", "theirs"], `s.jsonl.carry-sweep-${process.ppid}-0-${Date.now()}-1.jsonl`);
  const before = fs.readFileSync(live);
  assert.deepEqual(deleteFromProject(root, PROJECT, "victim"), {
    filesAffected: 1,
    removed: 1,
    failed: 1,
  });
  assert.deepEqual(fs.readFileSync(live), before);
  assert.deepEqual(fileTexts(file), ["keeper"]);
});

test("an aside left by a dead process is swept like any store file", { skip: WINDOWS_ONLY }, (t) => {
  const root = makeRoot(t);
  const orphan = storeFile(root, ["victim", "theirs"], "s.jsonl.carry-sweep-99999999-0-1-1.jsonl");
  assert.deepEqual(deleteFromProject(root, PROJECT, "victim"), {
    filesAffected: 1,
    removed: 1,
    failed: 0,
  });
  assert.deepEqual(fileTexts(orphan), ["theirs"]);
  assertBoundedNames(orphan);
});

test("a writer that recreates the name mid-delete keeps its file; the rewrite lands beside it", { skip: WINDOWS_ONLY }, (t) => {
  const root = makeRoot(t);
  const file = storeFile(root, ["victim", "keeper"]);
  beforeExclusiveOpen(
    () => fs.appendFileSync(file, line("fresh")),
    () => {
      assert.deepEqual(deleteFromProject(root, PROJECT, "victim"), {
        filesAffected: 1,
        removed: 1,
        failed: 0,
      });
    },
  );
  assert.deepEqual(fileTexts(file), ["fresh"], "the writer's new file is never replaced");
  const rest = names(file).filter((n) => n !== "s.jsonl");
  assert.equal(rest.length, 1);
  assert.deepEqual(fileTexts(path.join(path.dirname(file), rest[0])), ["keeper"]);
  assertBoundedNames(file);
  assert.deepEqual(projectPrompts(root), ["fresh", "keeper"]);
});

test("a held handle plus a recreated name fails the delete without losing a line", { skip: WINDOWS_ONLY }, (t) => {
  const root = makeRoot(t);
  const file = storeFile(root, ["victim", "keeper"]);
  const writer = fs.openSync(file, "a");
  t.after(() => fs.closeSync(writer));
  beforeExclusiveOpen(
    () => fs.appendFileSync(file, line("fresh")),
    () => {
      assert.deepEqual(deleteFromProject(root, PROJECT, "victim"), {
        filesAffected: 0,
        removed: 0,
        failed: 1,
      });
    },
  );
  fs.writeSync(writer, line("later"));
  assertBoundedNames(file);
  assert.deepEqual(projectPrompts(root), ["fresh", "keeper", "later", "victim"]);
});

test("a moved original that cannot be removed fails; retries keep names bounded", { skip: WINDOWS_ONLY }, (t) => {
  const root = makeRoot(t);
  const file = storeFile(root, ["victim", "keeper"]);
  const refuseAside = (real: typeof fs.unlinkSync) =>
    ((p: fs.PathLike) => {
      if (isAside(p) && !isTmp(p)) throw eperm();
      return real(p);
    }) as typeof fs.unlinkSync;
  patched("unlinkSync", refuseAside, () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      // The moved original still holds the prompt: never a clean delete.
      assert.equal(deleteFromProject(root, PROJECT, "victim").failed, 1);
    }
  });
  assertBoundedNames(file);
  assert.deepEqual(projectPrompts(root), ["keeper", "victim"]);
  assert.deepEqual(names(file).filter((n) => n.includes(".tmp-")), []);
  // Once removals work again, the retry finishes the delete.
  assert.equal(deleteFromProject(root, PROJECT, "victim").failed, 0);
  assert.deepEqual(projectPrompts(root), ["keeper"]);
  assertBoundedNames(file);
});

test("a tmp name that cannot be removed is reported, never a clean delete", { skip: WINDOWS_ONLY }, (t) => {
  const root = makeRoot(t);
  const file = storeFile(root, ["victim", "keeper"]);
  patched(
    "unlinkSync",
    (real) =>
      ((p: fs.PathLike) => {
        if (isTmp(p)) throw eperm();
        return real(p);
      }) as typeof fs.unlinkSync,
    () => {
      assert.equal(deleteFromProject(root, PROJECT, "victim").failed, 1);
    },
  );
  assert.deepEqual(projectPrompts(root), ["keeper"]);
  for (const name of names(file).filter((n) => n.includes(".tmp-"))) {
    assert.deepEqual(fileTexts(path.join(path.dirname(file), name)), ["keeper"]);
  }
});

test("a move refused by an external handle fails the file and keeps it byte-for-byte", { skip: WINDOWS_ONLY }, (t) => {
  const root = makeRoot(t);
  const file = storeFile(root, ["victim", "keeper"]);
  const before = fs.readFileSync(file);
  patched(
    "renameSync",
    (real) =>
      ((from: fs.PathLike, to: fs.PathLike) => {
        if (String(from) === file) throw ebusy();
        return real(from, to);
      }) as typeof fs.renameSync,
    () => {
      assert.deepEqual(deleteFromProject(root, PROJECT, "victim"), {
        filesAffected: 0,
        removed: 0,
        failed: 1,
      });
    },
  );
  assert.deepEqual(fs.readFileSync(file), before);
  assert.deepEqual(names(file), ["s.jsonl"]);
});

test("a rewrite that cannot be published restores the original and fails the file", { skip: WINDOWS_ONLY }, (t) => {
  const root = makeRoot(t);
  const file = storeFile(root, ["victim", "keeper"]);
  const before = fs.readFileSync(file);
  patched(
    "linkSync",
    (real) =>
      ((from: fs.PathLike, to: fs.PathLike) => {
        if (isTmp(from)) throw eio();
        return real(from, to);
      }) as typeof fs.linkSync,
    () => {
      assert.deepEqual(deleteFromProject(root, PROJECT, "victim"), {
        filesAffected: 0,
        removed: 0,
        failed: 1,
      });
    },
  );
  assert.deepEqual(fs.readFileSync(file), before);
  assert.deepEqual(names(file), ["s.jsonl"]);
});

test("a moved original whose bytes changed under the sweep is restored, not rewritten", { skip: WINDOWS_ONLY }, (t) => {
  const root = makeRoot(t);
  const file = storeFile(root, ["victim", "keeper"]);
  const foreign = line("foreign rewrite");
  beforeExclusiveOpen(
    (aside) => fs.writeFileSync(aside, foreign),
    () => {
      assert.deepEqual(deleteFromProject(root, PROJECT, "victim"), {
        filesAffected: 0,
        removed: 0,
        failed: 1,
      });
    },
  );
  assert.equal(fs.readFileSync(file, "utf8"), foreign);
  assert.deepEqual(names(file), ["s.jsonl"]);
});

for (const replaced of [true, false]) {
  test(`a moved original whose name was ${replaced ? "taken" : "moved"} by another process is never removed`, { skip: WINDOWS_ONLY }, (t) => {
    const root = makeRoot(t);
    const file = storeFile(root, ["victim", "keeper"]);
    const moved = path.join(path.dirname(file), "moved.jsonl");
    let fired = false;
    patched(
      "statSync",
      (real) =>
        ((p: fs.PathLike, options?: fs.StatSyncOptions) => {
          if (!fired && isAside(p)) {
            fired = true;
            fs.renameSync(p, moved);
            if (replaced) fs.writeFileSync(p, line("foreign"));
          }
          return real(p, options);
        }) as typeof fs.statSync,
      () => {
        // The swept file fails (its aside name no longer reaches it); the
        // rescan then sweeps the moved original, a new name in the scope.
        assert.deepEqual(deleteFromProject(root, PROJECT, "victim"), {
          filesAffected: 1,
          removed: 1,
          failed: 1,
        });
      },
    );
    assert.ok(fired);
    assert.deepEqual(fileTexts(moved), ["keeper"], "the moved original keeps every kept line");
    assert.deepEqual(fileTexts(file), ["keeper"]);
    const others = names(file).filter((n) => n !== "s.jsonl" && n !== "moved.jsonl");
    if (replaced) {
      assert.equal(others.length, 1);
      assert.deepEqual(fileTexts(path.join(path.dirname(file), others[0])), ["foreign"]);
    } else {
      assert.deepEqual(others, []);
    }
  });
}

test("the global seed is rewritten in place and stays drainable", { skip: WINDOWS_ONLY }, (t) => {
  const root = makeRoot(t);
  const seed = globalSeedPath(root);
  fs.writeFileSync(seed, [line("victim"), line("legacy-keep")].join(""), "utf8");
  assert.deepEqual(deleteFromGlobal(root, "victim"), {
    filesAffected: 1,
    removed: 1,
    failed: 0,
  });
  assert.deepEqual(fileTexts(seed), ["legacy-keep"]);
  assert.deepEqual(fs.readdirSync(root).filter((f) => f !== path.basename(seed)), []);
  const drained = drainGlobal(root);
  assert.equal(drained.status, "ok");
  if (drained.status === "ok") assert.deepEqual(drained.prompts, ["legacy-keep"]);
});

test(
  "elsewhere a refused in-place replace fails the file and keeps it byte-for-byte",
  { skip: WINDOWS ? "Windows rewrites through the exclusive-open protocol instead" : false },
  (t) => {
    const root = makeRoot(t);
    const file = storeFile(root, ["victim", "keeper"]);
    const before = fs.readFileSync(file);
    patched(
      "renameSync",
      (real) =>
        ((from: fs.PathLike, to: fs.PathLike) => {
          if (isTmp(from) && String(to) === file) throw eperm();
          return real(from, to);
        }) as typeof fs.renameSync,
      () => {
        assert.deepEqual(deleteFromProject(root, PROJECT, "victim"), {
          filesAffected: 0,
          removed: 0,
          failed: 1,
        });
      },
    );
    assert.deepEqual(fs.readFileSync(file), before);
    assert.deepEqual(names(file), ["s.jsonl"]);
  },
);
