import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { ResolvedBoardDist } from "../../board-browser-test-fixture.ts";
import { expectCardFitsPhone, pickAndSubmit } from "../../board-observed-claude-ask-1058-page-test-fixture.ts";
import { openConversation, withBoardPage, type BoardDevice } from "../../board-observed-question-keys-page-test-fixture.ts";
import { reportKeyPresses } from "../../board-observed-question-keys-screens-test-fixture.ts";
import {
  listQuestions,
  postAnswer,
  resolveObservedBoardDist,
  withObservedBoard,
  type FakeAiSpec,
  type ObservedBoard,
  type SelectScreen,
} from "../../board-observed-question-keys-test-fixture.ts";
import { claudeScreen, pickerStops } from "./questions.claude-terminal-test-fixture.ts";

// #1406 从接口和看板页面走一遍：手起的 Claude 弹单题卡，对话记录里只有用户那句话，卡只在屏幕上。
// 画面是真 Claude Code 2.1.356 录的，照原样拆成假 hc 能按方向键的卡；拼回去跟录的不一样就直接报错。
// 判断画面的各种分支在同目录的内存单测里，这里只走第 1 条。

const QUESTION = "这次修复要合到哪个分支（main 还是 release）？";
const LABELS = ["main（主干）", "release-2026-12", "先不合，开草稿 PR"];
const NAME = "claude-hand-started";

/** 把录下的画面拆成「上文 / 每一项 / 下文」，每一项带着自己折行和说明的原文。 */
function pickerFrom(screen: string): SelectScreen {
  const lines = screen.split("\n");
  const stops = pickerStops(screen);
  const first = stops[0] ?? 0;
  const end = lines.findIndex((line, at) => at > (stops.at(-1) ?? 0) && line === "");
  const options = stops.map((at, index) => ({
    label: [(lines[at] ?? "").replace(/^ {2}[❯ ] \d+\. /u, ""), ...lines.slice(at + 1, stops[index + 1] ?? end)].join("\n"),
  }));
  const picker: SelectScreen = {
    kind: "select", indent: "  ", cursor: 0, showCursor: true, above: lines.slice(0, first), options, below: lines.slice(end),
    after: claudeScreen("single-answered"), afterCancel: claudeScreen("list-idle"),
  };
  const rows = options.map((option, index) => `  ${index === 0 ? "❯" : " "} ${String(index + 1)}. ${option.label}`);
  if ([...picker.above, ...rows, ...picker.below].join("\n") !== screen) throw new Error("拆开再拼回去的画面跟录的不一样");
  return picker;
}

function handStarted(screenName: string): FakeAiSpec {
  return {
    address: "t1", name: NAME, pid: 140_601,
    status: { state: "blocked", kind: "question", app: "claude-code", msg: `answer: ${QUESTION} (${LABELS.join(" · ")})` },
    conversation: [{ type: "user", timestamp: "2026-12-23T09:16:08.000Z", message: { content: "nightly 修好以后，问我合到哪个分支。" } }],
    screen: pickerFrom(claudeScreen(screenName)),
  };
}

async function waitForAnswerableCard(board: ObservedBoard): Promise<string> {
  return vi.waitFor(async () => {
    const hit = (await listQuestions(board.server, board.boardToken)).find((question) => question.agentId === "m1:t1");
    if (hit?.kind !== "ask_user" || !hit.answerableOnBoard) throw new Error(`屏幕上的单题卡还不能点：${JSON.stringify(hit ?? null)}`);
    return hit.id;
  }, { timeout: 5_000, interval: 100 });
}

function expectOnlyPicked(board: ObservedBoard, ai: FakeAiSpec, mark: number, index: number): void {
  const report = reportKeyPresses(board.core.calls(), mark, ai);
  expect(report.readsBeforeKeys, "按键之前又读了一次屏幕").toBeGreaterThan(0);
  expect(report.unsafeKeys, "只按方向键、回车或选项数字").toEqual([]);
  expect({ textSends: report.textSends, keysElsewhere: report.keysElsewhere, stray: board.core.strayKeys(ai.address) }).toEqual({ textSends: 0, keysElsewhere: 0, stray: [] });
  expect(board.core.outcome(ai.address)?.index, "终端里选中的正是点的那一项").toBe(index);
}

let boardDist: ResolvedBoardDist | null = null;

beforeAll(async () => {
  boardDist = await resolveObservedBoardDist();
});

afterAll(async () => {
  await boardDist?.cleanup();
});

it("第 1 条（接口）：记录里没有卡、屏幕上有，列出来能点；交第 3 项，假 hc 收到的键选中的正是第 3 项", async () => {
  const ai = handStarted("single");
  await withObservedBoard([ai], "", async (board) => {
    const id = await waitForAnswerableCard(board);
    const mark = board.core.calls().length;
    const reply = await postAnswer(board.server, board.boardToken, id, { kind: "ask_user", answers: [{ question: QUESTION, selectedLabels: ["先不合，开草稿 PR"] }] });
    expect(reply.status, `后台回的是 ${JSON.stringify(reply.body)}`).toBeLessThan(300);
    expectOnlyPicked(board, ai, mark, 2);
  });
});

const DEVICES: readonly { readonly device: BoardDevice; readonly how: string; readonly screen: string }[] = [
  { device: "desktop", how: "电脑宽度用鼠标点", screen: "single" },
  { device: "phone", how: "手机宽度用触屏 .tap()，终端是 46 列、题目折行", screen: "single-narrow" },
];

it.each(DEVICES)("第 1 条（看板页面）：$how，卡上是屏幕上的三个选项、没有 Claude 自己加的行，点「release-2026-12」再提交，终端里选中的正是它", async ({ device, screen }) => {
  const ai = handStarted(screen);
  await withObservedBoard([ai], boardDist?.distDir ?? "", async (board) => {
    const id = await waitForAnswerableCard(board);
    await withBoardPage(board.server, device, async (page) => {
      const view = await openConversation(page, device, "m1:t1", NAME);
      const card = view.getByTestId(`ask-user-dock-${id}`);
      await card.getByText("release-2026-12", { exact: true }).waitFor({ state: "visible" });
      for (const label of LABELS) expect(await card.getByText(label, { exact: true }).count(), label).toBe(1);
      expect(await card.getByText(/Type something/u).count(), "Claude 自己加的行不算选项").toBe(0);
      if (device === "phone") await expectCardFitsPhone(page, card);
      const mark = board.core.calls().length;
      expect(await pickAndSubmit(page, device, card, ["release-2026-12"], "提交")).toBeLessThan(300);
      expectOnlyPicked(board, ai, mark, 1);
    });
  });
});
