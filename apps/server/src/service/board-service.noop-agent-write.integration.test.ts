import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import {
  createAgentRecordWriteProbe,
  type AgentRecordWriteProbe,
} from "./agent-record-write-probe-test-fixture.ts";
import {
  ALPHA,
  BETA_REPO_ID,
  FakeHerdrClient,
  GAMMA,
  T1,
  T2,
  T3,
  agentView,
  boxMachine,
  createClock,
  runFirstLife,
  startBoard,
} from "./board-service-agent-writes-test-fixture.ts";
import type { BoardService } from "./board-service.ts";

// #1109 验收 1（集成）+ 验收 2：真实 BoardService 事件流、假 herdrClient、真实临时 SQLite 文件。
// 验收 1：启动登记后，同一活跃终端连续收到纯 activity / size / title / foreground / 无关标签事件，agent_records
//   这一行的写入次数保持为 1、updated_at 不变；项目、名称、已读轮次（herdr.seen 变大、markAgentRead）、异常退出崩溃、
//   崩溃后恢复活跃这些真正的变化各自照常写库。
// 验收 2：跳过写库之后关掉服务、用同一个 SQLite 文件重启：活跃终端、远端离线时只靠库里记录恢复的崩溃终端、
//   项目解析还没就绪时靠库里记录恢复项目的崩溃终端，恢复出来的项目归属、显示名称、已读状态与改动前一致。
// 写入次数用挂在同一个 SQLite 文件上的触发器数，不管跳过写库放在哪一层。事件流见 board-service-agent-writes-test-fixture.ts。

let probe: AgentRecordWriteProbe;
let openStores: StoragePort[];

beforeEach(() => {
  probe = createAgentRecordWriteProbe();
  openStores = [];
});

afterEach(() => {
  for (const store of openStores) store.close();
  probe.dispose();
});

function reopenStore(): StoragePort {
  const store = probe.reopenStore();
  openStores.push(store);
  return store;
}

async function stopBoard(service: BoardService, store: StoragePort): Promise<void> {
  await service.stop();
  store.close();
  openStores = openStores.filter((s) => s !== store);
}

describe("#1109 验收 1（集成）BoardService 事件流里纯 activity / size 事件不写 agent_records", () => {
  it("启动登记各写 1 次；之后纯 activity / size / title / foreground / 无关标签事件不写库、updated_at 不变；项目、名称、已读轮次、崩溃状态真正变化时各自写库", async () => {
    const life = await runFirstLife(probe, createClock());

    expect(life.registrationWrites, "启动登记每个 AI 只写 1 次").toEqual({ t1: 1, t2: 1, t3: 1 });
    const noopSteps = life.steps.filter((s) => s.kind === "noop");
    expect(noopSteps.length).toBeGreaterThan(0);
    expect(
      noopSteps.filter((s) => s.writesAfter !== s.writesBefore || s.updatedAtAfter !== s.updatedAtBefore),
      "持久化字段没变的事件不该写 agent_records",
    ).toEqual([]);
    expect(
      life.steps.filter((s) => s.kind === "change" && s.writesAfter <= s.writesBefore),
      "真正的变化都要写 agent_records",
    ).toEqual([]);
  });

  it("每次真正的变化都把新值写进库：项目、名称、已读轮次、崩溃记录、崩溃清零", async () => {
    await runFirstLife(probe, createClock());
    const store = reopenStore();

    expect(store.getAgentRecord(T1)).toMatchObject({
      lastProjectId: GAMMA.id, lastProjectKind: "local", lastProjectName: "gamma", lastName: "home page",
      readUpToTurn: 3, crashedAt: null, crashExpiresAt: null,
    });
    const t2 = store.getAgentRecord(T2);
    expect(t2).toMatchObject({
      lastProjectId: BETA_REPO_ID, lastProjectKind: "remote_repo", lastProjectName: "beta", lastName: "run regression",
      readUpToTurn: 1,
    });
    expect(typeof t2?.crashedAt, "box/t2 异常退出后留着崩溃时间").toBe("string");
    expect(typeof t2?.crashExpiresAt, "box/t2 异常退出后留着到期时间").toBe("string");
    expect(store.getAgentRecord(T3)).toMatchObject({
      lastProjectId: ALPHA.id, lastName: "write docs", readUpToTurn: 2, crashedAt: null, crashExpiresAt: null,
    });
  });
});

describe("#1109 验收 2 跳过写库后重启（远端离线、项目解析就绪），恢复结果与改动前一致", () => {
  it("活跃终端照库里已读轮次恢复；远端崩溃终端只靠库里记录（buildRestoredProject + 持久化名称 / 已读轮次）恢复", async () => {
    const clock = createClock();
    const life = await runFirstLife(probe, clock);
    expect(life.viewsBeforeStop.t1).toEqual({
      projectId: GAMMA.id, projectName: "gamma", name: "home page", status: "new_reply", turnSeq: 4,
    });
    expect(life.viewsBeforeStop.t3).toEqual({
      projectId: ALPHA.id, projectName: "alpha", name: "write docs", status: "idle", turnSeq: 2,
    });

    clock.ms += 60_000;
    const store = reopenStore();
    const herdr = new FakeHerdrClient([boxMachine("unreachable")], [life.terminalsBeforeStop.t1, life.terminalsBeforeStop.t3]);
    const service = await startBoard({ store, herdr, clock });

    expect(agentView(service, T1), "活跃终端：项目、名称、未读状态和重启前一样").toEqual(life.viewsBeforeStop.t1);
    expect(store.getAgentRecord(T1)?.readUpToTurn, "已读轮次照库里的 3").toBe(3);
    expect(agentView(service, T3), "崩溃后恢复活跃、已读的终端：和重启前一样").toEqual(life.viewsBeforeStop.t3);
    expect(store.getAgentRecord(T3)).toMatchObject({ readUpToTurn: 2, crashedAt: null });
    expect(agentView(service, T2), "远端离线：崩溃终端照库里记录恢复").toEqual({
      projectId: BETA_REPO_ID, projectName: "beta", name: "run regression", status: "error", turnSeq: 1,
    });
    expect(store.getAgentRecord(T2)?.crashedAt, "崩溃时间照旧").toBe(life.crashedAtOfT2);

    expect(service.markAgentRead(T1), "重启后标已读照常").toEqual({
      ok: true, output: { agentId: T1, readUpToTurn: 4, status: "idle", changed: true },
    });
    clock.ms += 1_000;
    await herdr.emit("status", "t1", { status: { state: "done", app: "claude-code", msg: "重启后又一条" }, status_ms: clock.ms });
    expect(agentView(service, T1)?.status, "标已读之后的纯 activity 事件不把状态打回未读").toBe("idle");
    await stopBoard(service, store);
  });
});

describe("#1109 验收 2 跳过写库后重启（远端在线、项目解析还没就绪），恢复结果与改动前一致", () => {
  it("崩溃终端的项目归属靠库里记录恢复，名称、已读状态与改动前一致；活跃终端同样不变", async () => {
    const clock = createClock();
    const life = await runFirstLife(probe, clock);
    expect(life.terminalsBeforeStop.t2.state, "box/t2 已异常退出").toBe("finished");

    clock.ms += 60_000;
    const store = reopenStore();
    const herdr = new FakeHerdrClient([boxMachine("connected")], [
      life.terminalsBeforeStop.t1, life.terminalsBeforeStop.t2, life.terminalsBeforeStop.t3,
    ]);
    const service = await startBoard({ store, herdr, clock, notReadyCwds: new Set(["/srv/beta"]) });

    expect(agentView(service, T2), "项目解析没就绪：照库里记录挂回 beta").toEqual({
      projectId: BETA_REPO_ID, projectName: "beta", name: "run regression", status: "error", turnSeq: 2,
    });
    expect(store.getAgentRecord(T2)).toMatchObject({
      lastProjectId: BETA_REPO_ID, lastProjectName: "beta", lastName: "run regression", readUpToTurn: 1, crashedAt: life.crashedAtOfT2,
    });
    expect(agentView(service, T1)).toEqual(life.viewsBeforeStop.t1);
    expect(store.getAgentRecord(T1)?.readUpToTurn).toBe(3);
    expect(agentView(service, T3)).toEqual(life.viewsBeforeStop.t3);
    await stopBoard(service, store);
  });
});
