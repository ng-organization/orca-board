// #1150：写锁一放，「已占锁」登记就得没了；否则之后真占着锁的外部进程会被说成是这个进程。
// 在每次动库文件、改名登记、执行 SQL 之前看一眼：没有写事务开着时，不许有「已占锁」登记。
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CACHE_DB_FILENAME } from "../conversation/quote-cache-db.ts";
import { PASS_BOTH, QuoteCacheStore } from "../conversation/quote-cache-store.ts";
import {
  PUBLIC_MAIN_DB_FILENAME,
  PUBLIC_MAIN_RESET_LOCK,
  inspectPublicMainDbReadOnly,
  persistPublicMainTreeInTx,
  readPublicMainMetaState,
  validateAndRepairPublicMainDbInTx,
} from "../leak-guard/public-main-store.ts";
import { openOrResetSqliteDb } from "../shared/sqlite-wal-open.ts";

const fsHook = vi.hoisted((): { afterCall: (step: string) => void } => ({ afterCall: () => undefined }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const chmodSync: typeof actual.chmodSync = (path, mode) => {
    actual.chmodSync(path, mode);
    fsHook.afterCall("chmod");
  };
  const renameSync: typeof actual.renameSync = (from, to) => {
    actual.renameSync(from, to);
    fsHook.afterCall("rename");
  };
  return { ...actual, chmodSync, renameSync };
});

/** 条目多到这个数，提交时推迟的索引才会在提交后单独重建。 */
const BLOOM_REBUILD_POSTINGS = 21_000;

let cacheDir: string;
let isWriteTxOpen: () => boolean = () => false;
let staleSteps: string[] = [];
let beforeExec: (sql: string) => void = () => undefined;

function heldRecordCount(): number {
  return readdirSync(cacheDir)
    .filter((name) => name.includes(".holder."))
    .filter((name) => /^[1-9]/u.test(readFileSync(join(cacheDir, name), "utf8"))).length;
}

function checkStep(step: string): void {
  if (!isWriteTxOpen() && heldRecordCount() > 0) staleSteps.push(step);
}

beforeEach(() => {
  cacheDir = mkdtempSync(join(tmpdir(), "oq-release-"));
  isWriteTxOpen = () => false;
  staleSteps = [];
  beforeExec = () => undefined;
  fsHook.afterCall = checkStep;
  const proto: { exec: (this: DatabaseSync, sql: string) => void } = DatabaseSync.prototype;
  const realExec = proto.exec;
  vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
    checkStep(sql);
    beforeExec(sql);
    realExec.call(this, sql);
    if (sql.startsWith("BEGIN IMMEDIATE")) isWriteTxOpen = () => this.isOpen && this.isTransaction;
  });
});

afterEach(() => {
  fsHook.afterCall = () => undefined;
  vi.restoreAllMocks();
  rmSync(cacheDir, { recursive: true, force: true });
});

/** 建库并写入一份有很多条目的文件，再删掉它（还没提交）：提交后就有空间要整理。 */
function storeWithPendingDelete(postings: number): QuoteCacheStore {
  const store = QuoteCacheStore.open(cacheDir, { busyTimeoutMs: 20 });
  const hash = Buffer.alloc(32, 1);
  const fileId = store.upsertFile({
    pathHash: hash, rootHash: hash, excludeHash: hash, headHash: hash,
    format: 1, dev: 1n, ino: 1n, size: 1, mtimeNs: 1n, offset: 0, headLen: 0,
  });
  const docId = store.createDoc(fileId);
  for (let i = 0; i < postings; i += 1) store.insertPosting(BigInt(i) * 7_919n, PASS_BOTH, docId, i);
  store.commitWrite({ deferBloomResize: true });
  store.ensureBloomUpToDateOffLock();
  store.deleteFilesPostingsBatch([fileId]);
  return store;
}

/** 另开一条连接查一个值（看到的是已提交的内容）。 */
function queryValue(sql: string): unknown {
  const db = new DatabaseSync(join(cacheDir, CACHE_DB_FILENAME));
  try {
    return Object.values(db.prepare(sql).get() ?? {})[0];
  } finally {
    db.close();
  }
}

it("原话库建库、写入、重建索引、整理空间：写锁放掉以后不再挂着「已占锁」登记", () => {
  const store = storeWithPendingDelete(BLOOM_REBUILD_POSTINGS);
  const rebuiltIndexes = queryValue("SELECT count(*) FROM meta WHERE key = 'bloom'");
  store.commitWrite();
  store.close();
  const freelist = queryValue("PRAGMA freelist_count");
  expect({ rebuiltIndexes, staleSteps, held: heldRecordCount(), freelist }).toEqual({
    rebuiltIndexes: 1, staleSteps: [], held: 0, freelist: 0,
  });
});

it("提交后外部连接抢先占住写锁：整理空间安静跳过，不报错，也不留登记", () => {
  const store = storeWithPendingDelete(5_000);
  const foreign = new DatabaseSync(join(cacheDir, CACHE_DB_FILENAME));
  let committed = false;
  let heldWhileForeignLocks: number | null = null;
  beforeExec = (sql) => {
    if (sql.startsWith("COMMIT")) committed = true;
    else if (committed && heldWhileForeignLocks === null) {
      heldWhileForeignLocks = -1;
      foreign.exec("BEGIN IMMEDIATE;");
      heldWhileForeignLocks = heldRecordCount();
    }
  };
  store.commitWrite();
  const leftovers = readdirSync(cacheDir).filter((name) => name.includes(".holder."));
  foreign.exec("ROLLBACK;");
  foreign.close();
  store.close();
  expect({ heldWhileForeignLocks, leftovers }).toEqual({ heldWhileForeignLocks: 0, leftovers: [] });
});

it("公开主干库写入一棵树：写锁放掉以后不再挂着「已占锁」登记", () => {
  const dbPath = join(cacheDir, PUBLIC_MAIN_DB_FILENAME);
  const { db } = openOrResetSqliteDb({
    dbPath,
    lockFileName: PUBLIC_MAIN_RESET_LOCK,
    inspectReadOnly: inspectPublicMainDbReadOnly,
    validateInTx: validateAndRepairPublicMainDbInTx,
  });
  const initialHashKey = readPublicMainMetaState(db)?.hashKey ?? Buffer.alloc(0);
  const result = persistPublicMainTreeInTx({
    db, dbPath, treeSha: "a".repeat(40), allBlobShas: [], coveredAllBlobs: true,
    prepareForSeed: () => [], initialHashKey, initialPrepared: [],
  });
  db.close();
  expect({ kind: result.kind, staleSteps }).toEqual({ kind: "ok", staleSteps: [] });
});
