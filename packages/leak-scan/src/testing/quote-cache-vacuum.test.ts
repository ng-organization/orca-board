// #1110 验收测试（一）：防泄露缓存 SQLite 启用增量空间回收，老库向后兼容。
// 只看外面看得到的东西：新建库的 PRAGMA、批量清掉过期记录后的 freelist_count / 页数 / 文件体积、老格式库照常能用。
import { mkdirSync, mkdtempSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { checkTextAgainstOwnerQuoteCache, updateOwnerQuoteCache } from "../index.ts";
import {
  PUBLIC_MAIN_DB_FILENAME,
  PUBLIC_MAIN_RESET_LOCK,
  inspectPublicMainDbReadOnly,
  validateAndRepairPublicMainDbInTx,
} from "../leak-guard/public-main-schema.ts";
import { openOrResetSqliteDb } from "../shared/sqlite-wal-open.ts";
import { CACHE_DB_FILENAME, openOrResetQuoteCacheDb } from "../conversation/quote-cache-db.ts";
import { QuoteCacheStore } from "../conversation/quote-cache-store.ts";

const AUTO_VACUUM_INCREMENTAL = 2;
const AUTO_VACUUM_NONE = 0;
const MAX_REASONABLE_JOURNAL_LIMIT_BYTES = 1024 * 1024 * 1024;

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

function readIntPragma(db: DatabaseSync, pragma: string): number {
  const row = db.prepare(`PRAGMA ${pragma}`).get();
  const value = row === undefined ? undefined : Object.values(row)[0];
  if (typeof value !== "number" && typeof value !== "bigint") {
    throw new Error(`PRAGMA ${pragma} returned non-integer ${String(value)}`);
  }
  return Number(value);
}

function inspectFile<T>(dbPath: string, run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(dbPath);
  try {
    return run(db);
  } finally {
    db.close();
  }
}

interface PageStats {
  readonly autoVacuum: number;
  readonly pageCount: number;
  readonly freelistCount: number;
  readonly pageSize: number;
}

function readPageStats(dbPath: string): PageStats {
  return inspectFile(dbPath, (db) => ({
    autoVacuum: readIntPragma(db, "auto_vacuum"),
    pageCount: readIntPragma(db, "page_count"),
    freelistCount: readIntPragma(db, "freelist_count"),
    pageSize: readIntPragma(db, "page_size"),
  }));
}

/** 把 WAL 全部回写进主库并截断 WAL，让主库文件体积反映真实页数。 */
function checkpointTruncate(dbPath: string): void {
  inspectFile(dbPath, (db) => {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  });
}

function writeTranscript(claudeRoot: string, name: string, quotes: readonly string[]): string {
  const filePath = join(claudeRoot, "projects", "-vacuum-repo", `${name}.jsonl`);
  mkdirSync(dirname(filePath), { recursive: true });
  const lines = quotes.map(
    (quote) => `${JSON.stringify({ type: "user", message: { role: "user", content: quote } })}\n`,
  );
  writeFileSync(filePath, lines.join(""));
  return filePath;
}

/** 每条原话都是互不相同的 50 个词，删掉的会话不会因为和留下的会话撞句子而继续命中。 */
function buildQuotes(count: number, tag: string): readonly string[] {
  const out: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const words: string[] = [];
    for (let t = 0; t < 50; t += 1) words.push(`w${tag}${String(i)}x${String(t)}`);
    out.push(words.join(" "));
  }
  return out;
}

interface CacheFixture {
  readonly claudeRoot: string;
  readonly cacheDir: string;
  readonly dbPath: string;
  readonly keptQuote: string;
  readonly droppedQuote: string;
  readonly droppedFiles: readonly string[];
}

/** 8 个会话文件，每个 quotesPerFile 条原话；留下 2 个、其余 6 个之后从磁盘删掉，变成要清理的过期记录。 */
function buildPopulatedCache(prefix: string, quotesPerFile: number): CacheFixture {
  const dir = makeTempDir(prefix);
  const claudeRoot = join(dir, "claude");
  const cacheDir = join(dir, "cache");
  const droppedFiles: string[] = [];
  let keptQuote = "";
  let droppedQuote = "";
  for (let f = 0; f < 8; f += 1) {
    const quotes = buildQuotes(quotesPerFile, `f${String(f)}q`);
    const file = writeTranscript(claudeRoot, `session-${String(f)}`, quotes);
    if (f < 2) {
      keptQuote = keptQuote === "" ? (quotes[10] ?? "") : keptQuote;
    } else {
      droppedFiles.push(file);
      droppedQuote = droppedQuote === "" ? (quotes[10] ?? "") : droppedQuote;
    }
  }
  updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir });
  return { claudeRoot, cacheDir, dbPath: join(cacheDir, CACHE_DB_FILENAME), keptQuote, droppedQuote, droppedFiles };
}

function dropStaleTranscriptsAndResync(fx: CacheFixture): void {
  for (const file of fx.droppedFiles) unlinkSync(file);
  updateOwnerQuoteCache({ roots: [fx.claudeRoot], cacheDir: fx.cacheDir });
}

function isQuoteBlocked(fx: CacheFixture, text: string): boolean {
  return checkTextAgainstOwnerQuoteCache({ roots: [fx.claudeRoot], cacheDir: fx.cacheDir, text }).matched;
}

function readHashKey(dbPath: string): Buffer {
  return inspectFile(dbPath, (db) => {
    const value = db.prepare("SELECT value FROM meta WHERE key = 'hash_key'").get()?.["value"];
    if (!(value instanceof Uint8Array)) throw new Error("meta.hash_key is missing");
    return Buffer.from(value);
  });
}

describe("#1110 AC1 新建防泄露缓存库开启增量回收", () => {
  it("AC1: 经 QuoteCacheStore.open 新建的 owner-quote.sqlite 为 auto_vacuum=INCREMENTAL，打开连接带合理的正数 journal_size_limit", () => {
    const cacheDir = makeTempDir("oq-1110-new-");
    const store = QuoteCacheStore.open(cacheDir);
    store.close();
    const dbPath = join(cacheDir, CACHE_DB_FILENAME);
    expect(readPageStats(dbPath).autoVacuum, "owner-quote.sqlite PRAGMA auto_vacuum").toBe(AUTO_VACUUM_INCREMENTAL);

    const opened = openOrResetQuoteCacheDb(dbPath);
    try {
      const limit = readIntPragma(opened.db, "journal_size_limit");
      expect(limit, "owner-quote.sqlite connection PRAGMA journal_size_limit").toBeGreaterThan(0);
      expect(limit).toBeLessThanOrEqual(MAX_REASONABLE_JOURNAL_LIMIT_BYTES);
    } finally {
      opened.db.close();
    }
  });

  it("AC1: 经 openOrResetSqliteDb（public-main 入口同款参数）新建的 public-main.sqlite 为 auto_vacuum=INCREMENTAL，连接带合理的正数 journal_size_limit", () => {
    const cacheDir = makeTempDir("pm-1110-new-");
    const dbPath = join(cacheDir, PUBLIC_MAIN_DB_FILENAME);
    const opened = openOrResetSqliteDb({
      dbPath,
      lockFileName: PUBLIC_MAIN_RESET_LOCK,
      inspectReadOnly: inspectPublicMainDbReadOnly,
      validateInTx: validateAndRepairPublicMainDbInTx,
    });
    try {
      const limit = readIntPragma(opened.db, "journal_size_limit");
      expect(limit, "public-main.sqlite connection PRAGMA journal_size_limit").toBeGreaterThan(0);
      expect(limit).toBeLessThanOrEqual(MAX_REASONABLE_JOURNAL_LIMIT_BYTES);
    } finally {
      opened.db.close();
    }
    expect(readPageStats(dbPath).autoVacuum, "public-main.sqlite PRAGMA auto_vacuum").toBe(AUTO_VACUUM_INCREMENTAL);
  });
});

describe("#1110 AC1 批量清理过期记录后空闲页被增量回收", () => {
  it("AC1: 新建的 owner-quote.sqlite 批量删除过期会话记录后 freelist_count 被回收、页数与文件体积回落", () => {
    const fx = buildPopulatedCache("oq-1110-reclaim-", 120);
    checkpointTruncate(fx.dbPath);
    const before = readPageStats(fx.dbPath);
    const sizeBefore = statSync(fx.dbPath).size;

    dropStaleTranscriptsAndResync(fx);
    checkpointTruncate(fx.dbPath);
    const after = readPageStats(fx.dbPath);
    const sizeAfter = statSync(fx.dbPath).size;

    // 这次清理一共空出来的页 = 已经还给文件系统的页 + 仍挂在空闲链表上的页。
    const reclaimedPages = before.pageCount - after.pageCount;
    const freedPages = reclaimedPages + after.freelistCount - before.freelistCount;
    expect(freedPages, "precondition: deleting 6 of 8 sessions frees a meaningful number of pages").toBeGreaterThan(100);
    expect(reclaimedPages, "pages truncated from the file after the stale-record purge").toBeGreaterThan(0);
    expect(
      after.freelistCount,
      `freelist_count after purge (freed ${String(freedPages)} pages, reclaimed ${String(reclaimedPages)})`,
    ).toBeLessThanOrEqual(Math.floor(freedPages / 2));
    expect(sizeAfter, "database file size after purge").toBeLessThan(sizeBefore);
    expect(sizeAfter).toBe(after.pageCount * after.pageSize);

    expect(isQuoteBlocked(fx, fx.keptQuote), "quotes of kept sessions still match").toBe(true);
    expect(isQuoteBlocked(fx, fx.droppedQuote), "quotes of purged sessions are gone").toBe(false);
    expect(inspectFile(fx.dbPath, (db) => db.prepare("PRAGMA integrity_check").get()?.["integrity_check"])).toBe("ok");
  });
});

describe("#1110 AC1 老格式（auto_vacuum=NONE）缓存库向后兼容", () => {
  it("AC1: auto_vacuum=0 的老缓存库照常打开、读取并批量删除过期记录，不报错也不被当坏库重建", () => {
    const fx = buildPopulatedCache("oq-1110-legacy-", 30);
    inspectFile(fx.dbPath, (db) => {
      db.exec("PRAGMA journal_mode = DELETE;");
      db.exec("PRAGMA auto_vacuum = NONE;");
      db.exec("VACUUM;");
    });
    const legacy = readPageStats(fx.dbPath);
    expect(legacy.autoVacuum, "precondition: legacy cache has auto_vacuum=NONE").toBe(AUTO_VACUUM_NONE);
    const hashKeyBefore = readHashKey(fx.dbPath);

    const store = QuoteCacheStore.open(fx.cacheDir);
    try {
      expect(store.listFiles().size, "legacy cache rows are readable").toBe(8);
    } finally {
      store.close();
    }
    expect(isQuoteBlocked(fx, fx.droppedQuote), "legacy cache answers lookups before purge").toBe(true);

    expect(() => {
      dropStaleTranscriptsAndResync(fx);
    }).not.toThrow();

    expect(isQuoteBlocked(fx, fx.keptQuote), "kept quotes still match on legacy cache").toBe(true);
    expect(isQuoteBlocked(fx, fx.droppedQuote), "purged quotes are gone on legacy cache").toBe(false);
    const hashKeyAfter = readHashKey(fx.dbPath);
    expect(hashKeyAfter.equals(hashKeyBefore), "legacy cache was kept, not reset as corrupt").toBe(true);
    const reopened = QuoteCacheStore.open(fx.cacheDir);
    try {
      expect(reopened.listFiles().size).toBe(2);
    } finally {
      reopened.close();
    }
    expect(inspectFile(fx.dbPath, (db) => db.prepare("PRAGMA integrity_check").get()?.["integrity_check"])).toBe("ok");
  });
});
