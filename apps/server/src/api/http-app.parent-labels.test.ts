import {
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  deriveLocalProjectId,
  parseJson,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import {
  HerdrTerminalSchema,
  type HerdrClientHandlers,
  type HerdrClientPort,
  type HerdrMachineView,
  type HerdrTerminal,
} from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createAuthService } from "../service/auth-service.ts";
import { createBoardService } from "../service/board-service.ts";
import { createBoardEventBus } from "../service/event-bus.ts";
import { createHttpApp } from "./http-app.ts";

/*
 * #351 验收（第 2、3、4 条和第 5 条的后台边界）：只看外面看得到的——
 * GET /api/agents（agents.list）返回的 JSON、/api/events（看板 SSE）推出来的事件，字段按名字取。
 * 造数据：herdr-core 记录照 `hc schema` 的 Terminal 原样写（parent 是起它的终端如 "t3"，没有为 null；
 * labels 是字符串表）；快照先过后台的 HerdrTerminalSchema 再交给看板，跟真的 herdr 客户端一样；
 * created 事件的 data 是整条原始记录，labels 事件的 data 是完整标签表（跟 `hc events` 实际发的一样）。
 * 远端 parent 照 herdr-app `src/hc.rs` 地址归一化的测试写：那台机器的名字或 core id 加 "/tN"。
 * 请求只走 Hono 的内存 app.request，不开端口。
 */
const BASE = "http://127.0.0.1:45999";
const CREATED_MS = Date.parse("2026-12-06T10:00:00.000Z");

interface RecordSpec {
  readonly parent?: string | null;
  readonly labels?: Readonly<Record<string, string>>;
}

function terminalRecord(address: string, ai: boolean, spec: RecordSpec): Record<string, unknown> {
  const slug = address.replace("/", "-");
  return {
    address,
    name: ai ? `ai-${slug}` : `sh-${slug}`,
    labels: spec.labels ?? {},
    argv: ai ? ["claude"] : ["zsh"],
    cwd: "/work/demo",
    state: "live",
    created_ms: CREATED_MS,
    title: ai ? "" : "zsh",
    turn: ai ? 1 : 0,
    reported: ai,
    status: ai ? { state: "working", app: "claude-code", msg: "Running build" } : null,
    status_ms: ai ? CREATED_MS : null,
    foreground: ai ? null : { pid: 500, name: "zsh", argv: ["zsh"], cwd: "/work/demo" },
    ...(spec.parent === undefined ? {} : { parent: spec.parent }),
  };
}
const aiRecord = (address: string, spec: RecordSpec = {}): Record<string, unknown> => terminalRecord(address, true, spec);
const plainRecord = (address: string, spec: RecordSpec = {}): Record<string, unknown> => terminalRecord(address, false, spec);

class FakeHerdrCore implements HerdrClientPort {
  private readonly terminals: readonly HerdrTerminal[];
  private readonly machines: readonly HerdrMachineView[];
  private handlers: HerdrClientHandlers | null = null;
  private seq = 1;
  constructor(terminals: readonly HerdrTerminal[], machines: readonly HerdrMachineView[]) {
    this.terminals = terminals;
    this.machines = machines;
  }
  async start(handlers: HerdrClientHandlers): Promise<void> {
    this.handlers = handlers;
    await handlers.onSnapshot({ source: "initial", seq: 1, terminals: this.terminals, machines: this.machines });
  }
  async emit(type: string, terminal: string, data: unknown): Promise<void> {
    this.seq += 1;
    await this.handlers?.onEvent({ seq: this.seq, type, terminal, data });
  }
  listTerminals() {
    return Promise.resolve({ terminals: [...this.terminals], hidden_finished: 0, machines: [...this.machines] });
  }
  listMachines() {
    return Promise.resolve([...this.machines]);
  }
  execOnMachine() {
    return Promise.resolve(fakeHcExecResult());
  }
  isConnected(): boolean {
    return true;
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}

const SummarySchema = z.looseObject({ id: z.string() });
type Summary = z.infer<typeof SummarySchema>;
const ProjectsSchema = z.array(z.looseObject({ agents: z.array(SummarySchema), terminals: z.array(SummarySchema).optional() }));
const FrameSchema = z.looseObject({ kind: z.string() });
type Frame = z.infer<typeof FrameSchema>;

function summariesByTerminalId(projects: z.infer<typeof ProjectsSchema>): Map<string, Summary & { readonly listedAs: string }> {
  const byId = new Map<string, Summary & { readonly listedAs: string }>();
  for (const project of projects) {
    for (const agent of project.agents) byId.set(agent.id, { ...agent, listedAs: "agent" });
    for (const terminal of project.terminals ?? []) byId.set(terminal.id, { ...terminal, listedAs: "terminal" });
  }
  return byId;
}

function parseSseBlock(block: string): Frame | null {
  const data = block.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart());
  return data.length === 0 ? null : parseJson(data.join("\n"), FrameSchema);
}

class BoardEventStream {
  readonly frames: Frame[] = [];
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly abort: AbortController;
  private readonly decoder = new TextDecoder();
  private buffer = "";
  private cursor = 0;
  constructor(reader: ReadableStreamDefaultReader<Uint8Array>, abort: AbortController) {
    this.reader = reader;
    this.abort = abort;
  }
  /** 读到第一个满足条件的新事件为止（只往后找，不回头）。 */
  async next(matches: (frame: Frame) => boolean): Promise<Frame> {
    for (;;) {
      while (this.cursor < this.frames.length) {
        const frame = this.frames[this.cursor];
        this.cursor += 1;
        if (frame !== undefined && matches(frame)) return frame;
      }
      const chunk = await this.reader.read();
      if (chunk.done) throw new Error("看板 SSE 提前断了");
      this.buffer += this.decoder.decode(chunk.value, { stream: true });
      const blocks = this.buffer.split("\n\n");
      this.buffer = blocks.pop() ?? "";
      for (const frame of blocks.map(parseSseBlock)) if (frame !== null) this.frames.push(frame);
    }
  }
  async close(): Promise<void> {
    this.abort.abort();
    await this.reader.cancel();
  }
}

async function startBoard(records: readonly Record<string, unknown>[], machines: readonly HerdrMachineView[] = []) {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const logger = createNoopLogger();
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null });
  const headers = { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${authService.ensureOwnerToken()}` };
  const herdr = new FakeHerdrCore(records.map((record) => HerdrTerminalSchema.parse(record)), machines);
  const boardService = createBoardService({
    herdrClient: herdr,
    projectResolver: {
      resolveProject: (input) =>
        Promise.resolve({ kind: "local", id: deriveLocalProjectId(input.machineCode, input.cwd), machineCode: input.machineCode, name: "demo" }),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache: () => undefined,
    },
    store,
    eventBus: createBoardEventBus({ store, retentionMaxEvents: 5000, retentionMaxHours: 24 }),
    logger,
    activityThrottleMs: 0,
    crashedAgentRetentionHours: 24,
    machinePollIntervalMs: 60_000,
  });
  await boardService.start();
  const app = createHttpApp({ authService, boardService, logger, sseHeartbeatSeconds: 20 });
  return {
    herdr,
    async listAgents() {
      const res = await app.request(`${BASE}/api/agents`, { headers });
      expect(res.status).toBe(200);
      return summariesByTerminalId(parseJson(await res.text(), z.looseObject({ projects: ProjectsSchema })).projects);
    },
    async openEvents(): Promise<BoardEventStream> {
      const abort = new AbortController();
      const res = await app.request(`${BASE}/api/events`, { headers, signal: abort.signal });
      expect(res.status).toBe(200);
      const reader = res.body?.getReader();
      if (reader === undefined) throw new Error("看板 SSE 没有响应体");
      return new BoardEventStream(reader, abort);
    },
    async stop() {
      await boardService.stop();
      store.close();
    },
  };
}

/** #351 第 2 条的本机三代：t1 没有父、t2 父 t1、t3 父 t2，t4 的父 t9 已经不在；AI 与普通终端都有，标签有有无无。 */
const LOCAL_TREE = [
  aiRecord("t1", { parent: null, labels: { role: "lead", group: "team-a" } }),
  plainRecord("t2", { parent: "t1", labels: { group: "team-a" } }),
  aiRecord("t3", { parent: "t2", labels: { role: "reviewer" } }),
  plainRecord("t4", { parent: "t9" }),
];
const LOCAL_TREE_EXPECTED = {
  "m1:t1": { listedAs: "agent", parentTerminalId: null, roleLabel: "lead", groupLabel: "team-a" },
  "m1:t2": { listedAs: "terminal", parentTerminalId: "m1:t1", roleLabel: null, groupLabel: "team-a" },
  "m1:t3": { listedAs: "agent", parentTerminalId: "m1:t2", roleLabel: "reviewer", groupLabel: null },
  "m1:t4": { listedAs: "terminal", parentTerminalId: "m1:t9", roleLabel: null, groupLabel: null },
};

it("#351 2 用造的本机三代快照，agents.list 里每个终端都在，parentTerminalId、roleLabel、groupLabel 跟记录一致", async () => {
  const board = await startBoard(LOCAL_TREE);
  const listed = await board.listAgents();
  expect([...listed.keys()].sort()).toEqual(Object.keys(LOCAL_TREE_EXPECTED).sort());
  for (const [id, expected] of Object.entries(LOCAL_TREE_EXPECTED)) {
    expect(listed.get(id), id).toMatchObject(expected);
  }
  await board.stop();
});

const upsertOf = (id: string) => (frame: Frame): boolean =>
  (frame.kind === "agent_upserted" && SummarySchema.safeParse(frame["agent"]).data?.id === id) ||
  (frame.kind === "terminal_upserted" && SummarySchema.safeParse(frame["terminal"]).data?.id === id);
const upsertedSummary = (frame: Frame): unknown => frame["agent"] ?? frame["terminal"];

it("#351 3 在 2 的基础上：新开终端（父 t2）、关掉终端、改 role 标签，看板 SSE 推出对应的 upsert / 移除事件，字段正确", async () => {
  const board = await startBoard(LOCAL_TREE);
  const events = await board.openEvents();
  await events.next((frame) => frame.kind === "snapshot");

  await board.herdr.emit("created", "t5", aiRecord("t5", { parent: "t2", labels: { role: "builder", group: "team-a" } }));
  const aiCreated = await events.next(upsertOf("m1:t5"));
  expect(aiCreated.kind).toBe("agent_upserted");
  expect(upsertedSummary(aiCreated)).toMatchObject({ parentTerminalId: "m1:t2", roleLabel: "builder", groupLabel: "team-a" });

  await board.herdr.emit("created", "t6", plainRecord("t6", { parent: "t2" }));
  const plainCreated = await events.next(upsertOf("m1:t6"));
  expect(plainCreated.kind).toBe("terminal_upserted");
  expect(upsertedSummary(plainCreated)).toMatchObject({ parentTerminalId: "m1:t2", roleLabel: null, groupLabel: null });

  await board.herdr.emit("finished", "t4", { reason: "exited", exit_code: 0, finished_ms: CREATED_MS + 1000 });
  await events.next((frame) => frame.kind === "terminal_removed" && frame["terminalId"] === "m1:t4");

  const beforeRelabel = events.frames.length;
  await board.herdr.emit("labels", "t3", { labels: { role: "fixer" } });
  // 定界：再新开一个终端，读到它的 upsert 时，改标签引起的事件一定已经推完了。
  await board.herdr.emit("created", "t7", plainRecord("t7", { parent: null }));
  await events.next(upsertOf("m1:t7"));
  const relabelUpserts = events.frames.slice(beforeRelabel).filter(upsertOf("m1:t3"));
  expect(relabelUpserts, "改 role 标签后 m1:t3 的 upsert 次数").toHaveLength(1);
  expect(upsertedSummary(relabelUpserts[0] ?? { kind: "none" })).toMatchObject({ parentTerminalId: "m1:t2", roleLabel: "fixer", groupLabel: null });

  await events.close();
  await board.stop();
});

it("#351 3 看板 SSE 连上时先推的快照（2 的基础）里，三个字段跟 agents.list 一致", async () => {
  const board = await startBoard(LOCAL_TREE);
  const events = await board.openEvents();
  const snapshot = await events.next((frame) => frame.kind === "snapshot");
  const inSnapshot = summariesByTerminalId(ProjectsSchema.parse(snapshot["projects"]));
  for (const [id, expected] of Object.entries(LOCAL_TREE_EXPECTED)) {
    expect(inSnapshot.get(id), id).toMatchObject(expected);
  }
  await events.close();
  await board.stop();
});

const REMOTE_MACHINE: HerdrMachineView = {
  name: "box",
  target: "ssh-box",
  id: "core-id-box-0001",
  host: "box-host",
  session: "default",
  version: "0.1.23",
  state: "connected",
};

it("#351 4 远端机器的终端：parent 写成机器名或 core id 加 /t4 换成那台机器的机器码加 :t4，认不出的机器给 null 且终端照样列出", async () => {
  const board = await startBoard(
    [
      aiRecord("box/t4", { parent: null }),
      plainRecord("box/t5", { parent: "box/t4" }),
      aiRecord("box/t6", { parent: "core-id-box-0001/t4" }),
      plainRecord("box/t7", { parent: "unknown-machine/t4" }),
    ],
    [REMOTE_MACHINE],
  );
  const listed = await board.listAgents();
  const byLocalId = new Map([...listed.values()].map((summary) => [summary.id.slice(summary.id.indexOf(":") + 1), summary]));
  const machineCode = byLocalId.get("t4")?.["machineCode"];
  expect(typeof machineCode === "string" && machineCode !== "m1", "远端机器有自己的机器码").toBe(true);
  expect([...byLocalId.keys()].sort()).toEqual(["t4", "t5", "t6", "t7"]);
  expect(byLocalId.get("t5"), "parent 写成机器名").toMatchObject({ parentTerminalId: `${String(machineCode)}:t4` });
  expect(byLocalId.get("t6"), "parent 写成 core id").toMatchObject({ parentTerminalId: `${String(machineCode)}:t4` });
  expect(byLocalId.get("t7"), "认不出的机器").toMatchObject({ parentTerminalId: null });
  await board.stop();
});

const LONG_ROLE = `${"r".repeat(100)}${"评".repeat(100)}`;
const LONG_ROLE_CUT = `${"r".repeat(100)}${"评".repeat(20)}`;

it("#351 5 role 标签是空字符串的得 null，是 200 个字符的得前 120 个字符（AI 和普通终端都一样）", async () => {
  const board = await startBoard([
    aiRecord("t1", { labels: { role: "" } }),
    plainRecord("t2", { labels: { role: "" } }),
    aiRecord("t3", { labels: { role: LONG_ROLE } }),
    plainRecord("t4", { labels: { role: LONG_ROLE } }),
  ]);
  expect(LONG_ROLE).toHaveLength(200);
  const listed = await board.listAgents();
  expect(listed.get("m1:t1"), "AI，空 role").toMatchObject({ roleLabel: null });
  expect(listed.get("m1:t2"), "普通终端，空 role").toMatchObject({ roleLabel: null });
  expect(listed.get("m1:t3"), "AI，200 个字符的 role").toMatchObject({ roleLabel: LONG_ROLE_CUT });
  expect(listed.get("m1:t4"), "普通终端，200 个字符的 role").toMatchObject({ roleLabel: LONG_ROLE_CUT });
  await board.stop();
});
