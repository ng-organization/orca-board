// 原话库真被别的进程一直占着、查不了时，照旧 fail-closed，报错说清是谁占着锁、不冤枉别人；权限、不误删活库的规矩不放松。
// 测试名里「标准 N」是 #804 的验收标准，「占锁登记标准 N」是 #1150 的。
//
// 占锁的进程有两种：
//   - 本工具链进程：起子进程调 updateOwnerQuoteCache 更新一批合成对话，让它在自己的同步点停住（SIGSTOP），
//     模拟更新进程卡住不放锁。停点有两个：「刚拿到写锁、还没机会做拿锁后的登记」和「登记完、事务进行中」。
//   - 外部进程：直接用 node:sqlite 对库文件 BEGIN EXCLUSIVE（谁都读写不了）或 BEGIN IMMEDIATE（只占写锁，别人能读、要写就排队）。
// 占住以后再摆一份含新原话的对话，本进程用 300 毫秒等锁上限查，必须抛 OwnerQuoteCacheError（cache_io_error，带
// SQLITE_BUSY/SQLITE_LOCKED）；只看 formatSafeOwnerQuoteError 的中文报错点了谁的号、有没有保留「外部或未登记」的可能，
// 不管登记写在哪、什么格式。排队的都是真的在等锁的更新子进程。
// 报错一律不许带临时目录、本机家目录、用户名、机器名、会话号、原话；漏了只报类别，不把原文打进输出。
// 对话全是编的，不读本机真实对话和缓存。
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  OwnerQuoteCacheError,
  checkTextAgainstOwnerQuoteCache,
  updateOwnerQuoteCache,
} from "@orca-board/leak-scan";
import { formatSafeOwnerQuoteError } from "../owner-quote/owner-quote-guard.ts";
import {
  SQLITE_LOCK_CODE_RE,
  UNREGISTERED_HOLDER_RE,
  UPDATE_OPERATION_RE,
  holderPidRe,
  inodeOf,
  leakedCategories,
  mentionedProcesses,
  redactSensitive,
  workspaceSecrets,
  wrongModes,
} from "./owner-quote-lock-check-test-fixture.ts";
import {
  FRESH_SESSION,
  LOCKED_QUERY_BUSY_MS,
  QUOTE_DB_FILENAME,
  SYNTH,
  createLockWorkspace,
  freezeUpdaterHoldingWriteLock,
  holdForeignExclusiveLock,
  holdForeignWriteLock,
  removeBulkCorpus,
  removeLockWorkspace,
  startUpdater,
  stopAllLockChildren,
  writeBulkCorpus,
  writeClaudeTranscript,
  type LockWorkspace,
  type UpdaterChild,
  type UpdaterSyncPoint,
} from "./owner-quote-lock-test-fixture.ts";

// 比一批写事务（32 份）多几份：停在第一批时后面还有活没干完。停在哪由同步点定，不靠堆大批量对话拖长占锁时间。
const BULK_FILES = 40;

/** 本工具链占锁进程的两个停点。 */
const HOLDER_STOPS = [
  { standard: "占锁登记标准 1", where: "已拿到写锁、还没写完占锁登记", syncPoint: "lock-acquired" },
  { standard: "占锁登记标准 2", where: "登记完、事务进行中", syncPoint: "before-commit" },
] as const;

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

function startWorkspaceUpdater(w: LockWorkspace, syncPoint: UpdaterSyncPoint): UpdaterChild {
  return startUpdater({ env: { PATH: process.env["PATH"] }, roots: [w.claudeRoot], cacheDir: w.cacheDir, syncPoint });
}

/** 起本工具链的更新子进程，让它拿着写锁停在指定的同步点；返回它的进程号。 */
async function frozenToolchainHolder(w: LockWorkspace, syncPoint: "lock-acquired" | "before-commit"): Promise<number> {
  const updater = startWorkspaceUpdater(w, syncPoint);
  await freezeUpdaterHoldingWriteLock(updater, w.dbPath);
  return updater.pid;
}

/** 写锁已被别人占着时，再起一个本工具链的更新子进程真的去排队等锁；返回它的进程号。 */
async function queuedToolchainWaiter(w: LockWorkspace): Promise<number> {
  const updater = startWorkspaceUpdater(w, "queued");
  await updater.waitForSyncPoint();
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

/** 查一句刚说的新原话：本进程得先把它写进原话库，所以一定要等写锁。 */
function queryFreshQuote(w: LockWorkspace): Query {
  writeClaudeTranscript(w.claudeRoot, "-tmp-sample-repo", FRESH_SESSION, [SYNTH.freshQuote]);
  return queryWithShortWait(w, `按要求：${SYNTH.freshQuote}。`);
}

/**
 * 查询结果外面看得到的样子：错误类型与代码、中文报错里有什么。
 * processes 是要看报错有没有点到的进程；查询进程自己每次都看。
 */
function describeQuery(q: Query, w: LockWorkspace, processes: Readonly<Record<string, number>> = {}): Record<string, unknown> {
  if (q.kind === "answered") return q;
  const { err } = q;
  const message = formatSafeOwnerQuoteError(err, "发");
  const holderPid = processes["占锁者"];
  return {
    kind: "threw",
    isOwnerQuoteCacheError: err instanceof OwnerQuoteCacheError,
    code: err instanceof OwnerQuoteCacheError ? err.code : null,
    errorKeepsSqliteCode: err instanceof Error && SQLITE_LOCK_CODE_RE.test(err.message),
    messageKeepsSqliteCode: SQLITE_LOCK_CODE_RE.test(message),
    namesHolderPid: holderPid !== undefined && holderPidRe(holderPid).test(message),
    namesOperation: UPDATE_OPERATION_RE.test(message),
    keepsUnregisteredPossibility: UNREGISTERED_HOLDER_RE.test(message),
    mentioned: mentionedProcesses(message, { ...processes, 查询进程自己: process.pid }),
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

/** 报错点名占锁者的 pid 和操作，没点到别的进程。 */
const BLAMES_HOLDER = { ...THREW_LOCK_ERROR, namesHolderPid: true, namesOperation: true, mentioned: ["占锁者"] } as const;
/** 报错说占锁者没登记到本工具链（或保留这种可能），没点到不该点的进程。 */
const BLAMES_UNREGISTERED = { ...THREW_LOCK_ERROR, keepsUnregisteredPossibility: true, mentioned: [] } as const;

function hintOf(q: Query, w: LockWorkspace): string {
  return q.kind === "threw" ? redactSensitive(formatSafeOwnerQuoteError(q.err, "发"), workspaceSecrets(w.root)) : "查询没抛错";
}

/** 缓存目录里不属于库文件及其附属的条目：占锁登记一类的东西，不管它叫什么。 */
function lockSideFiles(w: LockWorkspace): readonly string[] {
  return readdirSync(w.cacheDir).filter((name) => !name.startsWith(QUOTE_DB_FILENAME));
}

it.each(HOLDER_STOPS)(
  "$standard、标准 3（场景 A）：本工具链更新进程$where 时停住，短等锁查新原话抛 SQLITE_BUSY，中文报错点名占锁者 pid=<号> 和操作、不说成查询进程自己、不泄露路径与原话",
  async ({ syncPoint }) => {
    const w = preparedWorkspace(BULK_FILES);
    const holderPid = await frozenToolchainHolder(w, syncPoint);
    const q = queryFreshQuote(w);
    expect(describeQuery(q, w, { 占锁者: holderPid }), hintOf(q, w)).toMatchObject(BLAMES_HOLDER);
  },
);

it("占锁登记标准 1：本工具链更新进程已拿到写锁、还没写完占锁登记时停住，另有本工具链进程在排队，中文报错里仍有占锁者 pid=<号> 和操作", async () => {
  const w = preparedWorkspace(BULK_FILES);
  const holderPid = await frozenToolchainHolder(w, "lock-acquired");
  await queuedToolchainWaiter(w);
  const q = queryFreshQuote(w);
  expect(describeQuery(q, w, { 占锁者: holderPid }), hintOf(q, w)).toMatchObject(BLAMES_HOLDER);
});

it("占锁登记标准 3：本工具链有登记完整的占锁者、另有本工具链进程在排队，中文报错点名占锁者、不点名排队的", async () => {
  const w = preparedWorkspace(BULK_FILES);
  const holderPid = await frozenToolchainHolder(w, "before-commit");
  const waiterPid = await queuedToolchainWaiter(w);
  const q = queryFreshQuote(w);
  expect(describeQuery(q, w, { 占锁者: holderPid, 排队者: waiterPid }), hintOf(q, w)).toMatchObject({
    ...BLAMES_HOLDER,
    keepsUnregisteredPossibility: false,
  });
});

it("占锁登记标准 3、标准 3（场景 B）：未知外部进程直接 BEGIN EXCLUSIVE 占着库，短等锁查询照旧抛 SQLITE_BUSY，中文报错说明占锁者没登记到本工具链、不泄露路径与原话", async () => {
  const w = preparedWorkspace(0);
  const lock = await holdForeignExclusiveLock(w.dbPath);
  const q = queryWithShortWait(w, SYNTH.cleanText);
  await lock.release();
  expect(describeQuery(q, w), hintOf(q, w)).toMatchObject(BLAMES_UNREGISTERED);
});

it("占锁登记标准 3：外部进程只占着写锁、没有本工具链进程在等，查询进程自己排队等到超时，中文报错说明占锁者没登记到本工具链、不把查询进程自己说成占锁者", async () => {
  const w = preparedWorkspace(0);
  await holdForeignWriteLock(w.dbPath);
  const q = queryFreshQuote(w);
  expect(describeQuery(q, w), hintOf(q, w)).toMatchObject(BLAMES_UNREGISTERED);
});

it("占锁登记标准 3、4：外部进程占着写锁、同时有本工具链进程在排队，中文报错仍保留外部或未登记进程占锁的可能；排队期间缓存目录里的文件权限不放松", async () => {
  const w = preparedWorkspace(BULK_FILES);
  await holdForeignWriteLock(w.dbPath);
  await queuedToolchainWaiter(w);
  const q = queryFreshQuote(w);
  expect({ ...describeQuery(q, w), wrongModes: wrongModes(w.cacheDir) }, hintOf(q, w)).toMatchObject({
    ...BLAMES_UNREGISTERED,
    wrongModes: {},
  });
});

it("占锁登记标准 4：拿到写锁、还没写完占锁登记就被杀掉的进程，之后外部进程占锁时不被点名，它留下的登记被清掉，原话照样检出", async () => {
  const w = preparedWorkspace(BULK_FILES);
  const sideFilesBefore = lockSideFiles(w);
  const deadPid = await frozenToolchainHolder(w, "lock-acquired");
  await stopAllLockChildren();
  const lock = await holdForeignWriteLock(w.dbPath);
  const q = queryFreshQuote(w);
  const blocked = describeQuery(q, w, { 已死的占锁者: deadPid });
  await lock.release();
  const after = queryFreshQuote(w);
  expect({ blocked, after, sideFilesAfter: lockSideFiles(w) }, hintOf(q, w)).toMatchObject({
    blocked: BLAMES_UNREGISTERED,
    after: { kind: "answered", matched: true },
    sideFilesAfter: sideFilesBefore,
  });
});

it("占锁登记标准 4：旧版本进程（还活着）留下的空登记文件不让查询报错，外部进程占锁时也不因此断言占锁者是它", async () => {
  const w = preparedWorkspace(0);
  // 旧版本的两种登记文件名；空文件表示那个进程还在排队，或刚拿到锁没来得及登记。
  const livePid = String(process.ppid);
  for (const suffix of [`${livePid}.1`, `${livePid}.0a1b2c3d.1`]) {
    writeFileSync(join(w.cacheDir, `.${QUOTE_DB_FILENAME}.holder.${suffix}`), "", { mode: 0o600 });
  }
  const lock = await holdForeignWriteLock(w.dbPath);
  const q = queryFreshQuote(w);
  const blocked = describeQuery(q, w);
  await lock.release();
  expect({ blocked, after: queryFreshQuote(w) }, hintOf(q, w)).toMatchObject({
    blocked: BLAMES_UNREGISTERED,
    after: { kind: "answered", matched: true },
  });
});

it.each(HOLDER_STOPS)(
  "占锁登记标准 4、标准 4：本工具链进程$where 时停住，缓存目录 0700、库文件及全部附属、锁与占锁记录文件 0600；撞锁不删活库，放锁后原话照样检出",
  async ({ syncPoint }) => {
    const w = preparedWorkspace(BULK_FILES);
    const inodeBefore = inodeOf(w.dbPath);
    await frozenToolchainHolder(w, syncPoint);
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
  },
);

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
