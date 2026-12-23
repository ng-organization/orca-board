import { AlertTriggeredItemSchema, type AlertSeverity, type WaitingKind } from "@orca-board/contract";
import type { Locator, Page } from "playwright-core";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { resolvePrebuiltBoardDist, type ResolvedBoardDist } from "../board-browser-test-fixture.ts";
import { buildAlertPushPayload, type AlertTriggeredDraft } from "../service/alert-payload-builder.ts";
import {
  bootPackedServiceWorker, postToOpenBoard, withAlertPhone, type PackedServiceWorker, type PhoneAi,
} from "./alert-click-destination-test-fixture.ts";
import { IPHONE, aiSays, ownerSays } from "./board-wide-layout-scrollbar-test-fixture.ts";

// 点手机提醒落到哪里：后台拼链接、看板认链接，两头连着跑。
// 载荷一律由后台真拼（buildAlertPushPayload，或真后台推出来的那一条），从不手写「正确链接」；看板那头是打包后的 service-worker.js 和真页面。
// 前半在 Node 里枚举各种提醒；后半只在 iPhone 竖屏 390×844 的真浏览器里走两条路：看板没开着、看板开着。
// 只能真机核对的：iPhone 主屏幕看板收到单个 AI 的提醒，点系统提醒直接进那个对话（系统弹提醒、拉起主屏幕看板这两步浏览器里测不到）。

const ORIGIN = "https://board.example";
const PROJECT_NAME = "社交内容工厂";
const QUESTION_ID = "q:askperm0001";
const ITEM = {
  agentId: "m1:t2", agentName: "接口工人 · 提醒合并逻辑", provider: "claude_code", projectId: `repo:${"a1".repeat(12)}`, projectName: PROJECT_NAME,
} as const;

interface AlertCase {
  readonly label: string;
  readonly severity: AlertSeverity;
  readonly waitingKind: WaitingKind | null;
  readonly questionId: string | null;
}

function draftOf(alert: AlertCase, agentIds: readonly string[]): AlertTriggeredDraft {
  const { severity, waitingKind, questionId } = alert;
  const merged = agentIds.length > 1;
  return {
    kind: "alert_triggered", tag: merged ? `merged:${severity}` : `agent:${ITEM.agentId}`, severity, waitingKind, merged, agentCount: agentIds.length,
    items: agentIds.map((agentId) => AlertTriggeredItemSchema.parse({ ...ITEM, agentId, status: severity, waitingKind, questionId })),
    unreadCounts: { total: agentIds.length, waiting: 0, error: 0, newReply: 0 },
  };
}

let dist: ResolvedBoardDist | null = null;
let phoneWorker: PackedServiceWorker | null = null;

beforeAll(async () => {
  dist = await resolvePrebuiltBoardDist();
  phoneWorker = bootPackedServiceWorker(dist.distDir, ORIGIN);
});

afterAll(async () => {
  await dist?.cleanup();
});

/** 手机收到后台拼的这条提醒，点一下。 */
async function tapAlert(draft: AlertTriggeredDraft, boardOpen: boolean): ReturnType<PackedServiceWorker["deliverAndTap"]> {
  if (phoneWorker === null) throw new Error("the packed service worker is not running");
  return phoneWorker.deliverAndTap(JSON.stringify(await buildAlertPushPayload(draft)), boardOpen);
}

it.each<AlertCase>([
  { label: "等你回答", severity: "waiting", waitingKind: "answer", questionId: QUESTION_ID },
  { label: "等你批准", severity: "waiting", waitingKind: "approval", questionId: QUESTION_ID },
  { label: "等你批准，后台还不知道问题号", severity: "waiting", waitingKind: "approval", questionId: null },
  { label: "出错", severity: "error", waitingKind: null, questionId: null },
  { label: "新回复", severity: "new_reply", waitingKind: null, questionId: null },
])("标准 1、3：单个 AI 的提醒（$label），后台拼的链接看板认得出 AI、焦点和问题号；看板开着、没开都去同一个地方", async (alert) => {
  const draft = draftOf(alert, [ITEM.agentId]);

  const open = await tapAlert(draft, true);
  expect(open.messages, "看板开着：页面收到一条站内跳转消息，写明 AI、焦点、问题号").toEqual([
    expect.objectContaining({ agentId: ITEM.agentId, focus: alert.severity, questionId: alert.questionId }),
  ]);
  expect(open, "看板开着：弹一条提醒，点了拉到最前面，不另开网页").toMatchObject({ shown: 1, focused: 1, opened: [] });

  const closed = await tapAlert(draft, false);
  expect(closed.opened, "看板没开：打开的就是同一个 AI 的链接").toEqual([open.messages[0]?.url]);
  expect(closed.opened, "看板没开：不是只打开首页").not.toEqual(["/"]);
});

it("标准 2：几个 AI 合成一条的提醒照旧打开首页，不进任何一个对话", async () => {
  const draft = draftOf({ label: "等你", severity: "waiting", waitingKind: null, questionId: null }, ["m1:t2", "m1:t3"]);

  expect(await tapAlert(draft, false), "看板没开：打开首页").toEqual({ shown: 1, opened: ["/"], focused: 0, messages: [] });
  expect(await tapAlert(draft, true), "看板开着：只拉到最前面").toEqual({ shown: 1, opened: [], focused: 1, messages: [] });
});

const COPYWRITER: PhoneAi = {
  address: "t1", id: "m1:t1", name: "选题整理工人",
  conversation: [ownerSays(1, "把本周选题按平台分好。"), aiSays(2, "**已分好三组。**小红书 6 条、抖音 4 条、B 站 2 条。")],
};
const PUBLISHER: PhoneAi = {
  address: "t2", id: "m1:t2", name: "发布工人（iPhone 竖屏）",
  conversation: [
    ownerSays(1, "封面和文案都好了就发。"),
    aiSays(2, "**封面已核对。**后文按「先小红书、再抖音」的顺序发，README 里的 release 步骤也照改；发之前要你定一件事。".repeat(6)),
  ],
};
const ASK_TITLE = "这批内容今晚发，还是等明早 9:00 再发？";
const ASK = {
  source: "hook", kind: "ask_user",
  askUser: { items: [{ question: ASK_TITLE, multiSelect: false, allowFreeText: false, options: [{ label: "今晚就发" }, { label: "明早 9:00 发" }] }] },
};
const COMMAND = "pnpm run publish:xiaohongshu -- --batch 本周选题";
const APPROVAL = {
  source: "hook", kind: "approval",
  approval: { toolName: "Bash", summary: "发布到小红书", command: COMMAND, inputPreview: null, suggestions: [] },
};

/** 屏幕上开着的就是这个 AI 的对话：对话标题是它的名字。 */
async function expectConversationOpen(page: Page, ai: PhoneAi): Promise<Locator> {
  const view = page.getByTestId("conversation-view").filter({ visible: true });
  await vi.waitFor(async () => {
    expect(await view.getByRole("heading").allInnerTexts(), `手机上开着「${ai.name}」的对话（空的就是停在首页）`).toContain(ai.name);
  }, { timeout: 5_000, interval: 50 });
  return view;
}

/** 手指点开首页上这个 AI 的对话（项目收着就先点开）。 */
async function tapOpenConversation(page: Page, ai: PhoneAi): Promise<void> {
  const row = page.getByTestId(`agent-open-${ai.id}`).filter({ visible: true });
  if ((await row.count()) === 0) await page.locator('[data-testid^="project-row-"] [aria-expanded="false"]').filter({ visible: true }).first().tap();
  await row.first().tap();
  await expectConversationOpen(page, ai);
}

async function expectOnScreen(target: Locator, what: string): Promise<void> {
  await target.waitFor({ state: "visible" });
  const box = await target.boundingBox();
  const { height } = IPHONE.context.viewport;
  expect(box !== null && box.y >= 0 && box.y + box.height <= height, `${what}整块在屏幕里，不用自己找：${JSON.stringify(box)}`).toBe(true);
}

it("标准 3、4（看板没开着，iPhone 390×844）：点真后台推来的「等你回答」，新打开的看板直接进那个 AI 的对话，那道题就在屏幕上，手指能选", async () => {
  await withAlertPhone(PROJECT_NAME, [COPYWRITER, PUBLISHER], async (phone) => {
    const { questionId, payloadText } = await phone.ask(PUBLISHER, "question", ASK);
    await phone.page.close();

    const tapped = await phone.deliverAndTap(payloadText, false);

    const page = await phone.openPage(new URL(tapped.opened[0] ?? "/", phone.origin).href);
    const view = await expectConversationOpen(page, PUBLISHER);
    const dock = view.getByTestId(`ask-user-dock-${questionId}`);
    await expectOnScreen(dock.getByText(ASK_TITLE), "问题");
    await dock.getByText("明早 9:00 发", { exact: true }).tap();
    await expect.poll(() => dock.getByRole("radio", { name: "明早 9:00 发" }).isChecked(), { message: "手指点一下就选中" }).toBe(true);
    expect(decodeURIComponent(tapped.opened[0] ?? ""), "真后台推来的链接带着那道题的问题号").toContain(questionId);
  });
});

it("标准 3、4（看板开着，iPhone 390×844）：正看着别的 AI 时点真后台推来的「等你批准」，同一个页面换到那个 AI 的对话，要批准的命令就在屏幕上", async () => {
  await withAlertPhone(PROJECT_NAME, [COPYWRITER, PUBLISHER], async (phone) => {
    await tapOpenConversation(phone.page, COPYWRITER);
    const { questionId, payloadText } = await phone.ask(PUBLISHER, "permission", APPROVAL);

    const tapped = await phone.deliverAndTap(payloadText, true);
    await postToOpenBoard(phone.page, tapped.messages);

    const view = await expectConversationOpen(phone.page, PUBLISHER);
    const dock = view.getByTestId(`approval-dock-${questionId}`);
    await expectOnScreen(dock.getByText(COMMAND), "要批准的命令");
    await expectOnScreen(dock.getByTestId(`question-allow-once-${questionId}`), "「允许」按钮");
    expect(tapped.messages.map((message) => message.questionId), "真后台推来的提醒带着那道题的问题号").toEqual([questionId]);
  });
});
