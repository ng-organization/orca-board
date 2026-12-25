import type { PendingQuestion } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { readApprovalBox } from "./approval-box-screen.ts";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";
import { observeHandStartedClaude, type ObservedAsk } from "./questions.observed-ask-test-fixture.ts";

const HOME = "/home/dev";
const CWD = `${HOME}/demo-repo`;
const MARKER = "〈HOME〉";
const RUNNING = "✻ Running… (esc to interrupt)";

const opened: ObservedAsk[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const ask of opened.splice(0)) ask.close();
});

function closeWatchedOnce(watched: WatchedBoardState): void {
  const idx = opened.indexOf(watched.ask);
  if (idx >= 0) opened.splice(idx, 1);
  watched.ask.close();
}

function replacePiece(source: string, target: string, next: string): string {
  if (!source.includes(target)) throw new Error(`基准画面里缺少目标片段：${target}`);
  return source.replace(target, () => next);
}

interface CompleteBoxSample {
  readonly label: string;
  readonly fullScreen: string;
  readonly statusText: string;
}

const HOME_BASH_CMD = `ls ${HOME}/demo-repo && cat "${HOME}/notes.txt"`;
const CLEAN_WRITE_SCREEN = replacePiece(
  claudeScreen("approval-write-after-denied"),
  [
    "  Did not run 1 call",
    "  ⎿ \u00a0$ touch made-two.txt",
    "  ⎿ \u00a0Interrupted · What should Claude do instead?\n\n\n",
  ].join("\n"),
  "",
);

const COMPLETE_SAMPLES: readonly CompleteBoxSample[] = [
  {
    label: "Bash 单行框",
    fullScreen: claudeScreen("approval"),
    statusText: "approve Bash: touch demo.txt && ls",
  },
  {
    label: "Bash 带主目录命令框",
    fullScreen: replacePiece(claudeScreen("approval"), "\n touch demo.txt && ls\n", `\n ${HOME_BASH_CMD}\n`),
    statusText: `approve Bash: ${HOME_BASH_CMD}`,
  },
  {
    label: "Edit 带右侧改动栏框",
    fullScreen: claudeScreen("approval-edit-panel"),
    statusText: `approve Update: ${CWD}/paint.txt`,
  },
  {
    label: "Write 新建文件框",
    fullScreen: CLEAN_WRITE_SCREEN,
    statusText: `approve Write: ${CWD}/note.txt`,
  },
];

function expectedOriginalBoxOf(sample: CompleteBoxSample): string {
  const reading = readApprovalBox(sample.fullScreen, {
    state: "blocked",
    kind: "permission",
    message: sample.statusText,
    cwd: CWD,
    homeDir: HOME,
  });
  if (!reading.ok) throw new Error(`预期完整画面 ${sample.label} 可认出框，实际返回：${reading.reason}`);
  return reading.box.original;
}

function buildHalfDrawnPrefixes(fullScreen: string): readonly { readonly stage: string; readonly partial: string }[] {
  const lines = fullScreen.split("\n");
  const topRuleAt = lines.findLastIndex((row) => row.startsWith("─".repeat(20)));
  const dashedRows = lines.flatMap((row, idx) => (idx > topRuleAt && row.startsWith("╌".repeat(20)) ? [idx] : []));
  const firstDash = dashedRows[0] ?? -1;
  const secondDash = dashedRows[1] ?? -1;
  const yesRow = lines.findIndex((row, idx) => idx > secondDash && row.includes("1. Yes"));
  const noRow = lines.findIndex((row, idx) => idx > yesRow && /\b\d+\.\s+No\b/u.test(row));
  if (topRuleAt < 0 || firstDash < 0 || secondDash < 0 || yesRow < 0 || noRow < 0) {
    throw new Error("完整画面缺少预期的框结构行");
  }
  return [
    { stage: "刚报状态、屏幕还是空的", partial: "" },
    { stage: "只画到标题行、还没出上虚线", partial: lines.slice(0, firstDash).join("\n") },
    { stage: "只画到框内第一行、还没出下虚线", partial: lines.slice(0, firstDash + 2).join("\n") },
    { stage: "画完下虚线、还没出确认句与选项", partial: lines.slice(0, secondDash + 1).join("\n") },
    { stage: "只画出 1. Yes、还没出 No 与页脚", partial: lines.slice(0, yesRow + 1).join("\n") },
    { stage: "画出选项、还没出底部 esc to cancel 页脚", partial: lines.slice(0, noRow + 1).join("\n") },
  ];
}

async function runWithFakeClock<T>(work: () => Promise<T>, stepMs = 50, maxMs = 1_500): Promise<T> {
  const status = { done: false };
  const pending = work().finally(() => {
    status.done = true;
  });
  for (let elapsed = 0; !status.done && elapsed < maxMs; elapsed += stepMs) {
    await vi.advanceTimersByTimeAsync(stepMs);
  }
  return await pending;
}

interface WatchedBoardState {
  readonly ask: ObservedAsk;
  latestCard: PendingQuestion | null;
  notifications: number;
  refreshPending: Promise<void>;
}

function openWatchedClaude(initialScreen: string, statusText: string): WatchedBoardState {
  const holder: {
    ask: ObservedAsk | null;
    latestCard: PendingQuestion | null;
    notifications: number;
    refreshPending: Promise<void>;
  } = { ask: null, latestCard: null, notifications: 0, refreshPending: Promise.resolve() };

  const ask = observeHandStartedClaude({
    screens: [initialScreen],
    waitingKind: "approval",
    statusText,
    homeDir: HOME,
    onQuestionsChanged: () => {
      holder.notifications += 1;
      const target = holder.ask;
      if (target !== null) {
        holder.refreshPending = holder.refreshPending.then(async () => {
          holder.latestCard = await target.list();
        });
      }
    },
  });
  holder.ask = ask;
  opened.push(ask);
  return {
    ask,
    get latestCard() {
      return holder.latestCard;
    },
    set latestCard(next: PendingQuestion | null) {
      holder.latestCard = next;
    },
    get notifications() {
      return holder.notifications;
    },
    get refreshPending() {
      return holder.refreshPending;
    },
  };
}

async function advanceUntilNotifiedOrLimit(watched: WatchedBoardState, maxMs = 6_000, stepMs = 100): Promise<void> {
  for (let elapsed = 0; elapsed < maxMs && watched.latestCard?.answerableOnBoard !== true; elapsed += stepMs) {
    await vi.advanceTimersByTimeAsync(stepMs);
    await watched.refreshPending;
  }
}

it("性质：任意未画完前缀下卡一律只读且硬点不按键；同一停顿下画面补齐后不用刷新自动重读变可按，且卡上框原文与完整画面一字不差", async () => {
  vi.useFakeTimers();
  for (const sample of COMPLETE_SAMPLES) {
    const expectedOriginal = expectedOriginalBoxOf(sample);
    for (const { stage, partial } of buildHalfDrawnPrefixes(sample.fullScreen)) {
      const tag = `${sample.label} @ ${stage}`;
      const watched = openWatchedClaude(partial, sample.statusText);
      watched.latestCard = await runWithFakeClock(() => watched.ask.list());

      expect(watched.latestCard?.answerableOnBoard, `${tag}: 未画完时不能按`).toBe(false);
      expect(watched.latestCard?.approval?.summary, `${tag}: 未画完原因应为 unreadable`).toBe("unreadable");
      const premature = await runWithFakeClock(() =>
        watched.ask.answer(watched.latestCard?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" }),
      );
      expect(premature.ok, `${tag}: 未画完硬交答案必须拒绝`).toBe(false);
      expect(watched.ask.terminal.keys(), `${tag}: 未画完绝不按键`).toEqual([]);

      watched.ask.terminal.show(sample.fullScreen, RUNNING);
      await advanceUntilNotifiedOrLimit(watched);

      expect(watched.notifications, `${tag}: 画面补齐后应主动发 questions_changed`).toBeGreaterThan(0);
      expect(watched.latestCard?.answerableOnBoard, `${tag}: 重读后应变为能按`).toBe(true);
      const restoredText = (watched.latestCard?.approval?.command ?? "").replaceAll(MARKER, HOME);
      expect(restoredText, `${tag}: 原文与完整画面里的框一字不差`).toBe(expectedOriginal);
      closeWatchedOnce(watched);
    }
  }
});

it("框没画完先读了一次屏出只读卡，之后 status_ms 不变、画面画完了：自动重读变能按，点允许按中 Yes", async () => {
  vi.useFakeTimers();
  const fullScreen = claudeScreen("approval");
  const statusText = "approve Bash: touch demo.txt && ls";
  const halfDrawn = buildHalfDrawnPrefixes(fullScreen)[2]?.partial ?? "";

  const watched = openWatchedClaude(halfDrawn, statusText);
  watched.latestCard = await runWithFakeClock(() => watched.ask.list());
  expect(watched.latestCard).toMatchObject({
    kind: "approval",
    answerableOnBoard: false,
    approval: { toolName: "Bash", summary: "unreadable", command: null },
  });

  watched.ask.terminal.show(fullScreen, RUNNING);
  await advanceUntilNotifiedOrLimit(watched);

  expect(watched.notifications).toBeGreaterThan(0);
  expect(watched.latestCard).toMatchObject({
    kind: "approval",
    answerableOnBoard: true,
    approval: { toolName: "Bash", summary: null },
  });
  const reply = await runWithFakeClock(() =>
    watched.ask.answer(watched.latestCard?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" }),
  );
  expect(reply).toMatchObject({ ok: true });
  expect(watched.ask.terminal.taken()).toEqual([{ stop: 0, ticked: [] }]);
  expect(watched.ask.terminal.stray()).toEqual([]);
});

it("画面一直不全（一直停在半截框或滚出屏 ↑ 57 more lines）：过了重读窗口照旧只读，硬交答案一个键都不按", async () => {
  vi.useFakeTimers();
  const halfDrawn = buildHalfDrawnPrefixes(claudeScreen("approval"))[2]?.partial ?? "";
  const scrolled = claudeScreen("approval-scrolled");

  for (const [label, screen, statusText] of [
    ["一直停在半截框", halfDrawn, "approve Bash: touch demo.txt && ls"],
    ["长命令滚出屏", scrolled, "approve Bash: cat ./canary-cmd-alpha.txt"],
  ] as const) {
    const watched = openWatchedClaude(screen, statusText);
    watched.latestCard = await runWithFakeClock(() => watched.ask.list());
    expect(watched.latestCard?.answerableOnBoard, `${label}: 初次读只读`).toBe(false);

    await vi.advanceTimersByTimeAsync(6_000);
    await watched.refreshPending;
    const afterWait = await runWithFakeClock(() => watched.ask.list());
    expect(afterWait?.answerableOnBoard, `${label}: 之后仍只读`).toBe(false);
    expect(afterWait?.approval?.summary, `${label}: 原因保持 unreadable`).toBe("unreadable");

    const forced = await runWithFakeClock(() =>
      watched.ask.answer(afterWait?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" }),
    );
    expect(forced.ok, `${label}: 硬交答案被拒`).toBe(false);
    expect(watched.ask.terminal.keys(), `${label}: 0 次按键`).toEqual([]);
  }
});
