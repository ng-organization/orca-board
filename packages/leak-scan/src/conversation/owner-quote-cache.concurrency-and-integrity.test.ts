import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import {
  DEFAULT_OWNER_QUOTE_SHINGLE_K,
  OwnerQuoteCacheError,
  checkTextAgainstOwnerQuoteCache,
  inspectTextWithPostingLookup,
  updateOwnerQuoteCache,
  type OwnerQuoteLockHolder,
} from "../index.ts";
import { CACHE_DB_FILENAME } from "./quote-cache-db.ts";
import { PASS_BOTH, QuoteCacheStore } from "./quote-cache-store.ts";
import { syncStoreWithRoots } from "./quote-cache-sync.ts";
import { hashShingleToInt64 } from "./shingle-hash.ts";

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

function writeClaudeTranscript(claudeRoot: string, name: string, quotes: readonly string[]): string {
  const filePath = join(claudeRoot, "projects", "-review-repo", `${name}.jsonl`);
  mkdirSync(dirname(filePath), { recursive: true });
  const lines = quotes.map((q) =>
    `${JSON.stringify({ type: "user", message: { role: "user", content: q } })}\n`,
  );
  writeFileSync(filePath, lines.join(""));
  return filePath;
}

function asUint8Array(value: unknown): Uint8Array {
  if (!(value instanceof Uint8Array)) throw new Error("Expected Uint8Array blob from meta table");
  return value;
}

function buildBulkQuotes(count: number, tag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < count; i += 1) {
    out.push(
      `第${String(i)}条${tag}记录：每次合并前都要核对全部检查结果并且确认缓存内容里绝不出现任何明文片段和临时路径 alpha${String(i)} beta${String(i)} gamma${String(i)} delta${String(i)} epsilon${String(i)} zeta${String(i)} eta${String(i)} theta${String(i)} iota${String(i)} kappa${String(i)} lambda${String(i)} mu${String(i)}`,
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

it("finding 1: SQLITE_BUSY during concurrent write or exclusive lock never deletes the live DB, allows WAL readers, and attributes lock holders", () => {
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
      expect(captureCacheError(() => { concurrentReader.beginWrite(); })).toEqual({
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
    writeFileSync(join(cacheDir, `.${CACHE_DB_FILENAME}.holder.999999999.1`), "999999999:update:1\n", { mode: 0o600 });

    expect(captureCacheError(() => { QuoteCacheStore.open(cacheDir, { busyTimeoutMs: 50 }); })).toEqual({
      code: "cache_io_error",
      fsCode: "SQLITE_BUSY",
      lockHolder: { kind: "unregistered" },
    });
    expect(statSync(dbPath, { bigint: true }).ino).toBe(inoBefore);
    foreignDb.exec("ROLLBACK;");
  } finally {
    foreignDb.close();
  }

  expect(checkTextAgainstOwnerQuoteCache({ roots: [claudeRoot], cacheDir, text: quote }).matched).toBe(true);
});

it("finding 2: interleaved writes from two already-open stores do not lose earlier postings from Bloom", () => {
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
    expect({ found1, found2 }).toEqual({ found1: store1Hashes.length, found2: store2Hashes.length });
  } finally {
    reader.close();
  }
});

it("findings 3, 4 & 7: >20,000 postings builds & persists checksummed Bloom and repairs corrupted Bloom content", () => {
  const dir = makeTempDir("oq-rev4-");
  const claudeRoot = join(dir, "claude");
  const cacheDir = join(dir, "cache");
  const quotes = buildBulkQuotes(450, "布隆");
  const targetQuote = quotes[220] ?? "";
  writeClaudeTranscript(claudeRoot, "bulk", quotes);

  updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir });

  const dbPath = join(cacheDir, CACHE_DB_FILENAME);
  const inspectDb = new DatabaseSync(dbPath);
  try {
    const bloomBytes = asUint8Array(inspectDb.prepare("SELECT value FROM meta WHERE key = 'bloom'").get()?.["value"]);
    const shaBytes = asUint8Array(inspectDb.prepare("SELECT value FROM meta WHERE key = 'bloom_sha256'").get()?.["value"]);
    expect(bloomBytes.byteLength).toBeGreaterThanOrEqual(65_536);
    expect(Buffer.from(shaBytes).equals(createHash("sha256").update(bloomBytes).digest())).toBe(true);
    inspectDb.prepare("UPDATE meta SET value = ? WHERE key = 'bloom'").run(Buffer.alloc(bloomBytes.byteLength, 0));
  } finally {
    inspectDb.close();
  }

  expect(checkTextAgainstOwnerQuoteCache({ roots: [claudeRoot], cacheDir, text: `复述一下：${targetQuote}` }).matched).toBe(true);
  expect(
    checkTextAgainstOwnerQuoteCache({
      roots: [claudeRoot], cacheDir, text: "这是一段完全无关的普通句子，用来验证布隆过滤器工作时不会误拦。",
    }).matched,
  ).toBe(false);

  const verifyDb = new DatabaseSync(dbPath);
  try {
    const repairedBloom = asUint8Array(verifyDb.prepare("SELECT value FROM meta WHERE key = 'bloom'").get()?.["value"]);
    const repairedSha = asUint8Array(verifyDb.prepare("SELECT value FROM meta WHERE key = 'bloom_sha256'").get()?.["value"]);
    expect(Buffer.from(repairedSha).equals(createHash("sha256").update(repairedBloom).digest())).toBe(true);
  } finally {
    verifyDb.close();
  }
});

it("finding 5: tightens newly created cache dir to 0700 and DB + live WAL/SHM/journal sidecars to 0600 without mutating pre-existing dirs", () => {
  const dir = makeTempDir("oq-rev5-");
  const claudeRoot = join(dir, "claude");
  const freshCacheDir = join(dir, "fresh-cache");
  writeClaudeTranscript(claudeRoot, "s1", ["权限测试：缓存目录和数据库文件都不能让本机其他账号读取"]);

  updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir: freshCacheDir });
  expect(statSync(freshCacheDir).mode & 0o777).toBe(0o700);
  expect(statSync(join(freshCacheDir, CACHE_DB_FILENAME)).mode & 0o777).toBe(0o600);

  const existingDir = join(dir, "existing-cache");
  mkdirSync(existingDir, { recursive: true, mode: 0o755 });
  chmodSync(existingDir, 0o755);
  updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir: existingDir });
  const existingDb = join(existingDir, CACHE_DB_FILENAME);
  const walPath = `${existingDb}-wal`;
  const shmPath = `${existingDb}-shm`;
  const journalPath = `${existingDb}-journal`;

  const liveReader = QuoteCacheStore.open(existingDir, { busyTimeoutMs: 5_000 });
  try {
    writeFileSync(journalPath, "", { mode: 0o644 });
    for (const p of [existingDb, walPath, shmPath, journalPath]) chmodSync(p, 0o644);
    updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir: existingDir });
    expect(statSync(existingDir).mode & 0o777).toBe(0o755);
    for (const p of [existingDb, walPath, shmPath, journalPath]) {
      expect(statSync(p).mode & 0o777).toBe(0o600);
    }
  } finally {
    liveReader.close();
  }
});

it("syncStoreWithRoots re-checks live file rows so concurrent appends and new files survive", () => {
  const dir = makeTempDir("oq-sync-race-");
  const claudeRoot = join(dir, "claude");
  const cacheDir = join(dir, "cache");
  const quoteA = "第一条基础原话：所有发布说明都必须经过自动扫描检查才能推到远端仓库";
  const quoteB = "第二条追加原话：遇到测试超时必须先查清具体耗时原因而不能直接放大时限";
  const quoteC = "第三条并发原话：另一个进程刚追加进来的交办人原话绝对不能被旧快照冲掉";
  const quoteD = "第四条新文件原话：并发期间新出现的会话文件不能被先扫描的进程当成已删除清掉";
  const s1 = writeClaudeTranscript(claudeRoot, "s1", [quoteA]);
  updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir });
  appendFileSync(s1, `${JSON.stringify({ type: "user", message: { role: "user", content: quoteB } })}\n`);

  const storeA = QuoteCacheStore.open(cacheDir, { busyTimeoutMs: 5_000 });
  const origBeginWrite = storeA.beginWrite.bind(storeA);
  let injected = false;
  storeA.beginWrite = (): void => {
    if (!injected) {
      injected = true;
      appendFileSync(s1, `${JSON.stringify({ type: "user", message: { role: "user", content: quoteC } })}\n`);
      writeClaudeTranscript(claudeRoot, "s2", [quoteD]);
      updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir });
    }
    origBeginWrite();
  };
  let syncResult: { readonly files: number; readonly bytesRead: number };
  try {
    syncResult = syncStoreWithRoots(storeA, [claudeRoot], DEFAULT_OWNER_QUOTE_SHINGLE_K);
  } finally {
    storeA.close();
  }

  const reader = QuoteCacheStore.open(cacheDir, { busyTimeoutMs: 5_000 });
  try {
    expect(syncResult).toEqual({ files: 2, bytesRead: 0 });
    expect(reader.listFiles().size).toBe(2);
    const hits = [quoteA, quoteB, quoteC, quoteD].map(
      (q) =>
        inspectTextWithPostingLookup({
          text: q,
          lookupPostings: (key, pass) => reader.queryPostings(hashShingleToInt64(key, reader.seed), pass),
        }).matched,
    );
    expect(hits).toEqual([true, true, true, true]);
  } finally {
    reader.close();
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
    brokenDb.exec([
      "CREATE TABLE meta (key TEXT PRIMARY KEY, value BLOB NOT NULL);",
      "INSERT INTO meta (key, value) VALUES ('schema_version', X'31');",
      "INSERT INTO meta (key, value) VALUES ('hash_key', X'000102030405060708090a0b0c0d0e0f');",
      "INSERT INTO meta (key, value) VALUES ('posting_count', X'30');",
      "CREATE TABLE files (file_id INTEGER PRIMARY KEY);",
      "CREATE TABLE docs (doc_id INTEGER PRIMARY KEY);",
      "CREATE TABLE postings (hash INTEGER);",
    ].join("\n"));
  } finally {
    brokenDb.close();
  }

  expect(updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir }).files).toBe(1);
  expect(checkTextAgainstOwnerQuoteCache({ roots: [claudeRoot], cacheDir, text: quote }).matched).toBe(true);
});

it("finding 6: shared inspectTextWithPostingLookup executes the two-pass prose and unstripped rules", () => {
  const proseHit = inspectTextWithPostingLookup({
    text: "这是一个用来验证共用两段判定函数的中文长句子测试样本",
    proseThresholdUnits: 6,
    lookupPostings: (key, pass) => (key.length > 0 && pass === "prose" ? [{ docIdx: 1, pos: 0 }] : []),
  });
  expect(proseHit.matched).toBe(true);
  expect(proseHit.mode).toBe("prose");

  const rawOnly = inspectTextWithPostingLookup({
    text: "```ts\nconst alphaBetaGammaDelta = epsilonZetaEtaTheta(12345, 67890, 11111, 22222, 33333, 44444, 55555, 66606, 77777, 88888, 99999, 10101, 20202, 30303, 40404, 50505, 60606, 70707);\n```",
    unstrippedThresholdUnits: 12,
    lookupPostings: (key, pass) => (key.length > 0 && pass === "raw" ? [{ docIdx: 2, pos: 0 }] : []),
  });
  expect(rawOnly.matched).toBe(true);
  expect(rawOnly.mode).toBe("unstripped");
});
