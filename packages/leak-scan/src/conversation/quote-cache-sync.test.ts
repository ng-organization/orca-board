import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
} from "../index.ts";
import { hashShingleToInt64 } from "../shared/shingle-hash.ts";
import { CACHE_DB_FILENAME } from "./quote-cache-db.ts";
import { QuoteCacheStore } from "./quote-cache-store.ts";
import { syncStoreWithRoots } from "./quote-cache-sync.ts";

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

function toUserJsonlLine(quote: string): string {
  return `${JSON.stringify({ type: "user", message: { role: "user", content: quote } })}\n`;
}

function writeClaudeTranscript(
  claudeRoot: string,
  name: string,
  quotes: readonly string[],
): string {
  const filePath = join(claudeRoot, "projects", "-sync-repo", `${name}.jsonl`);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, quotes.map(toUserJsonlLine).join(""));
  return filePath;
}

function isQuoteMatched(store: QuoteCacheStore, text: string): boolean {
  return inspectTextWithPostingLookup({
    text,
    lookupPostings: (key, pass) =>
      store.queryPostings(hashShingleToInt64(key, store.seed), pass),
  }).matched;
}

function bumpAllFileMtimesInDb(dbPath: string): void {
  const peerDb = new DatabaseSync(dbPath);
  try {
    peerDb.exec("UPDATE files SET mtime_ns = mtime_ns + 1;");
  } finally {
    peerDb.close();
  }
}

it("re-checks live file rows so concurrent appends and newly created files survive", () => {
  const dir = makeTempDir("oq-sync-race-");
  const claudeRoot = join(dir, "claude");
  const cacheDir = join(dir, "cache");
  const quoteA = "第一条基础原话：所有发布说明都必须经过自动扫描检查才能推到远端仓库";
  const quoteB = "第二条追加原话：遇到测试超时必须先查清具体耗时原因而不能直接放大时限";
  const quoteC = "第三条并发原话：另一个进程刚追加进来的交办人原话绝对不能被旧快照冲掉";
  const quoteD = "第四条新文件原话：并发期间新出现的会话文件不能被先扫描的进程当成已删除清掉";
  const s1 = writeClaudeTranscript(claudeRoot, "s1", [quoteA]);
  updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir });
  appendFileSync(s1, toUserJsonlLine(quoteB));

  const storeA = QuoteCacheStore.open(cacheDir, { busyTimeoutMs: 5_000 });
  const origBeginWrite = storeA.beginWrite.bind(storeA);
  let injected = false;
  storeA.beginWrite = (op): void => {
    if (!injected) {
      injected = true;
      appendFileSync(s1, toUserJsonlLine(quoteC));
      writeClaudeTranscript(claudeRoot, "s2", [quoteD]);
      updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir });
    }
    origBeginWrite(op);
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
    const hits = [quoteA, quoteB, quoteC, quoteD].map((quote) => isQuoteMatched(reader, quote));
    expect(hits).toEqual([true, true, true, true]);
  } finally {
    reader.close();
  }
});

it("snapshots DB files before scanning disk so newly ingested files are not pruned", () => {
  const dir = makeTempDir("oq-sync-snapshot-order-");
  const claudeRoot = join(dir, "claude");
  const cacheDir = join(dir, "cache");
  const quoteA = "第一份基础原话：同步前已经写入索引库的会话记录在后续更新中应当继续保留";
  const quoteB = "第一份追加原话：旧会话追加新内容会触发完整同步流程来检验快照与扫盘顺序";
  const quoteNew = "全新会话原话：先读库快照再扫盘可以避免并发刚入库的新文件被误判为已删除";
  const s1 = writeClaudeTranscript(claudeRoot, "s1", [quoteA]);
  updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir });
  appendFileSync(s1, toUserJsonlLine(quoteB));

  const store = QuoteCacheStore.open(cacheDir, { busyTimeoutMs: 5_000 });
  const origListFiles = store.listFiles.bind(store);
  let listFilesCalls = 0;
  store.listFiles = () => {
    listFilesCalls += 1;
    // Inject on the initial snapshot read inside runSingleSyncPass, before origListFiles().
    if (listFilesCalls === 1) {
      writeClaudeTranscript(claudeRoot, "s2", [quoteNew]);
      updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir });
    }
    return origListFiles();
  };
  try {
    syncStoreWithRoots(store, [claudeRoot], DEFAULT_OWNER_QUOTE_SHINGLE_K);
  } finally {
    store.close();
  }

  const reader = QuoteCacheStore.open(cacheDir, { busyTimeoutMs: 5_000 });
  try {
    expect(reader.listFiles().size).toBe(2);
    expect(isQuoteMatched(reader, quoteNew)).toBe(true);
  } finally {
    reader.close();
  }
});

it("reconciles under short write lock when >6 optimistic passes keep hitting conflicts", () => {
  const dir = makeTempDir("oq-sync-6pass-reconcile-");
  const claudeRoot = join(dir, "claude");
  const cacheDir = join(dir, "cache");
  const seedQuote = "初始原话：提交代码之前必须先在本地工作目录里确认全部静态门禁都已经通过";
  const freshQuote = "连续六轮冲突原话：即便后台其他连接连续改写同一文件元数据也绝不能漏检新原话";
  const s1 = writeClaudeTranscript(claudeRoot, "s1", [seedQuote]);
  updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir });
  appendFileSync(s1, toUserJsonlLine(freshQuote));

  const dbPath = join(cacheDir, CACHE_DB_FILENAME);
  const store = QuoteCacheStore.open(cacheDir, { busyTimeoutMs: 5_000 });
  const origBeginWrite = store.beginWrite.bind(store);
  let injectedConflicts = 0;
  store.beginWrite = (op): void => {
    injectedConflicts += 1;
    bumpAllFileMtimesInDb(dbPath);
    origBeginWrite(op);
  };
  let syncResult: { readonly files: number; readonly bytesRead: number };
  try {
    syncResult = syncStoreWithRoots(store, [claudeRoot], DEFAULT_OWNER_QUOTE_SHINGLE_K);
  } finally {
    store.close();
  }

  expect(injectedConflicts).toBeGreaterThan(6);
  expect(syncResult.files).toBe(1);
  expect(syncResult.bytesRead).toBeGreaterThan(0);
  const reader = QuoteCacheStore.open(cacheDir, { busyTimeoutMs: 5_000 });
  try {
    expect(isQuoteMatched(reader, `复述：${freshQuote}`)).toBe(true);
  } finally {
    reader.close();
  }
});

it("fails closed with SQLITE_BUSY when >6 passes leave more files than fallback lock budget", () => {
  const dir = makeTempDir("oq-sync-6pass-failclosed-");
  const claudeRoot = join(dir, "claude");
  const cacheDir = join(dir, "cache");
  const filePaths = [...Array(10).keys()].map((idx) =>
    writeClaudeTranscript(claudeRoot, `s${String(idx)}`, [
      `第${String(idx)}份初始记录：所有需要对外发送的接口请求都必须先经过本地只读检查`,
    ]),
  );
  updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir });
  filePaths.forEach((fp, idx) => {
    appendFileSync(
      fp,
      toUserJsonlLine(`第${String(idx)}份追加原话：超出兜底短锁上限时必须立即拦截报错绝不能静默跳过`),
    );
  });

  const dbPath = join(cacheDir, CACHE_DB_FILENAME);
  const store = QuoteCacheStore.open(cacheDir, { busyTimeoutMs: 5_000 });
  const origBeginWrite = store.beginWrite.bind(store);
  store.beginWrite = (op): void => {
    bumpAllFileMtimesInDb(dbPath);
    origBeginWrite(op);
  };
  let caught: unknown;
  try {
    syncStoreWithRoots(store, [claudeRoot], DEFAULT_OWNER_QUOTE_SHINGLE_K);
  } catch (err: unknown) {
    caught = err;
  } finally {
    store.close();
  }

  expect(caught).toBeInstanceOf(OwnerQuoteCacheError);
  if (!(caught instanceof OwnerQuoteCacheError)) {
    throw new Error("Expected fail-closed OwnerQuoteCacheError");
  }
  expect({
    code: caught.code,
    fsCode: caught.fsCode,
    hasHolder: caught.lockHolder !== null,
  }).toEqual({ code: "cache_io_error", fsCode: "SQLITE_BUSY", hasHolder: true });
});

it("prunes multiple disappeared files in merged 4-file micro-batches and yields between batches", () => {
  const dir = makeTempDir("oq-sync-prune-batches-");
  const claudeRoot = join(dir, "claude");
  const cacheDir = join(dir, "cache");
  const keptQuote = "保留下来的第零份原话：清理旧会话文件时绝对不能误删仍在磁盘上的有效对话";
  const deletedQuote = "已被删除的第五份原话：删除会话文件之后微批清理应当彻底清掉对应的倒排索引";
  const createdPaths = [...Array(10).keys()].map((idx) => {
    const quote =
      idx === 0
        ? keptQuote
        : idx === 5
          ? deletedQuote
          : `第${String(idx)}份待清理原话：大批量删除旧文件时必须拆成小事务并在批次之间主动让出写锁`;
    return writeClaudeTranscript(claudeRoot, `p${String(idx)}`, [quote]);
  });
  updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir });
  for (const target of createdPaths.slice(1)) rmSync(target, { force: true });

  const waiterPath = join(
    cacheDir,
    `.${CACHE_DB_FILENAME}.holder.999999999.dead0001.1`,
  );

  const store = QuoteCacheStore.open(cacheDir, { busyTimeoutMs: 5_000 });
  const origBeginWrite = store.beginWrite.bind(store);
  const origCommitWrite = store.commitWrite.bind(store);
  const remainingAfterEachCommit: number[] = [];
  let waiterExistedBeforeSecondBatch: boolean | null = null;
  store.beginWrite = (op): void => {
    if (remainingAfterEachCommit.length === 1) {
      waiterExistedBeforeSecondBatch = existsSync(waiterPath);
    }
    origBeginWrite(op);
  };
  store.commitWrite = (opts): void => {
    origCommitWrite(opts);
    remainingAfterEachCommit.push(store.listFiles().size);
    if (remainingAfterEachCommit.length === 1) {
      writeFileSync(waiterPath, "", { mode: 0o600 });
    }
  };
  try {
    expect(syncStoreWithRoots(store, [claudeRoot], DEFAULT_OWNER_QUOTE_SHINGLE_K).files).toBe(1);
  } finally {
    rmSync(waiterPath, { force: true });
    store.close();
  }

  expect(waiterExistedBeforeSecondBatch).toBe(false);
  expect(remainingAfterEachCommit).toEqual([6, 2, 1]);
  expect(
    checkTextAgainstOwnerQuoteCache({ roots: [claudeRoot], cacheDir, text: keptQuote }).matched,
  ).toBe(true);
  expect(
    checkTextAgainstOwnerQuoteCache({ roots: [claudeRoot], cacheDir, text: deletedQuote }).matched,
  ).toBe(false);
});
