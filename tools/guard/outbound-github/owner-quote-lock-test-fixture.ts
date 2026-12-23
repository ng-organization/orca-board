// #804 验收预写共用夹具：原话库「长时间更新」「占锁」两类子进程，加上只看外部表现的判定小工具。
//
// 只碰外面看得到的东西，不假定工人选哪种根治做法（换日志模式、分批短事务、只让一个进程更新都行）：
//   - 原话库公开接口（@orca-board/leak-scan）和子进程的退出、输出；
//   - 一个真去冷建大批量合成对话的更新子进程（本工具链进程）；
//   - 一个直接用 node:sqlite 独占库文件的外部子进程（不是本工具链的进程）；
//   - 库文件此刻能不能拿到写锁：只用来对齐时机（保证旧代码上查询一定撞在长写事务里、冻住更新进程时它确实拿着锁），
//     不拿来判对错。
// 要把更新子进程停在哪一步，由子进程自己到点停下（见 UpdaterSyncPoint），父进程不轮询碰运气。
// 对话全是编的，放在系统临时目录下。判报错内容、泄露、权限的小工具在 owner-quote-lock-check-test-fixture.ts。
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { vi } from "vitest";

const LEAK_SCAN_ENTRY = pathToFileURL(resolve(import.meta.dirname, "../../../packages/leak-scan/src/index.ts")).href;
/** 原话库库文件在缓存目录下的文件名。 */
export const QUOTE_DB_FILENAME = "owner-quote.sqlite";
/** 并发长更新期间查询方的等锁上限（远小于默认 60 秒）。 */
export const CONCURRENT_QUERY_BUSY_MS = 1_000;
/** 锁被一直占着时查询方的等锁上限（让测试快速撞上超时）。 */
export const LOCKED_QUERY_BUSY_MS = 300;
const SUSTAINED_LOCK_MS = 150;
const START_FALLBACK_MS = 2_000;
const STOPPED_CONFIRM_MS = 2_000;
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

/** 合成的交办人原话和干净文字（全是编的）。 */
export const SYNTH = {
  seedQuote: "看板的泳道标题栏要能拖动调整顺序，拖完以后自动保存，下次打开时还按调整后的顺序排列",
  bulkQuote: "合并队列卡住超过十分钟就在看板顶部亮一条黄色横条，点开以后能看到是哪一个检查一直没跑完",
  freshQuote: "归档的工单默认不在列表里显示，只有在搜索框里勾选包含归档以后才一起列出来并用浅灰色标出",
  cleanText: "这次只调整了导出脚本里的列名映射，顺手补了两条单元测试，本地跑过一遍都是绿的",
} as const;
export const SEED_SESSION = "6f2d9a14-3c7b-4e58-9a01-b4c8e2f7d360";
export const FRESH_SESSION = "b3e81c57-0d24-4f9a-8e6b-2c7d5a1f9e04";

function claudeOwnerLine(text: string): string {
  return `${JSON.stringify({ type: "user", cwd: "/tmp/sample-repo", message: { role: "user", content: text } })}\n`;
}

/** 在 <claudeRoot>/projects/<项目>/<会话>.jsonl 写一份只含交办人发言的合成对话。 */
export function writeClaudeTranscript(claudeRoot: string, project: string, session: string, quotes: readonly string[]): void {
  const filePath = join(claudeRoot, "projects", project, `${session}.jsonl`);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, quotes.map(claudeOwnerLine).join(""), "utf8");
}

function bulkSentence(file: number, line: number): string {
  return `第${String(file)}批第${String(line)}条合成记录：把泳道 lane${String(file)} 的卡片 card${String(line)} 移到列 col${String((file + line) % 7)} 再给字段 f${String(file * 53 + line)} 补默认值 alpha${String(file)} beta${String(line)} gamma${String(file + line)} delta${String(file * line)}`;
}

/** 写一大批合成对话（每份 50 句）；正中间那份夹一句 SYNTH.bulkQuote。冷建它们要持续好几秒。 */
export function writeBulkCorpus(claudeRoot: string, files: number): void {
  const quoteFile = Math.floor(files / 2);
  for (let f = 0; f < files; f += 1) {
    const lines = [...Array(50).keys()].map((i) => (f === quoteFile && i === 25 ? SYNTH.bulkQuote : bulkSentence(f, i)));
    const session = `${f.toString(16).padStart(8, "0")}-5a5a-4b4b-8c8c-${f.toString(16).padStart(12, "0")}`;
    writeClaudeTranscript(claudeRoot, `-tmp-bulk-${String(f % 20)}`, session, lines);
  }
}

/** 删掉 writeBulkCorpus 摆的那批合成对话（放锁后复查时不用再把它们整批建一遍）。 */
export function removeBulkCorpus(claudeRoot: string): void {
  const projects = join(claudeRoot, "projects");
  for (const name of readdirSync(projects)) {
    if (name.startsWith("-tmp-bulk-")) rmSync(join(projects, name), { recursive: true, force: true });
  }
}

export interface LockWorkspace {
  readonly root: string;
  readonly claudeRoot: string;
  readonly cacheDir: string;
  readonly dbPath: string;
}

/** 临时目录下造一套：一份含 SYNTH.seedQuote 的对话、空缓存目录。 */
export function createLockWorkspace(): LockWorkspace {
  const root = mkdtempSync(join(tmpdir(), "oq804-"));
  const claudeRoot = join(root, "claude-home");
  const cacheDir = join(root, "cache");
  writeClaudeTranscript(claudeRoot, "-tmp-sample-repo", SEED_SESSION, [SYNTH.seedQuote]);
  return { root, claudeRoot, cacheDir, dbPath: join(cacheDir, QUOTE_DB_FILENAME) };
}

export function removeLockWorkspace(ws: LockWorkspace | undefined): void {
  if (ws !== undefined) rmSync(ws.root, { recursive: true, force: true });
}

interface TrackedChild {
  readonly child: ChildProcess;
  readonly pid: number;
  readonly lines: string[];
  readonly exited: Promise<void>;
}

const trackedChildren: TrackedChild[] = [];

function startNodeChild(script: string, args: readonly string[], env: Readonly<Record<string, string | undefined>>): TrackedChild {
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, ...args], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (child.pid === undefined) throw new Error("子进程没起来");
  const lines: string[] = [];
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => lines.push(...chunk.split("\n").filter((l) => l.length > 0)));
  child.stderr.resume();
  const exited = new Promise<void>((done) => {
    child.once("exit", () => {
      done();
    });
  });
  const tracked: TrackedChild = { child, pid: child.pid, lines, exited };
  trackedChildren.push(tracked);
  return tracked;
}

function waitForLine(tracked: TrackedChild, line: string): Promise<void> {
  if (tracked.lines.includes(line)) return Promise.resolve();
  return new Promise((done, fail) => {
    const onData = (): void => {
      if (tracked.lines.includes(line)) cleanup(done);
    };
    const onExit = (): void => {
      cleanup(() => {
        fail(new Error(`子进程没打印「${line}」就退出了`));
      });
    };
    const cleanup = (next: () => void): void => {
      tracked.child.stdout?.off("data", onData);
      tracked.child.off("exit", onExit);
      next();
    };
    tracked.child.stdout?.on("data", onData);
    tracked.child.once("exit", onExit);
  });
}

/** 收掉本文件起过的全部子进程（冻住的也能收）。 */
export async function stopAllLockChildren(): Promise<void> {
  const all = trackedChildren.splice(0);
  for (const t of all) {
    if (t.child.exitCode === null && t.child.signalCode === null) t.child.kill("SIGKILL");
  }
  await Promise.all(all.map((t) => t.exited));
}

/**
 * 更新子进程的同步点，都落在它第一个 BEGIN IMMEDIATE 写事务上：
 *   - `lock-acquired`：BEGIN IMMEDIATE 真正拿到写锁之后、返回给调用方之前停住（写锁在手，调用方还没机会做拿锁后的登记）；
 *   - `before-commit`：这个写事务 COMMIT 之前停住（登记完、事务进行中）；
 *   - `queued`：发 BEGIN IMMEDIATE 之前报到，不停住，接着照默认等锁上限真的去排队等锁。
 * 库要先建好（updateOwnerQuoteCache 跑过一遍）再起子进程：建好的库打开时不写，第一个写事务就是「更新」那一步；
 * 没建好的库第一个写事务会是初始化。
 */
export type UpdaterSyncPoint = "lock-acquired" | "before-commit" | "queued";

const SYNC_POINT_LINE = "sync-point";

// 同步点只在子进程里包一层 DatabaseSync.prototype.exec，不用给生产代码加钩子。
// 报到用 writeSync：停住之前这一行一定已经写进管道。
const UPDATER_SCRIPT = `
import { writeSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
const a = JSON.parse(process.argv[2]);
const report = () => writeSync(1, "${SYNC_POINT_LINE}\\n");
const stopSelf = () => { report(); process.kill(process.pid, "SIGSTOP"); };
if (typeof a.syncPoint === "string") {
  const realExec = DatabaseSync.prototype.exec;
  let writeTxDb = null;
  let reached = false;
  DatabaseSync.prototype.exec = function (sql) {
    const beginsWrite = /^\\s*BEGIN\\s+IMMEDIATE\\b/iu.test(sql);
    const here = (point, hit) => !reached && a.syncPoint === point && hit && (reached = true);
    if (here("queued", beginsWrite)) report();
    if (here("before-commit", writeTxDb === this && /^\\s*COMMIT\\b/iu.test(sql))) stopSelf();
    realExec.call(this, sql);
    if (beginsWrite) writeTxDb = this;
    if (here("lock-acquired", beginsWrite)) stopSelf();
  };
}
const m = await import(process.argv[1]);
const env = process.env;
const opts = typeof a.cacheDir === "string"
  ? { roots: a.roots, cacheDir: a.cacheDir }
  : { roots: m.resolveDefaultOwnerQuoteRoots(env), cacheDir: m.resolveDefaultOwnerQuoteCacheDir(env), excludeFile: m.resolveDefaultOwnerQuoteExcludeFile(env) };
process.stdout.write("ready\\n");
m.updateOwnerQuoteCache(opts);
process.stdout.write("done\\n");
`;

export interface UpdaterChild {
  readonly pid: number;
  readonly child: ChildProcess;
  readonly ready: Promise<void>;
  readonly isDone: () => boolean;
  /** 等它报到同步点；没到同步点就跑完或退出则失败。 */
  readonly waitForSyncPoint: () => Promise<void>;
}

/**
 * 起一个本工具链的更新子进程：调 updateOwnerQuoteCache（默认等锁上限）把对话冷建进原话库。
 * 给了 roots/cacheDir 就用给的；不给就照替身的默认规则从 env 里找（HOME、XDG_DATA_HOME、XDG_CACHE_HOME）。
 * 给了 syncPoint 就在那一步停住或报到。
 */
export function startUpdater(params: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly roots?: readonly string[];
  readonly cacheDir?: string;
  readonly syncPoint?: UpdaterSyncPoint;
}): UpdaterChild {
  const target = params.cacheDir !== undefined ? { roots: params.roots ?? [], cacheDir: params.cacheDir } : {};
  const spec = { ...target, syncPoint: params.syncPoint };
  const t = startNodeChild(UPDATER_SCRIPT, [LEAK_SCAN_ENTRY, JSON.stringify(spec)], params.env);
  return {
    pid: t.pid,
    child: t.child,
    ready: waitForLine(t, "ready"),
    isDone: () => t.lines.includes("done"),
    waitForSyncPoint: () => waitForLine(t, SYNC_POINT_LINE),
  };
}

const FOREIGN_LOCKER_SCRIPT = `
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.argv[1]);
if (process.argv[2] === "exclusive") db.exec("PRAGMA locking_mode = EXCLUSIVE;");
db.exec(process.argv[2] === "exclusive" ? "BEGIN EXCLUSIVE;" : "BEGIN IMMEDIATE;");
db.prepare("SELECT count(*) AS n FROM sqlite_master").get();
process.stdout.write("locked\\n");
process.stdin.resume();
process.stdin.on("end", () => { db.exec("ROLLBACK;"); db.close(); process.exit(0); });
`;

export interface ForeignLock {
  readonly release: () => Promise<void>;
}

async function holdForeignLock(dbPath: string, mode: "exclusive" | "write"): Promise<ForeignLock> {
  const t = startNodeChild(FOREIGN_LOCKER_SCRIPT, [dbPath, mode], { PATH: process.env["PATH"] });
  await waitForLine(t, "locked");
  return {
    release: async () => {
      t.child.stdin?.end();
      await t.exited;
    },
  };
}

/**
 * 起一个不属于本工具链的外部子进程，直接用 node:sqlite 对库文件 BEGIN EXCLUSIVE 并一直拿着
 * （另设独占锁模式，不管库是哪种日志模式，别的进程都读写不了）。返回放锁函数。
 */
export function holdForeignExclusiveLock(dbPath: string): Promise<ForeignLock> {
  return holdForeignLock(dbPath, "exclusive");
}

/**
 * 同上，但只用 BEGIN IMMEDIATE 占写锁：别的进程照常能打开、能读，要写时才排队等锁
 * （独占锁会把别的进程挡在打开那一步，走不到排队）。
 */
export function holdForeignWriteLock(dbPath: string): Promise<ForeignLock> {
  return holdForeignLock(dbPath, "write");
}

function isSqliteLockError(err: unknown): boolean {
  if (!(err instanceof Error) || !("errcode" in err) || typeof err.errcode !== "number") return false;
  const primary = err.errcode & 0xff;
  return primary === SQLITE_BUSY || primary === SQLITE_LOCKED;
}

/** 另开一条连接试拿写锁、最多等 waitMs：拿不到就说明此刻有别的进程拿着写锁。 */
function isWriteLockHeld(dbPath: string, waitMs: number): boolean {
  if (!existsSync(dbPath)) return false;
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`PRAGMA busy_timeout = ${String(waitMs)};`);
    try {
      db.exec("BEGIN IMMEDIATE;");
    } catch (err: unknown) {
      if (isSqliteLockError(err)) return true;
      throw err;
    }
    db.exec("ROLLBACK;");
    return false;
  } finally {
    db.close();
  }
}

/**
 * 等更新子进程真正进入长写事务再返回：写锁被连续占住 150 毫秒以上（旧代码一定走这条，保证随后的短等锁查询撞锁）。
 * 新做法不长时间占锁时，更新开跑 2 秒后（或已跑完）也返回，让查询在更新进行中发出。
 */
export async function waitForLongUpdateInFlight(updater: UpdaterChild, dbPath: string): Promise<void> {
  await updater.ready;
  const startedAt = Date.now();
  await vi.waitFor(
    () => {
      if (updater.isDone() || Date.now() - startedAt >= START_FALLBACK_MS) return;
      if (isWriteLockHeld(dbPath, SUSTAINED_LOCK_MS)) return;
      throw new Error("更新子进程还没进入长写事务");
    },
    { timeout: START_FALLBACK_MS + 3_000, interval: 5 },
  );
}

function isProcessStopped(pid: number): boolean {
  const ps = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
  return ps.status === 0 && ps.stdout.trim().startsWith("T");
}

/**
 * 等更新子进程在它的同步点（`lock-acquired` 或 `before-commit`）自己停住；
 * 确认它真的停了、写锁也真的还被占着才返回，夹具自己失灵时直接报错，不会假绿。
 */
export async function freezeUpdaterHoldingWriteLock(updater: UpdaterChild, dbPath: string): Promise<void> {
  await updater.waitForSyncPoint();
  await vi.waitFor(
    () => {
      if (!isProcessStopped(updater.pid)) throw new Error("更新子进程报到了同步点，却没停住");
    },
    { timeout: STOPPED_CONFIRM_MS, interval: 5 },
  );
  if (!isWriteLockHeld(dbPath, 0)) throw new Error("更新子进程停住了，写锁却没被占着");
}
