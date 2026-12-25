// @vitest-environment happy-dom
// 永远成立的不变量：只要后台脚本还活着且设备仍处在同一段有效配对里，任何点了发送但尚未送达目标 AI 的话，
// 整页重开前后既不凭空消失、不发成两条、不乱先后次序，也不写进 localStorage、sessionStorage、IndexedDB、Cache Storage；
// 一旦后台其实已经收下、设备退出配对，或后台脚本本身被系统停掉回收，旧话就绝不再冒出来。
import { ORPCError } from "@orpc/client";
import { parseJson } from "@orca-board/contract";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import {
  flushCrossThreadMessages,
  setDocumentVisibility,
  watchUnhandledRejections,
} from "../board-alerts/board-alerts-browser-test-fixture.ts";
import {
  boardSnapshot,
  type AgentSpec,
  type ProjectSpec,
} from "../board-alerts/board-alerts-data-test-fixture.ts";
import {
  mountConnectedAlertScene,
  resetBoardBetweenTests,
  tap,
} from "../board-alerts/board-alerts-render-test-fixture.tsx";
import {
  createAlertsFakeServer,
  type AlertsFakeServer,
} from "../board-alerts/board-alerts-server-test-fixture.ts";
import {
  expectAllFourStoragesFreeOf,
  expectOpenConversation,
  findEnabledComposer,
  quotePlainReplySubstring,
  tapSwitchAgent,
  trackAllDomStorageWrites,
  typeAndFlushComposer,
} from "../board-alerts/composer-draft-reload-test-fixture.tsx";

const ROSTER_PROJECT: ProjectSpec = {
  id: "local:m1:8181818181818181",
  name: "排班演练台",
};
const DUTY_AGENT: AgentSpec = {
  id: "m1:claude-r801",
  name: "排班主控助手",
  project: ROSTER_PROJECT,
  status: "idle",
  provider: "claude_code",
};
const LOG_AGENT: AgentSpec = {
  id: "m1:codex-r802",
  name: "日志巡检工人",
  project: ROSTER_PROJECT,
  status: "new_reply",
  provider: "codex",
};
const AGENTS = [DUTY_AGENT, LOG_AGENT] as const;
const SEED_REPLY = "排班演练台就绪，请交代下一步。";

const RETRYING_STATUS_RE = /未送出.*重试中|重试中/u;
const DELIVERED_OR_READ_RE = /已送达|已读/u;

const SendRequestSchema = z.object({
  text: z.string(),
  messageId: z.string(),
  expectedStatus: z.string(),
  imageIds: z.array(z.string()).optional(),
});

interface RecordedSendAttempt {
  readonly agentId: string;
  readonly messageId: string;
  readonly text: string;
  readonly expectedStatus: string;
}

interface DeliveredMessage {
  readonly agentId: string;
  readonly messageId: string;
  readonly text: string;
  readonly sentAt: string;
}

type SendMode = "ok" | "retryable_error" | "deliver_then_drop_response";

interface HeldSend {
  readonly entered: Promise<void>;
  release(): void;
}

interface RetryReloadServer extends AlertsFakeServer {
  sendMode: SendMode;
  visibleInConversation: boolean;
  readonly attempts: readonly RecordedSendAttempt[];
  readonly delivered: readonly DeliveredMessage[];
  holdNextSend(): HeldSend;
  attemptsForText(text: string): readonly RecordedSendAttempt[];
  deliveredTexts(agentId?: string): readonly string[];
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function terminalNotReadyResponse(agentId: string): Response {
  return jsonResponse(
    {
      defined: true,
      status: 503,
      code: "TERMINAL_NOT_READY",
      message: "TERMINAL_NOT_READY",
      data: { params: { agentId }, retryable: true, aiHint: "retry_with_backoff" },
    },
    503,
  );
}

function createHeldGate(): { readonly held: HeldSend; readonly waitForRelease: () => Promise<void> } {
  let markEntered = (): void => undefined;
  let openGate = (): void => undefined;
  const entered = new Promise<void>((resolve) => { markEntered = resolve; });
  const gate = new Promise<void>((resolve) => { openGate = resolve; });
  return {
    held: { entered, release: () => { openGate(); } },
    waitForRelease: async () => {
      markEntered();
      await gate;
    },
  };
}

function buildConversationReplyWithDelivered(
  agentId: string,
  delivered: readonly DeliveredMessage[],
  includeDelivered: boolean,
): Response {
  const nowIso = new Date().toISOString();
  const seedTs = new Date(Date.now() - 60_000).toISOString();
  const ownBlocks = includeDelivered
    ? delivered
        .filter((item) => item.agentId === agentId)
        .map((item, idx) => ({
          id: `b-own-${String(idx + 1)}`,
          sessionId: "sess-cur",
          timestamp: item.sentAt,
          kind: "owner_message",
          text: item.text,
          imageCount: 0,
          truncated: false,
          outputId: null,
        }))
    : [];
  return jsonResponse({
    agentId,
    serverTime: nowIso,
    conversationSeq: 1 + ownBlocks.length,
    hasPreviousSessions: false,
    mode: "conversation",
    sessionId: "sess-cur",
    isCurrentSession: true,
    blocks: [
      {
        id: "b-reply",
        sessionId: "sess-cur",
        timestamp: seedTs,
        kind: "assistant_reply",
        text: SEED_REPLY,
        isError: false,
        truncated: false,
        outputId: null,
      },
      ...ownBlocks,
    ],
    olderCursor: null,
    hasMoreOlder: false,
  });
}

function createRetryReloadServer(): RetryReloadServer {
  const base = createAlertsFakeServer();
  base.setConversationReply(DUTY_AGENT.id, SEED_REPLY);
  base.setConversationReply(LOG_AGENT.id, SEED_REPLY);
  const attempts: RecordedSendAttempt[] = [];
  const delivered: DeliveredMessage[] = [];
  const heldGates: Array<() => Promise<void>> = [];

  const recordDeliveredOnce = (agentId: string, messageId: string, text: string): DeliveredMessage => {
    const existing = delivered.find((item) => item.agentId === agentId && item.messageId === messageId);
    if (existing !== undefined) return existing;
    const entry: DeliveredMessage = { agentId, messageId, text, sentAt: new Date().toISOString() };
    delivered.push(entry);
    return entry;
  };

  const server: RetryReloadServer = {
    ...base,
    sendMode: "ok",
    visibleInConversation: true,
    attempts,
    delivered,
    holdNextSend() {
      const { held, waitForRelease } = createHeldGate();
      heldGates.push(waitForRelease);
      return held;
    },
    attemptsForText: (text) => attempts.filter((item) => item.text === text),
    deliveredTexts: (agentId = DUTY_AGENT.id) =>
      delivered.filter((item) => item.agentId === agentId).map((item) => item.text),
    fetch: async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const path = decodeURIComponent(new URL(req.url).pathname);
      const sendMatch = req.method === "POST" ? /^\/api\/agents\/([^/]+)\/messages$/u.exec(path) : null;
      if (sendMatch !== null) {
        const agentId = sendMatch[1] ?? "";
        const parsed = parseJson(await req.clone().text(), SendRequestSchema);
        attempts.push({
          agentId,
          messageId: parsed.messageId,
          text: parsed.text,
          expectedStatus: parsed.expectedStatus,
        });
        const waitGate = heldGates.shift();
        if (waitGate !== undefined) await waitGate();
        const already = delivered.find((d) => d.agentId === agentId && d.messageId === parsed.messageId);
        if (already !== undefined && server.sendMode !== "deliver_then_drop_response") {
          return jsonResponse({
            messageId: already.messageId,
            agentId,
            deliveryState: "delivered",
            deliveryTracking: "tracked",
            sentAt: already.sentAt,
            imageCount: 0,
          });
        }
        if (server.sendMode === "retryable_error") {
          return terminalNotReadyResponse(agentId);
        }
        const saved = recordDeliveredOnce(agentId, parsed.messageId, parsed.text);
        if (server.sendMode === "deliver_then_drop_response") {
          throw new TypeError("Failed to fetch");
        }
        return jsonResponse({
          messageId: saved.messageId,
          agentId,
          deliveryState: "delivered",
          deliveryTracking: "tracked",
          sentAt: saved.sentAt,
          imageCount: 0,
        });
      }
      const convMatch = req.method === "GET" ? /^\/api\/agents\/([^/]+)\/conversation$/u.exec(path) : null;
      if (convMatch !== null) {
        return buildConversationReplyWithDelivered(convMatch[1] ?? "", delivered, server.visibleInConversation);
      }
      return base.fetch(input, init);
    },
  };
  return server;
}

resetBoardBetweenTests();

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function setupTouchUser() {
  return userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTimeAsync(ms) });
}

async function settleSwAndTimers(advanceMs = 0): Promise<void> {
  await act(async () => {
    if (advanceMs > 0) await vi.advanceTimersByTimeAsync(advanceMs);
    await flushCrossThreadMessages();
    await flushCrossThreadMessages();
  });
}

function findMessageArticles(text: string): HTMLElement[] {
  const view = screen.getByTestId("conversation-view");
  return Array.from(view.querySelectorAll("article")).filter((el) => el.textContent.includes(text));
}

function isBeforeInDom(first: Element, second: Element): boolean {
  return (first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}

async function expectSingleRetryingBubble(text: string): Promise<HTMLElement> {
  return waitFor(() => {
    const articles = findMessageArticles(text);
    expect(articles, `重试队列里应有且仅有 1 条「${text}」`).toHaveLength(1);
    const bubble = articles[0];
    if (bubble === undefined) throw new Error("missing retrying article");
    expect(bubble.textContent.replace(text, "")).toMatch(RETRYING_STATUS_RE);
    return bubble;
  });
}

async function expectSingleDeliveredBubble(text: string): Promise<HTMLElement> {
  return waitFor(() => {
    const articles = findMessageArticles(text);
    expect(articles, `送达后对话里应有且仅有 1 条「${text}」`).toHaveLength(1);
    const bubble = articles[0];
    if (bubble === undefined) throw new Error("missing delivered article");
    const statusText = bubble.textContent.replace(text, "");
    expect(statusText).not.toMatch(RETRYING_STATUS_RE);
    expect(statusText).toMatch(DELIVERED_OR_READ_RE);
    return bubble;
  });
}

it("不变量（多状态纯分支内存核验）：无论消息在队列里等重试、点发送切后台才失败、多条排队还是已送达，整页重开前后总条数守恒、每句唯一编号、顺序不变且四种存储零残留", async () => {
  const user = setupTouchUser();
  const readWrites = trackAllDomStorageWrites();
  const server = createRetryReloadServer();
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone",
    server,
    snapshot: boardSnapshot(AGENTS),
  });
  onTestFinished(() => { scene.unmount(); });

  const msgDelivered = "不变量样本_其实已送达_101";
  const msgQueuedFirst = "不变量样本_队列首条_102";
  const msgBgFailed = "不变量样本_后台失败进队列_103";
  const markers = [msgDelivered, msgQueuedFirst, msgBgFailed];

  await tapSwitchAgent(DUTY_AGENT);

  // 第 1 句正常送达
  await typeAndFlushComposer(msgDelivered);
  await tap(user, screen.getByTestId("composer-send-button"));
  await waitFor(() => { expect(server.deliveredTexts()).toEqual([msgDelivered]); });

  // 第 2 句当场失败进入重试队列
  server.sendMode = "retryable_error";
  await typeAndFlushComposer(msgQueuedFirst);
  await tap(user, screen.getByTestId("composer-send-button"));
  await expectSingleRetryingBubble(msgQueuedFirst);

  // 第 3 句点发送后还没回包就切到后台，随后失败进入重试队列
  const holdThird = server.holdNextSend();
  await typeAndFlushComposer(msgBgFailed);
  await tap(user, screen.getByTestId("composer-send-button"));
  await holdThird.entered;
  act(() => { setDocumentVisibility("hidden"); });
  await settleSwAndTimers();
  holdThird.release();
  await expectSingleRetryingBubble(msgBgFailed);

  // 从后台直接整页重开
  scene.reopenAtUrl("/");
  await settleSwAndTimers();
  await tapSwitchAgent(DUTY_AGENT);

  const bFirst = await expectSingleRetryingBubble(msgQueuedFirst);
  const bSecond = await expectSingleRetryingBubble(msgBgFailed);
  expect(isBeforeInDom(bFirst, bSecond), "重开后队列先后次序恒等").toBe(true);
  expect(findMessageArticles(msgDelivered), "已送达的话只保留对话里的 1 条").toHaveLength(1);
  expect(await findEnabledComposer(), "已进队列或已送达的话不退回发话框").toHaveProperty("value", "");

  // 链路恢复后自动重试收尾：总条数与先后顺序守恒，每句话全程只有 1 个 messageId
  server.sendMode = "ok";
  await settleSwAndTimers(10_000);
  expect(server.deliveredTexts()).toEqual([msgDelivered, msgQueuedFirst, msgBgFailed]);
  for (const text of markers) {
    const ids = new Set(server.attemptsForText(text).map((a) => a.messageId));
    expect(ids.size, `「${text}」跨整页重开全程只能用同一个 messageId`).toBe(1);
    expect(findMessageArticles(text), `「${text}」最终在对话里只有 1 条`).toHaveLength(1);
  }
  await expectAllFourStoragesFreeOf(scene, readWrites(), markers, "invariant-complete");
});

it("次序 1：发送失败进了重试队列，再整页重开——话还在队列里并接着重试，沿用原消息编号，后台去重后对话与终端都只有一条", async () => {
  const user = setupTouchUser();
  const server = createRetryReloadServer();
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone",
    server,
    snapshot: boardSnapshot(AGENTS),
  });
  onTestFinished(() => { scene.unmount(); });

  const retryText = "次序一核验：进了队列再重开，全角标点、引号「甲乙」& <标签> 42";
  await tapSwitchAgent(DUTY_AGENT);

  // 首次请求后台其实已收下记入去重表、落盘尚未刷出，但回包在网络断开——手机端判定临时失败进入重试队列
  server.visibleInConversation = false;
  server.sendMode = "deliver_then_drop_response";
  await typeAndFlushComposer(retryText);
  await tap(user, screen.getByTestId("composer-send-button"));
  await expectSingleRetryingBubble(retryText);
  expect(await findEnabledComposer(), "进入重试队列后发话框已清空").toHaveProperty("value", "");

  // 后续重试在重开前继续报临时不可用
  server.sendMode = "retryable_error";
  const preReloadIds = server.attemptsForText(retryText).map((a) => a.messageId);
  expect(preReloadIds.length).toBeGreaterThanOrEqual(1);
  const originalMessageId = preReloadIds[0];

  // 整页重开：链路仍未恢复时，队列里这句话原样还在、标明未送出/重试中
  scene.reopenAtUrl("/");
  await settleSwAndTimers();
  await tapSwitchAgent(DUTY_AGENT);
  await expectSingleRetryingBubble(retryText);
  expect(await findEnabledComposer()).toHaveProperty("value", "");

  // 链路恢复：自动重发必须沿用原 messageId，后台去重不重复送终端，对话里只有 1 条
  server.visibleInConversation = true;
  server.sendMode = "ok";
  await settleSwAndTimers(10_000);

  const allIds = server.attemptsForText(retryText).map((a) => a.messageId);
  expect(allIds.length, "重开后应继续发起重试请求").toBeGreaterThan(preReloadIds.length);
  expect(new Set(allIds), "重开后重发必须沿用原消息编号").toEqual(new Set([originalMessageId]));
  expect(server.deliveredTexts(), "后台按原编号去重，绝不重复送成两条").toEqual([retryText]);
  await expectSingleDeliveredBubble(retryText);
});

it("次序 2（前台当场重开）：点了发送、结果没回来就整页重开，之后这次发送失败——话还在，恢复后送出沿用原编号且只有一条", async () => {
  const user = setupTouchUser();
  const server = createRetryReloadServer();
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone",
    server,
    snapshot: boardSnapshot(AGENTS),
  });
  onTestFinished(() => { scene.unmount(); });

  const inflightFailText = "次序二前台核验：结果没回来就重开，随后后台发送失败";
  await tapSwitchAgent(DUTY_AGENT);
  await typeAndFlushComposer(inflightFailText);

  server.sendMode = "retryable_error";
  const hold = server.holdNextSend();
  onTestFinished(() => { hold.release(); });
  await tap(user, screen.getByTestId("composer-send-button"));
  await hold.entered;
  expect(server.attemptsForText(inflightFailText)).toHaveLength(1);

  // 结果还没回来就整页重开，之后这次发送在后台以 503 失败
  scene.reopenAtUrl("/");
  hold.release();
  await settleSwAndTimers();
  await tapSwitchAgent(DUTY_AGENT);

  const composer = await findEnabledComposer();
  const retryingArticles = findMessageArticles(inflightFailText);
  const keptInComposer = composer.value === inflightFailText;
  const keptInRetryQueue =
    retryingArticles.length === 1 &&
    RETRYING_STATUS_RE.test(retryingArticles[0]?.textContent.replace(inflightFailText, "") ?? "");
  expect(keptInComposer || keptInRetryQueue, "没发成功的话重开后必须在发话框或重试队列里看得到").toBe(true);
  expect(server.deliveredTexts()).toEqual([]);

  // 链路恢复：若在发话框则点发送，若在重试队列则自动重试；无论哪条路都沿用原编号且只送一条
  server.sendMode = "ok";
  if (keptInComposer) {
    await tap(user, screen.getByTestId("composer-send-button"));
  }
  await settleSwAndTimers(10_000);

  expect(server.deliveredTexts()).toEqual([inflightFailText]);
  expect(
    new Set(server.attemptsForText(inflightFailText).map((a) => a.messageId)).size,
    "重开后再送必须沿用原消息编号",
  ).toBe(1);
});

it("次序 2（点发送后马上切走、失败进队列再重开）：结果没回来先切后台，随后这次发送失败进了队列，再整页重开——话还在队列里", async () => {
  const user = setupTouchUser();
  const server = createRetryReloadServer();
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone",
    server,
    snapshot: boardSnapshot(AGENTS),
  });
  onTestFinished(() => { scene.unmount(); });

  const switchFailText = "次序二切走核验：点发送马上切后台，失败进队列后再整页重开";
  await tapSwitchAgent(DUTY_AGENT);
  await typeAndFlushComposer(switchFailText);

  server.sendMode = "retryable_error";
  const hold = server.holdNextSend();
  onTestFinished(() => { hold.release(); });
  await tap(user, screen.getByTestId("composer-send-button"));
  await hold.entered;

  // 结果没回来时切到后台，随后这次发送失败转入重试队列，接着从提醒入口整页重开
  act(() => { setDocumentVisibility("hidden"); });
  await settleSwAndTimers();
  hold.release();
  await expectSingleRetryingBubble(switchFailText);

  scene.reopenAtUrl(`/?agent=${encodeURIComponent(DUTY_AGENT.id)}&focus=new_reply`);
  await settleSwAndTimers();
  await expectOpenConversation(DUTY_AGENT);

  await expectSingleRetryingBubble(switchFailText);
  expect(await findEnabledComposer()).toHaveProperty("value", "");

  server.sendMode = "ok";
  await settleSwAndTimers(10_000);
  expect(server.deliveredTexts()).toEqual([switchFailText]);
  expect(new Set(server.attemptsForText(switchFailText).map((a) => a.messageId)).size).toBe(1);
  await expectSingleDeliveredBubble(switchFailText);
});

it("次序 3：点了发送、结果没回来就整页重开，其实后台已经发成功——不再在发话框或队列里冒出来，对话里也不多一条", async () => {
  const user = setupTouchUser();
  const server = createRetryReloadServer();
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone",
    server,
    snapshot: boardSnapshot(AGENTS),
  });
  onTestFinished(() => { scene.unmount(); });

  const succeededText = "次序三核验：重开前结果没回，其实后台已经收下并写入对话";
  await tapSwitchAgent(DUTY_AGENT);
  await typeAndFlushComposer(succeededText);

  server.sendMode = "ok";
  const hold = server.holdNextSend();
  onTestFinished(() => { hold.release(); });
  await tap(user, screen.getByTestId("composer-send-button"));
  await hold.entered;
  expect(server.attemptsForText(succeededText)).toHaveLength(1);

  // 结果没回到旧页面就整页重开，同时后台完成这次发送
  scene.reopenAtUrl("/");
  hold.release();
  await settleSwAndTimers();
  await tapSwitchAgent(DUTY_AGENT);

  await waitFor(() => {
    expect(findMessageArticles(succeededText), "对话里已有后台收下的那 1 条").toHaveLength(1);
  });
  expect(await findEnabledComposer(), "其实已经发成功的话绝不再填回发话框").toHaveProperty("value", "");
  const article = findMessageArticles(succeededText)[0];
  expect(article?.textContent.replace(succeededText, "") ?? "", "不再显示成未送出或重试中").not.toMatch(
    RETRYING_STATUS_RE,
  );

  await settleSwAndTimers(10_000);
  expect(server.attemptsForText(succeededText), "新页面不会画蛇添足再发一次").toHaveLength(1);
  expect(server.deliveredTexts()).toEqual([succeededText]);
  expect(findMessageArticles(succeededText), "对话里始终只有 1 条").toHaveLength(1);
});

it("次序 4：重试队列里有两条话——整页重开后两条都还在且先后不变，恢复后各自沿用原编号送达", async () => {
  const user = setupTouchUser();
  const server = createRetryReloadServer();
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone",
    server,
    snapshot: boardSnapshot(AGENTS),
  });
  onTestFinished(() => { scene.unmount(); });

  const firstQueued = "次序四第 1 条：先核对配置目录";
  const secondQueued = "次序四第 2 条：再重启巡检任务";
  await tapSwitchAgent(DUTY_AGENT);

  server.sendMode = "retryable_error";
  await typeAndFlushComposer(firstQueued);
  await tap(user, screen.getByTestId("composer-send-button"));
  const preFirst = await expectSingleRetryingBubble(firstQueued);

  await typeAndFlushComposer(secondQueued);
  await tap(user, screen.getByTestId("composer-send-button"));
  const preSecond = await expectSingleRetryingBubble(secondQueued);
  expect(isBeforeInDom(preFirst, preSecond), "重开前第 1 条排在第 2 条前面").toBe(true);

  const firstIdBefore = server.attemptsForText(firstQueued)[0]?.messageId;
  const secondIdBefore = server.attemptsForText(secondQueued)[0]?.messageId;

  // 整页重开：两条都还在，先后不变，且不会串去别的对话
  scene.reopenAtUrl("/");
  await settleSwAndTimers();

  await tapSwitchAgent(LOG_AGENT);
  expect(findMessageArticles(firstQueued), "别的对话不串入第 1 条队列消息").toHaveLength(0);
  expect(findMessageArticles(secondQueued), "别的对话不串入第 2 条队列消息").toHaveLength(0);

  await tapSwitchAgent(DUTY_AGENT);
  const postFirst = await expectSingleRetryingBubble(firstQueued);
  const postSecond = await expectSingleRetryingBubble(secondQueued);
  expect(isBeforeInDom(postFirst, postSecond), "整页重开后两条的先后顺序保持不变").toBe(true);
  expect(await findEnabledComposer()).toHaveProperty("value", "");

  // 链路恢复：两条各自沿用原 messageId 送达，对话里先后仍保持不变且各只有 1 条
  server.sendMode = "ok";
  await settleSwAndTimers(10_000);

  expect(new Set(server.attemptsForText(firstQueued).map((a) => a.messageId))).toEqual(new Set([firstIdBefore]));
  expect(new Set(server.attemptsForText(secondQueued).map((a) => a.messageId))).toEqual(new Set([secondIdBefore]));
  expect(server.deliveredTexts()).toEqual([firstQueued, secondQueued]);
  const settledFirst = await expectSingleDeliveredBubble(firstQueued);
  const settledSecond = await expectSingleDeliveredBubble(secondQueued);
  expect(isBeforeInDom(settledFirst, settledSecond), "送达落座后两条的先后顺序仍不变").toBe(true);
});

it("次序 5：退出配对、设备被撤掉（401）后重新配对——重试队列彻底清空，不会带进新配对或后台偷发", async () => {
  const user = setupTouchUser();
  const server = createRetryReloadServer();
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone",
    server,
    snapshot: boardSnapshot(AGENTS),
  });
  onTestFinished(() => { scene.unmount(); });

  const oldPairMsgA = "次序五旧配对队列A_撤掉设备前已交过后台脚本";
  const oldPairMsgB = "次序五旧配对队列B_重开落地那刻才撞上401";
  await tapSwitchAgent(DUTY_AGENT);

  server.sendMode = "retryable_error";
  await typeAndFlushComposer(oldPairMsgA);
  await tap(user, screen.getByTestId("composer-send-button"));
  await expectSingleRetryingBubble(oldPairMsgA);

  // 前提：未退出配对时整页重开能找回队列里的话（防止未实现队列交接时本条空转假绿）
  scene.reopenAtUrl("/");
  await settleSwAndTimers();
  await tapSwitchAgent(DUTY_AGENT);
  await expectSingleRetryingBubble(oldPairMsgA);

  const failStreamUnauthorized = (): void => {
    const err401 = new ORPCError("UNAUTHORIZED", { message: "UNAUTHORIZED", status: 401 });
    scene.feed().failCurrent(err401);
  };

  // 路径 A：切过后台把队列交给后台脚本后，当前会话收到 401 退回配对页，重新配对并再整页重开一次
  act(() => { setDocumentVisibility("hidden"); });
  await settleSwAndTimers();
  act(() => {
    setDocumentVisibility("visible");
    failStreamUnauthorized();
  });
  await screen.findByTestId("auth-required");
  await settleSwAndTimers();

  const pushRosterAfterRepair = async (): Promise<void> => {
    await waitFor(() => { expect(scene.feed().connectCount).toBeGreaterThan(0); });
    act(() => { scene.feed().push(boardSnapshot(AGENTS)); });
    await settleSwAndTimers();
  };

  scene.reopenAtUrl("/#code=otc_reauth_retry_queue_a");
  await pushRosterAfterRepair();

  server.sendMode = "ok";
  await tapSwitchAgent(DUTY_AGENT);
  await settleSwAndTimers(10_000);
  expect(findMessageArticles(oldPairMsgA), "401 重新配对后旧重试队列绝不回来").toHaveLength(0);
  expect(await findEnabledComposer()).toHaveProperty("value", "");
  expect(server.deliveredTexts(), "旧配对里的重试消息在链路恢复后也绝不发出").toEqual([]);

  // 路径 B：新队列消息重开刚落地立刻遇到 401，就地重新配对后队列同样为空
  server.sendMode = "retryable_error";
  await typeAndFlushComposer(oldPairMsgB);
  await tap(user, screen.getByTestId("composer-send-button"));
  await expectSingleRetryingBubble(oldPairMsgB);

  scene.reopenAtUrl("/");
  act(() => { failStreamUnauthorized(); });
  await screen.findByTestId("auth-required");
  const nextCodeHash = "#code=otc_reauth_retry_queue_b";
  act(() => {
    window.location.hash = nextCodeHash;
    window.dispatchEvent(new Event("hashchange"));
  });
  await waitFor(() => { expect(screen.queryByTestId("auth-required")).toBeNull(); });
  await pushRosterAfterRepair();

  server.sendMode = "ok";
  await tapSwitchAgent(DUTY_AGENT);
  await settleSwAndTimers(10_000);
  expect(findMessageArticles(oldPairMsgB), "重开即遇 401 再配对后旧重试队列同样清空").toHaveLength(0);
  expect(await findEnabledComposer()).toHaveProperty("value", "");
  expect(server.deliveredTexts()).toEqual([]);
});

it("不落盘（ADR 0014）：重试队列里的话在入队时、交给后台脚本后、整页重开取回后，四种浏览器存储全程搜不到", async () => {
  const user = setupTouchUser();
  const readWrites = trackAllDomStorageWrites();
  const server = createRetryReloadServer();
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone",
    server,
    snapshot: boardSnapshot(AGENTS),
  });
  onTestFinished(() => { scene.unmount(); });

  const secretRetryProbe = "重试队列绝不落盘探针_7749";
  const markers = [secretRetryProbe, "7749"] as const;

  await tapSwitchAgent(DUTY_AGENT);
  server.sendMode = "retryable_error";
  await typeAndFlushComposer(secretRetryProbe);
  await tap(user, screen.getByTestId("composer-send-button"));
  const queuedBubble = await expectSingleRetryingBubble(secretRetryProbe);
  expect(queuedBubble.textContent).toContain(secretRetryProbe);
  expect(await findEnabledComposer(), "进入重试队列后发话框已清空").toHaveProperty("value", "");
  await expectAllFourStoragesFreeOf(scene, readWrites(), markers, "while-in-retry-queue");

  act(() => {
    setDocumentVisibility("hidden");
    window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: false }));
  });
  await settleSwAndTimers();
  await expectAllFourStoragesFreeOf(scene, readWrites(), markers, "after-sw-handoff");

  scene.reopenAtUrl("/");
  await settleSwAndTimers();
  await tapSwitchAgent(DUTY_AGENT);
  const restoredBubble = await expectSingleRetryingBubble(secretRetryProbe);
  expect(restoredBubble.textContent, "整页重开取回后队列气泡仍在").toContain(secretRetryProbe);
  expect(await findEnabledComposer(), "整页重开取回队列后发话框保持为空").toHaveProperty("value", "");
  await expectAllFourStoragesFreeOf(scene, readWrites(), markers, "after-reload-restore");
});

it("要不回来时兜底：后台脚本在重开前被系统停掉换新，照常进对话，不报错、不假装还在", async () => {
  const readRejections = watchUnhandledRejections();
  const user = setupTouchUser();
  const server = createRetryReloadServer();
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone",
    server,
    snapshot: boardSnapshot(AGENTS),
  });
  onTestFinished(() => { scene.unmount(); });

  const lostWhenSwKilled = "后台脚本被系统回收时要不回来的队列话_8820";
  await tapSwitchAgent(DUTY_AGENT);
  server.sendMode = "retryable_error";
  await typeAndFlushComposer(lostWhenSwKilled);
  await tap(user, screen.getByTestId("composer-send-button"));
  await expectSingleRetryingBubble(lostWhenSwKilled);

  await scene.reopenAfterSwRestart(`/?agent=${encodeURIComponent(DUTY_AGENT.id)}&focus=new_reply`);
  await settleSwAndTimers();

  await expectOpenConversation(DUTY_AGENT);
  expect(findMessageArticles(lostWhenSwKilled), "后台脚本内存已丢时不假装还在").toHaveLength(0);
  expect(await findEnabledComposer()).toHaveProperty("value", "");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(await readRejections()).toEqual([]);
});

async function openDutyConversation(
  server: RetryReloadServer,
  overrides: Pick<Parameters<typeof mountConnectedAlertScene>[0], "credentialStore"> = {},
) {
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone",
    server,
    snapshot: boardSnapshot(AGENTS),
    ...overrides,
  });
  onTestFinished(() => { scene.unmount(); });
  await tapSwitchAgent(DUTY_AGENT);
  return scene;
}

it("次序 4（两句一字不差）：前一句已送达并显示在对话里，紧接着又发同一句没发成——整页重开后后一句还在队列里，恢复后照样送达", async () => {
  const user = setupTouchUser();
  const server = createRetryReloadServer();
  const scene = await openDutyConversation(server);

  const repeated = "好的，继续";
  await typeAndFlushComposer(repeated);
  await tap(user, screen.getByTestId("composer-send-button"));
  await waitFor(() => { expect(server.deliveredTexts()).toEqual([repeated]); });
  // 重开一次，让前一句以对话里的正式消息出现，再发第二句
  scene.reopenAtUrl("/");
  await settleSwAndTimers();
  await tapSwitchAgent(DUTY_AGENT);
  await waitFor(() => { expect(findMessageArticles(repeated)).toHaveLength(1); });

  server.sendMode = "retryable_error";
  await typeAndFlushComposer(repeated);
  await tap(user, screen.getByTestId("composer-send-button"));
  await waitFor(() => { expect(findMessageArticles(repeated)).toHaveLength(2); });

  scene.reopenAtUrl("/");
  await settleSwAndTimers();
  await tapSwitchAgent(DUTY_AGENT);
  await settleSwAndTimers(100);
  expect(findMessageArticles(repeated), "没发成的那一句不能被当成前一句而删掉").toHaveLength(2);

  server.sendMode = "ok";
  await settleSwAndTimers(10_000);
  expect(server.deliveredTexts()).toEqual([repeated, repeated]);
});

it("次序 2（两句一字不差）：前一句已送达，又发同一句、结果没回来就重开、随后失败——后一句还在发话框或队列里", async () => {
  const user = setupTouchUser();
  const server = createRetryReloadServer();
  const scene = await openDutyConversation(server);

  const repeated = "可以，按这个做";
  await typeAndFlushComposer(repeated);
  await tap(user, screen.getByTestId("composer-send-button"));
  await waitFor(() => { expect(server.deliveredTexts()).toEqual([repeated]); });
  scene.reopenAtUrl("/");
  await settleSwAndTimers();
  await tapSwitchAgent(DUTY_AGENT);
  await waitFor(() => { expect(findMessageArticles(repeated)).toHaveLength(1); });

  server.sendMode = "retryable_error";
  const hold = server.holdNextSend();
  onTestFinished(() => { hold.release(); });
  await typeAndFlushComposer(repeated);
  await tap(user, screen.getByTestId("composer-send-button"));
  await hold.entered;
  scene.reopenAtUrl("/");
  hold.release();
  await settleSwAndTimers();
  await tapSwitchAgent(DUTY_AGENT);
  await settleSwAndTimers(100);

  const composer = await findEnabledComposer();
  const kept = composer.value === repeated || findMessageArticles(repeated).length === 2;
  expect(kept, "没发成的那一句不能被当成前一句而清掉").toBe(true);
});

it("重试时长从进队列那刻算：点发送后锁屏六分钟才知道失败，回来照常自动重试，不当场判成过期", async () => {
  const user = setupTouchUser();
  const server = createRetryReloadServer();
  await openDutyConversation(server);

  const lateFailText = "锁屏很久才知道没发成的话";
  server.sendMode = "retryable_error";
  const hold = server.holdNextSend();
  onTestFinished(() => { hold.release(); });
  await typeAndFlushComposer(lateFailText);
  await tap(user, screen.getByTestId("composer-send-button"));
  await hold.entered;
  await settleSwAndTimers(6 * 60_000);
  hold.release();
  await expectSingleRetryingBubble(lateFailText);

  server.sendMode = "ok";
  await settleSwAndTimers(10_000);
  expect(server.deliveredTexts()).toEqual([lateFailText]);
});

it("整页重开时那个 AI 已经走了：同一个终端里新来的 AI 看不到也收不到留给上一个 AI 的话", async () => {
  const user = setupTouchUser();
  const server = createRetryReloadServer();
  let roster = boardSnapshot(AGENTS);
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone",
    server,
    get snapshot() { return roster; },
  });
  onTestFinished(() => { scene.unmount(); });
  await tapSwitchAgent(DUTY_AGENT);

  const forPrevious = "留给上一个 AI 的话";
  server.sendMode = "retryable_error";
  await typeAndFlushComposer(forPrevious);
  await tap(user, screen.getByTestId("composer-send-button"));
  await expectSingleRetryingBubble(forPrevious);

  roster = boardSnapshot([LOG_AGENT]);
  scene.reopenAtUrl("/");
  await settleSwAndTimers();
  await tapSwitchAgent(LOG_AGENT);
  act(() => { scene.feed().push(boardSnapshot(AGENTS)); });
  await settleSwAndTimers();

  server.sendMode = "ok";
  await settleSwAndTimers(10_000);
  await tapSwitchAgent(DUTY_AGENT);
  expect(server.deliveredTexts(), "不能自动发给新来的 AI").toEqual([]);
  expect(findMessageArticles(forPrevious), "新来的 AI 的对话里不显示").toHaveLength(0);
});

it("整页重开后登录凭证两秒才读回来：队列等它读回来再接着重试，不拿空凭证去发、不判成失败", async () => {
  const user = setupTouchUser();
  const server = createRetryReloadServer();
  const answer = server.fetch;
  Object.assign(server, {
    fetch: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const req = input instanceof Request ? input : new Request(input, init);
      if (req.headers.get("authorization") !== null) return answer(req);
      return jsonResponse(
        {
          defined: true,
          status: 401,
          code: "UNAUTHORIZED",
          message: "UNAUTHORIZED",
          data: { params: {}, retryable: false, aiHint: "reauthenticate" },
        },
        401,
      );
    },
  });
  let token: string | null = "tok-owner";
  let waitForTokenRead = (): Promise<void> => Promise.resolve();
  const scene = await openDutyConversation(server, {
    credentialStore: {
      read: () => token,
      write: (next) => { token = next; },
      clear: () => { token = null; },
      hydrate: async () => {
        await waitForTokenRead();
        token = "tok-owner";
        return token;
      },
    },
  });

  const slowTokenText = "凭证读得慢时还在排队的话";
  server.sendMode = "retryable_error";
  await typeAndFlushComposer(slowTokenText);
  await tap(user, screen.getByTestId("composer-send-button"));
  await expectSingleRetryingBubble(slowTokenText);

  token = null;
  const slowRead = createHeldGate();
  onTestFinished(() => { slowRead.held.release(); });
  waitForTokenRead = slowRead.waitForRelease;
  scene.reopenAtUrl("/");
  await slowRead.held.entered;
  await settleSwAndTimers();
  await settleSwAndTimers(2_000);
  slowRead.held.release();
  await settleSwAndTimers();
  await tapSwitchAgent(DUTY_AGENT);
  await expectSingleRetryingBubble(slowTokenText);

  server.sendMode = "ok";
  await settleSwAndTimers(10_000);
  expect(server.deliveredTexts()).toEqual([slowTokenText]);
});

it("切过后台再回来取消了其中一条，页面随后被系统杀掉重开：取消的那条不会又自动发出去", async () => {
  const user = setupTouchUser();
  let killedBySystem = false;
  const swallowWhenKilled = (event: Event): void => { if (killedBySystem) event.stopImmediatePropagation(); };
  window.addEventListener("pagehide", swallowWhenKilled);
  document.addEventListener("visibilitychange", swallowWhenKilled);
  onTestFinished(() => {
    window.removeEventListener("pagehide", swallowWhenKilled);
    document.removeEventListener("visibilitychange", swallowWhenKilled);
  });
  const server = createRetryReloadServer();
  const scene = await openDutyConversation(server);

  const cancelled = "想了想不发的话";
  const keptText = "照旧要发的话";
  server.sendMode = "retryable_error";
  for (const text of [cancelled, keptText]) {
    await typeAndFlushComposer(text);
    await tap(user, screen.getByTestId("composer-send-button"));
    await expectSingleRetryingBubble(text);
  }
  act(() => { setDocumentVisibility("hidden"); });
  await settleSwAndTimers();
  act(() => { setDocumentVisibility("visible"); });
  await settleSwAndTimers();
  const bubble = await expectSingleRetryingBubble(cancelled);
  const cancelButton = bubble.querySelector('[data-testid^="cancel-retry-"]');
  if (cancelButton === null) throw new Error("missing cancel button");
  await tap(user, cancelButton);
  await settleSwAndTimers();
  expect(findMessageArticles(cancelled)).toHaveLength(0);

  // 系统直接杀掉页面时，旧页面来不及发出 pagehide、visibilitychange
  killedBySystem = true;
  scene.reopenAtUrl("/");
  killedBySystem = false;
  await settleSwAndTimers();
  server.sendMode = "ok";
  await settleSwAndTimers(10_000);
  expect(server.deliveredTexts()).not.toContain(cancelled);
});

it("次序 3（带引用）：带引用的话没回来就重开、其实已经发成功——正文和引用条都不再留在发话框里", async () => {
  const user = setupTouchUser();
  const server = createRetryReloadServer();
  const scene = await openDutyConversation(server);

  await quotePlainReplySubstring("请交代下一步");
  const quotedText = "带引用的话其实已经收下";
  await typeAndFlushComposer(quotedText);
  const hold = server.holdNextSend();
  onTestFinished(() => { hold.release(); });
  await tap(user, screen.getByTestId("composer-send-button"));
  await hold.entered;

  scene.reopenAtUrl("/");
  hold.release();
  await settleSwAndTimers();
  await tapSwitchAgent(DUTY_AGENT);
  await waitFor(() => { expect(findMessageArticles(quotedText)).toHaveLength(1); });
  await settleSwAndTimers(100);

  expect(await findEnabledComposer()).toHaveProperty("value", "");
  expect(screen.queryByTestId("composer-quote-0"), "已经发出去的引用不能留着混进下一句").toBeNull();
});

it("AI 走了、话留在页面上供复制时整页重开：同一个终端里新来的 AI 的对话里不出现这句话", async () => {
  const user = setupTouchUser();
  const server = createRetryReloadServer();
  const scene = await openDutyConversation(server);

  const forPrevious = "走之前没送到的话";
  server.sendMode = "retryable_error";
  await typeAndFlushComposer(forPrevious);
  await tap(user, screen.getByTestId("composer-send-button"));
  await expectSingleRetryingBubble(forPrevious);
  act(() => { scene.feed().push(boardSnapshot([LOG_AGENT])); });
  await waitFor(() => { expect(screen.getByTestId("conversation-view").textContent).toMatch(/未找到指定的 AI/u); });

  scene.reopenAtUrl("/");
  await settleSwAndTimers();
  await tapSwitchAgent(DUTY_AGENT);
  server.sendMode = "ok";
  await settleSwAndTimers(10_000);
  expect(server.deliveredTexts()).toEqual([]);
  expect(findMessageArticles(forPrevious)).toHaveLength(0);
});

it("次序 3（队列取回得比对话晚）：从提醒直接打开对话，队列里那条其实已经在对话里——取回后立刻撤掉，不再多发一次", async () => {
  const user = setupTouchUser();
  const server = createRetryReloadServer();
  const scene = await openDutyConversation(server);

  const alreadyDelivered = "后台收下了但回包断掉的话";
  server.sendMode = "deliver_then_drop_response";
  await typeAndFlushComposer(alreadyDelivered);
  await tap(user, screen.getByTestId("composer-send-button"));
  await expectSingleRetryingBubble(alreadyDelivered);
  const attemptsBefore = server.attemptsForText(alreadyDelivered).length;

  const lateReply = createHeldGate();
  onTestFinished(() => { lateReply.held.release(); });
  const worker = scene.sw();
  const receive = worker.receivePageMessage.bind(worker);
  vi.spyOn(worker, "receivePageMessage").mockImplementation(async (message) => {
    if (JSON.stringify(message.data).includes("orca:take-unsent-drafts")) await lateReply.waitForRelease();
    return receive(message);
  });
  scene.reopenAtUrl(`/?agent=${encodeURIComponent(DUTY_AGENT.id)}&focus=new_reply`);
  await lateReply.held.entered;
  await waitFor(() => { expect(findMessageArticles(alreadyDelivered)).toHaveLength(1); });
  lateReply.held.release();
  await settleSwAndTimers();
  await settleSwAndTimers(10_000);

  expect(findMessageArticles(alreadyDelivered)).toHaveLength(1);
  expect(server.attemptsForText(alreadyDelivered), "已经在对话里的话不再重发").toHaveLength(attemptsBefore);
});

async function sendInDuty(user: ReturnType<typeof setupTouchUser>, text: string, expectedBubbles: number): Promise<void> {
  await typeAndFlushComposer(text);
  await tap(user, screen.getByTestId("composer-send-button"));
  await waitFor(() => { expect(findMessageArticles(text)).toHaveLength(expectedBubbles); });
}

async function reopenDutyConversation(scene: Awaited<ReturnType<typeof openDutyConversation>>, homeMs = 0): Promise<void> {
  scene.reopenAtUrl("/");
  await settleSwAndTimers();
  if (homeMs > 0) await settleSwAndTimers(homeMs);
  await tapSwitchAgent(DUTY_AGENT);
  await settleSwAndTimers(100);
}

it("两句一字不差都在排队：重开后前一句先送达、后一句还没送到就点进对话——对话里的一条只能抵一句，后一句照样送达", async () => {
  const user = setupTouchUser();
  const server = createRetryReloadServer();
  const answer = server.fetch;
  let deliverOnlyOne = true;
  Object.assign(server, {
    fetch: (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      if (deliverOnlyOne && server.delivered.length > 0) server.sendMode = "retryable_error";
      return answer(input, init);
    },
  });
  const scene = await openDutyConversation(server);

  const repeated = "好的，继续";
  server.sendMode = "retryable_error";
  await sendInDuty(user, repeated, 1);
  await sendInDuty(user, repeated, 2);
  server.sendMode = "ok";
  await reopenDutyConversation(scene, 1_500);
  expect(server.deliveredTexts()).toEqual([repeated]);
  expect(findMessageArticles(repeated), "一条已送达、一条还在排队").toHaveLength(2);

  deliverOnlyOne = false;
  server.sendMode = "ok";
  await settleSwAndTimers(20_000);
  expect(server.deliveredTexts()).toEqual([repeated, repeated]);
});

it("两句一字不差：前一句后台收下但回包断了、后一句没发成——重开后只撤掉前一句，后一句照样送达", async () => {
  const user = setupTouchUser();
  const server = createRetryReloadServer();
  const scene = await openDutyConversation(server);

  const repeated = "可以，按这个做";
  server.sendMode = "deliver_then_drop_response";
  await sendInDuty(user, repeated, 1);
  server.sendMode = "retryable_error";
  await sendInDuty(user, repeated, 2);
  await reopenDutyConversation(scene);
  expect(findMessageArticles(repeated)).toHaveLength(2);

  server.sendMode = "ok";
  await settleSwAndTimers(20_000);
  expect(server.deliveredTexts()).toEqual([repeated, repeated]);
});

it.each(["对话里还没刷出来", "还排在 AI 自己的队里"])("两句一字不差：前一句已送达、%s，后一句没发成——重开后后一句照样送达", async (where) => {
  const user = setupTouchUser();
  const server = createRetryReloadServer();
  const answer = server.fetch;
  const queuedInAgent = where === "还排在 AI 自己的队里";
  Object.assign(server, {
    fetch: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const res = await answer(input, init);
      const url = input instanceof Request ? input.url : String(input);
      if (!queuedInAgent || !url.includes("/conversation")) return res;
      const page = parseJson(await res.text(), z.looseObject({}));
      const queuedMessages = server.delivered.slice(0, 1).map((item) => ({ id: "q-1", text: item.text, timestamp: item.sentAt }));
      return jsonResponse({ ...page, queuedMessages });
    },
  });
  const scene = await openDutyConversation(server);

  const repeated = "收到，接着做";
  server.visibleInConversation = false;
  await sendInDuty(user, repeated, 1);
  await waitFor(() => { expect(server.deliveredTexts()).toEqual([repeated]); });
  server.sendMode = "retryable_error";
  await sendInDuty(user, repeated, 2);
  server.visibleInConversation = !queuedInAgent;
  await reopenDutyConversation(scene);

  server.sendMode = "ok";
  await settleSwAndTimers(20_000);
  expect(server.deliveredTexts()).toEqual([repeated, repeated]);
});

it("两句一字不差：前一句在排队、后一句结果没回来就重开——前一句送达后，后一句还在发话框", async () => {
  const user = setupTouchUser();
  const server = createRetryReloadServer();
  const answer = server.fetch;
  let hangNewSends = false;
  Object.assign(server, {
    fetch: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const req = input instanceof Request ? input : new Request(input, init);
      if (hangNewSends && req.method === "POST" && req.url.endsWith("/messages")) {
        const { messageId } = parseJson(await req.clone().text(), SendRequestSchema);
        if (messageId !== server.attempts[0]?.messageId) return Promise.withResolvers<Response>().promise;
      }
      return answer(req);
    },
  });
  const scene = await openDutyConversation(server);

  const repeated = "行，就这样";
  server.sendMode = "retryable_error";
  await sendInDuty(user, repeated, 1);
  hangNewSends = true;
  await sendInDuty(user, repeated, 1);
  server.sendMode = "ok";
  await reopenDutyConversation(scene, 1_500);
  expect(server.deliveredTexts()).toEqual([repeated]);
  expect(await findEnabledComposer(), "没发成的后一句不能被前一句抵掉").toHaveProperty("value", repeated);
});

it.each(["名单比取回晚到", "取回比名单晚到"])("整页重开时那个 AI 已经走了、%s：队列里的话不抢先发给同一个终端里新来的 AI", async (order) => {
  const user = setupTouchUser();
  const server = createRetryReloadServer();
  const rosterIsLate = order === "名单比取回晚到";
  let roster: ReturnType<typeof boardSnapshot> | null = boardSnapshot(AGENTS);
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone",
    server,
    get snapshot() { return roster; },
  });
  onTestFinished(() => { scene.unmount(); });
  await tapSwitchAgent(DUTY_AGENT);

  const forPrevious = "只说给上一个 AI 的话";
  server.sendMode = "retryable_error";
  await sendInDuty(user, forPrevious, 1);

  const takeReply = createHeldGate();
  onTestFinished(() => { takeReply.held.release(); });
  const worker = scene.sw();
  const receive = worker.receivePageMessage.bind(worker);
  vi.spyOn(worker, "receivePageMessage").mockImplementation(async (message) => {
    if (!rosterIsLate && JSON.stringify(message.data).includes("orca:take-unsent-drafts")) await takeReply.waitForRelease();
    return receive(message);
  });
  server.sendMode = "ok";
  roster = rosterIsLate ? null : boardSnapshot([LOG_AGENT]);
  scene.reopenAtUrl("/");
  await settleSwAndTimers();
  await settleSwAndTimers(rosterIsLate ? 2_000 : 0);
  if (rosterIsLate) act(() => { scene.feed().push(boardSnapshot([LOG_AGENT])); });
  await settleSwAndTimers();
  takeReply.held.release();
  await settleSwAndTimers();
  act(() => { scene.feed().push(boardSnapshot(AGENTS)); });
  await settleSwAndTimers(10_000);
  expect(server.deliveredTexts(), "名单没到之前不能先发，名单里没有它就不发").toEqual([]);
});

it.each(["后一句已经回包", "后一句的结果没回来就重开"])("两句一字不差：后一句越过排队的前一句先进了对话、%s——重开后前一句不被它抵掉，照样送达", async (when) => {
  const user = setupTouchUser();
  const server = createRetryReloadServer();
  const answer = server.fetch;
  const loseReply = when === "后一句的结果没回来就重开";
  let firstId: string | null = null;
  let holdFirst = true;
  Object.assign(server, {
    fetch: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const req = input instanceof Request ? input : new Request(input, init);
      if (req.method !== "POST" || !req.url.endsWith("/messages")) return answer(req);
      const { messageId } = parseJson(await req.clone().text(), SendRequestSchema);
      firstId ??= messageId;
      if (messageId === firstId) return holdFirst ? terminalNotReadyResponse(DUTY_AGENT.id) : answer(req);
      const res = await answer(req);
      return loseReply ? Promise.withResolvers<Response>().promise : res;
    },
  });
  const scene = await openDutyConversation(server);

  const repeated = "就照这个来";
  await sendInDuty(user, repeated, 1);
  await sendInDuty(user, repeated, loseReply ? 1 : 2);
  await waitFor(() => { expect(server.deliveredTexts()).toEqual([repeated]); });
  await reopenDutyConversation(scene);

  holdFirst = false;
  await settleSwAndTimers(20_000);
  expect(server.deliveredTexts()).toEqual([repeated, repeated]);
});
