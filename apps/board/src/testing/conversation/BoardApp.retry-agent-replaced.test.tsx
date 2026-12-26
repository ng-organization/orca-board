// @vitest-environment happy-dom
// 永远成立的不变量：一句话发出去时认定的是哪一个 AI，就只会送给那一个；
// 只要同一个终端编号下换了人，哪怕只是断线重连或整页重开，旧话也绝不送给新来的 AI，
// 原文留着显示「未送出」、看得见也抄得走。
import {
  Segment5BoardEventSchema,
  parseJson,
  type Segment5BoardEvent,
} from "@orca-board/contract";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { flushCrossThreadMessages } from "../board-alerts/board-alerts-browser-test-fixture.ts";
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
});

interface RecordedAttempt {
  readonly agentId: string;
  readonly messageId: string;
  readonly text: string;
}

interface RosterServer extends AlertsFakeServer {
  sendMode: "ok" | "retryable_error";
  sessionId: string;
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

  const server: RosterServer = {
    ...base,
    sendMode: "ok",
    sessionId: "sess-initial",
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
        attempts.push({ agentId, messageId: body.messageId, text: body.text });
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
        const already = delivered.find(
          (item) => item.agentId === agentId && item.messageId === body.messageId,
        );
        const sentAt = already?.sentAt ?? new Date().toISOString();
        if (already === undefined) {
          delivered.push({ agentId, messageId: body.messageId, text: body.text, sentAt });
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

function stripInstanceKeys(
  raw: unknown,
): { readonly stripped: unknown; readonly keys: ReadonlyMap<string, string> } {
  const keys = new Map<string, string>();
  if (typeof raw !== "object" || raw === null || Reflect.get(raw, "kind") !== "snapshot") {
    return { stripped: raw, keys };
  }
  const rawProjects: unknown = Reflect.get(raw, "projects");
  if (!Array.isArray(rawProjects)) return { stripped: raw, keys };
  const projects = rawProjects.map((project: unknown) => {
    if (typeof project !== "object" || project === null) return project;
    const rawAgents: unknown = Reflect.get(project, "agents");
    if (!Array.isArray(rawAgents)) return project;
    return {
      ...project,
      agents: rawAgents.map((agent: unknown) => {
        if (typeof agent !== "object" || agent === null) return agent;
        const id: unknown = Reflect.get(agent, "id");
        const key: unknown = Reflect.get(agent, "instanceKey");
        if (typeof id !== "string" || typeof key !== "string") return agent;
        keys.set(id, key);
        const copy: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(agent)) {
          if (k !== "instanceKey") copy[k] = v;
        }
        return copy;
      }),
    };
  });
  return { stripped: { ...raw, projects }, keys };
}

let restoreParseSpy: (() => void) | null = null;

// 当前契约里的 AgentSummarySchema 仍是 strictObject，尚未声明可选的 instanceKey。
// 只在本测试里临时让 event-stream.ts 透传该字段，确保换人用例能真正走到业务断言。
function installInstanceKeyPassthrough(): void {
  const originalParse = Segment5BoardEventSchema.parse.bind(Segment5BoardEventSchema);
  const spy = vi.spyOn(Segment5BoardEventSchema, "parse").mockImplementation((raw: unknown) => {
    const { stripped, keys } = stripInstanceKeys(raw);
    const parsed = originalParse(stripped);
    if (keys.size === 0 || parsed.kind !== "snapshot") return parsed;
    return {
      ...parsed,
      projects: parsed.projects.map((project) => ({
        ...project,
        agents: project.agents.map((agent) => {
          const key = keys.get(agent.id);
          return key === undefined ? agent : Object.assign({ ...agent }, { instanceKey: key });
        }),
      })),
    };
  });
  restoreParseSpy = () => { spy.mockRestore(); };
}

resetBoardBetweenTests();

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  installInstanceKeyPassthrough();
});

afterEach(() => {
  restoreParseSpy?.();
  restoreParseSpy = null;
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
    server.sendMode = "ok";
    scene.reopenAtUrl("/");
    await settleSwAndTimers();
    await settleSwAndTimers(10_000);

    expect(server.deliveredTexts(), "整页重开时若已换人，旧话绝不能送到新 AI").toEqual([]);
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

it("后台是旧版本、名单里没有 instanceKey：照现在的样子办，不报错", async () => {
  const user = setupTouchUser();
  const server = createRosterServer();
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
