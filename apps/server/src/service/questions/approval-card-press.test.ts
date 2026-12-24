import type { PendingQuestion } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";
import {
  observeHandStartedClaude,
  type ObservedAsk,
  type ObservedCheckStep,
} from "./questions.observed-ask-test-fixture.ts";
import {
  calls,
  CWD,
  observeFileApproval,
  type FileAsk,
  type Row,
} from "./questions.observed-file-approval-test-fixture.ts";

const RUNNING = "✻ Running… (esc to interrupt)";
const BASH_STATUS = "approve Bash: touch demo.txt && ls";
const INVENTORY = `${CWD}/inventory.txt`;
const EDIT_STATUS = `approve Update: ${INVENTORY}`;
const BASE_BASH_SCREEN = claudeScreen("approval");

const opened: Array<ObservedAsk | FileAsk> = [];

afterEach(() => {
  for (const item of opened.splice(0)) item.close();
});

function replaceOnce(source: string, target: string, replacement: string): string {
  if (!source.includes(target)) throw new Error(`画面夹具缺少目标片段：${target}`);
  return source.replace(target, () => replacement);
}

function scrollOutTitleRow(screen: string): string {
  const marker = "\n Bash command\n";
  const at = screen.indexOf(marker);
  if (at < 0) throw new Error("画面夹具缺少 Bash 标题行");
  return screen.slice(at + marker.length);
}

async function answerAllowWithFakeClock(ask: ObservedAsk, cardId: string) {
  vi.useFakeTimers();
  try {
    const pending = ask.answer(cardId, { kind: "approval", decision: "allow" });
    await vi.advanceTimersByTimeAsync(1_000);
    return await pending;
  } finally {
    vi.useRealTimers();
  }
}

function shownBlocksOn(card: PendingQuestion | null): readonly string[] {
  const detail = card?.approval;
  if (detail === undefined) return [];
  const first = detail.command !== null ? [detail.command] : [];
  const second = detail.inputPreview !== null && detail.inputPreview !== detail.command ? [detail.inputPreview] : [];
  return [...first, ...second];
}

async function assertBashControlClickable(): Promise<void> {
  const control = observeHandStartedClaude({
    screens: [BASE_BASH_SCREEN, RUNNING],
    waitingKind: "approval",
    statusText: BASH_STATUS,
  });
  opened.push(control);
  const card = await control.list();
  expect(card?.answerableOnBoard).toBe(true);
  expect(await control.answer(card?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).toMatchObject({
    ok: true,
  });
  expect(control.terminal.taken()).toEqual([{ stop: 0, ticked: [] }]);
}

async function assertEditControlClickable(): Promise<void> {
  const control = observeHandStartedClaude({
    screens: [claudeScreen("approval-edit-single"), RUNNING],
    waitingKind: "approval",
    statusText: EDIT_STATUS,
  });
  opened.push(control);
  const card = await control.list();
  expect(card?.answerableOnBoard).toBe(true);
  expect(await control.answer(card?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).toMatchObject({
    ok: true,
  });
  expect(control.terminal.taken()).toEqual([{ stop: 0, ticked: [] }]);
}

it.each([
  {
    label: "同一文件改动内容变了（2 +count: 7 变成 2 +count: 9）",
    nextScreen: replaceOnce(claudeScreen("approval-edit-single"), " 2 +count: 7\n", " 2 +count: 9\n"),
    expectedSnippet: "2 +count: 9",
    oldSnippet: "2 +count: 7",
  },
  {
    label: "同一文件改动字面一样但行号换到另一处（1..5 变成 11..15）",
    nextScreen: replaceOnce(
      claudeScreen("approval-edit-single"),
      " 1  item: rope\n 2 -count: 4\n 2 +count: 7\n 3\n 4  item: lamp\n 5  count: 2",
      " 11  item: rope\n 12 -count: 4\n 12 +count: 7\n 13\n 14  item: lamp\n 15  count: 2",
    ),
    expectedSnippet: "12 +count: 7",
    oldSnippet: "\n 2 +count: 7",
  },
])("造卡以后画面换成同一文件的另一处（$label）：一个键都不按，卡换成新的那一处且新卡能按", async ({
  nextScreen,
  expectedSnippet,
  oldSnippet,
}) => {
  await assertEditControlClickable();

  const steps: ObservedCheckStep[] = [];
  const ask = observeHandStartedClaude({
    screens: [claudeScreen("approval-edit-single"), RUNNING],
    waitingKind: "approval",
    statusText: EDIT_STATUS,
    onStep: (step) => { steps.push(step); },
  });
  opened.push(ask);
  const firstCard = await ask.list();
  expect(firstCard?.answerableOnBoard).toBe(true);
  expect(shownBlocksOn(firstCard)[0]).toContain(oldSnippet.trim());

  steps.length = 0;
  ask.terminal.show(nextScreen, RUNNING);
  expect((await ask.answer(firstCard?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).ok).toBe(false);
  expect((await ask.answer(firstCard?.id ?? "q:obs_missing", { kind: "approval", decision: "deny" })).ok).toBe(false);
  expect(steps).toContain("screen");
  expect(ask.terminal.keys()).toEqual([]);
  expect(ask.terminal.taken()).toEqual([]);

  const secondCard = await ask.list();
  expect(secondCard?.answerableOnBoard).toBe(true);
  expect(secondCard?.id).not.toBe(firstCard?.id);
  expect(shownBlocksOn(secondCard)[0]).toContain(expectedSnippet);
  expect(await ask.answer(secondCard?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).toMatchObject({
    ok: true,
  });
  expect(ask.terminal.taken()).toEqual([{ stop: 0, ticked: [] }]);
});

it.each([
  {
    label: "内容对不上：命令差一个字符且状态也跟着变了",
    mutate: (ask: ObservedAsk) => {
      ask.terminal.show(replaceOnce(BASE_BASH_SCREEN, "\n touch demo.txt && ls\n", "\n touch demo.tmp && ls\n"));
      ask.setLiveStatus({ statusText: "approve Bash: touch demo.tmp && ls" });
    },
  },
  {
    label: "内容对不上：下虚线后的风险提示行变了",
    mutate: (ask: ObservedAsk) => {
      ask.terminal.show(
        replaceOnce(
          BASE_BASH_SCREEN,
          "\n Do you want to proceed?",
          "\n Warning: touches external directory\n\n Do you want to proceed?",
        ),
      );
    },
  },
  {
    label: "认不全：框内出现 … [+120 chars] 省略记号",
    mutate: (ask: ObservedAsk) => {
      ask.terminal.show(
        replaceOnce(BASE_BASH_SCREEN, "\n touch demo.txt && ls\n", "\n touch demo… [+120 chars].txt && ls\n"),
      );
    },
  },
  {
    label: "认不全：框内出现 … +40 lines 折叠记号",
    mutate: (ask: ObservedAsk) => {
      ask.terminal.show(
        replaceOnce(BASE_BASH_SCREEN, "\n touch demo.txt && ls\n", "\n touch demo.txt\n … +40 lines\n ls\n"),
      );
    },
  },
  {
    label: "认不全：画面滚出屏（↑ 57 more lines）",
    mutate: (ask: ObservedAsk) => {
      ask.terminal.show(claudeScreen("approval-scrolled"));
    },
  },
  {
    label: "读不到：画面读取返回不完整 incomplete=true",
    mutate: (ask: ObservedAsk) => {
      ask.cutReadsShort();
    },
  },
  {
    label: "读不到：画面读取报错不可达",
    mutate: (ask: ObservedAsk) => {
      ask.failScreenReads();
    },
  },
])("点的时候重新读画面（$label）：允许和拒绝都一个键不按", async ({ mutate }) => {
  await assertBashControlClickable();

  for (const decision of ["allow", "deny"] as const) {
    const steps: ObservedCheckStep[] = [];
    const ask = observeHandStartedClaude({
      screens: [BASE_BASH_SCREEN, RUNNING],
      waitingKind: "approval",
      statusText: BASH_STATUS,
      onStep: (step) => { steps.push(step); },
    });
    opened.push(ask);
    const card = await ask.list();
    expect(card?.answerableOnBoard).toBe(true);

    steps.length = 0;
    mutate(ask);
    expect((await ask.answer(card?.id ?? "q:obs_missing", { kind: "approval", decision })).ok).toBe(false);
    expect(steps).toContain("screen");
    expect(ask.terminal.keys()).toEqual([]);
    expect(ask.terminal.taken()).toEqual([]);
  }
});

const editCall = (id: string, filePath: string = INVENTORY): Row =>
  calls(id, "Edit", { file_path: filePath, old_string: "count: 4", new_string: "count: 7" });

it("造卡时记录为空能点，点之前记录里写进同一文件第二处改动或 sed -i：点的时候先查记录拦住，一个键都不按", async () => {
  await assertEditControlClickable();

  for (const lateRows of [
    [editCall("e1"), editCall("e2")],
    [editCall("e1"), calls("b1", "Bash", { command: "sed -i 's/4/9/' inventory.txt", description: "Update count" })],
  ] as const) {
    const ask = observeFileApproval({
      rows: [],
      screens: [claudeScreen("approval-edit-single"), RUNNING],
      statusText: EDIT_STATUS,
    });
    opened.push(ask);
    const card = await ask.list();
    expect(card?.answerableOnBoard).toBe(true);

    ask.record(...lateRows);
    expect((await ask.answer(card?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).ok).toBe(false);
    expect(ask.terminal.keys()).toEqual([]);
    expect(ask.terminal.taken()).toEqual([]);
  }
});

it.each([
  {
    label: "终端窄一列（120 列重排成 119 列）",
    reflowed: BASE_BASH_SCREEN.replaceAll("─".repeat(120), "─".repeat(119)).replaceAll("╌".repeat(120), "╌".repeat(119)),
  },
  {
    label: "标题滚出一行（顶横线与标题滚出屏外）",
    reflowed: scrollOutTitleRow(BASE_BASH_SCREEN),
  },
])("按键没送走框（$label）：status_ms 没变仍停在批准上，报 screen_unchanged_after_keys 且卡不销掉", async ({
  reflowed,
}) => {
  const ask = observeHandStartedClaude({
    screens: [BASE_BASH_SCREEN, reflowed],
    waitingKind: "approval",
    statusText: BASH_STATUS,
  });
  opened.push(ask);
  const card = await ask.list();
  expect(card?.answerableOnBoard).toBe(true);
  const cardId = card?.id ?? "q:obs_missing";

  expect(await answerAllowWithFakeClock(ask, cardId)).toMatchObject({
    ok: false,
    code: "OBSERVED_SCREEN_MISMATCH",
    reason: "screen_unchanged_after_keys",
  });
  expect(await ask.listAll()).toHaveLength(1);

  ask.terminal.show(BASE_BASH_SCREEN, RUNNING);
  expect(await ask.list()).toMatchObject({ id: cardId, answerableOnBoard: true });
  expect(await ask.answer(cardId, { kind: "approval", decision: "allow" })).toMatchObject({ ok: true });
});
