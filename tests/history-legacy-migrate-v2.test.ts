import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import util from "node:util";
import { globalSeedPath, migrateLegacyStores } from "../extensions/history/store.ts";

function makeDirs(): { root: string; agentDir: string } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-history-mig-"));
  const root = path.join(base, "pi-history");
  const agentDir = path.join(base, "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  return { root, agentDir };
}

function fileTexts(file: string): string[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => (JSON.parse(l) as { text: string }).text);
}

test("no legacy files: migration is a no-op, nothing created", () => {
  const { root, agentDir } = makeDirs();
  const result = migrateLegacyStores(root, agentDir);
  assert.deepEqual(result, { migrated: 0, ran: false });
  assert.equal(fs.existsSync(globalSeedPath(root)), false);
});

test("v1 jsonl migrates into the global seed chronologically", () => {
  const { root, agentDir } = makeDirs();
  const v1 = path.join(agentDir, "editor-history.jsonl");
  fs.writeFileSync(
    v1,
    `${[
      JSON.stringify({ v: 1, text: "old" }),
      JSON.stringify({ v: 1, text: "new" }),
    ].join("\n")}\n`,
    "utf8",
  );
  const result = migrateLegacyStores(root, agentDir);
  assert.deepEqual(result, { migrated: 2, ran: true });
  assert.deepEqual(fileTexts(globalSeedPath(root)), ["old", "new"]);
  assert.equal(fs.existsSync(v1), true);
  assert.equal(fs.existsSync(`${v1}.imported`), false);
});

test("competing migration cannot publish a partial seed over a complete one", () => {
  const { root, agentDir } = makeDirs();
  const array = path.join(agentDir, "editor-history.json");
  const v1 = path.join(agentDir, "editor-history.jsonl");
  fs.writeFileSync(array, JSON.stringify(["array prompt"]));
  fs.writeFileSync(v1, `${JSON.stringify({ text: "v1 prompt" })}\n`);
  const original = fs.readFileSync;
  let competing: ReturnType<typeof migrateLegacyStores> | undefined;
  fs.readFileSync = ((file: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    if (file === v1 && !competing) {
      // The first migration has already read the array; the competing one
      // must not publish a seed while that snapshot is incomplete.
      competing = { migrated: -1, ran: true };
      competing = migrateLegacyStores(root, agentDir);
    }
    return (original as (...args: unknown[]) => unknown)(file, ...args);
  }) as typeof fs.readFileSync;
  try {
    migrateLegacyStores(root, agentDir);
  } finally {
    fs.readFileSync = original;
  }
  assert.deepEqual(competing, { migrated: 0, ran: false });
  assert.deepEqual(fileTexts(globalSeedPath(root)), ["array prompt", "v1 prompt"]);
});

test("an ownerless crash lock fails closed without changing sources or seed", () => {
  const { root, agentDir } = makeDirs();
  const array = path.join(agentDir, "editor-history.json");
  const v1 = path.join(agentDir, "editor-history.jsonl");
  const seed = globalSeedPath(root);
  const arrayBytes = JSON.stringify(["array prompt"]);
  const v1Bytes = `${JSON.stringify({ text: "after crash" })}\n`;
  const seedBytes = `${JSON.stringify({ text: "already seeded" })}\n`;
  fs.writeFileSync(array, arrayBytes);
  fs.writeFileSync(v1, v1Bytes);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(seed, seedBytes);
  // A process can die immediately after mkdir, before recording ownership.
  // An ownerless lock needs manual recovery; do not claim automatic import.
  const lock = `${seed}.migration-lock`;
  fs.mkdirSync(lock);
  assert.deepEqual(migrateLegacyStores(root, agentDir), { migrated: 0, ran: false });
  assert.equal(fs.readFileSync(array, "utf8"), arrayBytes);
  assert.equal(fs.readFileSync(v1, "utf8"), v1Bytes);
  assert.equal(fs.existsSync(`${array}.imported`), false);
  assert.equal(fs.existsSync(`${v1}.imported`), false);
  assert.equal(fs.readFileSync(seed, "utf8"), seedBytes);
  assert.equal(fs.existsSync(lock), true);
});

test("a live legacy writer remains reachable for prompts appended after migration", () => {
  const { root, agentDir } = makeDirs();
  const v1 = path.join(agentDir, "editor-history.jsonl");
  fs.writeFileSync(v1, `${JSON.stringify({ text: "before" })}\n`);
  const fd = fs.openSync(v1, "a");
  try {
    migrateLegacyStores(root, agentDir);
    fs.writeSync(fd, `${JSON.stringify({ text: "after" })}\n`);
    assert.deepEqual(migrateLegacyStores(root, agentDir), { migrated: 1, ran: true });
    assert.deepEqual(fileTexts(globalSeedPath(root)), ["before", "after"]);
  } finally {
    fs.closeSync(fd);
  }
});

test("prompts appended to an already archived live v1 file are recovered", () => {
  const { root, agentDir } = makeDirs();
  const archived = path.join(agentDir, "editor-history.jsonl.imported");
  fs.writeFileSync(archived, `${JSON.stringify({ text: "archived" })}\n`);
  migrateLegacyStores(root, agentDir);
  fs.appendFileSync(archived, `${JSON.stringify({ text: "late" })}\n`);
  assert.deepEqual(migrateLegacyStores(root, agentDir), { migrated: 1, ran: true });
  assert.deepEqual(fileTexts(globalSeedPath(root)), ["archived", "late"]);
});

test("legacy array file also migrates (newest-first reversed)", () => {
  const { root, agentDir } = makeDirs();
  const legacy = path.join(agentDir, "editor-history.json");
  fs.writeFileSync(legacy, JSON.stringify(["newest", "oldest"]), "utf8");
  const result = migrateLegacyStores(root, agentDir);
  assert.deepEqual(result, { migrated: 2, ran: true });
  assert.deepEqual(fileTexts(globalSeedPath(root)), ["oldest", "newest"]);
  assert.equal(fs.existsSync(`${legacy}.imported`), true);
});

test("both legacy files: v1 jsonl content appends after array content", () => {
  const { root, agentDir } = makeDirs();
  const legacy = path.join(agentDir, "editor-history.json");
  const v1 = path.join(agentDir, "editor-history.jsonl");
  fs.writeFileSync(legacy, JSON.stringify(["from-array"]), "utf8");
  fs.writeFileSync(
    v1,
    `${JSON.stringify({ v: 1, text: "from-jsonl" })}\n`,
    "utf8",
  );
  migrateLegacyStores(root, agentDir);
  assert.deepEqual(fileTexts(globalSeedPath(root)), [
    "from-array",
    "from-jsonl",
  ]);
  assert.equal(fs.existsSync(`${legacy}.imported`), true);
  assert.equal(fs.existsSync(v1), true);
});

test("existing global seed is preserved while new v1 prompts are imported", () => {
  const { root, agentDir } = makeDirs();
  fs.mkdirSync(path.dirname(globalSeedPath(root)), { recursive: true });
  fs.writeFileSync(
    globalSeedPath(root),
    `${JSON.stringify({ v: 1, text: "already-here" })}\n`,
    "utf8",
  );
  const v1 = path.join(agentDir, "editor-history.jsonl");
  fs.writeFileSync(
    v1,
    `${JSON.stringify({ v: 1, text: "would-migrate" })}\n`,
    "utf8",
  );
  const result = migrateLegacyStores(root, agentDir);
  assert.deepEqual(result, { migrated: 1, ran: true });
  assert.deepEqual(fileTexts(globalSeedPath(root)), ["already-here", "would-migrate"]);
  assert.deepEqual(migrateLegacyStores(root, agentDir), { migrated: 0, ran: false });
  assert.equal(fs.existsSync(v1), true);
});

test("unreadable legacy source leaves both sources for a complete retry", () => {
  const { root, agentDir } = makeDirs();
  const array = path.join(agentDir, "editor-history.json");
  const v1 = path.join(agentDir, "editor-history.jsonl");
  fs.writeFileSync(array, JSON.stringify(["array prompt"]));
  fs.writeFileSync(v1, `${JSON.stringify({ text: "v1 prompt" })}\n`);
  const original = fs.readFileSync;
  fs.readFileSync = ((file: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    if (file === v1) throw new Error("injected read failure");
    return (original as (...args: unknown[]) => unknown)(file, ...args);
  }) as typeof fs.readFileSync;
  try {
    assert.throws(() => migrateLegacyStores(root, agentDir), /injected read failure/);
    assert.equal(fs.existsSync(globalSeedPath(root)), false);
    assert.equal(fs.existsSync(array), true);
    assert.equal(fs.existsSync(v1), true);
  } finally {
    fs.readFileSync = original;
  }
  assert.deepEqual(migrateLegacyStores(root, agentDir), { migrated: 2, ran: true });
  assert.deepEqual(fileTexts(globalSeedPath(root)), ["array prompt", "v1 prompt"]);
});

test("malformed legacy array cannot archive a readable v1 source", () => {
  const { root, agentDir } = makeDirs();
  const array = path.join(agentDir, "editor-history.json");
  const v1 = path.join(agentDir, "editor-history.jsonl");
  fs.writeFileSync(array, "{torn");
  fs.writeFileSync(v1, `${JSON.stringify({ text: "survives" })}\n`);
  assert.throws(() => migrateLegacyStores(root, agentDir), SyntaxError);
  assert.equal(fs.existsSync(globalSeedPath(root)), false);
  assert.equal(fs.existsSync(v1), true);
  fs.writeFileSync(array, JSON.stringify(["repaired"]));
  assert.deepEqual(migrateLegacyStores(root, agentDir), { migrated: 2, ran: true });
  assert.deepEqual(fileTexts(globalSeedPath(root)), ["repaired", "survives"]);
});

test("malformed v1 jsonl lines are skipped, not fatal", () => {
  const { root, agentDir } = makeDirs();
  const v1 = path.join(agentDir, "editor-history.jsonl");
  fs.writeFileSync(
    v1,
    `${["{torn", JSON.stringify({ v: 1, text: "good" })].join("\n")}\n`,
    "utf8",
  );
  const result = migrateLegacyStores(root, agentDir);
  assert.deepEqual(result, { migrated: 1, ran: true });
  assert.deepEqual(fileTexts(globalSeedPath(root)), ["good"]);
});

// Windows ignores POSIX modes: chmod 000 only toggles the read-only
// attribute (reads still succeed) and a 0o555 directory still accepts new
// entries. There the same denials are injected at the fs exports store.ts
// resolves at call time, failing exactly the operations the POSIX
// permission denies with the EACCES the kernel returns; everything else
// (stat, readdir, reads of other paths) stays real. On POSIX the real
// permission is used.
type AnyFn = (...args: unknown[]) => unknown;

const UV_EACCES = [...util.getSystemErrorMap()].find(
  ([, [name]]) => name === "EACCES",
)?.[0];

function pathKey(p: string): string {
  return path.resolve(p).toLowerCase();
}

function injectDenials(
  guards: Record<string, (args: unknown[]) => string | null>,
): () => void {
  const target = fs as unknown as Record<string, AnyFn>;
  const originals = new Map<string, AnyFn>();
  for (const [name, guard] of Object.entries(guards)) {
    const original = target[name];
    originals.set(name, original);
    target[name] = (...args: unknown[]) => {
      const syscall = guard(args);
      if (syscall !== null) {
        throw Object.assign(
          new Error(`EACCES: permission denied, ${syscall} '${String(args[0])}'`),
          { errno: UV_EACCES, code: "EACCES", syscall, path: args[0] },
        );
      }
      return original.apply(fs, args);
    };
  }
  return () => {
    for (const [name, original] of originals) target[name] = original;
  };
}

/** chmod 000 `file` (POSIX) or deny every path-based open of it (Windows). */
function sealFile(file: string): () => void {
  if (process.platform !== "win32") {
    fs.chmodSync(file, 0o000);
    return () => fs.chmodSync(file, 0o644);
  }
  const sealed = pathKey(file);
  const opens = ([p]: unknown[]) =>
    typeof p === "string" && pathKey(p) === sealed ? "open" : null;
  return injectDenials({
    openSync: opens,
    readFileSync: opens,
    writeFileSync: opens,
    appendFileSync: opens,
  });
}

/**
 * chmod 0o555 `dir` (POSIX) or, on Windows, deny what a read-only directory
 * denies: creating, renaming, linking or removing an entry directly inside
 * it. Opening or writing an existing entry and creating `dir` itself (it
 * already exists) stay allowed, as on POSIX.
 */
function sealDirectory(dir: string): () => void {
  if (process.platform !== "win32") {
    fs.chmodSync(dir, 0o555);
    return () => fs.chmodSync(dir, 0o755);
  }
  const sealed = pathKey(dir);
  const inDir = (p: unknown) =>
    typeof p === "string" && pathKey(path.dirname(path.resolve(p))) === sealed;
  const creates = (p: unknown) => inDir(p) && !fs.existsSync(p as string);
  const createFlag = (flags: unknown) =>
    typeof flags === "number"
      ? (flags & fs.constants.O_CREAT) !== 0
      : typeof flags === "string" && /[wax]/.test(flags);
  return injectDenials({
    mkdirSync: ([p]) => (creates(p) ? "mkdir" : null),
    openSync: ([p, flags]) => (creates(p) && createFlag(flags) ? "open" : null),
    writeFileSync: ([p]) => (creates(p) ? "open" : null),
    appendFileSync: ([p]) => (creates(p) ? "open" : null),
    copyFileSync: ([, to]) => (creates(to) ? "copyfile" : null),
    linkSync: ([, to]) => (inDir(to) ? "link" : null),
    symlinkSync: ([, to]) => (inDir(to) ? "symlink" : null),
    renameSync: ([from, to]) => (inDir(from) || inDir(to) ? "rename" : null),
    unlinkSync: ([p]) => (inDir(p) ? "unlink" : null),
    rmdirSync: ([p]) => (inDir(p) ? "rmdir" : null),
    rmSync: ([p]) => (inDir(p) ? "rm" : null),
  });
}

// node:test has no test.skipIf (Bun-ism): root skips via the options
// object — chmod 000 is invisible to the superuser.
const sealedLegacyTest = (name: string, fn: () => void) =>
  test(
    name,
    { skip: process.getuid?.() === 0 ? "requires non-root" : false },
    fn,
  );

// chmod-based failure injection is also invisible to the superuser.
const seedFailureTest = (name: string, fn: () => void) =>
  test(
    name,
    { skip: process.getuid?.() === 0 ? "requires non-root" : false },
    fn,
  );

seedFailureTest(
  "a failed seed write leaves legacy sources untouched for retry",
  () => {
    const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "migrate-fail-"));
    const v1 = path.join(agentDir, "editor-history.jsonl");
    fs.writeFileSync(
      v1,
      `${JSON.stringify({ v: 1, text: "survives-retry" })}\n`,
      "utf8",
    );
    const v1Bytes = fs.readFileSync(v1);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "migrate-fail-root-"));
    // A read-only store root makes the seed write fail AFTER the sources
    // have been read but BEFORE any rename.
    const unseal = sealDirectory(root);
    try {
      // Precondition on every platform: the root really refuses new entries,
      // so the failure below cannot pass vacuously.
      assert.throws(
        () => fs.writeFileSync(path.join(root, "probe"), ""),
        { code: "EACCES" },
      );
      assert.throws(() => migrateLegacyStores(root, agentDir), { code: "EACCES" });
      // The source was NOT renamed: the retry path is intact.
      assert.equal(fs.existsSync(v1), true);
      assert.equal(fs.existsSync(`${v1}.imported`), false);
      assert.equal(fs.existsSync(globalSeedPath(root)), false);
      // Nothing landed in the root (no seed, tmp or lock) and the source
      // directory and bytes are unchanged.
      assert.deepEqual(fs.readdirSync(root), []);
      assert.deepEqual(fs.readdirSync(agentDir), ["editor-history.jsonl"]);
      assert.deepEqual(fs.readFileSync(v1), v1Bytes);
    } finally {
      unseal();
    }
    // Retry after the failure clears: full migration, then rename.
    const result = migrateLegacyStores(root, agentDir);
    assert.deepEqual(result, { migrated: 1, ran: true });
    assert.equal(fs.existsSync(v1), true);
    assert.deepEqual(fileTexts(globalSeedPath(root)), ["survives-retry"]);
  },
);

sealedLegacyTest(
  "an unreadable legacy file defers migration without archiving either source",
  () => {
    const { root, agentDir } = makeDirs();
    const readable = path.join(agentDir, "editor-history.json");
    fs.writeFileSync(readable, JSON.stringify(["from-array"]), "utf8");
    const sealed = path.join(agentDir, "editor-history.jsonl");
    fs.writeFileSync(
      sealed,
      `${JSON.stringify({ v: 1, text: "sealed-content" })}\n`,
      "utf8",
    );
    const readableBytes = fs.readFileSync(readable);
    const sealedBytes = fs.readFileSync(sealed);
    const unseal = sealFile(sealed);
    try {
      // Precondition on every platform: the seal really denies reads, so
      // the deferral below cannot pass vacuously.
      assert.throws(() => fs.readFileSync(sealed, "utf8"), { code: "EACCES" });
      assert.throws(() => migrateLegacyStores(root, agentDir), { code: "EACCES" });
      assert.equal(fs.existsSync(globalSeedPath(root)), false);
      assert.equal(fs.existsSync(readable), true);
      assert.equal(fs.existsSync(sealed), true);
      // Neither source is archived or changed, and the store root holds no
      // seed, tmp or leftover migration lock.
      assert.deepEqual(fs.readdirSync(agentDir).sort(), [
        "editor-history.json",
        "editor-history.jsonl",
      ]);
      assert.deepEqual(fs.readFileSync(readable), readableBytes);
      assert.deepEqual(fs.readdirSync(root), []);
    } finally {
      unseal();
    }
    assert.deepEqual(fs.readFileSync(sealed), sealedBytes);
    // Once readable again, the deferred migration completes from both sources.
    assert.deepEqual(migrateLegacyStores(root, agentDir), { migrated: 2, ran: true });
    assert.deepEqual(fileTexts(globalSeedPath(root)), [
      "from-array",
      "sealed-content",
    ]);
    assert.equal(fs.existsSync(`${readable}.imported`), true);
    assert.equal(fs.existsSync(sealed), true);
  },
);
