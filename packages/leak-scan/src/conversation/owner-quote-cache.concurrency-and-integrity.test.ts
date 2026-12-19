import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import {
  OwnerQuoteCacheError,
  checkTextAgainstOwnerQuoteCache,
  inspectTextWithPostingLookup,
  updateOwnerQuoteCache,
  type OwnerQuoteLockHolder,
} from "../index.ts";
import { hashShingleToInt64 } from "../shared/shingle-hash.ts";
import { CACHE_DB_FILENAME } from "./quote-cache-db.ts";
import { PASS_BOTH, QuoteCacheStore } from "./quote-cache-store.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function writeClaudeTranscript(
  claudeRoot: string,
  name: string,
  quotes: readonly string[],
): string {
  const filePath = join(claudeRoot, "projects", "-review-repo", `${name}.jsonl`);
  mkdirSync(dirname(filePath), { recursive: true });
  const lines = quotes.map(
    (quote) => `${JSON.stringify({ type: "user", message: { role: "user", content: quote } })}\n`,
  );
  writeFileSync(filePath, lines.join(""));
  return filePath;
}

function buildBulkQuotes(count: number, tag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < count; i += 1) {
    out.push(
      [
        `第${String(i)}条${tag}记录：每次合并前都要核对全部检查结果并且确认缓存内容里绝不出现任何明文片段和临时路径`,
        `alpha${String(i)} beta${String(i)} gamma${String(i)} delta${String(i)}`,
        `epsilon${String(i)} zeta${String(i)} eta${String(i)} theta${String(i)}`,
        `iota${String(i)} kappa${String(i)} lambda${String(i)} mu${String(i)}`,
      ].join(" "),
    );
  }
  return out;
}

function captureCacheError(fn: () => void): {
  readonly code: string | null;
  readonly fsCode: string | null;
  readonly lockHolder: OwnerQuoteLockHolder | null;
} {
  try {
    fn();
    return { code: null, fsCode: null, lockHolder: null };
  } catch (err: unknown) {
    if (err instanceof OwnerQuoteCacheError) {
      return { code: err.code, fsCode: err.fsCode, lockHolder: err.lockHolder };
    }
    throw err;
  }
}

it(
  "finding 1: SQLITE_BUSY preserves live DB, allows WAL readers, and attributes lock holders",
  () => {
    const dir = makeTempDir("oq-rev1-");
    const claudeRoot = join(dir, "claude");
    const cacheDir = join(dir, "cache");
    const quote = "这条原话必须留在活库里，绝不能因为第二个连接撞上锁就被当成坏库删掉";
    writeClaudeTranscript(claudeRoot, "s1", [quote]);
    updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir });

    const dbPath = join(cacheDir, CACHE_DB_FILENAME);
    const inoBefore = statSync(dbPath, { bigint: true }).ino;

    const holder = QuoteCacheStore.open(cacheDir, { busyTimeoutMs: 50 });
    try {
      holder.beginWrite();
      const concurrentReader = QuoteCacheStore.open(cacheDir, { busyTimeoutMs: 50 });
      try {
        const writeErr = captureCacheError(() => {
          concurrentReader.beginWrite();
        });
        expect(writeErr).toEqual({
          code: "cache_io_error",
          fsCode: "SQLITE_BUSY",
          lockHolder: { kind: "toolchain", pid: process.pid, operation: "update" },
        });
      } finally {
        concurrentReader.close();
      }
      expect(statSync(dbPath, { bigint: true }).ino).toBe(inoBefore);
    } finally {
      holder.close();
    }

    const foreignDb = new DatabaseSync(dbPath);
    try {
      foreignDb.exec("PRAGMA locking_mode = EXCLUSIVE;");
      foreignDb.exec("BEGIN EXCLUSIVE;");
      foreignDb.prepare("SELECT count(*) AS n FROM sqlite_master").get();
      const deadHolderPath = join(cacheDir, `.${CACHE_DB_FILENAME}.holder.999999999.1`);
      writeFileSync(deadHolderPath, "999999999:update:1\n", { mode: 0o600 });

      const openErr = captureCacheError(() => {
        QuoteCacheStore.open(cacheDir, { busyTimeoutMs: 50 });
      });
      expect(openErr).toEqual({
        code: "cache_io_error",
        fsCode: "SQLITE_BUSY",
        lockHolder: { kind: "unregistered" },
      });
      expect(statSync(dbPath, { bigint: true }).ino).toBe(inoBefore);
      foreignDb.exec("ROLLBACK;");
    } finally {
      foreignDb.close();
    }

    expect(
      checkTextAgainstOwnerQuoteCache({ roots: [claudeRoot], cacheDir, text: quote }).matched,
    ).toBe(true);
  },
);

it("finding 2: interleaved writes from two already-open stores do not lose postings from Bloom", () => {
  const dir = makeTempDir("oq-rev2-");
  const claudeRoot = join(dir, "claude");
  const cacheDir = join(dir, "cache");
  writeClaudeTranscript(claudeRoot, "seed", buildBulkQuotes(450, "种子"));
  updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir });

  const store1 = QuoteCacheStore.open(cacheDir, { busyTimeoutMs: 5_000 });
  const store2 = QuoteCacheStore.open(cacheDir, { busyTimeoutMs: 5_000 });
  const store1Hashes: bigint[] = [];
  const store2Hashes: bigint[] = [];
  try {
    store1.beginWrite();
    const doc1 = store1.createDoc(1);
    for (let i = 0; i < 400; i += 1) {
      const h = hashShingleToInt64(`s1\u001f${String(i)}\u001fa\u001fb\u001fc\u001fd`, store1.seed);
      store1Hashes.push(h);
      store1.insertPosting(h, PASS_BOTH, doc1, i);
    }
    store1.commitWrite();

    store2.beginWrite();
    const doc2 = store2.createDoc(1);
    for (let i = 0; i < 50; i += 1) {
      const h = hashShingleToInt64(`s2\u001f${String(i)}\u001fa\u001fb\u001fc\u001fd`, store2.seed);
      store2Hashes.push(h);
      store2.insertPosting(h, PASS_BOTH, doc2, i);
    }
    store2.commitWrite();
  } finally {
    store1.close();
    store2.close();
  }

  const reader = QuoteCacheStore.open(cacheDir, { busyTimeoutMs: 5_000 });
  try {
    const found1 = store1Hashes.filter((h) => reader.queryPostings(h, "prose").length > 0).length;
    const found2 = store2Hashes.filter((h) => reader.queryPostings(h, "prose").length > 0).length;
    expect({ found1, found2 }).toEqual({
      found1: store1Hashes.length,
      found2: store2Hashes.length,
    });
  } finally {
    reader.close();
  }
});

it("finding 5: tightens newly created cache dir to 0700 and DB + WAL/SHM/journal sidecars to 0600", () => {
  const dir = makeTempDir("oq-rev5-");
  const claudeRoot = join(dir, "claude");
  const freshCacheDir = join(dir, "fresh-cache");
  writeClaudeTranscript(claudeRoot, "s1", [
    "权限测试：缓存目录和数据库文件都不能让本机其他账号读取",
  ]);

  updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir: freshCacheDir });
  expect(statSync(freshCacheDir).mode & 0o777).toBe(0o700);
  expect(statSync(join(freshCacheDir, CACHE_DB_FILENAME)).mode & 0o777).toBe(0o600);

  const existingDir = join(dir, "existing-cache");
  mkdirSync(existingDir, { recursive: true, mode: 0o755 });
  chmodSync(existingDir, 0o755);
  updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir: existingDir });
  const existingDb = join(existingDir, CACHE_DB_FILENAME);
  const sidecars = [existingDb, `${existingDb}-wal`, `${existingDb}-shm`, `${existingDb}-journal`];

  const liveReader = QuoteCacheStore.open(existingDir, { busyTimeoutMs: 5_000 });
  try {
    writeFileSync(`${existingDb}-journal`, "", { mode: 0o644 });
    for (const p of sidecars) chmodSync(p, 0o644);
    updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir: existingDir });
    expect(statSync(existingDir).mode & 0o777).toBe(0o755);
    for (const p of sidecars) expect(statSync(p).mode & 0o777).toBe(0o600);
  } finally {
    liveReader.close();
  }
});

it("rebuilds cleanly when SQLite file is valid but table schema is broken (missing columns)", () => {
  const dir = makeTempDir("oq-broken-schema-");
  const claudeRoot = join(dir, "claude");
  const cacheDir = join(dir, "cache");
  const quote = "数据库结构损坏时不能一直报错退出码二，必须在锁内重建并照常判出原话";
  writeClaudeTranscript(claudeRoot, "s1", [quote]);
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });

  const brokenDb = new DatabaseSync(join(cacheDir, CACHE_DB_FILENAME));
  try {
    brokenDb.exec(
      [
        "CREATE TABLE meta (key TEXT PRIMARY KEY, value BLOB NOT NULL);",
        "INSERT INTO meta (key, value) VALUES ('schema_version', X'31');",
        "INSERT INTO meta (key, value) VALUES ('hash_key', X'000102030405060708090a0b0c0d0e0f');",
        "INSERT INTO meta (key, value) VALUES ('posting_count', X'30');",
        "CREATE TABLE files (file_id INTEGER PRIMARY KEY);",
        "CREATE TABLE docs (doc_id INTEGER PRIMARY KEY);",
        "CREATE TABLE postings (hash INTEGER);",
      ].join("\n"),
    );
  } finally {
    brokenDb.close();
  }

  expect(updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir }).files).toBe(1);
  expect(
    checkTextAgainstOwnerQuoteCache({ roots: [claudeRoot], cacheDir, text: quote }).matched,
  ).toBe(true);
});

it("finding 6: shared inspectTextWithPostingLookup executes the two-pass prose and unstripped rules", () => {
  const proseHit = inspectTextWithPostingLookup({
    text: "这是一个用来验证共用两段判定函数的中文长句子测试样本",
    proseThresholdUnits: 6,
    lookupPostings: (key, pass) =>
      key.length > 0 && pass === "prose" ? [{ docIdx: 1, pos: 0 }] : [],
  });
  expect({ matched: proseHit.matched, mode: proseHit.mode }).toEqual({
    matched: true,
    mode: "prose",
  });

  const rawCodeBlock = [
    "```ts",
    "const alphaBetaGammaDelta = epsilonZetaEtaTheta(",
    "  12345, 67890, 11111, 22222, 33333, 44444, 55555, 66606,",
    "  77777, 88888, 99999, 10101, 20202, 30303, 40404, 50505, 60606, 70707,",
    ");",
    "```",
  ].join("\n");
  const rawOnly = inspectTextWithPostingLookup({
    text: rawCodeBlock,
    unstrippedThresholdUnits: 12,
    lookupPostings: (key, pass) =>
      key.length > 0 && pass === "raw" ? [{ docIdx: 2, pos: 0 }] : [],
  });
  expect({ matched: rawOnly.matched, mode: rawOnly.mode }).toEqual({
    matched: true,
    mode: "unstripped",
  });
});
