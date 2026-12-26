// 不变式（#1998）：人发话（经看板或直接写在终端）后 AI 答完停下，即使同一轮新挂了一条不结束的后台命令，
// 看板也应标为待查看（new_reply）、发出一次提醒并推一次手机，同时收人判忙仍看得出后台还有命令在跑；
// 后台命令自己跑完把它叫醒、又挂上一条不结束的后台命令时，看板保持处理中、不标新回复、不推手机；
// 关终端照旧从严：后台还有命令在跑就不自动关。
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentIdSchema,
  AlertTriggeredEventSchema,
  ConversationSessionIdSchema,
  ListAgentsOutputSchema,
  ProjectIdSchema,
  SubscribePushOutputSchema,
  WorkGroupDocGroupIdSchema,
  parseJson,
  type AgentSummary,
  type ProjectSummary,
  type WorkGroupWorktreeRecord,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import { HerdrTerminalSchema, type HerdrStatus, type HerdrTerminal } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createClock } from "../device-pairing-test-fixture.ts";
import { deviceApi, pairNamedDevice } from "../device-revoke-test-fixture.ts";
import { startServer, type RunningServer } from "../index.ts";
import { terminal as makeBoardTerminal } from "../service/board-activity-1124-test-fixture.ts";
import { FakeHerdrClient } from "../service/board-service-agent-writes-test-fixture.ts";
import { closeIssueMembers, type ClosableMember, type KeptMember } from "../service/work-group-close-members.ts";
import { findMemberActivity } from "../service/work-group-member-activity.ts";
import {
  createPushInbox,
  createSubscription,
  openPush,
  subscribeBody,
  type FakeSubscription,
  type PushInbox,
} from "./alerts-push-inbox-test-fixture.ts";
import { FAST_RULES, SETTLE, eventsAfter, expectNotWithin, waitForEvent } from "./alerts-server-test-fixture.ts";
import { BoardStream } from "./project-other-group-upgrade-test-fixture.ts";
import { call, okJson, onCleanup, runCleanups } from "./work-group-server-test-fixture.ts";

afterEach(runCleanups);

const AGENT_ADDRESS = "t1";
const AGENT_ID = AgentIdSchema.parse("m1:t1");
const AGENT_NAME = "lark-liaison";
const SESSION_ID = ConversationSessionIdSchema.parse("550e8400-e29b-41d4-a716-446655441998");
const PROJECT: ProjectSummary = {
  kind: "remote_repo",
  id: ProjectIdSchema.parse(`repo:${"d4e59".repeat(4)}`),
  machineCode: null,
  name: "meadow-app",
};
const FAST_TOML = "[herdr]\nreconnect_initial_ms = 50\nreconnect_max_ms = 200\nmachine_poll_interval_ms = 200\n";
const WAIT_NEXT_EVENT: HerdrStatus = {
  state: "working",
  app: "claude-code",
  title: "wait for next event",
};

interface StatusPatch {
  readonly status: HerdrStatus;
  readonly records?: Readonly<Record<string, HerdrStatus>>;
}

class AnsweredWaitCore extends FakeHerdrClient {
  private snapshotSeq = 1_000;

  constructor(initial: HerdrTerminal) {
    super([], [initial]);
  }

  async reportStatus(patch: StatusPatch): Promise<void> {
    const current = this.terminals[0];
    if (current === undefined) throw new Error("missing terminal");
    const leavingWorking = current.status?.state === "working" && patch.status.state !== "working";
    const nextTurn = leavingWorking ? current.turn + 1 : current.turn;
    const statusMs = Date.now();
    const next: HerdrTerminal = {
      ...current,
      turn: nextTurn,
      reported: true,
      status: patch.status,
      status_ms: statusMs,
    };
    if (patch.records !== undefined) next.records = { ...patch.records };
    else delete next.records;
    this.terminals[0] = next;
    await this.emit("status", AGENT_ADDRESS, {
      status: patch.status,
      ...(patch.records !== undefined ? { records: { ...patch.records } } : {}),
      reported: true,
      status_ms: statusMs,
    });
    if (leavingWorking) {
      await this.emit("turn", AGENT_ADDRESS, { turn: nextTurn, state: patch.status.state });
    }
  }

  async resendSnapshot(): Promise<void> {
    if (this.handlers === null) throw new Error("core not started");
    this.snapshotSeq += 1;
    await this.handlers.onSnapshot({
      source: "reconnect",
      seq: this.snapshotSeq,
      terminals: this.terminals,
      machines: this.machines,
    });
  }
}

interface Env {
  readonly server: RunningServer;
  readonly core: AnsweredWaitCore;
  readonly inbox: PushInbox;
  readonly phone: FakeSubscription;
  readonly stream: BoardStream;
  readonly transcriptPath: string;
  readonly appendRecord: (record: Readonly<Record<string, unknown>>) => void;
}

function appendJsonLine(filePath: string, record: Readonly<Record<string, unknown>>): void {
  appendFileSync(filePath, `${JSON.stringify(record)}\n`, "utf8");
}

function humanRecord(text: string, ts: string): Readonly<Record<string, unknown>> {
  return { type: "user", timestamp: ts, message: { role: "user", content: text } };
}

function assistantRecord(text: string, ts: string): Readonly<Record<string, unknown>> {
  return { type: "assistant", timestamp: ts, message: { role: "assistant", content: [{ type: "text", text }] } };
}

function taskNotificationRecord(taskId: string, ts: string): Readonly<Record<string, unknown>> {
  const xml = `<task-notification><task-id>${taskId}</task-id><status>completed</status><summary>event arrived</summary></task-notification>`;
  return { type: "user", timestamp: ts, message: { role: "user", content: xml } };
}

async function bootEnv(initialRecords?: Readonly<Record<string, HerdrStatus>>): Promise<Env> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-answered-wait-")));
  onCleanup(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const workDir = join(root, "meadow-app");
  const homeDir = join(root, "pat-home");
  mkdirSync(workDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  const privateConfigPath = join(root, "private-gitleaks.toml");
  writeFileSync(privateConfigPath, "# empty private config for isolated tests\n", "utf8");

  const transcriptPath = join(root, `${SESSION_ID}.jsonl`);
  const baseMs = Date.now();
  appendJsonLine(transcriptPath, humanRecord("开始等候", new Date(baseMs - 30_000).toISOString()));
  appendJsonLine(transcriptPath, assistantRecord("已就绪。", new Date(baseMs - 25_000).toISOString()));
  const appendRecord = (record: Readonly<Record<string, unknown>>): void => {
    appendJsonLine(transcriptPath, record);
  };

  const initialTerminal = makeBoardTerminal(AGENT_ADDRESS, {
    name: AGENT_NAME,
    parent: null,
    labels: { "herdr.seen": "1" },
    cwd: workDir,
    created_ms: baseMs - 60_000,
    title: "Wait for messages",
    turn: 1,
    reported: true,
    pid: process.pid,
    cols: 120,
    rows: 40,
    status: { state: "done", app: "claude-code" },
    status_ms: baseMs - 20_000,
    ...(initialRecords !== undefined ? { records: { ...initialRecords } } : {}),
    foreground: { pid: process.pid, name: "claude", argv: ["claude"], cwd: workDir },
  });

  const core = new AnsweredWaitCore(initialTerminal);
  const herdrDispatch: HerdrDispatchPort = {
    sendToTerminal: (params) => {
      if (params.source === "owner") {
        appendRecord(humanRecord(params.text, new Date().toISOString()));
      }
      const turn = (core.terminals[0]?.turn ?? 1) + 1;
      return Promise.resolve({ started: true, status: "working", turn });
    },
    runTerminal: () => Promise.reject(new Error("unexpected runTerminal")),
  };
  const inbox = createPushInbox();
  const clock = createClock();
  const server = await startServer({
    configOptions: {
      env: {
        ORCA_HOME: join(root, "orca-home"),
        ORCA_PORT: "0",
        ORCA_TAILSCALE_BIN: join(root, "no-tailscale"),
      },
      homeDir,
      readFileText: () => FAST_TOML,
    },
    herdrClient: core,
    herdrDispatch,
    projectResolver: { resolveProject: () => Promise.resolve(PROJECT), clearCache: () => undefined },
    sessionLocator: {
      locate: () =>
        Promise.resolve({
          kind: "located",
          session: {
            provider: "claude_code",
            sessionId: SESSION_ID,
            filePath: transcriptPath,
            fullFilePath: null,
            fileExists: true,
          },
          foregroundAlive: true,
        }),
    },
    boardDistDir: "",
    now: clock.now,
    alerts: {
      pushFetch: inbox.fetch,
      privacy: { scanLines: () => Promise.resolve({ kind: "clean" }), privateConfigPath },
      rules: FAST_RULES,
    },
  });
  onCleanup(() => server.stop());

  const paired = await pairNamedDevice(server, clock, "PocketPhone");
  const phone = createSubscription("web.push.apple.com", "pocket-phone");
  const subRes = await deviceApi(server, "POST", "/alerts/push/subscribe", {
    token: paired.token,
    body: subscribeBody(phone, "mobile"),
  });
  expect(subRes.status).toBe(200);
  parseJson(subRes.text, SubscribePushOutputSchema);

  const stream = await BoardStream.open(server, null);
  onCleanup(() => {
    stream.close();
  });
  await vi.waitFor(() => {
    expect(stream.frames.some((frame) => frame.data?.["kind"] === "snapshot")).toBe(true);
  }, SETTLE);

  return { server, core, inbox, phone, stream, transcriptPath, appendRecord };
}

async function readAgent(env: Env): Promise<AgentSummary> {
  const listed = ListAgentsOutputSchema.parse(
    okJson(await call(env.server, "GET", "/agents"), "agents.list"),
  );
  const agent = listed.projects.flatMap((project) => project.agents).find((item) => item.id === AGENT_ID);
  if (agent === undefined) throw new Error(`agent ${AGENT_ID} not listed`);
  return agent;
}

async function waitForStatus(env: Env, expected: AgentSummary["status"]): Promise<AgentSummary> {
  return vi.waitFor(async () => {
    const agent = await readAgent(env);
    expect(agent.status).toBe(expected);
    return agent;
  }, SETTLE);
}

async function expectAnsweredTriggersOnce(env: Env, from: number): Promise<string> {
  await waitForStatus(env, "new_reply");

  const alert = await waitForEvent(
    env.stream,
    from,
    AlertTriggeredEventSchema,
    (ev) => ev.items.some((item) => item.agentId === AGENT_ID),
    "new_reply alert when AI answered with a background wait",
  );
  expect(alert).toMatchObject({ severity: "new_reply", agentCount: 1 });

  await vi.waitFor(() => {
    expect(env.inbox.to(env.phone.endpoint)).toHaveLength(1);
  }, SETTLE);
  const firstPush = env.inbox.to(env.phone.endpoint)[0];
  if (firstPush === undefined) throw new Error("expected phone push");
  const pushBody = openPush(firstPush, env.phone).payload.body;

  const runtime = env.server.boardService.getAgentRuntime(AGENT_ID);
  expect(
    runtime?.terminal !== null && runtime?.terminal !== undefined
      ? findMemberActivity(runtime.terminal)?.kind
      : undefined,
    "后台命令仍在跑，收人判忙仍看得出",
  ).toBe("background_task");

  await env.core.resendSnapshot();
  await expectNotWithin(
    () => env.inbox.to(env.phone.endpoint).length > 1,
    250,
    "at most one push for the answered turn",
  );
  return pushBody;
}

it("人从看板发话、AI 答完停下、同一轮新挂了一条不结束的后台命令：标新回复、推一次，同时仍看得出后台有命令在跑", async () => {
  const env = await bootEnv();
  await waitForStatus(env, "idle");
  const from = env.stream.frames.length;

  const sent = await call(env.server, "POST", `/agents/${encodeURIComponent(AGENT_ID)}/messages`, {
    expectedStatus: "idle",
    text: "进度怎么样？",
  });
  expect(sent.status, sent.text).toBe(200);

  await env.core.reportStatus({ status: { state: "working", app: "claude-code", msg: "Replying" } });
  await waitForStatus(env, "working");

  env.appendRecord(assistantRecord("当前进展顺利，等你下一条指令。", new Date().toISOString()));
  await env.core.reportStatus({
    status: { state: "done", app: "claude-code" },
    records: { waitNext: WAIT_NEXT_EVENT },
  });

  expect(await expectAnsweredTriggersOnce(env, from)).toContain(AGENT_NAME);
});

it("人在终端里直接发话（不经看板发话接口）、AI 答完停下、同一轮新挂了一条不结束的后台命令：同样标新回复、推一次", async () => {
  const env = await bootEnv();
  await waitForStatus(env, "idle");
  const from = env.stream.frames.length;

  env.appendRecord(humanRecord("这里怎么看？", new Date().toISOString()));
  await env.core.reportStatus({ status: { state: "working", app: "claude-code", msg: "Replying" } });
  await waitForStatus(env, "working");

  env.appendRecord(assistantRecord("直接看结论即可。", new Date().toISOString()));
  await env.core.reportStatus({
    status: { state: "done", app: "claude-code" },
    records: { waitNext: WAIT_NEXT_EVENT },
  });

  expect(await expectAnsweredTriggersOnce(env, from)).toContain(AGENT_NAME);
});

it("后台命令自己跑完把 AI 叫醒、AI 又挂上一条不结束的后台命令：保持处理中、不标新回复、不推手机", async () => {
  const env = await bootEnv({ waitOld: WAIT_NEXT_EVENT });
  await waitForStatus(env, "working");
  const from = env.stream.frames.length;

  env.appendRecord(taskNotificationRecord("waitOld", new Date().toISOString()));
  await env.core.reportStatus({
    status: { state: "working", app: "claude-code", msg: "Handling notification" },
    records: {},
  });
  await waitForStatus(env, "working");

  env.appendRecord(assistantRecord("收到后台通知，继续等候下一条。", new Date().toISOString()));
  await env.core.reportStatus({
    status: { state: "done", app: "claude-code" },
    records: { waitNew: WAIT_NEXT_EVENT },
  });

  expect((await readAgent(env)).status).toBe("working");
  await expectNotWithin(
    () =>
      eventsAfter(env.stream, from, AlertTriggeredEventSchema).length > 0 ||
      env.inbox.to(env.phone.endpoint).length > 0,
    250,
    "no new_reply alert or push when woken by a background command and re-hanging another",
  );
  expect((await readAgent(env)).status).toBe("working");
});

it("关终端照旧从严：AI 停在 done 但后台仍挂着等候命令时，收人不自动关", async () => {
  const groupId = WorkGroupDocGroupIdSchema.parse("wg-1998-unit01");
  const term = HerdrTerminalSchema.parse({
    address: "t11",
    cwd: "/srv/wt/1998",
    state: "live",
    created_ms: 0,
    status: { state: "done", app: "claude-code" },
    records: { waitNext: WAIT_NEXT_EVENT },
    labels: { group: groupId, "orca.ticket": "1998" },
  });
  const member: ClosableMember = { terminalId: "m1:t11", address: "t11", role: "worker", deliveredReportSeq: 0 };
  const tree: WorkGroupWorktreeRecord = {
    machineCode: "m1",
    branch: "fix/1998",
    repoPath: "/srv/repo",
    worktreePath: "/srv/wt/1998",
    issueNumber: 1998,
  };
  const stopped: string[] = [];
  const kept: KeptMember[] = [];

  const result = await closeIssueMembers(
    {
      readLiveView: () => Promise.resolve({ terminals: [term], machineCtx: { byCode: new Map(), byName: new Map() } }),
      checkTree: () => Promise.resolve(null),
      findHold: () => Promise.resolve(null),
      findSessionId: () => Promise.resolve(null),
      saveRecord: () => Promise.resolve(true),
      dropRecord: () => Promise.resolve(),
      stopTerminal: (address) => {
        stopped.push(address);
        return Promise.resolve();
      },
      tellTree: () => Promise.resolve(),
      tellMember: (item) => {
        kept.push(item);
        return Promise.resolve();
      },
      logger: createNoopLogger(),
      nowIso: "2026-12-26T00:00:00.000Z",
    },
    {
      roster: { groupId, leadTerminalId: "m1:t1", pendingCleanupDirs: [], members: [member] },
      issueNumber: 1998,
      trees: [tree],
    },
  );

  expect(findMemberActivity(term)?.kind).toBe("background_task");
  expect(stopped).toEqual([]);
  expect(result).toEqual({ closed: [], keepTrees: true });
  expect(kept).toMatchObject([{ member, issueNumber: 1998, kind: "background_task" }]);
});
