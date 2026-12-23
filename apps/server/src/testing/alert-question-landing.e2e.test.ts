import { parseAlertNavigationUrl, parseJson, type AlertNavigationTarget } from "@orca-board/contract";
import type { Locator, Page } from "playwright-core";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { dispatchRealTouchSwipe } from "../board-swipe-open-drawer-test-fixture.ts";
import type { PhoneAi } from "./alert-click-destination-test-fixture.ts";
import {
  withAlertBackend, withPhoneBoard, type AlertBackend, type AlertWindows, type AskKind,
} from "./alert-question-landing-test-fixture.ts";
import { IPHONE, aiSays, ownerSays, type ClaudeRecord } from "./board-wide-layout-scrollbar-test-fixture.ts";

// 点「等你回答」「等你批准」的手机提醒，停在提醒说的那道问题上（照决定第 48 条；什么时候才推由第 134 条管，这里不测时限）。
// 前半不开浏览器：真后台推出来的链接带不带问题号；后半在 iPhone 竖屏 390×844 的真浏览器里从后台推送一直走到屏幕。
// 只能真机核对的：iPhone 主屏幕看板点一条「等你回答」的提醒，直接看到那道问题，看板开着、彻底关掉各一次。

const PROJECT_NAME = "社交内容工厂";
/** 手机上连着跑时用的毫秒级窗长。 */
const FAST: AlertWindows = { holdMs: 40, mergeMs: 50 };
/** 给后台留出读对话记录的时间：真后台稳住 3 秒、合并 3 秒，这里各 0.4 秒。 */
const ROOMY: AlertWindows = { holdMs: 400, mergeMs: 400 };

afterEach(() => { vi.useRealTimers(); });

/** 载荷里的链接，用看板自己的读法读出来；读不出（比如首页）是 null。 */
function linkIn(payloadText: string): AlertNavigationTarget | null {
  return parseAlertNavigationUrl(parseJson(payloadText, z.looseObject({ url: z.string() })).url, "https://board.example");
}

function aiNamed(address: string, name: string, conversation: readonly ClaudeRecord[]): PhoneAi {
  return { address, id: `m1:${address}`, name, conversation };
}

/** AI 在终端里问了一道选择题、还没人答：只在对话记录里看得到，没有经钩子登记。 */
const askedInRecord = (second: number, question: string): ClaudeRecord => ({
  ...aiSays(second, ""),
  message: {
    content: [{
      type: "tool_use", id: `toolu_ask_${String(second)}`, name: "AskUserQuestion",
      input: { questions: [{ question, header: "发布时间", multiSelect: false, options: [{ label: "今晚就发", description: "赶晚高峰" }, { label: "明早 9:00 发", description: "赶早高峰" }] }] },
    }],
  },
});

const HAND_STARTED = aiNamed("t1", "手开的发布工人", [
  ownerSays(1, "封面和文案都好了就发。"), aiSays(2, "**封面已核对。**后文按「先小红书、再抖音」的顺序发。"), askedInRecord(3, "这批内容今晚发，还是等明早 9:00 再发？"),
]);
const HAND_STARTED_TOO = aiNamed("t2", "手开的选题工人", [ownerSays(1, "把本周选题定下来。"), askedInRecord(2, "B 站这 2 条选题留哪一条？")]);

it("标准 2：问题只在对话记录里、之前没人拉过问题列表，推出去的链接照样带那道题的问题号", async () => {
  await withAlertBackend({ projectName: PROJECT_NAME, ais: [HAND_STARTED], windows: ROOMY }, async (backend) => {
    await backend.block(HAND_STARTED, "question");
    const link = linkIn(await backend.waitForAlert(1));

    const [asked] = await backend.listQuestions();
    expect(asked, "后台从对话记录里认得出这道题，看板能答").toMatchObject({ agentId: HAND_STARTED.id, kind: "ask_user", answerableOnBoard: true });
    expect(link, "推出去的链接写明 AI、等你、那道题的问题号").toEqual({ agentId: HAND_STARTED.id, focus: "waiting", questionId: asked?.id });
  });
});

it("标准 5：两个 AI 同时等你，问题都认得出来，合成一条的提醒照旧打开首页", async () => {
  await withAlertBackend({ projectName: PROJECT_NAME, ais: [HAND_STARTED, HAND_STARTED_TOO], windows: ROOMY }, async (backend) => {
    await Promise.all([backend.block(HAND_STARTED, "question"), backend.block(HAND_STARTED_TOO, "question")]);

    expect(parseJson(await backend.waitForAlert(1), z.looseObject({ url: z.string() })).url).toBe("/");
    expect(backend.received(), "合成一条，不是一个 AI 一条").toHaveLength(1);
  });
});

const NOTHING_ASKED = aiNamed("t1", "记录里没有问题的工人", [ownerSays(1, "先看看 README。"), aiSays(2, "**看完了。**后文等你定。")]);
const READ_FAILS = aiNamed("t2", "记录读不出来的工人", [ownerSays(1, "接着发。"), askedInRecord(2, "现在就发吗？")]);
const READ_STUCK = aiNamed("t3", "记录一直读不完的工人", [ownerSays(1, "接着发。"), askedInRecord(2, "现在就发吗？")]);

/** 拨假计时器走 `ms` 毫秒，再让已经开了头的读写、加密做完；计时器停在原处，所以没到点的事不会发生。做完就走，机器再忙最多等 2 秒真时间。 */
async function passTime(ms: number, settled: () => boolean): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  const giveUpAt = performance.now() + 2_000;
  while (!settled() && performance.now() < giveUpAt) await new Promise((resolve) => { setImmediate(resolve); });
}

it("标准 3：问题认不出来、认的时候报错、认到一半卡住，都在原来的点上照样推，链接不带问题号", async () => {
  const cases = [
    { ai: READ_STUCK, reading: "stuck", what: "一直卡住" },
    { ai: READ_FAILS, reading: "failing", what: "报错" },
    { ai: NOTHING_ASKED, reading: "readable", what: "记录里没有问题" },
  ] as const;
  await withAlertBackend({ projectName: PROJECT_NAME, ais: cases.map(({ ai }) => ai), windows: FAST }, async (backend) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    for (const [index, { ai, reading, what }] of cases.entries()) {
      backend.records.setReading(ai, reading);
      await backend.block(ai, "question");
      await passTime(FAST.holdMs, () => true);
      expect(backend.received(), `${what}：还在合并窗里，没到推的时候`).toHaveLength(index);

      await passTime(FAST.mergeMs, () => backend.received().length > index);

      expect(backend.received(), `${what}：合并窗一到就推，不多等一毫秒`).toHaveLength(index + 1);
      expect(linkIn(backend.received()[index] ?? ""), `${what}：链接进得了这个 AI 的对话，不带问题号`).toEqual({ agentId: ai.id, focus: "waiting", questionId: null });
    }
  });
});

const PROGRESS = "**第 1 批已核对。**后文按「先小红书、再抖音」的顺序发，README 里的 release 步骤也照改；标题、封面、话题标签都对过一遍。";
const COPYWRITER = aiNamed("t1", "选题整理工人", [ownerSays(1, "把本周选题按平台分好。"), aiSays(2, "**已分好三组。**小红书 6 条、抖音 4 条、B 站 2 条。")]);
const PUBLISHER = aiNamed("t2", "发布工人（iPhone 竖屏）", [
  ownerSays(1, "封面和文案都好了就发。"), ...[1, 2, 3, 4, 5, 6, 7, 8].map((batch) => aiSays(1 + batch, PROGRESS.replace("1", String(batch)).repeat(2))),
]);
const ASK_TITLE = "这批内容今晚发，还是等明早 9:00 再发？";
const ASK = {
  source: "hook", kind: "ask_user",
  askUser: { items: [{ question: ASK_TITLE, multiSelect: false, allowFreeText: false, options: [{ label: "今晚就发" }, { label: "明早 9:00 发" }] }] },
};
const COMMAND = "pnpm run publish:xiaohongshu -- --batch 本周选题";
const APPROVAL = { source: "hook", kind: "approval", approval: { toolName: "Bash", summary: "发布到小红书", command: COMMAND, inputPreview: null, suggestions: [] } };
const SCENE = { projectName: PROJECT_NAME, ais: [COPYWRITER, PUBLISHER], windows: FAST };

/** 屏幕上开着的就是这个 AI 的对话。 */
async function expectConversationOpen(page: Page, ai: PhoneAi): Promise<Locator> {
  const view = page.getByTestId("conversation-view").filter({ visible: true });
  await expect.poll(() => view.getByRole("heading").allInnerTexts(), { message: `手机上开着「${ai.name}」的对话`, timeout: 5_000 }).toContain(ai.name);
  return view;
}

async function tapOpenConversation(page: Page, ai: PhoneAi): Promise<void> {
  const row = page.getByTestId(`agent-open-${ai.id}`).filter({ visible: true });
  if ((await row.count()) === 0) await page.locator('[data-testid^="project-row-"] [aria-expanded="false"]').filter({ visible: true }).first().tap();
  await row.first().tap();
  await expectConversationOpen(page, ai);
}

/** 整块都在手机屏幕里，不用自己找。 */
async function expectOnScreen(target: Locator, what: string): Promise<void> {
  await expect.poll(async () => {
    const box = (await target.count()) === 1 ? await target.boundingBox() : null;
    return box !== null && box.y >= 0 && box.y + box.height <= IPHONE.context.viewport.height;
  }, { message: `${what}整块在屏幕里`, timeout: 5_000 }).toBe(true);
}

/** 对话下方现在停着的问题卡片（一次只停一张）是哪一道。 */
async function expectStoppedAt(page: Page, questionId: string, other: string): Promise<Locator> {
  const view = await expectConversationOpen(page, PUBLISHER);
  const cards = { [questionId]: "提醒说的那道", [other]: "更早问的另一道" };
  await expect.poll(async () => {
    const shown: string[] = [];
    for (const [id, name] of Object.entries(cards)) {
      if (await view.locator(`[data-testid="ask-user-dock-${id}"], [data-testid="approval-dock-${id}"]`).isVisible()) shown.push(name);
    }
    return shown;
  }, { message: "对话里停着的问题卡片", timeout: 5_000 }).toEqual(["提醒说的那道"]);
  return view;
}

/**
 * 后台为 `alerted` 推一条提醒，然后同一个 AI 的另一道问题 `earlier` 也挂上来，而且问的时间更早：
 * 后台那台电脑这时校了一次时，钟往回拨了 5 秒。于是「提醒说的那道」不是「最早那道」，看板光挑最早的就会停错。
 */
async function alertThenEarlierQuestion(backend: AlertBackend, kind: AskKind, alerted: unknown, earlier: unknown): Promise<{ readonly payload: string; readonly questionId: string; readonly earlierId: string }> {
  const questionId = await backend.registerQuestion(PUBLISHER, alerted);
  await backend.block(PUBLISHER, kind);
  const payload = await backend.waitForAlert(1);
  backend.clock.advance(-5_000);
  const earlierId = await backend.registerQuestion(PUBLISHER, earlier);
  expect((await backend.listQuestions()).map((question) => question.id), "后台列的次序：另一道排在提醒说的那道前面").toEqual([earlierId, questionId]);
  return { payload, questionId, earlierId };
}

it("标准 1（等你回答，iPhone 390×844）：点真后台推来的提醒，看板开着、没开着都停在提醒说的那道题上，手指能选", async () => {
  await withPhoneBoard(SCENE, async (phone, backend) => {
    await tapOpenConversation(phone.page, COPYWRITER);
    const { payload, questionId, earlierId } = await alertThenEarlierQuestion(backend, "question", ASK, APPROVAL);
    expect(linkIn(payload)?.questionId, "真后台推来的链接带着那道题的问题号").toBe(questionId);
    const expectAskedHere = async (page: Page): Promise<void> => {
      const view = await expectStoppedAt(page, questionId, earlierId);
      await expectOnScreen(view.getByText(ASK_TITLE), "问题");
      await view.getByText("明早 9:00 发", { exact: true }).tap();
      await expect.poll(() => view.getByRole("radio", { name: "明早 9:00 发" }).isChecked(), { message: "手指点一下就选中" }).toBe(true);
    };

    await phone.tapWhileOpen(payload);
    await expectAskedHere(phone.page);

    await expectAskedHere(await phone.tapWhileClosed(payload));
  });
});

it("标准 1（等你批准，iPhone 390×844）：正开着这个 AI 的对话、停在更早那道题上，点提醒换到要批准的那道；看板没开着也一样", async () => {
  await withPhoneBoard(SCENE, async (phone, backend) => {
    const { payload, questionId, earlierId } = await alertThenEarlierQuestion(backend, "permission", APPROVAL, ASK);
    expect(linkIn(payload)?.questionId, "真后台推来的链接带着那道题的问题号").toBe(questionId);
    const expectApprovalHere = async (page: Page): Promise<void> => {
      const view = await expectStoppedAt(page, questionId, earlierId);
      await expectOnScreen(view.getByTestId("question-command-text").getByText(COMMAND), "要批准的命令");
      await expectOnScreen(view.getByTestId(`question-allow-once-${questionId}`), "「允许」按钮");
    };
    await tapOpenConversation(phone.page, PUBLISHER);
    await expectOnScreen(phone.page.getByTestId(`ask-user-dock-${earlierId}`).getByText(ASK_TITLE), "点提醒之前，更早那道题");

    await phone.tapWhileOpen(payload);
    await expectApprovalHere(phone.page);

    await expectApprovalHere(await phone.tapWhileClosed(payload));
  });
});

const TONIGHT = { kind: "ask_user", answers: [{ question: ASK_TITLE, selectedLabels: ["今晚就发"] }] };
const LATEST = "**都发出去了。**小红书 6 条、抖音 4 条，链接已贴进表里。";

/** 后台推了「等你回答」，交办人答了，AI 接着干完又回了一段。返回那条旧提醒和它说的问题号。 */
async function answeredAlert(backend: AlertBackend): Promise<{ readonly payload: string; readonly questionId: string }> {
  const questionId = await backend.registerQuestion(PUBLISHER, ASK);
  await backend.block(PUBLISHER, "question");
  const payload = await backend.waitForAlert(1);
  expect(await backend.answer(questionId, TONIGHT), "从手机上答掉").toEqual({ status: 200, code: "" });
  await backend.resume(PUBLISHER);
  backend.records.append(PUBLISHER, [ownerSays(20, "今晚就发。"), aiSays(21, LATEST)]);
  return { payload, questionId };
}

/** 最新那段话整块露在对话区里（被输入框盖住、还在下面没滚到，都不算）。 */
async function isLatestInView(view: Locator): Promise<boolean> {
  const area = await view.getByTestId("conversation-scroll").boundingBox();
  const latest = view.getByText("链接已贴进表里");
  const box = (await latest.count()) === 1 ? await latest.boundingBox() : null;
  return area !== null && box !== null && box.y >= area.y && box.y + box.height <= area.y + area.height;
}

/** 停在对话最新处：最后一段话在屏幕上，没有问题卡片，也没有任何报错。 */
async function expectAtLatest(page: Page): Promise<void> {
  const view = await expectConversationOpen(page, PUBLISHER);
  await expect.poll(() => isLatestInView(view), { message: "滚到了对话最新处，最新那段话露在对话区里", timeout: 5_000 }).toBe(true);
  expect(await view.locator('[data-testid^="ask-user-dock-"], [data-testid^="approval-dock-"]').count(), "没有问题卡片").toBe(0);
  expect(await page.getByRole("alert").filter({ visible: true }).allInnerTexts(), "不弹错误").toEqual([]);
}

it("标准 4（已经答过，iPhone 390×844）：再点那条旧提醒，停在对话最新处，不报错", async () => {
  await withPhoneBoard(SCENE, async (phone, backend) => {
    await tapOpenConversation(phone.page, COPYWRITER);
    const { payload, questionId } = await answeredAlert(backend);
    expect(await backend.answer(questionId, TONIGHT), "后台还记得它，已经答过").toEqual({ status: 409, code: "QUESTION_ALREADY_RESOLVED" });

    await phone.tapWhileOpen(payload);
    await expectAtLatest(phone.page);

    await expectAtLatest(await phone.tapWhileClosed(payload));
  });
});

it("标准 4（已经答过，正翻着同一个 AI 的旧消息，iPhone 390×844）：点那条旧提醒，滚到对话最新处，不报错", async () => {
  await withPhoneBoard(SCENE, async (phone, backend) => {
    const { page } = phone;
    await tapOpenConversation(page, PUBLISHER);
    const { payload } = await answeredAlert(backend);
    await expectAtLatest(page);
    const readOlder = { fromX: 190, fromY: 250, toX: 190, toY: 600 };
    await dispatchRealTouchSwipe(page, readOlder);
    await dispatchRealTouchSwipe(page, readOlder);
    expect(await isLatestInView(page.getByTestId("conversation-view").filter({ visible: true })), "点提醒之前：手指往下滑，已经翻到旧消息，看不到最新那段话").toBe(false);

    await phone.tapWhileOpen(payload);

    await expectAtLatest(page);
  });
});

it("标准 4（找不到，iPhone 390×844）：后台已经不记得那道问题，点那条旧提醒，停在对话最新处，不报错", async () => {
  await withPhoneBoard(SCENE, async (phone, backend) => {
    const { payload, questionId } = await answeredAlert(backend);
    backend.clock.advance(10 * 60_000);
    await backend.listQuestions();
    expect(await backend.answer(questionId, TONIGHT), "后台已经找不到它").toEqual({ status: 404, code: "QUESTION_NOT_FOUND" });

    await expectAtLatest(await phone.tapWhileClosed(payload));
  });
});
