import { AlertTriggeredItemSchema, parseJson, type AgentProvider, type AlertSeverity, type WaitingKind } from "@orca-board/contract";
import type { Locator, Page } from "playwright-core";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
import { resolvePrebuiltBoardDist, type ResolvedBoardDist } from "../board-browser-test-fixture.ts";
import { dispatchVisibility } from "../board-quota-measure-test-fixture.ts";
import { buildAlertPushPayload, type AlertTriggeredDraft } from "../service/alert-payload-builder.ts";
import {
  bootPackedServiceWorker, postToOpenBoard, withAlertPhone, type PackedCacheDumpEntry, type PackedServiceWorker, type PhoneAi,
} from "./alert-click-destination-test-fixture.ts";
import { IPHONE, aiSays, ownerSays } from "./board-wide-layout-scrollbar-test-fixture.ts";

// 点手机提醒落到哪里：后台拼链接、看板认链接，两头连着跑。
// 载荷一律由后台真拼（buildAlertPushPayload，或真后台推出来的那一条），从不手写「正确链接」；看板那头是打包后的 service-worker.js 和真页面。
// 覆盖 Claude（claude_code）、Codex（codex / exec_command）、Antigravity（agy / PLANNER_RESPONSE + ask_question）三种真实样例，
// 并验证未发草稿不落盘（有草稿时不带 navigate、页面不重开走 Cache Storage 取回切对话且原草稿还在内存；清空后下一条又带 navigate、系统打开地址直达对话）及后台 alert_opened 日志。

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
  readonly provider?: AgentProvider;
}

function draftOf(alert: AlertCase, agentIds: readonly string[]): AlertTriggeredDraft {
  const { severity, waitingKind, questionId, provider = "claude_code" } = alert;
  const merged = agentIds.length > 1;
  return {
    kind: "alert_triggered", tag: merged ? `merged:${severity}` : `agent:${ITEM.agentId}`, severity, waitingKind, merged, agentCount: agentIds.length,
    items: agentIds.map((agentId) => AlertTriggeredItemSchema.parse({ ...ITEM, provider, agentId, status: severity, waitingKind, questionId })),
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

async function tapAlert(draft: AlertTriggeredDraft, boardOpen: boolean): ReturnType<PackedServiceWorker["deliverAndTap"]> {
  if (phoneWorker === null) throw new Error("the packed service worker is not running");
  return phoneWorker.deliverAndTap(JSON.stringify(await buildAlertPushPayload(draft)), boardOpen);
}

it.each<AlertCase>([
  { label: "Claude 等你回答", severity: "waiting", waitingKind: "answer", questionId: QUESTION_ID, provider: "claude_code" },
  { label: "Codex 等你批准", severity: "waiting", waitingKind: "approval", questionId: QUESTION_ID, provider: "codex" },
  { label: "Antigravity 等你回答（还不知道问题号）", severity: "waiting", waitingKind: "answer", questionId: null, provider: "agy" },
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
  address: "t1", id: "m1:t1", name: "选题整理工人", provider: "claude_code",
  conversation: [ownerSays(1, "把本周选题按平台分好。"), aiSays(2, "**已分好三组。**小红书 6 条、抖音 4 条、B 站 2 条。")],
};
const PUBLISHER: PhoneAi = {
  address: "t2", id: "m1:t2", name: "发布工人（iPhone 竖屏）", provider: "claude_code",
  conversation: [
    ownerSays(1, "封面和文案都好了就发。"),
    aiSays(2, "**封面已核对。**后文按「先小红书、再抖音」的顺序发，README 里的 release 步骤也照改；发之前要你定一件事。".repeat(6)),
  ],
};
const CODEX_MIGRATOR: PhoneAi = {
  address: "t3", id: "m1:t3", name: "数据迁移工人", provider: "codex",
  conversation: [],
};
const AGY_THEMER: PhoneAi = {
  address: "t4", id: "m1:t4", name: "夜间配色工人", provider: "agy",
  conversation: [
    { step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>调好主屏幕深色对比度</USER_REQUEST>" },
    {
      step_index: 1, type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", created_at: "2026-12-20T09:00:00.000Z",
      content: "**对比度已调好。**等你定先上预发还是直接发正式。",
      tool_calls: [{ id: "agy_tc_1", name: "ask_question", args: { questions: [{ question: "夜间配色先在预发环境试一天还是直接发正式？", options: ["先在预发试一天", "直接发正式"] }] } }],
    },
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
const CODEX_CMD = "pnpm run db:migrate";
const CODEX_APPROVAL = {
  source: "hook", kind: "approval",
  approval: {
    toolName: "exec_command", summary: "执行数据库迁移", command: CODEX_CMD,
    inputPreview: "{\"cmd\":\"pnpm run db:migrate\",\"workdir\":\"/work/social-factory-t3\"}", suggestions: [],
  },
};
const AGY_ASK_TITLE = "夜间配色先在预发环境试一天还是直接发正式？";
const AGY_ASK = {
  source: "hook", kind: "ask_user",
  askUser: { items: [{ question: AGY_ASK_TITLE, multiSelect: false, allowFreeText: true, options: [{ label: "先在预发试一天" }, { label: "直接发正式" }] }] },
};
const UNSENT_DRAFT = "**结论。**后文先不发，等核完提醒落点与日志再一并提交（全角标点、mixed 中英）……";

async function expectConversationOpen(page: Page, ai: PhoneAi): Promise<Locator> {
  const view = page.getByTestId("conversation-view").filter({ visible: true });
  await vi.waitFor(async () => {
    expect(await view.getByRole("heading").allInnerTexts(), `手机上开着「${ai.name}」的对话（空的就是停在首页）`).toContain(ai.name);
  }, { timeout: 5_000, interval: 50 });
  return view;
}

async function tapOpenConversation(page: Page, ai: PhoneAi): Promise<void> {
  const drawerBtn = page.getByTestId("mobile-drawer-trigger").filter({ visible: true });
  if ((await drawerBtn.count()) > 0) await drawerBtn.first().tap();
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

async function syncPackedCachesIntoBrowser(page: Page, entries: readonly PackedCacheDumpEntry[]): Promise<void> {
  await page.evaluate(`(async (items) => {
    for (const item of items) {
      const cache = await caches.open(item.bucket);
      await cache.put(item.url, new Response(item.text, { headers: item.headers }));
    }
  })(${JSON.stringify(entries)})`);
}

async function readBrowserStorageDump(page: Page): Promise<string> {
  return z.string().parse(await page.evaluate(`(async () => {
    const readS = (s) => Array.from({ length: s.length }, (_, i) => { const k = s.key(i) ?? ""; return k + "=" + (s.getItem(k) ?? ""); });
    const cacheText = [];
    for (const b of await caches.keys()) {
      const c = await caches.open(b);
      for (const req of await c.keys()) { const r = await c.match(req); cacheText.push(req.url + ":" + (r ? await r.text() : "")); }
    }
    return JSON.stringify({ local: readS(localStorage), session: readS(sessionStorage), cache: cacheText });
  })()`));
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

it("#1693 真浏览器（iPhone 主屏幕 390×844，Claude / Codex / Antigravity）：有草稿时不带 navigate 且不落盘、页面不重开走 Cache Storage 取一次即作废保住草稿；清空后下一条恢复带 navigate、系统打开地址直达对话，后台记 alert_opened", async () => {
  await withAlertPhone(PROJECT_NAME, [COPYWRITER, CODEX_MIGRATOR, AGY_THEMER], async (phone) => {
    await tapOpenConversation(phone.page, COPYWRITER);
    await phone.page.getByTestId("composer-textarea").fill(UNSENT_DRAFT);
    expect(await readBrowserStorageDump(phone.page), "浏览器存储里搜不到未发草稿").not.toContain("核完提醒落点");

    const codex = await phone.ask(CODEX_MIGRATOR, "permission", CODEX_APPROVAL);
    await dispatchVisibility(phone.page, "hidden");
    const shownWithDraft = await phone.swWorker.deliverPushOnly(codex.payloadText);
    expect(shownWithDraft.navigate, "有未发草稿时提醒不带 navigate，避免系统重开页面冲掉草稿").toBeUndefined();
    await phone.swWorker.tapLastShown(true);
    const dumped = await phone.swWorker.dumpCaches();
    expect(dumped.length, "notificationclick 把待取去处写入了 Cache Storage").toBeGreaterThan(0);
    await syncPackedCachesIntoBrowser(phone.page, dumped);
    await dispatchVisibility(phone.page, "visible");

    const codexView = await expectConversationOpen(phone.page, CODEX_MIGRATOR);
    await expectOnScreen(codexView.getByTestId(`approval-dock-${codex.questionId}`).getByText(CODEX_CMD, { exact: true }), "Codex exec_command 批准卡");

    await tapOpenConversation(phone.page, COPYWRITER);
    expect(await phone.page.getByTestId("composer-textarea").inputValue(), "页面没重开，内存里的未发草稿一字不差还在").toBe(UNSENT_DRAFT);
    await dispatchVisibility(phone.page, "hidden");
    await dispatchVisibility(phone.page, "visible");
    await expectConversationOpen(phone.page, COPYWRITER);

    await phone.page.getByTestId("composer-textarea").fill("");
    const agy = await phone.ask(AGY_THEMER, "question", AGY_ASK);
    const expectedAgyUrl = new URL(parseJson(agy.payloadText, z.looseObject({ url: z.string() })).url, phone.origin).href;
    const shownAfterClear = await phone.swWorker.deliverPushOnly(agy.payloadText);
    expect(shownAfterClear.navigate, "清空未发草稿后下一条提醒恢复带完整同源 navigate").toBe(expectedAgyUrl);
    await phone.page.goto(shownAfterClear.navigate ?? "/");
    const agyView = await expectConversationOpen(phone.page, AGY_THEMER);
    await expectOnScreen(agyView.getByTestId(`ask-user-dock-${agy.questionId}`).getByText(AGY_ASK_TITLE), "Antigravity 答题卡");

    await expect.poll(() => phone.readServerLogs().filter((l) => l.event === "alert_opened").length, { timeout: 5_000 }).toBe(2);
    const openedLogs = phone.readServerLogs().filter((l) => l.event === "alert_opened");
    expect(Object.values(openedLogs[0]?.fields ?? {})).toEqual(expect.arrayContaining([CODEX_MIGRATOR.id, "pickup"]));
    expect(Object.values(openedLogs[1]?.fields ?? {})).toEqual(expect.arrayContaining([AGY_THEMER.id, "url"]));
    expect(openedLogs[0]?.fields?.["swVersion"], "第一条 alert_opened（pickup）记录的 service worker 版本不许是 legacy").toEqual(
      expect.stringMatching(/^(?!legacy$|unsupported$)\S+$/u),
    );
    expect(openedLogs[1]?.fields?.["swVersion"], "第二条 alert_opened（url）记录的 service worker 版本不许是 legacy").toEqual(
      expect.stringMatching(/^(?!legacy$|unsupported$)\S+$/u),
    );
  }, { standalone: true });
});
