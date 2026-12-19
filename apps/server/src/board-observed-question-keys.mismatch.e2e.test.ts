import type { Browser, Locator, Page } from "playwright-core";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildBoardInto,
  listQuestions,
  postAnswer,
  withObservedBoard,
  type FakeAiSpec,
  type ListedQuestion,
  type PromptOption,
  type ScreenSpec,
} from "./board-observed-question-keys-test-fixture.ts";
import { claudeAnsweredScreen, claudeAskScreen, reportKeyPresses } from "./board-observed-question-keys-screens-test-fixture.ts";
import {
  PHONE,
  isAnswerPost,
  launchBoardBrowser,
  openConversation,
  readLayout,
  shownLines,
  withBoardPage,
} from "./board-observed-question-keys-page-test-fixture.ts";
import type { RunningServer } from "./index.ts";

// #764 验收 2：卡片显示出来以后、交办人点提交之前，终端画面变了（题已被别人在终端答掉回到工作态、换成了另一道
// 完全不同的题、选项错位、选项缺了一项、光标认不出来）。后台读了画面但一个键都不按（terminal.keys 0 次），返回
// 明确的错误；手机卡片区域清楚提示哪里对不上，并保留卡片或给出去终端的入口。最后一条对照：画面恢复成卡片上
// 那道题时同样的答案能按下去，证明前面的 0 次按键是核对挡下的，不是根本按不了。

const OPTIONS: readonly PromptOption[] = [
  { label: "main（主干）", description: "直接合入主干，今晚随 nightly 发布" },
  { label: "release-2026-12", description: "发到 12 月发布分支，先给 QA 验证" },
  { label: "先不合，开草稿 PR", description: "只推分支、开草稿 PR，等你看过再说" },
];
const QUESTION = "这次修复要合到哪个分支？";
const INTRO = "修复已经准备好了，合之前跟你确认一下目标分支。";
const askScreen = (options: readonly PromptOption[]): ScreenSpec =>
  claudeAskScreen({ intro: INTRO, header: "目标分支", question: QUESTION, options });
const PICK = { kind: "ask_user", answers: [{ question: QUESTION, selectedLabels: ["release-2026-12"] }] } as const;

const ASK_AI: FakeAiSpec = {
  address: "t1", name: "claude-nightly-fix", pid: 76_411,
  status: { state: "blocked", kind: "question", app: "claude-code", msg: "Claude has a question" },
  conversation: [
    { type: "user", timestamp: "2026-12-18T08:00:01.000Z", message: { content: "nightly 构建挂了，查一下原因并修好，修完合到合适的分支。" } },
    { type: "assistant", timestamp: "2026-12-18T08:00:02.000Z", message: { content: [{ type: "text", text: `NIGHTLY_764：日志显示缓存目录过期。${INTRO}` }] } },
    {
      type: "assistant", timestamp: "2026-12-18T08:00:03.000Z",
      message: { content: [{ type: "tool_use", id: "toolu_764_ask", name: "AskUserQuestion", input: { questions: [{ question: QUESTION, header: "目标分支", multiSelect: false, options: OPTIONS }] } }] },
    },
  ],
  screen: askScreen(OPTIONS),
};

// Board texts that existed before #764: none of them says what on the terminal screen does not match.
const OLD_TEXTS: readonly string[] = [
  "这个 AI 不是用 orca run 起的，请回终端答", "这个问题不支持在看板直接回答，请回对应终端或电脑处理。",
  "这个问题已在别处回答，已为你刷新列表。", "这个问题已被撤回或已在终端处理，已为你刷新列表。",
  "提交的答案不完整或与题目选项不匹配，请检查后重试。", "内部发生未预期错误。",
];
const MISMATCH_WORDS = /对不上|不一致|不匹配|不符|变了|变化|换成|换了|核对|找不到|没找到|已经过去|已被|不是这道|没在等/u;

let buildRoot = "";
let boardDist = "";
let browser: Browser | null = null;

beforeAll(async () => {
  buildRoot = mkdtempSync(join(tmpdir(), "orca-board-observed-keys-764-mismatch-"));
  boardDist = await buildBoardInto(buildRoot);
  browser = await launchBoardBrowser();
});

afterAll(async () => {
  if (browser !== null) await browser.close();
  if (buildRoot !== "") rmSync(buildRoot, { recursive: true, force: true });
});

async function askQuestionOf(server: RunningServer): Promise<ListedQuestion> {
  return vi.waitFor(async () => {
    const hit = (await listQuestions(server, server.ownerToken)).find((q) => q.agentId === "m1:t1");
    if (hit === undefined) throw new Error("the hand-started AI's question is not listed yet");
    return hit;
  }, { timeout: 5_000, interval: 100 });
}

/** Taps option 2 and submits on the phone; returns the answer reply status. */
async function tapSecondOptionAndSubmit(page: Page, dock: Locator): Promise<number> {
  expect(await dock.getByRole("radio", { name: "release-2026-12" }).or(dock.getByRole("button", { name: "release-2026-12" })).count(), "卡片上的选项能点").toBeGreaterThan(0);
  const answered = page.waitForResponse(isAnswerPost);
  await dock.getByText("release-2026-12", { exact: true }).tap();
  const submit = dock.getByRole("button", { name: "提交", exact: true });
  if ((await submit.count()) > 0) await submit.tap();
  return (await answered).status();
}

const PHONE_CASES = [
  { label: "题已被别人在终端答掉、回到工作态", screen: claudeAnsweredScreen(QUESTION, "main（主干）") },
  {
    label: "终端上换成了另一道完全不同的题",
    screen: claudeAskScreen({ intro: "构建过了。", header: "发布时间", question: "要现在就发布 nightly 吗？", options: [{ label: "现在发布" }, { label: "明早 9 点再发" }] }),
  },
] as const;

it.each(PHONE_CASES)("#764 验收 2（终端画面与卡片对不上时坚决不按键并在卡片上提示哪里对不上）：390×844 手指提交前「$label」，后台读了画面、0 次按键，卡片区域提示对不上且不溢出", async ({ screen }) => {
  await withObservedBoard([ASK_AI], boardDist, async ({ server, core }) => {
    if (browser === null) throw new Error("the browser did not start");
    await withBoardPage(browser, server, "phone", async (page) => {
      const view = await openConversation(page, "phone", "m1:t1", ASK_AI.name);
      const dock = view.getByTestId(`ask-user-dock-${(await askQuestionOf(server)).id}`);
      await dock.getByText("release-2026-12", { exact: true }).waitFor({ state: "visible" });
      const before = new Set(await shownLines(view));
      core.setScreen("t1", screen);
      const mark = core.calls().length;

      expect(await tapSecondOptionAndSubmit(page, dock), "后台拒绝了这次作答").toBeGreaterThanOrEqual(400);
      const notice = await vi.waitFor(async () => {
        const fresh = (await shownLines(view)).filter((line) => !before.has(line) && !OLD_TEXTS.includes(line));
        const hit = fresh.find((line) => MISMATCH_WORDS.test(line) && /终端|画面|屏幕/u.test(line));
        if (hit === undefined) throw new Error(`no new notice saying the terminal screen does not match the card; new lines: ${JSON.stringify(fresh)}`);
        return hit;
      }, { timeout: 5_000, interval: 100 });
      expect(notice.length, `卡片区域出现了说明终端画面对不上的新提示「${notice}」`).toBeGreaterThan(0);

      const report = reportKeyPresses(core.calls(), mark, ASK_AI);
      expect(report.readsBeforeKeys, "后台读了终端画面做核对").toBeGreaterThan(0);
      expect(report.keyCalls, "对不上时一个键都没按（terminal.keys 0 次）").toEqual([]);
      expect(report.keysElsewhere + report.textSends, "也没往别处按键或粘贴文字").toBe(0);
      expect(core.outcome("t1"), "终端里没有任何选项被选中").toBeNull();

      const layout = await readLayout(view.getByText(notice).first());
      expect(layout.scrollWidth, "提示出来后页面不横向溢出").toBeLessThanOrEqual(layout.clientWidth + 1);
      expect(layout.box.left, "提示左沿在屏内").toBeGreaterThanOrEqual(-1);
      expect(layout.box.right, "提示右沿不超出 390px").toBeLessThanOrEqual(PHONE.width + 1);
      const kept = (await dock.isVisible()) || (await view.getByRole("button", { name: /终端/u }).filter({ visible: true }).count()) > 0;
      expect(kept, "卡片还在，或有去终端查看的入口").toBe(true);
    });
  });
});

const API_CASES: readonly { readonly label: string; readonly screen: ScreenSpec }[] = [
  { label: "选项错位（前两项对调）", screen: askScreen([OPTIONS[1], OPTIONS[0], OPTIONS[2]].flatMap((o) => (o === undefined ? [] : [o]))) },
  { label: "选项缺了一项（release-2026-12 不在屏上）", screen: askScreen(OPTIONS.filter((o) => o.label !== "release-2026-12")) },
  { label: "光标认不出来（屏上没有 ❯）", screen: { ...claudeAskScreen({ intro: INTRO, header: "目标分支", question: QUESTION, options: OPTIONS }), showCursor: false } },
];

it("#764 验收 2（终端画面与卡片对不上时坚决不按键并在卡片上提示哪里对不上）：经真实接口提交，选项错位、缺项、光标认不出来时都 0 次按键并返回明确错误；画面恢复后同一答案能按下去且选中第 2 项", async () => {
  await withObservedBoard([ASK_AI], "", async ({ server, core, boardToken }) => {
    const question = await askQuestionOf(server);
    for (const mismatch of API_CASES) {
      core.setScreen("t1", mismatch.screen);
      const mark = core.calls().length;
      const reply = await postAnswer(server, boardToken, question.id, PICK);
      const report = reportKeyPresses(core.calls(), mark, ASK_AI);
      expect(reply.status, `${mismatch.label}：后台拒绝作答`).toBeGreaterThanOrEqual(400);
      expect(JSON.stringify(reply.body), `${mismatch.label}：错误不是原先「手动起的只能回终端答」那一种`).not.toContain("observed_terminal_only");
      expect(report.readsBeforeKeys, `${mismatch.label}：后台读了终端画面`).toBeGreaterThan(0);
      expect(report.keyCalls, `${mismatch.label}：0 次 terminal.keys`).toEqual([]);
      expect(core.outcome("t1"), `${mismatch.label}：终端里没有选项被选中`).toBeNull();
    }
    core.setScreen("t1", askScreen(OPTIONS));
    const mark = core.calls().length;
    const reply = await postAnswer(server, boardToken, question.id, PICK);
    expect(reply.status, "对照：画面和卡片对得上时作答成功").toBeLessThan(300);
    await vi.waitFor(() => { if (core.outcome("t1") === null) throw new Error("not taken yet"); }, { timeout: 5_000, interval: 50 });
    expect(core.outcome("t1"), "对照：终端选中的正是第 2 项").toEqual({ index: 1, label: "release-2026-12", freeText: false });
    expect(reportKeyPresses(core.calls(), mark, ASK_AI).unsafeKeys, "对照：只按了导航/选项键").toEqual([]);
  });
});
