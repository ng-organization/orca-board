// #804 验收预写（标准 2）：一个子进程长时间冷建原话库期间，另一个进程用短等锁上限查原话库，不被 SQLITE_BUSY 误拦。
//
// 复现办法：先把一份含合成原话的对话建进原话库，再摆上一大批合成对话，起子进程调 updateOwnerQuoteCache 冷建它们
// （默认等锁上限）。等它真正进入长写事务（写锁连续被占 150 毫秒以上；新做法不长时间占锁时最多等 2 秒），
// 本进程立刻用 1 秒的等锁上限（远小于默认 60 秒）查原话库。现在的代码整段冷建只开一个写事务，查询等满 1 秒就报 SQLITE_BUSY。
// 只看公开接口的结果：查得完、没报 SQLITE_BUSY、原话照样检出；不管工人用哪种做法。
// 对话全是编的，不读本机真实对话和缓存。
import { afterEach, expect, it } from "vitest";
import {
  checkTextAgainstOwnerQuoteCache,
  openOwnerQuoteCacheSession,
  updateOwnerQuoteCache,
} from "@orca-board/leak-scan";
import {
  CONCURRENT_QUERY_BUSY_MS,
  SYNTH,
  createLockWorkspace,
  removeLockWorkspace,
  startUpdater,
  stopAllLockChildren,
  waitForLongUpdateInFlight,
  writeBulkCorpus,
  type LockWorkspace,
} from "./owner-quote-lock-test-fixture.ts";

const BULK_FILES = 800;

let ws: LockWorkspace | undefined;

afterEach(async () => {
  await stopAllLockChildren();
  removeLockWorkspace(ws);
  ws = undefined;
});

type QueryOutcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

function attempt<T>(fn: () => T): QueryOutcome<T> {
  try {
    return { ok: true, value: fn() };
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** 原话库里先建好含 SYNTH.seedQuote 的对话，再摆上一大批没建过的对话，起子进程冷建，等它进入长写事务。 */
async function startLongUpdate(): Promise<LockWorkspace> {
  const w = createLockWorkspace();
  ws = w;
  updateOwnerQuoteCache({ roots: [w.claudeRoot], cacheDir: w.cacheDir });
  writeBulkCorpus(w.claudeRoot, BULK_FILES);
  const updater = startUpdater({
    env: { PATH: process.env["PATH"] },
    roots: [w.claudeRoot],
    cacheDir: w.cacheDir,
  });
  await waitForLongUpdateInFlight(updater, w.dbPath);
  return w;
}

it("标准 2：子进程冷建大批量对话期间，短等锁上限的 checkTextAgainstOwnerQuoteCache 查不含原话的文字顺利查完、不报 SQLITE_BUSY", async () => {
  const w = await startLongUpdate();
  const outcome = attempt(() =>
    checkTextAgainstOwnerQuoteCache({
      roots: [w.claudeRoot],
      cacheDir: w.cacheDir,
      text: SYNTH.cleanText,
      busyTimeoutMs: CONCURRENT_QUERY_BUSY_MS,
    }).matched,
  );
  expect(outcome).toEqual({ ok: true, value: false });
});

it("标准 2：子进程冷建大批量对话期间，短等锁上限的 openOwnerQuoteCacheSession 照样检出合成原话（已建好的和正在建的），干净文字判不中", async () => {
  const w = await startLongUpdate();
  const outcome = attempt(() => {
    const session = openOwnerQuoteCacheSession({
      roots: [w.claudeRoot],
      cacheDir: w.cacheDir,
      busyTimeoutMs: CONCURRENT_QUERY_BUSY_MS,
    });
    try {
      return {
        seedQuote: session.checkText(`按要求：${SYNTH.seedQuote}。`).matched,
        bulkQuote: session.checkText(`复述一下：${SYNTH.bulkQuote}`).matched,
        cleanText: session.checkText(SYNTH.cleanText).matched,
      };
    } finally {
      session.close();
    }
  });
  expect(outcome).toEqual({ ok: true, value: { seedQuote: true, bulkQuote: true, cleanText: false } });
});
