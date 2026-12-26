// @vitest-environment happy-dom
// 永远成立的不变量：一句话发出去时认定的是哪一个 AI，就只会送给那一个；
// 只要同一个终端编号下换了人，哪怕只是断线重连或整页重开，旧话也绝不送给新来的 AI，
// 原文留着显示「未送出」、看得见也抄得走。
// 假后台照真后台办：发话请求带着 expectedInstanceKey、跟终端里现在那个 AI 对不上就拒绝；没带就照收。
import { parseJson, type Segment5BoardEvent } from "@orca-board/contract";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { flushCrossThreadMessages } from "../board-alerts/board-alerts-browser-test-fixture.ts";
import {
  agentStatusEvent,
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
  tapSwitchAgent,
  typeAndFlushComposer,
} from "../board-alerts/composer-draft-reload-test-fixture.tsx";

const PROJECT: ProjectSpec = {
  id: "local:m1:9292929292929292",
  name: "值守换人演练台",
};
const DUTY_AGENT: AgentSpec = {
  id: "m1:claude-seat-1",
  name: "值守老助手",
  project: PROJECT,
  status: "idle",
  provider: "claude_code",
};
const OTHER_AGENT: AgentSpec = {
  id: "m1:codex-seat-2",
  name: "巡检记录员",
  project: PROJECT,
  status: "new_reply",
  provider: "codex",
};
const SEED_REPLY = "值守台已连接，请说明任务。";
const RETRYING_STATUS_RE = /未送出.*重试中|重试中/u;
const UNSENT_OR_MISSING_RE = /未送出|未找到指定的 AI/u;

const INSTANCE_OLD = "inst-old-1001";
const INSTANCE_NEW = "inst-new-2002";

const SendBodySchema = z.object({
  text: z.string(),
  messageId: z.string(),
  expectedInstanceKey: z.string().optional(),
});

interface RecordedAttempt {
  readonly agentId: string;
  readonly messageId: string;
  readonly text: string;
  readonly expectedInstanceKey: string | undefined;
}

interface RosterServer extends AlertsFakeServer {
  sendMode: "ok" | "retryable_error";
  sessionId: string;
  /** 值守终端里现在这个 AI 的 instanceKey；旧版后台没有，是 undefined。 */
  seatKey: string | undefined;
  /** 下一次发话先挂着没回音，调用返回的函数才报断网。 */
  hangNextSend(): () => void;
  readonly attempts: readonly RecordedAttempt[];
  deliveredTexts(agentId?: string): readonly string[];
  attemptsForText(text: string): readonly RecordedAttempt[];
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function withInstanceKeys(
  event: Segment5BoardEvent,
  keysById: Readonly<Record<string, string>>,
): Segment5BoardEvent {
  if (event.kind !== "snapshot") return event;
  return {
    ...event,
    projects: event.projects.map((project) => ({
      ...project,
      agents: project.agents.map((agent) => {
        const key = keysById[agent.id];
        if (key === undefined) return agent;
        return Object.assign({ ...agent }, { instanceKey: key });
      }),
    })),
  };
}

function makeRosterSnapshot(
  duty: AgentSpec,
  instanceKey?: string,
): Segment5BoardEvent {
  const base = boardSnapshot([duty, OTHER_AGENT]);
  if (instanceKey === undefined) return base;
  return withInstanceKeys(base, { [duty.id]: instanceKey });
}

function createRosterServer(): RosterServer {
  const base = createAlertsFakeServer();
  base.setConversationReply(DUTY_AGENT.id, SEED_REPLY);
  base.setConversationReply(OTHER_AGENT.id, SEED_REPLY);
  const attempts: RecordedAttempt[] = [];
  const delivered: Array<RecordedAttempt & { readonly sentAt: string }> = [];
  let hanging: Promise<Response> | null = null;

  const server: RosterServer = {
    ...base,
    sendMode: "ok",
    sessionId: "sess-initial",
    seatKey: INSTANCE_OLD,
    hangNextSend: () => {
      let fail = (): void => undefined;
      hanging = new Promise<void>((resolve) => { fail = resolve; }).then(() => { throw new TypeError("Failed to fetch"); });
      return () => { fail(); };
    },
    attempts,
    deliveredTexts: (agentId = DUTY_AGENT.id) =>
      delivered.filter((item) => item.agentId === agentId).map((item) => item.text),
    attemptsForText: (text) => attempts.filter((item) => item.text === text),
    fetch: async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const path = decodeURIComponent(new URL(req.url).pathname);
      const sendMatch = req.method === "POST" ? /^\/api\/agents\/([^/]+)\/messages$/u.exec(path) : null;
      if (sendMatch !== null) {
        const agentId = sendMatch[1] ?? "";
        const body = parseJson(await req.clone().text(), SendBodySchema);
        const { expectedInstanceKey } = body;
        attempts.push({ agentId, messageId: body.messageId, text: body.text, expectedInstanceKey });
        const held = hanging;
        hanging = null;
        if (held !== null) return held;
        if (server.sendMode === "retryable_error") {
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
        const isReplaced = agentId === DUTY_AGENT.id && server.seatKey !== undefined && server.seatKey !== expectedInstanceKey;
        if (expectedInstanceKey !== undefined && isReplaced) {
          return jsonResponse(
            { defined: true, status: 404, code: "AGENT_NOT_FOUND", message: "AGENT_NOT_FOUND", data: { params: { agentId } } },
            404,
          );
        }
        const already = delivered.find(
          (item) => item.agentId === agentId && item.messageId === body.messageId,
        );
        const sentAt = already?.sentAt ?? new Date().toISOString();
        if (already === undefined) {
          delivered.push({ agentId, messageId: body.messageId, text: body.text, expectedInstanceKey, sentAt });
        }
        return jsonResponse({
          messageId: body.messageId,
          agentId,
          deliveryState: "delivered",
          deliveryTracking: "tracked",
          sentAt,
          imageCount: 0,
        });
      }
      const convMatch = req.method === "GET" ? /^\/api\/agents\/([^/]+)\/conversation$/u.exec(path) : null;
      if (convMatch !== null) {
        const agentId = convMatch[1] ?? "";
        const nowIso = new Date().toISOString();
        const ownBlocks = delivered
          .filter((item) => item.agentId === agentId)
          .map((item, idx) => ({
            id: `b-own-${String(idx + 1)}`,
            sessionId: server.sessionId,
            timestamp: item.sentAt,
            kind: "owner_message",
            text: item.text,
            imageCount: 0,
            truncated: false,
            outputId: null,
          }));
        return jsonResponse({
          agentId,
          serverTime: nowIso,
          conversationSeq: 1 + ownBlocks.length,
          hasPreviousSessions: false,
          mode: "conversation",
          sessionId: server.sessionId,
          isCurrentSession: true,
          blocks: [
            {
              id: "b-reply",
              sessionId: server.sessionId,
              timestamp: new Date(Date.now() - 60_000).toISOString(),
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

async function queueMessageInDuty(
  user: ReturnType<typeof setupTouchUser>,
  text: string,
): Promise<HTMLElement> {
  await typeAndFlushComposer(text);
  await tap(user, screen.getByTestId("composer-send-button"));
  return waitFor(() => {
    const articles = findMessageArticles(text);
    expect(articles).toHaveLength(1);
    const bubble = articles[0];
    if (bubble === undefined) throw new Error("missing queued bubble");
    expect(bubble.textContent.replace(text, "")).toMatch(RETRYING_STATUS_RE);
    return bubble;
  });
}

it.each(["同名同类", "换了程序"])(
  "断线期间原来的 AI 退出、同编号的新 AI 起来、重连（%s）：旧话不送给新 AI，原文看得到",
  async (kind) => {
    const user = setupTouchUser();
    const server = createRosterServer();
    const initial = makeRosterSnapshot(DUTY_AGENT, INSTANCE_OLD);
    const scene = await mountConnectedAlertScene({
      device: "iphone_standalone",
      server,
      snapshot: initial,
    });
    onTestFinished(() => { scene.unmount(); });
    await tapSwitchAgent(DUTY_AGENT);

    const oldMessage = "只留给断线前那个老助手的话";
    server.sendMode = "retryable_error";
    await queueMessageInDuty(user, oldMessage);

    // 断线后重连，名单里编号没变，但 instanceKey 已换成新 AI 的值
    const replacement: AgentSpec = {
      ...DUTY_AGENT,
      name: "值守新助手",
      ...(kind === "换了程序" ? { provider: "codex" as const } : {}),
    };
    act(() => { scene.feed().dropNetwork(); });
    await settleSwAndTimers();
    server.seatKey = INSTANCE_NEW;
    act(() => {
      scene.feed().restore();
      scene.feed().push(makeRosterSnapshot(replacement, INSTANCE_NEW));
    });
    server.sendMode = "ok";
    await settleSwAndTimers(10_000);

    expect(server.deliveredTexts(), "换人后旧话绝不能送到同编号的新 AI").toEqual([]);
    const articles = findMessageArticles(oldMessage);
    expect(articles, "旧话原文仍留在对话里给人看和抄").toHaveLength(1);
    expect(articles[0]?.textContent).toContain(oldMessage);
    expect(screen.getByTestId("conversation-view").textContent).toMatch(UNSENT_OR_MISSING_RE);
  },
);

it.each(["同名同类", "换了程序"])(
  "整页重开时那个终端里已经换了人（%s）：旧话同样不送给新 AI",
  async (kind) => {
    const user = setupTouchUser();
    const server = createRosterServer();
    let currentRoster = makeRosterSnapshot(DUTY_AGENT, INSTANCE_OLD);
    const scene = await mountConnectedAlertScene({
      device: "iphone_standalone",
      server,
      get snapshot() { return currentRoster; },
    });
    onTestFinished(() => { scene.unmount(); });
    await tapSwitchAgent(DUTY_AGENT);

    const oldMessage = "整页重开前留给老助手的话";
    server.sendMode = "retryable_error";
    await queueMessageInDuty(user, oldMessage);

    const replacement: AgentSpec = {
      ...DUTY_AGENT,
      name: "重开后的新助手",
      ...(kind === "换了程序" ? { provider: "codex" as const } : {}),
    };
    currentRoster = makeRosterSnapshot(replacement, INSTANCE_NEW);
    server.seatKey = INSTANCE_NEW;
    server.sendMode = "ok";
    scene.reopenAtUrl("/");
    await settleSwAndTimers();
    await settleSwAndTimers(10_000);

    expect(server.deliveredTexts(), "整页重开时若已换人，旧话绝不能送到新 AI").toEqual([]);
    await tapSwitchAgent(replacement);
    expect(findMessageArticles(oldMessage), "重开以后原文要能看到一次").toHaveLength(1);
    expect(screen.getByTestId("conversation-view").textContent).toMatch(UNSENT_OR_MISSING_RE);
  },
);

it("只是断线、没换人（同一个 instanceKey）：重连以后照旧接着送，只送到一次", async () => {
  const user = setupTouchUser();
  const server = createRosterServer();
  const roster = makeRosterSnapshot(DUTY_AGENT, INSTANCE_OLD);
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone",
    server,
    snapshot: roster,
  });
  onTestFinished(() => { scene.unmount(); });
  await tapSwitchAgent(DUTY_AGENT);

  const msg = "断线期间没发成但没换人";
  server.sendMode = "retryable_error";
  await queueMessageInDuty(user, msg);

  act(() => { scene.feed().dropNetwork(); });
  await settleSwAndTimers();
  act(() => {
    scene.feed().restore();
    scene.feed().push(makeRosterSnapshot(DUTY_AGENT, INSTANCE_OLD));
  });
  server.sendMode = "ok";
  await settleSwAndTimers(10_000);

  expect(server.deliveredTexts()).toEqual([msg]);
  expect(new Set(server.attemptsForText(msg).map((a) => a.messageId)).size).toBe(1);
});

it("后台重启、AI 都没变（instanceKey 相同）：不误认成换了人，照旧接着送", async () => {
  const user = setupTouchUser();
  const server = createRosterServer();
  let roster = makeRosterSnapshot(DUTY_AGENT, INSTANCE_OLD);
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone",
    server,
    get snapshot() { return roster; },
  });
  onTestFinished(() => { scene.unmount(); });
  await tapSwitchAgent(DUTY_AGENT);

  const msg = "后台重启后仍要送达的旧话";
  server.sendMode = "retryable_error";
  await queueMessageInDuty(user, msg);

  // 后台重启后推送新的初始快照，AI 没换所以 instanceKey 保持不变
  roster = makeRosterSnapshot(DUTY_AGENT, INSTANCE_OLD);
  scene.reopenAtUrl("/");
  await settleSwAndTimers();
  server.sendMode = "ok";
  await settleSwAndTimers(10_000);

  expect(server.deliveredTexts()).toEqual([msg]);
  expect(new Set(server.attemptsForText(msg).map((a) => a.messageId)).size).toBe(1);
});

it("后台是旧版本、名单里没有 instanceKey：照现在的样子办，请求里不带它，不报错", async () => {
  const user = setupTouchUser();
  const server = createRosterServer();
  server.seatKey = undefined;
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone",
    server,
    snapshot: makeRosterSnapshot(DUTY_AGENT),
  });
  onTestFinished(() => { scene.unmount(); });
  await tapSwitchAgent(DUTY_AGENT);

  const msg = "旧版后台无标识照旧重试";
  server.sendMode = "retryable_error";
  await queueMessageInDuty(user, msg);

  act(() => { scene.feed().dropNetwork(); });
  await settleSwAndTimers();
  act(() => {
    scene.feed().restore();
    scene.feed().push(makeRosterSnapshot(DUTY_AGENT));
  });
  server.sendMode = "ok";
  await settleSwAndTimers(10_000);

  expect(server.deliveredTexts()).toEqual([msg]);
  expect(server.attempts.filter((a) => a.expectedInstanceKey !== undefined), "旧后台不认识这个字段").toEqual([]);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("同一个 AI 清空对话（对话编号变了、instanceKey 没变）：不算换人，照旧接着送", async () => {
  const user = setupTouchUser();
  const server = createRosterServer();
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone",
    server,
    snapshot: makeRosterSnapshot(DUTY_AGENT, INSTANCE_OLD),
  });
  onTestFinished(() => { scene.unmount(); });
  await tapSwitchAgent(DUTY_AGENT);

  const msg = "清空对话后依然属于同一个 AI";
  server.sendMode = "retryable_error";
  await queueMessageInDuty(user, msg);

  server.sessionId = "sess-after-clear";
  act(() => { scene.feed().push(makeRosterSnapshot(DUTY_AGENT, INSTANCE_OLD)); });
  server.sendMode = "ok";
  await settleSwAndTimers(10_000);

  expect(server.deliveredTexts()).toEqual([msg]);
  expect(new Set(server.attemptsForText(msg).map((a) => a.messageId)).size).toBe(1);
});

async function mountDutyScene(server: RosterServer) {
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone",
    server,
    snapshot: makeRosterSnapshot(DUTY_AGENT, INSTANCE_OLD),
  });
  onTestFinished(() => { scene.unmount(); });
  await tapSwitchAgent(DUTY_AGENT);
  return scene;
}

function dutyUpsert(instanceKey: string): Segment5BoardEvent {
  const event = agentStatusEvent(DUTY_AGENT, "idle");
  if (event.kind !== "agent_upserted") throw new Error("expected agent_upserted");
  return { ...event, agent: { ...event.agent, instanceKey } };
}

function lastUnsentFlag(messages: readonly unknown[]): unknown {
  const flags = messages.filter(
    (m): m is object => typeof m === "object" && m !== null && Reflect.get(m, "type") === "orca:unsent-draft",
  );
  const last = flags.at(-1);
  return last === undefined ? undefined : Reflect.get(last, "hasUnsentDraft");
}

it("按下发送和之后每次重试，请求里都带着发话时那个 AI 的 instanceKey", async () => {
  const user = setupTouchUser();
  const server = createRosterServer();
  await mountDutyScene(server);
  const msg = "认准老助手再送";
  server.sendMode = "retryable_error";
  await queueMessageInDuty(user, msg);
  await settleSwAndTimers(1_000);
  const keys = server.attemptsForText(msg).map((a) => a.expectedInstanceKey);
  expect(keys.length).toBeGreaterThan(1);
  expect(new Set(keys)).toEqual(new Set([INSTANCE_OLD]));
});

it("断线期间名单没有任何变化，重连后后台只补发一模一样的动态：旧话照旧接着送，只送到一次", async () => {
  const user = setupTouchUser();
  const server = createRosterServer();
  const scene = await mountDutyScene(server);
  const msg = "名单没变也要接着送";
  server.sendMode = "retryable_error";
  await queueMessageInDuty(user, msg);
  act(() => { scene.feed().dropNetwork(); });
  await settleSwAndTimers(3_000);
  server.sendMode = "ok";
  act(() => {
    scene.feed().restore();
    for (const { id } of [DUTY_AGENT, OTHER_AGENT]) {
      scene.feed().push({ kind: "agent_activity", seq: 1, serverTime: new Date().toISOString(), agentId: id, activity: null });
    }
  });
  await settleSwAndTimers(30_000);
  expect(scene.feed().connectCount, "确实断过又连上了").toBeGreaterThan(1);
  expect(server.deliveredTexts()).toEqual([msg]);
});

it("重连后后台逐条补发，别的 AI 的变化先到、换人那条后到：旧话不送给新 AI", async () => {
  const user = setupTouchUser();
  const server = createRosterServer();
  const scene = await mountDutyScene(server);
  const msg = "补发到一半也不许抢着送";
  server.sendMode = "retryable_error";
  await queueMessageInDuty(user, msg);
  act(() => { scene.feed().dropNetwork(); });
  await settleSwAndTimers(8_000);
  server.seatKey = INSTANCE_NEW;
  server.sendMode = "ok";
  act(() => {
    scene.feed().restore();
    scene.feed().push(agentStatusEvent(OTHER_AGENT, "working"));
    scene.feed().push(dutyUpsert(INSTANCE_NEW));
  });
  await settleSwAndTimers(30_000);
  expect(scene.feed().connectCount, "确实断过又连上了").toBeGreaterThan(1);
  expect(server.deliveredTexts()).toEqual([]);
  expect(findMessageArticles(msg)).toHaveLength(1);
});

it("远端电脑重连等情形，终端里已经换了人、名单还没更新到页面：旧话不送给新 AI，标未送出", async () => {
  const user = setupTouchUser();
  const server = createRosterServer();
  await mountDutyScene(server);
  const msg = "名单还没更新时也不许送错人";
  server.sendMode = "retryable_error";
  await queueMessageInDuty(user, msg);
  server.seatKey = INSTANCE_NEW;
  server.sendMode = "ok";
  await settleSwAndTimers(10_000);
  expect(server.deliveredTexts()).toEqual([]);
  const [bubble] = findMessageArticles(msg);
  expect(bubble?.textContent).toMatch(UNSENT_OR_MISSING_RE);
  expect(bubble?.textContent).not.toMatch(RETRYING_STATUS_RE);
});

it("第一次发送还没回音就断线换人，之后才报断网：旧话不送给新 AI", async () => {
  const user = setupTouchUser();
  const server = createRosterServer();
  const scene = await mountDutyScene(server);
  const msg = "第一次发送挂着时换了人";
  const failFirst = server.hangNextSend();
  await typeAndFlushComposer(msg);
  await tap(user, screen.getByTestId("composer-send-button"));
  await waitFor(() => { expect(server.attemptsForText(msg)).toHaveLength(1); });
  act(() => { scene.feed().dropNetwork(); });
  await settleSwAndTimers();
  server.seatKey = INSTANCE_NEW;
  act(() => {
    scene.feed().restore();
    scene.feed().push(makeRosterSnapshot(DUTY_AGENT, INSTANCE_NEW));
  });
  await settleSwAndTimers(3_000);
  act(() => { failFirst(); });
  await settleSwAndTimers(10_000);
  expect(server.deliveredTexts()).toEqual([]);
});

it("人在看别的 AI 时换了人：切回来原文还看得到，看过离开才删，之后不挡自动换新版", async () => {
  const user = setupTouchUser();
  const server = createRosterServer();
  const scene = await mountDutyScene(server);
  const msg = "切回来还要能抄走的话";
  server.sendMode = "retryable_error";
  await queueMessageInDuty(user, msg);
  await tapSwitchAgent(OTHER_AGENT);
  server.seatKey = INSTANCE_NEW;
  server.sendMode = "ok";
  act(() => { scene.feed().push(dutyUpsert(INSTANCE_NEW)); });
  await settleSwAndTimers(10_000);
  expect(server.deliveredTexts()).toEqual([]);

  await tapSwitchAgent(DUTY_AGENT);
  await settleSwAndTimers();
  expect(findMessageArticles(msg), "没看过之前不许删").toHaveLength(1);
  expect(screen.getByTestId("conversation-view").textContent).toMatch(UNSENT_OR_MISSING_RE);

  await tapSwitchAgent(OTHER_AGENT);
  await settleSwAndTimers();
  expect(lastUnsentFlag(scene.pageToSwMessages), "看过离开以后没有东西挡着换新版").toBe(false);
  await tapSwitchAgent(DUTY_AGENT);
  await settleSwAndTimers();
  expect(findMessageArticles(msg), "看过离开以后就删").toHaveLength(0);
});

it("后台先拒绝、名单后到：人看过离开以后就删，不挡自动换新版", async () => {
  const user = setupTouchUser();
  const server = createRosterServer();
  const scene = await mountDutyScene(server);
  const msg = "后台先说人不在了的话";
  server.sendMode = "retryable_error";
  await queueMessageInDuty(user, msg);
  server.seatKey = INSTANCE_NEW;
  server.sendMode = "ok";
  await settleSwAndTimers(10_000);
  expect(findMessageArticles(msg)[0]?.textContent).toMatch(UNSENT_OR_MISSING_RE);
  act(() => { scene.feed().push(dutyUpsert(INSTANCE_NEW)); });
  await settleSwAndTimers(1_000);
  expect(server.deliveredTexts()).toEqual([]);
  expect(findMessageArticles(msg), "还开着这一页，原文留着").toHaveLength(1);

  await tapSwitchAgent(OTHER_AGENT);
  await settleSwAndTimers();
  expect(lastUnsentFlag(scene.pageToSwMessages), "看过离开以后没有东西挡着换新版").toBe(false);
  await tapSwitchAgent(DUTY_AGENT);
  await settleSwAndTimers();
  expect(findMessageArticles(msg), "看过离开以后就删").toHaveLength(0);
});

it("换人以后发给新 AI 的话还在重试：离开那一页只删旧话，新话还看得到，挡着换新版", async () => {
  const user = setupTouchUser();
  const server = createRosterServer();
  const scene = await mountDutyScene(server);
  const oldMsg = "留给老助手的话";
  const newMsg = "发给新助手的话";
  server.sendMode = "retryable_error";
  await queueMessageInDuty(user, oldMsg);
  server.seatKey = INSTANCE_NEW;
  act(() => { scene.feed().push(dutyUpsert(INSTANCE_NEW)); });
  await settleSwAndTimers(1_000);
  await queueMessageInDuty(user, newMsg);

  await tapSwitchAgent(OTHER_AGENT);
  await settleSwAndTimers();
  const flagAfterLeaving = lastUnsentFlag(scene.pageToSwMessages);
  await tapSwitchAgent(DUTY_AGENT);
  await settleSwAndTimers();
  expect({ flagAfterLeaving, old: findMessageArticles(oldMsg).length, fresh: findMessageArticles(newMsg).length })
    .toEqual({ flagAfterLeaving: true, old: 0, fresh: 1 });
  server.sendMode = "ok";
  await settleSwAndTimers(10_000);
  expect(server.deliveredTexts()).toEqual([newMsg]);
});

it("换人以后发给新 AI 的话还在重试，离开那一页又整页重开：新话照旧送到一次，旧话不送", async () => {
  const user = setupTouchUser();
  const server = createRosterServer();
  let roster = makeRosterSnapshot(DUTY_AGENT, INSTANCE_OLD);
  const scene = await mountConnectedAlertScene({ device: "iphone_standalone", server, get snapshot() { return roster; } });
  onTestFinished(() => { scene.unmount(); });
  await tapSwitchAgent(DUTY_AGENT);
  server.sendMode = "retryable_error";
  await queueMessageInDuty(user, "留给老助手的话");
  server.seatKey = INSTANCE_NEW;
  roster = makeRosterSnapshot(DUTY_AGENT, INSTANCE_NEW);
  act(() => { scene.feed().push(dutyUpsert(INSTANCE_NEW)); });
  await settleSwAndTimers(1_000);
  await queueMessageInDuty(user, "发给新助手的话");
  await tapSwitchAgent(OTHER_AGENT);
  await settleSwAndTimers();
  scene.reopenAtUrl("/");
  await settleSwAndTimers();
  server.sendMode = "ok";
  await settleSwAndTimers(10_000);
  expect(server.deliveredTexts()).toEqual(["发给新助手的话"]);
});

it("重试到期、已经标了未送出以后才换人：人看过离开就删，不挡自动换新版", async () => {
  const user = setupTouchUser();
  const server = createRosterServer();
  const scene = await mountDutyScene(server);
  const msg = "五分钟都没送成的话";
  server.sendMode = "retryable_error";
  await queueMessageInDuty(user, msg);
  await settleSwAndTimers(6 * 60_000);
  expect(findMessageArticles(msg)[0]?.textContent).not.toMatch(RETRYING_STATUS_RE);
  server.seatKey = INSTANCE_NEW;
  act(() => { scene.feed().push(dutyUpsert(INSTANCE_NEW)); });
  await settleSwAndTimers(1_000);
  expect(findMessageArticles(msg)).toHaveLength(1);
  await tapSwitchAgent(OTHER_AGENT);
  await settleSwAndTimers();
  expect(lastUnsentFlag(scene.pageToSwMessages)).toBe(false);
  await tapSwitchAgent(DUTY_AGENT);
  await settleSwAndTimers();
  expect(findMessageArticles(msg)).toHaveLength(0);
});

it("换人后已经标了未送出、又整页重开，交回旧话比名单先到：看过离开就删，不挡自动换新版", async () => {
  const user = setupTouchUser();
  const server = createRosterServer();
  let roster: Segment5BoardEvent | null = makeRosterSnapshot(DUTY_AGENT, INSTANCE_OLD);
  const scene = await mountConnectedAlertScene({ device: "iphone_standalone", server, get snapshot() { return roster; } });
  onTestFinished(() => { scene.unmount(); });
  await tapSwitchAgent(DUTY_AGENT);
  const msg = "重开前就没送出的话";
  server.sendMode = "retryable_error";
  await queueMessageInDuty(user, msg);
  await tapSwitchAgent(OTHER_AGENT);
  server.seatKey = INSTANCE_NEW;
  server.sendMode = "ok";
  act(() => { scene.feed().push(dutyUpsert(INSTANCE_NEW)); });
  await settleSwAndTimers(1_000);
  roster = null;
  scene.reopenAtUrl("/");
  await settleSwAndTimers();
  act(() => { scene.feed().push(makeRosterSnapshot(DUTY_AGENT, INSTANCE_NEW)); });
  await settleSwAndTimers(1_000);

  await tapSwitchAgent(DUTY_AGENT);
  await settleSwAndTimers();
  expect(findMessageArticles(msg), "重开以后原文要能看到一次").toHaveLength(1);
  await tapSwitchAgent(OTHER_AGENT);
  await settleSwAndTimers();
  expect(server.deliveredTexts()).toEqual([]);
  expect(lastUnsentFlag(scene.pageToSwMessages), "看过离开以后没有东西挡着换新版").toBe(false);
});

it("后台说找不到、名单里还是原来那个 AI：看过离开也不删，一直挡着换新版；名单说换了人，再看过离开才删", async () => {
  const user = setupTouchUser();
  const server = createRosterServer();
  const scene = await mountDutyScene(server);
  const msg = "还说不准换没换人的话";
  server.sendMode = "retryable_error";
  await queueMessageInDuty(user, msg);
  server.seatKey = INSTANCE_NEW;
  server.sendMode = "ok";
  await settleSwAndTimers(10_000);
  expect(findMessageArticles(msg)[0]?.textContent).toMatch(UNSENT_OR_MISSING_RE);

  await tapSwitchAgent(OTHER_AGENT);
  await settleSwAndTimers();
  expect(lastUnsentFlag(scene.pageToSwMessages), "名单还没说换人，不许放行换新版").toBe(true);
  await tapSwitchAgent(DUTY_AGENT);
  await settleSwAndTimers();
  expect(findMessageArticles(msg), "名单还没说换人，原文不许删").toHaveLength(1);

  act(() => { scene.feed().push(dutyUpsert(INSTANCE_NEW)); });
  await settleSwAndTimers(1_000);
  await tapSwitchAgent(OTHER_AGENT);
  await settleSwAndTimers();
  expect(server.deliveredTexts()).toEqual([]);
  expect(lastUnsentFlag(scene.pageToSwMessages), "确认换了人、又看过离开，就不挡了").toBe(false);
});
