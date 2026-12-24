import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import util from "node:util";
import {
  drainGlobal,
  drainProject,
  globalSeedPath,
  projectHash,
  type DrainResult,
} from "../extensions/history/store.ts";

// Portable project identity: a never-existing literal. projectHash falls
// back to hashing the raw string when realpath fails, so the identity is
// deterministic on every machine (no machine-specific absolute paths).

const CWD = "/pi-history-test/drain-order-project";

function writeTs(file: string, texts: string[], ts: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `${texts.map((t) => JSON.stringify({ v: 1, text: t, ts })).join("\n")}\n`,
    "utf8",
  );
}

/**
 * Make `file` unreadable until the returned restore runs. On POSIX this is
 * the real permission (chmod 000, invisible to the superuser, hence the
 * skip). Windows ignores mode 000 (chmod only toggles the read-only
 * attribute, which never denies reads), so there the same denial is
 * injected at the fs exports store.ts resolves at call time: every
 * path-based open of `file` fails with the EACCES a POSIX open(2) returns,
 * while stat/readdir/rename stay real, as for a mode-000 file in a
 * writable directory.
 */
function sealFile(file: string): () => void {
  if (process.platform !== "win32") {
    fs.chmodSync(file, 0o000);
    return () => fs.chmodSync(file, 0o644);
  }
  type AnyFn = (...args: unknown[]) => unknown;
  const target = fs as unknown as Record<string, AnyFn>;
  const sealedKey = path.resolve(file).toLowerCase();
  const uvEacces = [...util.getSystemErrorMap()].find(
    ([, [name]]) => name === "EACCES",
  )?.[0];
  const originals = new Map<string, AnyFn>();
  for (const name of [
    "openSync",
    "readFileSync",
    "writeFileSync",
    "appendFileSync",
  ]) {
    const original = target[name];
    originals.set(name, original);
    target[name] = (...args: unknown[]) => {
      const p = args[0];
      if (typeof p === "string" && path.resolve(p).toLowerCase() === sealedKey) {
        throw Object.assign(
          new Error(`EACCES: permission denied, open '${p}'`),
          { errno: uvEacces, code: "EACCES", syscall: "open", path: p },
        );
      }
      return original.apply(fs, args);
    };
  }
  return () => {
    for (const [name, original] of originals) target[name] = original;
  };
}

// Mechanical unwrap of the ok shape (drains can also return blocked).
function okPrompts(result: DrainResult): string[] {
  assert.equal(result.status, "ok");
  if (result.status !== "ok") throw new Error("unreachable");
  return result.prompts;
}

test("atomic rewrite (delete) does not reshuffle the drain order", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ord-"));
  const dir = path.join(root, "projects", projectHash(CWD));
  writeTs(path.join(dir, "old.jsonl"), ["a-old"], 100);
  writeTs(path.join(dir, "new.jsonl"), ["z-new"], 200);
  assert.deepEqual(okPrompts(drainProject(root, CWD)), ["z-new", "a-old"]);
  // Slice 5 ports deleteFromProject; its observable effect on the drain is
  // simulated directly here: an atomic rewrite of the affected file that
  // empties it — the mtime jumps to NOW, and the drain order must not move.
  fs.writeFileSync(path.join(dir, "old.jsonl"), "", "utf8");
  fs.utimesSync(path.join(dir, "old.jsonl"), new Date(), new Date());
  assert.deepEqual(okPrompts(drainProject(root, CWD)), ["z-new"]);
  // Re-add with an OLD ts via direct write: still ordered by ts, not mtime.
  writeTs(path.join(dir, "old2.jsonl"), ["b-old"], 150);
  fs.utimesSync(
    path.join(dir, "old2.jsonl"),
    new Date(Date.now() + 99999),
    new Date(Date.now() + 99999),
  );
  assert.deepEqual(okPrompts(drainProject(root, CWD)), ["z-new", "b-old"]);
});

test("global drain puts the legacy seed last regardless of its fresh mtime", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "seed-"));
  const dir = path.join(root, "projects", projectHash(CWD));
  writeTs(path.join(dir, "s.jsonl"), ["fresh"], 200);
  const seed = globalSeedPath(root);
  writeTs(seed, ["legacy-1", "legacy-2"], 10);
  fs.utimesSync(seed, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
  assert.deepEqual(okPrompts(drainGlobal(root)), [
    "fresh",
    "legacy-2",
    "legacy-1",
  ]);
});

test(
  "an unreadable store file is skipped; the rest drain in the expected order",
  { skip: process.getuid?.() === 0 },
  () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ord-sealed-"));
    const dir = path.join(root, "projects", projectHash(CWD));
    writeTs(path.join(dir, "old.jsonl"), ["a-old"], 100);
    const sealed = path.join(dir, "sealed.jsonl");
    writeTs(sealed, ["sealed-never"], 150);
    writeTs(path.join(dir, "new.jsonl"), ["z-new"], 200);
    // The sealed file's fresh mtime would sort it FIRST if it were readable —
    // its absence from the drain is caused by the unreadable skip alone.
    fs.utimesSync(
      sealed,
      new Date(Date.now() + 99999),
      new Date(Date.now() + 99999),
    );
    const sealedBytes = fs.readFileSync(sealed);
    const namesBefore = fs.readdirSync(dir).sort();
    const unseal = sealFile(sealed);
    try {
      // Precondition on every platform: the seal really denies reads, so
      // the drain assertion below cannot pass vacuously.
      assert.throws(() => fs.readFileSync(sealed, "utf8"), { code: "EACCES" });
      // An unreadable file reads as zero entries and drops out of the drain;
      // the readable files keep their ts order. No throw.
      assert.deepEqual(okPrompts(drainProject(root, CWD)), ["z-new", "a-old"]);
    } finally {
      unseal(); // restore before cleanup
    }
    // The drain is read-only: the sealed file and its siblings are untouched.
    assert.deepEqual(fs.readdirSync(dir).sort(), namesBefore);
    assert.deepEqual(fs.readFileSync(sealed), sealedBytes);
    // Once readable again, its fresh-mtime ts (150) sorts it between the two.
    assert.deepEqual(okPrompts(drainProject(root, CWD)), [
      "z-new",
      "sealed-never",
      "a-old",
    ]);
  },
);
