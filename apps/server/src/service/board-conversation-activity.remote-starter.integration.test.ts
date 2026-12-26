// 不变式（#1998）：远端的对话记录也认得出人问过，跟人问的那句离文件末尾多远无关；认起头也不许让最新时间晚到。
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentIdSchema, ConversationSessionIdSchema, deriveLocalProjectId } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { HerdrTerminalSchema, type HerdrExecResult, type HerdrStatus } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { BoardConversationActivityProbe, type RemoteActivityItem } from "./board-conversation-activity.ts";
import { FakeHerdrClient, boxMachine } from "./board-service-agent-writes-test-fixture.ts";
import { createBoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { while (cleanups.length > 0) await cleanups.pop()?.(); });

class LocalShellCore extends FakeHerdrClient {
  override execOnMachine(params?: { readonly argv: readonly string[]; readonly inputBase64?: string }): Promise<HerdrExecResult> {
    const [command = "", ...args] = params?.argv ?? [];
    const { stdout, stderr, status } = spawnSync(command, args, {
      input: Buffer.from(params?.inputBase64 ?? "", "base64"), maxBuffer: 16 * 1024 * 1024,
    });
    return Promise.resolve(fakeHcExecResult({ stdout, stderr, code: status }));
  }
}

const line = (record: Readonly<Record<string, unknown>>): string =>
  `${JSON.stringify({ timestamp: "2026-12-26T00:00:01.000Z", ...record })}\n`;

const toolResult = (bytes: number): string =>
  line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "r1", content: "x".repeat(bytes) }] } });

/** 一台远端机器上的一份对话记录，`read` 就是看板的一轮读取。 */
function remoteTranscript(content: string) {
  const dir = mkdtempSync(join(tmpdir(), "orca-remote-starter-"));
  const filePath = join(dir, "session.jsonl");
  writeFileSync(filePath, content);
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  cleanups.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const probe = new BoardConversationActivityProbe({ store, herdrClient: new LocalShellCore([], []), logger: createNoopLogger() });
  const session = {
    provider: "claude_code" as const, sessionId: ConversationSessionIdSchema.parse("550e8400-e29b-41d4-a716-446655442007"),
    filePath, fullFilePath: null, fileExists: true,
  };
  const target = {
    agentId: AgentIdSchema.parse("m2:t1"), provider: "claude_code" as const,
    terminal: HerdrTerminalSchema.parse({ address: "box/t1", state: "live", cwd: "/w", created_ms: 0 }),
    machineInfo: { machineCode: "m2" as const, machineLabel: "box", machineConnected: true, hcMachineName: "box" },
  };
  const read = async () => {
    const [reading] = await probe.readRemoteBatch(
      { machineCode: "m2", machineName: "box" }, [{ target, session }], () => Date.parse("2026-12-26T00:10:00.000Z"),
    );
    return reading;
  };
  return { filePath, read };
}

it.each([1_000, 30_000, 120_000])("第一次读这份记录时，问话后面已经写了 %i 字节", async (bytes) => {
  const { read } = remoteTranscript([
    line({ type: "user", message: { role: "user", content: "进度怎么样？" } }),
    toolResult(bytes),
    line({ type: "assistant", message: { role: "assistant", content: "顺利。" } }),
  ].join(""));
  // 一轮带不回来的可以下一轮接着要，五轮之内认出来就行。
  let reading = await read();
  for (let round = 1; round < 5; round += 1) reading = await read();
  expect(reading?.turnStarter).toMatchObject({ starter: "human", humanTimestampsMs: [Date.parse("2026-12-26T00:00:01.000Z")] });
});

it.each([20_000, 100_000])("对话一直在长、每轮多 %i 字节：每一轮都当场带回最新时间", async (bytes) => {
  const { filePath, read } = remoteTranscript(toolResult(80_000));
  for (let round = 1; round <= 5; round += 1) {
    const at = `2026-12-26T00:0${String(round)}:00.000Z`;
    appendFileSync(filePath, toolResult(bytes) + line({ type: "assistant", timestamp: at, message: { role: "assistant", content: "还在做。" } }));
    expect((await read())?.lastActivityAt, `第 ${String(round)} 轮`).toBe(at);
  }
});

function remoteBatchScene(contents: readonly string[]) {
  const dir = mkdtempSync(join(tmpdir(), "orca-remote-starter-batch-"));
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  cleanups.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const probe = new BoardConversationActivityProbe({ store, herdrClient: new LocalShellCore([], []), logger: createNoopLogger() });
  const files: string[] = [];
  const items: RemoteActivityItem[] = contents.map((content, index) => {
    const filePath = join(dir, `s-${String(index)}.jsonl`);
    writeFileSync(filePath, content);
    files.push(filePath);
    return {
      target: {
        agentId: AgentIdSchema.parse(`m2:t${String(index)}`),
        provider: "claude_code",
        terminal: HerdrTerminalSchema.parse({ address: `box/t${String(index)}`, state: "live", cwd: `/w${String(index)}`, created_ms: 0 }),
        machineInfo: { machineCode: "m2", machineLabel: "box", machineConnected: true, hcMachineName: "box" },
      },
      session: {
        provider: "claude_code",
        sessionId: ConversationSessionIdSchema.parse(`s-batch-${String(index)}`),
        filePath,
        fullFilePath: null,
        fileExists: true,
      },
    };
  });
  const readAll = () =>
    probe.readRemoteBatch({ machineCode: "m2", machineName: "box" }, items, () => Date.parse("2026-12-26T00:10:00.000Z"));
  return { files, readAll };
}

it("同一台远端电脑有 65 份对话文件、其余 64 份读过以后没再变：问话后面写了 30000 字节的那份照样认出人话", async () => {
  const activeContent = [
    line({ type: "user", message: { role: "user", content: "进度怎么样？" } }),
    toolResult(30_000),
    line({ type: "assistant", message: { role: "assistant", content: "顺利。" } }),
  ].join("");
  const idleContent = line({ type: "assistant", message: { role: "assistant", content: "待命。" } });
  const { readAll } = remoteBatchScene([activeContent, ...Array.from({ length: 64 }, () => idleContent)]);
  let readings = await readAll();
  for (let round = 1; round < 6; round += 1) readings = await readAll();
  expect(readings[0]?.turnStarter?.humanTimestampsMs).toEqual([
    Date.parse("2026-12-26T00:00:01.000Z"),
  ]);
});

it("多份远端大记录分批扩尾时，还没轮到扩尾的那份追加了新回复：当轮带回最新时间，下一轮照样认出 180000 字节前的人话", async () => {
  const bigContent = [
    line({ type: "user", message: { role: "user", content: "进度怎么样？" } }),
    toolResult(180_000),
    line({ type: "assistant", message: { role: "assistant", content: "答一" } }),
  ].join("");
  const { files, readAll } = remoteBatchScene(Array.from({ length: 6 }, () => bigContent));
  await readAll();
  await readAll();
  await readAll();
  const targetFile = files[3];
  if (targetFile === undefined) throw new Error("missing target file");
  appendFileSync(targetFile, line({ type: "assistant", timestamp: "2026-12-26T00:00:02.000Z", message: { role: "assistant", content: "答二" } }));
  const r4 = await readAll();
  expect(r4[3]?.lastActivityAt).toBe("2026-12-26T00:00:02.000Z");
  const r5 = await readAll();
  expect(r5[3]?.turnStarter?.humanTimestampsMs).toEqual([
    Date.parse("2026-12-26T00:00:01.000Z"),
  ]);
});

it.each([
  ["后台结束记录", line({ type: "user", message: { role: "user", content: "<task-notification><task-id>w1</task-id></task-notification>" } })],
  ["停下后刚追问的新话", line({ type: "user", timestamp: "2026-12-26T00:00:09.000Z", message: { role: "user", content: "还有一件事" } })],
])("第一次读远端记录时，问话后面写了 30000 字节且末尾夹着%s：照样往前扩尾认出前面的问话", async (...[, tailRecord]) => {
  const { read } = remoteTranscript([
    line({ type: "user", message: { role: "user", content: "进度怎么样？" } }),
    toolResult(30_000),
    tailRecord,
    line({ type: "assistant", message: { role: "assistant", content: "顺利。" } }),
  ].join(""));
  let reading = await read();
  for (let round = 1; round < 5; round += 1) reading = await read();
  expect(reading?.turnStarter?.humanTimestampsMs ?? []).toContain(Date.parse("2026-12-26T00:00:01.000Z"));
});

it("远端已经读到过这轮问话，接着同一轮写了 300000 字节工具结果：已读到的人话时间不丢", async () => {
  const askedAt = "2026-12-26T00:01:00.000Z";
  const answeredAt = "2026-12-26T00:02:00.000Z";
  const { filePath, read } = remoteTranscript(
    line({ type: "user", timestamp: askedAt, message: { role: "user", content: "帮我看下大日志" } }),
  );
  const first = await read();
  expect(first?.turnStarter?.humanTimestampsMs).toEqual([Date.parse(askedAt)]);
  appendFileSync(
    filePath,
    toolResult(300_000) + line({ type: "assistant", timestamp: answeredAt, message: { role: "assistant", content: "看完了。" } }),
  );
  let reading = await read();
  for (let round = 1; round < 5; round += 1) reading = await read();
  expect(reading?.lastActivityAt).toBe(answeredAt);
  expect(reading?.turnStarter?.humanTimestampsMs ?? []).toContain(Date.parse(askedAt));
});

const WAIT_REC: HerdrStatus = { state: "working", app: "claude-code", title: "wait next" };

class CountingShellCore extends LocalShellCore {
  remoteCalls = 0;
  inFlight = 0;

  override async execOnMachine(params?: { readonly argv: readonly string[]; readonly inputBase64?: string }): Promise<HerdrExecResult> {
    this.remoteCalls += 1;
    this.inFlight += 1;
    try {
      return await super.execOnMachine(params);
    } finally {
      this.inFlight -= 1;
    }
  }
}

it.each([30_000, 300_000])("远端后台叫醒的一轮写了 %i 字节并挂着等候停下：读完收口后，改标题不再反复跑远程读取", async (bytes) => {
  const dir = mkdtempSync(join(tmpdir(), "orca-remote-starter-settle-"));
  const filePath = join(dir, "session.jsonl");
  const tailStarter = bytes < 100_000
    ? line({ type: "user", message: { role: "user", content: "<task-notification><task-id>w2</task-id></task-notification>" } })
    : "";
  writeFileSync(filePath, [
    line({ type: "user", message: { role: "user", content: "<task-notification><task-id>w1</task-id></task-notification>" } }),
    toolResult(bytes),
    tailStarter,
    line({ type: "assistant", message: { role: "assistant", content: "继续等。" } }),
  ].join(""));
  const clock = { ms: Date.parse("2026-12-26T00:10:00.000Z") };
  const box = boxMachine("connected");
  const address = `${box.name}/t1`;
  const herdr = new CountingShellCore([box], [{
    address, name: "remote-liaison", parent: null, labels: {}, argv: ["claude"], cwd: "/w",
    state: "live", created_ms: clock.ms - 10_000, title: "T", turn: 1, reported: true,
    pid: 100, status: { state: "done", app: "claude-code" }, status_ms: clock.ms - 5_000,
    foreground: { pid: 100, name: "claude", argv: ["claude"], cwd: "/w" },
  }]);
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const board = createBoardService({
    herdrClient: herdr,
    projectResolver: {
      resolveProject: ({ machineCode, cwd }) => Promise.resolve({ kind: "local", id: deriveLocalProjectId(machineCode, cwd), machineCode, name: "app" }),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache: () => undefined,
    },
    store,
    eventBus: createBoardEventBus({ store, retentionMaxEvents: 100, retentionMaxHours: 24, now: () => new Date(clock.ms) }),
    logger: createNoopLogger(),
    sessionLocator: {
      locate: () => Promise.resolve({
        kind: "located",
        session: {
          provider: "claude_code",
          sessionId: ConversationSessionIdSchema.parse("550e8400-e29b-41d4-a716-446655442077"),
          filePath,
          fullFilePath: null,
          fileExists: true,
        },
      }),
    },
    activityThrottleMs: 0,
    crashedAgentRetentionHours: 24,
    machinePollIntervalMs: 60_000,
    now: () => new Date(clock.ms),
  });
  cleanups.push(async () => { await board.stop(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  await board.start();
  await vi.waitFor(() => { expect(herdr.remoteCalls).toBeGreaterThanOrEqual(1); });

  clock.ms += 1_000;
  await herdr.handlers?.onEvent({ seq: 10, type: "status", terminal: address, data: { status: { state: "working", app: "claude-code" }, reported: true, status_ms: clock.ms } });
  clock.ms += 1_000;
  await herdr.handlers?.onEvent({ seq: 11, type: "status", terminal: address, data: { status: { state: "done", app: "claude-code" }, records: { wait1: WAIT_REC }, reported: true, status_ms: clock.ms } });

  for (let round = 0; round < 6; round += 1) {
    const before = herdr.remoteCalls;
    await vi.waitFor(async () => {
      await board.pollMachinesOnce();
      expect(herdr.remoteCalls).toBeGreaterThan(before);
    });
    await vi.waitFor(() => { expect(herdr.inFlight).toBe(0); });
  }

  const settledCalls = herdr.remoteCalls;
  for (let idx = 1; idx <= 3; idx += 1) {
    await herdr.handlers?.onEvent({ seq: 20 + idx, type: "title", terminal: address, data: { title: `T-${String(idx)}` } });
  }
  await vi.waitFor(() => {
    const agent = board.listAgents({ kind: "owner" }).projects.flatMap((p) => p.agents)[0];
    expect(agent?.activity).toBe("T-3");
    expect(agent?.status).toBe("working");
    expect(herdr.inFlight).toBe(0);
  });
  expect(herdr.remoteCalls).toBe(settledCalls);
});
