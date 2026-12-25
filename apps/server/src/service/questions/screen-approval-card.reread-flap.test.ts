import type { PendingQuestion } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { readApprovalBox } from "./approval-box-screen.ts";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";
import { observeHandStartedClaude, type ObservedAsk } from "./questions.observed-ask-test-fixture.ts";

const HOME = "/home/dev";
const CWD = `${HOME}/demo-repo`;
const RUNNING = "✻ Running… (esc to interrupt)";
const BASH_STATUS = "approve Bash: touch demo.txt && ls";

const opened: ObservedAsk[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const ask of opened.splice(0)) ask.close();
});

function halfOf(full: string): string {
  const lines = full.split("\n");
  const firstDash = lines.findIndex((row) => row.startsWith("╌".repeat(20)));
  if (firstDash < 0) throw new Error("完整画面缺少虚线行");
  return lines.slice(0, firstDash + 2).join("\n");
}

it("重读认出框后，看板来拉时又赶上半截画面：画面画完了卡仍应自己变成能按", async () => {
  vi.useFakeTimers();
  const full = claudeScreen("approval");
  const half = halfOf(full);
  let reads = 0;
  let notifications = 0;
  let refresh: Promise<void> = Promise.resolve();
  const holder: { ask: ObservedAsk | null; latest: PendingQuestion | null } = { ask: null, latest: null };
  const ask = observeHandStartedClaude({
    screens: [half],
    waitingKind: "approval",
    statusText: BASH_STATUS,
    homeDir: HOME,
    onStep: (step) => {
      if (step !== "screen") return;
      reads += 1;
      holder.ask?.terminal.show(reads === 1 || reads === 3 ? half : full, RUNNING);
    },
    onQuestionsChanged: () => {
      notifications += 1;
      refresh = refresh.then(async () => {
        holder.latest = (await holder.ask?.list()) ?? null;
      });
    },
  });
  holder.ask = ask;
  opened.push(ask);

  holder.latest = await ask.list();
  for (let i = 0; i < 80; i += 1) {
    await vi.advanceTimersByTimeAsync(100);
    await refresh;
  }
  expect({
    reads,
    notifications,
    answerable: holder.latest?.answerableOnBoard,
    summary: holder.latest?.approval?.summary,
  }).toMatchObject({
    answerable: true,
    summary: null,
  });
});

it("第一个看板拉到半截画面后，第二处（另一台设备或总览页）先读到了完整画面：第一个看板仍应收到通知，且重读定时器收掉", async () => {
  vi.useFakeTimers();
  const full = claudeScreen("approval");
  let notifications = 0;
  let screenReads = 0;
  const ask = observeHandStartedClaude({
    screens: [halfOf(full)],
    waitingKind: "approval",
    statusText: BASH_STATUS,
    homeDir: HOME,
    onStep: (step) => {
      if (step === "screen") screenReads += 1;
    },
    onQuestionsChanged: () => {
      notifications += 1;
    },
  });
  opened.push(ask);
  const baseTimers = vi.getTimerCount();

  const first = await ask.list();
  expect(first?.answerableOnBoard).toBe(false);
  expect(vi.getTimerCount()).toBe(baseTimers + 1);

  ask.terminal.show(full, RUNNING);
  const second = await ask.list();
  expect(second?.answerableOnBoard).toBe(true);
  expect(notifications, "没收到通知的那个看板会一直停在只读卡上").toBe(1);
  expect(vi.getTimerCount(), "已拉到完整画面后不再挂多余重读定时器").toBe(baseTimers);

  const readsAfterSecond = screenReads;
  await vi.advanceTimersByTimeAsync(6_000);
  expect(screenReads).toBe(readsAfterSecond);
  expect(notifications).toBe(1);
});

it("同一停顿下看板拉取与后台重读在半截和完整画面间来回抖动时，总重读次数仍严格受上限封顶", async () => {
  vi.useFakeTimers();
  const full = claudeScreen("approval");
  const half = halfOf(full);
  let reads = 0;
  let refresh: Promise<void> = Promise.resolve();
  const holder: { ask: ObservedAsk | null } = { ask: null };
  const ask = observeHandStartedClaude({
    screens: [half],
    waitingKind: "approval",
    statusText: BASH_STATUS,
    homeDir: HOME,
    onStep: (step) => {
      if (step !== "screen") return;
      reads += 1;
      holder.ask?.terminal.show(reads % 2 === 1 ? half : full, RUNNING);
    },
    onQuestionsChanged: () => {
      refresh = refresh.then(async () => {
        await holder.ask?.list();
      });
    },
  });
  holder.ask = ask;
  opened.push(ask);
  const baseTimers = vi.getTimerCount();

  await ask.list();
  for (let i = 0; i < 120; i += 1) {
    await vi.advanceTimersByTimeAsync(100);
    await refresh;
  }
  const settledReads = reads;
  expect(settledReads, "20 次自动重读 + 21 次看板拉取后封顶停止").toBe(41);
  expect(vi.getTimerCount()).toBe(baseTimers);

  await vi.advanceTimersByTimeAsync(6_000);
  await refresh;
  expect(reads).toBe(settledReads);
});

it("并发乱序：先发起的旧读取（无未画完框）晚于新的半截框读取返回时，不误杀刚挂上的重读定时器", async () => {
  vi.useFakeTimers();
  const full = claudeScreen("approval");
  const half = halfOf(full);
  const firstReadCaptured = Promise.withResolvers<string>();
  const staleGate = Promise.withResolvers<undefined>();
  let notifications = 0;
  let refresh: Promise<void> = Promise.resolve();
  const holder: { ask: ObservedAsk | null; latest: PendingQuestion | null } = { ask: null, latest: null };
  const ask = observeHandStartedClaude({
    screens: [full],
    waitingKind: "approval",
    statusText: BASH_STATUS,
    homeDir: HOME,
    onReadScreen: async (captured, readCount) => {
      if (readCount === 1) {
        firstReadCaptured.resolve(captured);
        await staleGate.promise;
      }
    },
    onQuestionsChanged: () => {
      notifications += 1;
      refresh = refresh.then(async () => {
        holder.latest = (await holder.ask?.list()) ?? null;
      });
    },
  });
  holder.ask = ask;
  opened.push(ask);
  const baseTimers = vi.getTimerCount();

  const staleFirstList = ask.list();
  expect(await firstReadCaptured.promise).toBe(full);

  ask.terminal.show(half);
  const newerSecond = await ask.list();
  expect(newerSecond?.answerableOnBoard).toBe(false);
  expect(newerSecond?.approval?.summary).toBe("unreadable");
  // 旧的那次拉题还没回来，它自己可以挂一个到点就走的时限；它回来以后（下面）只许剩重读那一个。
  expect(vi.getTimerCount()).toBeGreaterThanOrEqual(baseTimers + 1);

  staleGate.resolve(undefined);
  const staleFirst = await staleFirstList;
  expect(staleFirst?.answerableOnBoard, "旧读取完整读到的是整框画面，不带 unreadable").toBe(true);
  expect(vi.getTimerCount(), "旧读取晚返回不得清掉最新读取挂上的重读定时器").toBe(baseTimers + 1);
  expect(notifications, "旧读取晚返回不得伪造完成通知").toBe(0);

  ask.terminal.show(full, RUNNING);
  await vi.advanceTimersByTimeAsync(250);
  await refresh;
  expect(notifications).toBeGreaterThan(0);
  expect(holder.latest?.answerableOnBoard).toBe(true);
});

it("并发乱序：先发起的旧半截框读取晚于新的完整画面读取返回时，不为已能按的卡重挂重读定时器", async () => {
  vi.useFakeTimers();
  const full = claudeScreen("approval");
  const half = halfOf(full);
  const firstReadCaptured = Promise.withResolvers<string>();
  const staleHalfGate = Promise.withResolvers<undefined>();
  let readCallCount = 0;
  const ask = observeHandStartedClaude({
    screens: [half],
    waitingKind: "approval",
    statusText: BASH_STATUS,
    homeDir: HOME,
    onReadScreen: async (captured, readCount) => {
      readCallCount = readCount;
      if (readCount === 1) {
        firstReadCaptured.resolve(captured);
        await staleHalfGate.promise;
      }
    },
  });
  opened.push(ask);
  const baseTimers = vi.getTimerCount();

  const staleHalfList = ask.list();
  expect(await firstReadCaptured.promise).toBe(half);

  ask.terminal.show(full, RUNNING);
  const newerFull = await ask.list();
  expect(newerFull?.answerableOnBoard).toBe(true);
  // 最多多出旧的那次拉题自己的时限；它回来以后（下面）一个都不许剩。
  expect(vi.getTimerCount()).toBeLessThanOrEqual(baseTimers + 1);

  staleHalfGate.resolve(undefined);
  const staleResult = await staleHalfList;
  expect(staleResult?.answerableOnBoard, "旧读取确实完整读到了半截画面（带 unreadable）").toBe(false);
  expect(staleResult?.approval?.summary).toBe("unreadable");
  expect(vi.getTimerCount(), "旧半截读取晚返回不得为已能按的卡重挂定时器").toBe(baseTimers);

  const readsAfterSettle = readCallCount;
  await vi.advanceTimersByTimeAsync(6_000);
  expect(readCallCount).toBe(readsAfterSettle);

  const reply = await ask.answer(newerFull?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" });
  expect(reply.ok, "后台手里保留的仍是新读取那张能按的卡").toBe(true);
});

it("读屏结果标着 incomplete（不全）时，哪怕画面文本本身含完整批准框也一律只读且硬点不按键", async () => {
  const samples = [
    { label: "Bash", screen: claudeScreen("approval"), statusText: BASH_STATUS },
    { label: "Edit", screen: claudeScreen("approval-edit-panel"), statusText: `approve Update: ${CWD}/paint.txt` },
    { label: "Write", screen: claudeScreen("approval-write-after-denied"), statusText: `approve Write: ${CWD}/note.txt` },
  ] as const;

  for (const { label, screen, statusText } of samples) {
    const directReading = readApprovalBox(screen, {
      state: "blocked",
      kind: "permission",
      message: statusText,
      cwd: CWD,
      homeDir: HOME,
    });
    expect(directReading.ok, `${label}: 完整文本本身可被 readApprovalBox 认出`).toBe(true);

    const ask = observeHandStartedClaude({
      screens: [screen, RUNNING],
      waitingKind: "approval",
      statusText,
      homeDir: HOME,
    });
    opened.push(ask);
    ask.cutReadsShort();

    const card = await ask.list();
    expect(card?.answerableOnBoard, `${label}: incomplete=true 时不许给按`).toBe(false);
    expect(card?.approval?.summary, `${label}: 原因标为 unreadable`).toBe("unreadable");
    expect(card?.approval?.command, `${label}: 不下发可按命令框`).toBeNull();

    const reply = await ask.answer(card?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" });
    expect(reply.ok, `${label}: 硬交答案必须拒绝`).toBe(false);
    expect(ask.terminal.keys(), `${label}: 0 次按键`).toEqual([]);
  }
});

it("超过重读窗口后停止轮询，再调 list() 也不会重开定时器", async () => {
  vi.useFakeTimers();
  const full = claudeScreen("approval");
  let screenReads = 0;
  let notifications = 0;
  const ask = observeHandStartedClaude({
    screens: [halfOf(full)],
    waitingKind: "approval",
    statusText: BASH_STATUS,
    homeDir: HOME,
    onStep: (step) => {
      if (step === "screen") screenReads += 1;
    },
    onQuestionsChanged: () => {
      notifications += 1;
    },
  });
  opened.push(ask);
  const baseTimers = vi.getTimerCount();

  const initial = await ask.list();
  expect(initial?.answerableOnBoard).toBe(false);
  expect(vi.getTimerCount()).toBe(baseTimers + 1);

  await vi.advanceTimersByTimeAsync(5_000);
  const readsAtWindowEnd = screenReads;
  expect(readsAtWindowEnd, "1 次首读 + 20 次自动重读后停表").toBe(21);
  expect(vi.getTimerCount(), "过窗后重读定时器已清掉").toBe(baseTimers);

  await vi.advanceTimersByTimeAsync(4_000);
  expect(screenReads, "过窗后不再继续轮询").toBe(readsAtWindowEnd);

  const afterRelist = await ask.list();
  expect(afterRelist?.answerableOnBoard).toBe(false);
  expect(screenReads).toBe(readsAtWindowEnd + 1);
  expect(vi.getTimerCount(), "再次 list() 不重开重读定时器").toBe(baseTimers);

  ask.terminal.show(full, RUNNING);
  await vi.advanceTimersByTimeAsync(4_000);
  expect(screenReads, "再次 list() 后即便过了 4 秒也无后台重读").toBe(readsAtWindowEnd + 1);
  expect(notifications).toBe(0);
});

it.each([
  {
    label: "AI 离开 waiting",
    trigger: (ask: ObservedAsk) => { ask.leaveWaiting("working"); },
    expectedTimersAfter: (baseTimers: number) => baseTimers,
  },
  {
    label: "登记了 hook 问题",
    trigger: (ask: ObservedAsk) => { ask.registerHookApproval(); },
    expectedTimersAfter: (baseTimers: number) => baseTimers,
  },
  {
    label: "服务 close()",
    trigger: (ask: ObservedAsk) => {
      const idx = opened.indexOf(ask);
      if (idx >= 0) opened.splice(idx, 1);
      ask.close();
    },
    expectedTimersAfter: () => 0,
  },
])("$label 时，进行中的重读定时器立即收掉且不再读屏", async ({ label, trigger, expectedTimersAfter }) => {
  vi.useFakeTimers();
  const full = claudeScreen("approval");
  let screenReads = 0;
  const ask = observeHandStartedClaude({
    screens: [halfOf(full)],
    waitingKind: "approval",
    statusText: BASH_STATUS,
    homeDir: HOME,
    onStep: (step) => {
      if (step === "screen") screenReads += 1;
    },
  });
  opened.push(ask);
  const baseTimers = vi.getTimerCount();

  const initial = await ask.list();
  expect(initial?.answerableOnBoard).toBe(false);
  expect(vi.getTimerCount()).toBe(baseTimers + 1);

  const readsBeforeTrigger = screenReads;
  trigger(ask);
  expect(vi.getTimerCount(), `${label}: 0ms 内立即清掉定时器`).toBe(expectedTimersAfter(baseTimers));

  ask.terminal.show(full, RUNNING);
  await vi.advanceTimersByTimeAsync(4_000);
  expect(screenReads, `${label}: 清掉定时器后不再发起任何重读`).toBe(readsBeforeTrigger);
});
