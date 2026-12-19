// #804 验收预写（标准 3、标准 4）：原话库真被别的进程一直占着、查不了时，照旧 fail-closed，报错说清是谁占着锁；
// 权限、不误删活库的规矩不放松。
//
// 两种占锁：
//   - 场景 A（本工具链进程占锁）：起子进程调 updateOwnerQuoteCache 冷建一批合成对话，趁它拿着写锁时 SIGSTOP 冻住，
//     模拟本工具链的更新进程卡住不放锁。冻住后再摆一份含新原话的对话，本进程用 300 毫秒等锁上限查这句新原话：
//     要么照样查完并检出（说明新做法查询根本不用等这把锁），要么抛 OwnerQuoteCacheError（cache_io_error，带
//     SQLITE_BUSY/SQLITE_LOCKED），且 formatSafeOwnerQuoteError 的中文报错点名占锁进程 `pid=<号>` 和它在做的操作。
//   - 场景 B（未知外部进程占锁）：外部子进程直接用 node:sqlite 对库文件 BEGIN EXCLUSIVE（另设独占锁模式，
//     不管哪种日志模式都读写不了），查询必须抛错，报错保留 SQLITE_BUSY/SQLITE_LOCKED 并说明占锁者没登记到本工具链。
// 报错一律不许带临时目录、本机家目录、用户名、机器名、会话号、原话；漏了只报类别，不把原文打进输出。
// 对话全是编的，不读本机真实对话和缓存。
import { afterEach, expect, it } from "vitest";
import {
  OwnerQuoteCacheError,
  checkTextAgainstOwnerQuoteCache,
  updateOwnerQuoteCache,
} from "@orca-board/leak-scan";
import { formatSafeOwnerQuoteError } from "../owner-quote/owner-quote-guard.ts";
import {
  OPERATION_RE,
  SQLITE_LOCK_CODE_RE,
  UNREGISTERED_HOLDER_RE,
  holderPidRe,
  inodeOf,
  leakedCategories,
  redactSensitive,
  workspaceSecrets,
  wrongModes,
} from "./owner-quote-lock-check-test-fixture.ts";
import {
  FRESH_SESSION,
  LOCKED_QUERY_BUSY_MS,
  SYNTH,
  createLockWorkspace,
  freezeUpdaterHoldingWriteLock,
  holdForeignExclusiveLock,
  removeBulkCorpus,
  removeLockWorkspace,
  startUpdater,
  stopAllLockChildren,
  writeBulkCorpus,
  writeClaudeTranscript,
  type LockWorkspace,
} from "./owner-quote-lock-test-fixture.ts";

const BULK_FILES = 300;

let ws: LockWorkspace | undefined;

afterEach(async () => {
  await stopAllLockChildren();
  removeLockWorkspace(ws);
  ws = undefined;
});

/** 建好一份含 SYNTH.seedQuote 的原话库；bulkFiles > 0 时再摆一批没建过的合成对话。 */
function preparedWorkspace(bulkFiles: number): LockWorkspace {
  const w = createLockWorkspace();
  ws = w;
  updateOwnerQuoteCache({ roots: [w.claudeRoot], cacheDir: w.cacheDir });
  if (bulkFiles > 0) writeBulkCorpus(w.claudeRoot, bulkFiles);
  return w;
}

/** 起本工具链的更新子进程冷建那批对话，趁它拿着写锁冻住；返回它的进程号。 */
async function frozenToolchainHolder(w: LockWorkspace): Promise<number> {
  const updater = startUpdater({ env: { PATH: process.env["PATH"] }, roots: [w.claudeRoot], cacheDir: w.cacheDir });
  await freezeUpdaterHoldingWriteLock(updater, w.dbPath);
  return updater.pid;
}

type Query = { readonly kind: "answered"; readonly matched: boolean } | { readonly kind: "threw"; readonly err: unknown };

function queryWithShortWait(w: LockWorkspace, text: string): Query {
  try {
    const res = checkTextAgainstOwnerQuoteCache({
      roots: [w.claudeRoot],
      cacheDir: w.cacheDir,
      text,
      busyTimeoutMs: LOCKED_QUERY_BUSY_MS,
    });
    return { kind: "answered", matched: res.matched };
  } catch (err: unknown) {
    return { kind: "threw", err };
  }
}

/** 抛出的错误外面看得到的样子：错误类型与代码、格式化后的中文报错里有什么。 */
function describeLockError(err: unknown, w: LockWorkspace, holderPid: number | null): Record<string, unknown> {
  const message = formatSafeOwnerQuoteError(err, "发");
  return {
    kind: "threw",
    isOwnerQuoteCacheError: err instanceof OwnerQuoteCacheError,
    code: err instanceof OwnerQuoteCacheError ? err.code : null,
    errorKeepsSqliteCode: err instanceof Error && SQLITE_LOCK_CODE_RE.test(err.message),
    messageKeepsSqliteCode: SQLITE_LOCK_CODE_RE.test(message),
    ...(holderPid !== null
      ? { namesHolderPid: holderPidRe(holderPid).test(message), namesOperation: OPERATION_RE.test(message) }
      : { saysHolderUnregistered: UNREGISTERED_HOLDER_RE.test(message) }),
    leaks: leakedCategories(message, workspaceSecrets(w.root)),
  };
}

const THREW_LOCK_ERROR = {
  kind: "threw",
  isOwnerQuoteCacheError: true,
  code: "cache_io_error",
  errorKeepsSqliteCode: true,
  messageKeepsSqliteCode: true,
  leaks: [],
} as const;

function hintOf(q: Query, w: LockWorkspace): string {
  return q.kind === "threw" ? redactSensitive(formatSafeOwnerQuoteError(q.err, "发"), workspaceSecrets(w.root)) : "查询没抛错";
}

it("标准 3（场景 A）：本工具链更新进程拿着锁卡住不放，短等锁查新原话：查不了就抛 SQLITE_BUSY，中文报错点名占锁者 pid=<号> 和操作、不泄露路径与原话", async () => {
  const w = preparedWorkspace(BULK_FILES);
  const holderPid = await frozenToolchainHolder(w);
  writeClaudeTranscript(w.claudeRoot, "-tmp-sample-repo", FRESH_SESSION, [SYNTH.freshQuote]);
  const q = queryWithShortWait(w, `按要求：${SYNTH.freshQuote}。`);
  const verdict = q.kind === "answered" ? q : describeLockError(q.err, w, holderPid);
  // 两种允许的结果里含有实际结果即算过（失败时 Received 一栏是允许的结果、Expected 一栏是实际结果）。
  expect(
    [{ kind: "answered", matched: true }, { ...THREW_LOCK_ERROR, namesHolderPid: true, namesOperation: true }],
    hintOf(q, w),
  ).toContainEqual(verdict);
});

it("标准 3（场景 B）：未知外部进程直接 BEGIN EXCLUSIVE 占着库，短等锁查询照旧抛 SQLITE_BUSY，中文报错说明占锁者没登记到本工具链、不泄露路径与原话", async () => {
  const w = preparedWorkspace(0);
  const lock = await holdForeignExclusiveLock(w.dbPath);
  const q = queryWithShortWait(w, SYNTH.cleanText);
  await lock.release();
  const verdict = q.kind === "answered" ? q : describeLockError(q.err, w, null);
  expect(verdict, hintOf(q, w)).toEqual({ ...THREW_LOCK_ERROR, saysHolderUnregistered: true });
});

it("标准 4：本工具链进程占锁期间缓存目录 0700、库文件及全部附属、锁与占锁记录文件 0600；撞锁不删活库，放锁后原话照样检出", async () => {
  const w = preparedWorkspace(BULK_FILES);
  const inodeBefore = inodeOf(w.dbPath);
  await frozenToolchainHolder(w);
  const modesWhileHeld = wrongModes(w.cacheDir);
  queryWithShortWait(w, SYNTH.cleanText);
  const inodeWhileHeld = inodeOf(w.dbPath);
  await stopAllLockChildren();
  removeBulkCorpus(w.claudeRoot);
  const after = checkTextAgainstOwnerQuoteCache({ roots: [w.claudeRoot], cacheDir: w.cacheDir, text: `按要求：${SYNTH.seedQuote}。` });
  expect({
    modesWhileHeld,
    modesAfter: wrongModes(w.cacheDir),
    liveDbKeptWhileHeld: inodeWhileHeld === inodeBefore,
    liveDbKeptAfter: inodeOf(w.dbPath) === inodeBefore,
    seedQuoteStillMatched: after.matched,
  }).toEqual({
    modesWhileHeld: {},
    modesAfter: {},
    liveDbKeptWhileHeld: true,
    liveDbKeptAfter: true,
    seedQuoteStillMatched: true,
  });
});

it("标准 4：外部进程 BEGIN EXCLUSIVE 占锁撞上 SQLITE_BUSY 时不删活库，放锁后原话照样检出、权限不变", async () => {
  const w = preparedWorkspace(0);
  const inodeBefore = inodeOf(w.dbPath);
  const lock = await holdForeignExclusiveLock(w.dbPath);
  const q = queryWithShortWait(w, SYNTH.cleanText);
  const inodeWhileHeld = inodeOf(w.dbPath);
  await lock.release();
  const after = checkTextAgainstOwnerQuoteCache({ roots: [w.claudeRoot], cacheDir: w.cacheDir, text: `按要求：${SYNTH.seedQuote}。` });
  expect({
    blocked: q.kind === "threw",
    liveDbKeptWhileHeld: inodeWhileHeld === inodeBefore,
    liveDbKeptAfter: inodeOf(w.dbPath) === inodeBefore,
    seedQuoteStillMatched: after.matched,
    modesAfter: wrongModes(w.cacheDir),
  }).toEqual({
    blocked: true,
    liveDbKeptWhileHeld: true,
    liveDbKeptAfter: true,
    seedQuoteStillMatched: true,
    modesAfter: {},
  });
});
