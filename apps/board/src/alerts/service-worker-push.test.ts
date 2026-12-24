import { AgentIdSchema, QuestionIdSchema } from "@orca-board/contract";
import { enShellRecovery, zhCnShellRecovery } from "@orca-board/i18n";
import { expect, it } from "vitest";
import { z } from "zod";
import { findForbiddenWords } from "../testing/board-alerts/board-alerts-copy-test-fixture.ts";
import {
  BOARD_ORIGIN,
  alertTarget,
  createFakeServiceWorker,
  dumpCacheEntries,
  shownNavigateUrl,
  type FakeServiceWorkerOptions,
} from "../testing/board-alerts/board-alerts-service-worker-test-fixture.ts";
import { createServiceWorkerPushHandlers, type AlertClickInput, type AlertDisplayData } from "./service-worker-push.ts";

// Service Worker 收推送、点开提醒的规则。坏载荷也必须弹一条兜底提醒（ADR 0016：iPhone 上每条推送都必须弹出来，不能静默推）。
// 事件接线、主屏幕独立应用 navigate 持久记忆与杀进程重起，见 pairing/shell/service-worker.push-events.test.ts。

const CLAUDE_ID = AgentIdSchema.parse("m1:claude-7f3a");
const CODEX_ID = AgentIdSchema.parse("m1:codex-9b2c");
const AGY_ID = AgentIdSchema.parse("m1:agy-4e1d");
const QUESTION_ID = QuestionIdSchema.parse("q:askperm0001");
const ALERT_URL = `/?agent=${encodeURIComponent(CLAUDE_ID)}&focus=waiting&question=${encodeURIComponent(QUESTION_ID)}`;
const ALERT_TARGET = { origin: BOARD_ORIGIN, pathname: "/", agent: CLAUDE_ID, focus: "waiting", question: QUESTION_ID };
const ALERT_DATA: AlertDisplayData = { url: ALERT_URL, agentId: CLAUDE_ID, kind: "waiting", questionId: QUESTION_ID };

const WAITING_PAYLOAD = {
  title: "Claude · 看板重构", body: "等你批准：要不要合入「夜间配色」？", tag: `agent:${CLAUDE_ID}`, url: ALERT_URL,
  kind: "waiting", merged: false, agentId: CLAUDE_ID, questionId: QUESTION_ID,
  unreadCounts: { total: 3, waiting: 1, error: 1, newReply: 1 },
};

const THREE_AI_PAYLOADS = [
  {
    providerLabel: "Claude（AskUserQuestion 等你回答）",
    agentId: CLAUDE_ID,
    focus: "waiting",
    questionId: QUESTION_ID,
    payload: WAITING_PAYLOAD,
  },
  {
    providerLabel: "Codex（exec_command 出错）",
    agentId: CODEX_ID,
    focus: "error",
    questionId: null,
    payload: {
      title: "Codex · 社交内容工厂",
      body: "出错：exec_command 退出码 1",
      tag: `agent:${CODEX_ID}`,
      url: `/?agent=${encodeURIComponent(CODEX_ID)}&focus=error`,
      kind: "error",
      merged: false,
      agentId: CODEX_ID,
      questionId: null,
      unreadCounts: { total: 2, waiting: 1, error: 1, newReply: 0 },
    },
  },
  {
    providerLabel: "Antigravity（PLANNER_RESPONSE 待查看）",
    agentId: AGY_ID,
    focus: "new_reply",
    questionId: null,
    payload: {
      title: "Antigravity · 家庭任务平台",
      body: "待查看",
      tag: `agent:${AGY_ID}`,
      url: `/?agent=${encodeURIComponent(AGY_ID)}&focus=new_reply`,
      kind: "new_reply",
      merged: false,
      agentId: AGY_ID,
      questionId: null,
      unreadCounts: { total: 1, waiting: 0, error: 0, newReply: 1 },
    },
  },
] as const;

const EXTERNAL_URLS = [
  { label: "外站 https 地址", url: "https://evil.example/?agent=m1:claude-7f3a&focus=waiting" },
  { label: "协议相对的外站地址", url: "//evil.example/phish" },
  { label: "javascript: 伪协议", url: "javascript:alert(1)" },
];

async function receivePush(payload: string | null | object, options?: FakeServiceWorkerOptions) {
  const sw = createFakeServiceWorker(options);
  const raw = typeof payload === "object" && payload !== null ? JSON.stringify(payload) : payload;
  await createServiceWorkerPushHandlers(sw.host).handlePush(raw);
  return sw;
}

async function clickAlert(data: AlertClickInput["data"], options?: FakeServiceWorkerOptions) {
  const sw = createFakeServiceWorker(options);
  await createServiceWorkerPushHandlers(sw.host).handleNotificationClick({ data, close: () => { sw.log.push("close"); } });
  return sw;
}

it.each([
  { label: "支持角标", badge: "supported", badgeCalls: [3] },
  { label: "没有角标接口", badge: "missing", badgeCalls: [] },
  { label: "角标接口拒绝", badge: "rejects", badgeCalls: [3] },
] as const)("收到推送（$label）：按 tag 弹一条能再次响起的提醒，带上跳转数据，角标写未处理总数", async ({ badge, badgeCalls }) => {
  const sw = await receivePush(WAITING_PAYLOAD, { badge });

  const { title, body, tag } = WAITING_PAYLOAD;
  expect(sw.alerts).toMatchObject([{
    title, options: { body, tag, renotify: true, data: { agentId: CLAUDE_ID, kind: "waiting", questionId: QUESTION_ID } },
  }]);
  expect(alertTarget(sw.alerts[0]?.options.data?.url ?? "")).toEqual(ALERT_TARGET);
  expect(sw.badgeCalls).toEqual(badgeCalls);
});

it.each(THREE_AI_PAYLOADS)(
  "没记过主屏幕独立应用（如电脑浏览器、安卓）收到 $providerLabel 推送：提醒不带 navigate，且弹提醒时不预存待取去处",
  async ({ agentId, focus, questionId, payload }) => {
    const sw = await receivePush(payload);

    expect(alertTarget(sw.alerts[0]?.options.data?.url ?? "")).toEqual({
      origin: BOARD_ORIGIN,
      pathname: "/",
      agent: agentId,
      focus,
      question: questionId,
    });
    expect(shownNavigateUrl(sw.alerts[0]), "没记过主屏幕独立应用时不带 navigate").toBeUndefined();
    expect(await dumpCacheEntries(sw.caches), "弹提醒时不预存去处，划掉提醒回前台不会误跳").toEqual([]);
  },
);

it("收到推送：总数为 0 时清掉角标，不设 0", async () => {
  const sw = await receivePush({ ...WAITING_PAYLOAD, unreadCounts: { total: 0, waiting: 0, error: 0, newReply: 0 } });

  expect(sw.badgeCalls).toEqual(["clear"]);
});

it("收到推送：几个 AI 合成的一条（没有单个 AI）照样弹出、去处是首页且默认不带 navigate", async () => {
  const sw = await receivePush({
    title: "3 个 AI 等你查看", body: "看板重构 2、家庭任务平台 1", tag: "merged:new_reply", url: "/",
    kind: "new_reply", merged: true, agentId: null, questionId: null,
    unreadCounts: { total: 5, waiting: 1, error: 1, newReply: 3 },
  });

  expect(sw.alerts).toMatchObject([{ title: "3 个 AI 等你查看", options: { tag: "merged:new_reply", data: { url: "/" } } }]);
  expect(shownNavigateUrl(sw.alerts[0])).toBeUndefined();
  expect(sw.badgeCalls).toEqual([5]);
});

it.each(EXTERNAL_URLS)("收到推送：载荷里的$label 不写进提醒，跳转地址换成看板首页", async ({ url }) => {
  const sw = await receivePush({ ...WAITING_PAYLOAD, url });

  expect(sw.alerts.map((alert) => alert.options.data?.url)).toEqual(["/"]);
});

it.each([
  { label: "没有载荷", raw: null },
  { label: "空串", raw: "" },
  { label: "损坏的 JSON", raw: "{\"title\": \"Claude" },
  { label: "不是对象的 JSON", raw: "[1,2,3]" },
  { label: "纯数字", raw: "42" },
  { label: "缺 title 等字段", raw: "{\"body\":\"等你批准\"}" },
  { label: "字段类型全错", raw: "{\"title\":5,\"tag\":[],\"unreadCounts\":\"lots\"}" },
])("收到坏载荷（$label）：不抛错，弹一条中英双语的兜底提醒，不碰角标", async ({ raw }) => {
  const sw = await receivePush(raw);

  expect(sw.alerts).toHaveLength(1);
  const { title = "", options } = sw.alerts[0] ?? {};
  expect(title.trim()).not.toBe("");
  expect(options?.body).toContain(zhCnShellRecovery["shell_recovery.push_fallback_body"]);
  expect(options?.body).toContain(enShellRecovery["shell_recovery.push_fallback_body"]);
  expect(findForbiddenWords(`${title}\n${options?.body ?? ""}`)).toEqual([]);
  expect(sw.badgeCalls).toEqual([]);
});

it("点开提醒：已有看板窗口时先关提醒，再聚焦它、发站内跳转消息并把去处存进 Cache Storage，不新开窗口", async () => {
  const sw = await clickAlert(ALERT_DATA, { windowUrls: [`${BOARD_ORIGIN}/`] });

  expect(sw.log).toEqual(["close", "focus", "postMessage"]);
  const messages = sw.windows[0]?.messages ?? [];
  expect(messages).toMatchObject([{ type: "orca:navigate-alert", agentId: CLAUDE_ID, focus: "waiting", questionId: QUESTION_ID }]);
  expect(messages.map((message) => alertTarget(z.object({ url: z.string() }).parse(message).url))).toEqual([ALERT_TARGET]);
  const cachedDump = JSON.stringify(await dumpCacheEntries(sw.caches));
  expect(cachedDump, "notificationclick 把去处存进 Cache Storage 作退路").toContain(CLAUDE_ID);
});

it.each([
  { label: "没有打开的窗口", windowUrls: [] },
  { label: "只有别的网站的窗口", windowUrls: ["https://other.example/"] },
])("点开提醒：$label 时先关提醒，再新开看板窗口，直接带上要去的 AI 和问题", async ({ windowUrls }) => {
  const sw = await clickAlert(ALERT_DATA, { windowUrls });

  expect(sw.log).toEqual(["close", "openWindow"]);
  expect(sw.openedUrls.map(alertTarget)).toEqual([ALERT_TARGET]);
});

it("点开提醒：已有窗口聚焦失败时不抛错，照样发站内跳转消息、把去处存进 Cache Storage，并新开窗口去那个 AI", async () => {
  const sw = await clickAlert(ALERT_DATA, { windowUrls: [`${BOARD_ORIGIN}/`], focusFails: true });

  expect(sw.windows[0]?.messages).toMatchObject([{ type: "orca:navigate-alert", agentId: CLAUDE_ID }]);
  expect(sw.openedUrls.map(alertTarget)).toEqual([ALERT_TARGET]);
  expect(JSON.stringify(await dumpCacheEntries(sw.caches)), "focus() 报错时 Cache Storage 里有待取去处").toContain(CLAUDE_ID);
});

it("点开提醒：postMessage 没报错但页面没收到时不抛错，仍把去处存进 Cache Storage 供回到前台时来取", async () => {
  const sw = await clickAlert(
    { url: `/?agent=${encodeURIComponent(CODEX_ID)}&focus=error`, agentId: CODEX_ID, kind: "error", questionId: null },
    { windowUrls: [`${BOARD_ORIGIN}/`], dropPostMessage: true },
  );

  expect(JSON.stringify(await dumpCacheEntries(sw.caches)), "postMessage 丢失时 Cache Storage 里有待取去处").toContain(CODEX_ID);
  expect(sw.openedUrls).toEqual([]);
});

it.each([
  ...EXTERNAL_URLS.map(({ label, url }) => ({ label, data: { url } })),
  { label: "data 缺省", data: undefined },
  { label: "data 不是对象", data: "garbage" },
  { label: "data 里没有 url", data: { agentId: CLAUDE_ID } },
])("点开提醒：$label 时不抛错，关掉提醒，只打开看板首页且不把外站或坏地址存进 Cache Storage", async ({ data }) => {
  const sw = await clickAlert(data);

  expect(sw.log).toEqual(["close", "openWindow"]);
  expect(sw.openedUrls.map((url) => new URL(url, BOARD_ORIGIN).href)).toEqual([`${BOARD_ORIGIN}/`]);
  expect(JSON.stringify(await dumpCacheEntries(sw.caches))).not.toContain("evil.example");
});

it("点开提醒：外站地址遇到已打开的看板窗口时只聚焦，不发跳转、不开外站、不存外站去处", async () => {
  const sw = await clickAlert({ url: "https://evil.example/?agent=m1:claude-7f3a&focus=waiting" }, { windowUrls: [`${BOARD_ORIGIN}/`] });

  expect(sw.windows[0]?.isFocused()).toBe(true);
  const combined = JSON.stringify([sw.windows[0]?.messages, sw.openedUrls, await dumpCacheEntries(sw.caches)]);
  expect(combined).not.toContain("evil.example");
});
