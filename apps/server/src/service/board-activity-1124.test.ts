// #1124 验收测试（看板快照）：AC-2 lastActivityAt 与 statusSince 分离、AC-3 等交办人、AC-4 异常判定与快照排序。
// 真看板服务经 createCoreBoardAndWorkGroups 起（[limits] 从编排配置读），假 herdr-core 与时钟见 board-activity-1124-test-fixture.ts。
// 新字段只按 JSON 字段名读：lastActivityAt、waitingOn、anomaly；没有异常时 anomaly 缺省或为 null 都算「没有」。
import { afterEach, expect, it, vi } from "vitest";
import {
  MIN, NOW, SceneCore, agentOf, bootScene, field, iso, snapshotProjects, stopScenes, terminal, type AgentJson,
} from "./board-activity-1124-test-fixture.ts";

afterEach(stopScenes);

const SETTLE = { timeout: 3_000, interval: 20 } as const;
const working = (msg: string) => ({ state: "working", app: "claude-code", msg }) as const;

function anomalyOf(agent: AgentJson): unknown {
  return agent["anomaly"] ?? null;
}

it("#1124 AC-2 持续 working 3 小时的 AI：3 分钟前活动文字变化后 lastActivityAt 为 3 分钟前且不等于 statusSince；再过 10 分钟无事件仍不动", async () => {
  const core = new SceneCore([terminal("t1", { status: working("Reading files"), status_ms: NOW - 180 * MIN })]);
  core.clock.nowMs = NOW - 5 * MIN;
  const board = await bootScene(core);
  core.clock.nowMs = NOW - 3 * MIN;
  await core.setStatus("t1", working("Running tests"));
  await vi.waitFor(() => { expect(agentOf(board, "t1").activity).toBe("Running tests"); }, SETTLE);

  core.clock.nowMs = NOW;
  const fresh = agentOf(board, "t1");
  expect(fresh.status).toBe("working");
  expect(fresh.statusSince).toBe(iso(NOW - 180 * MIN));
  expect(fresh["lastActivityAt"]).toBe(iso(NOW - 3 * MIN));
  expect(fresh["lastActivityAt"]).not.toBe(fresh.statusSince);

  core.clock.nowMs = NOW + 10 * MIN;
  await core.reconnect();
  await board.pollMachinesOnce();
  const later = agentOf(board, "t1");
  expect(later.statusSince).toBe(iso(NOW - 180 * MIN));
  expect(later["lastActivityAt"]).toBe(iso(NOW - 3 * MIN));
});

it("#1124 AC-3 终端 status 为 waiting（等交办人回答）时 waitingOn 为 { kind: owner, since: statusSince }", async () => {
  const core = new SceneCore([
    terminal("t1", { status: { state: "blocked", app: "claude-code", kind: "question", msg: "Which branch?" }, status_ms: NOW - 12 * MIN }),
  ]);
  const board = await bootScene(core);
  const agent = agentOf(board, "t1");
  expect(agent.status).toBe("waiting");
  expect(agent.statusSince).toBe(iso(NOW - 12 * MIN));
  expect(agent["waitingOn"]).toEqual({ kind: "owner", since: agent.statusSince });
});

it("#1124 AC-4 working 且距 lastActivityAt 30 分钟（默认 stallMinutes 20）的工人标为 stalled，since 等于 lastActivityAt；刚有动静的不标", async () => {
  const core = new SceneCore([
    terminal("t1", { name: "wk-stuck", created_ms: NOW - 60 * MIN, status_ms: NOW - 30 * MIN }),
    terminal("t2", { name: "wk-busy", created_ms: NOW - 60 * MIN, status_ms: NOW - 2 * MIN }),
  ]);
  const board = await bootScene(core);
  const stuck = agentOf(board, "t1");
  expect(stuck["lastActivityAt"]).toBe(iso(NOW - 30 * MIN));
  expect(stuck["anomaly"]).toEqual({ kind: "stalled", since: stuck["lastActivityAt"] });
  expect(anomalyOf(agentOf(board, "t2"))).toBeNull();
});

it("#1124 AC-4 stalled 门槛取自 [limits].stallMinutes：设为 45 时 30 分钟没动不标、50 分钟没动才标", async () => {
  const core = new SceneCore([
    terminal("t1", { created_ms: NOW - 90 * MIN, status_ms: NOW - 30 * MIN }),
    terminal("t2", { created_ms: NOW - 90 * MIN, status_ms: NOW - 50 * MIN }),
  ]);
  const board = await bootScene(core, { toml: "[limits]\nstall_minutes = 45" });
  expect(anomalyOf(agentOf(board, "t1"))).toBeNull();
  expect(agentOf(board, "t2")["anomaly"]).toEqual({ kind: "stalled", since: iso(NOW - 50 * MIN) });
});

it("#1124 AC-4 卡在批准框 / 登录框的 AI 标 approval_stuck（since 为 statusSince），额度耗尽的 AI 标 quota_exhausted", async () => {
  const core = new SceneCore([
    terminal("t1", { status: { state: "blocked", app: "claude-code", kind: "permission", msg: "Allow Bash(pnpm test)?" }, status_ms: NOW - 8 * MIN }),
    terminal("t2", { status: { state: "blocked", app: "claude-code", kind: "auth", msg: "Please sign in" }, status_ms: NOW - 6 * MIN }),
    terminal("t3", { status: { state: "error", app: "claude-code", msg: "Claude usage limit reached. Your limit will reset at 5pm." }, status_ms: NOW - 4 * MIN }),
  ]);
  const board = await bootScene(core);
  const approval = agentOf(board, "t1");
  const login = agentOf(board, "t2");
  expect([approval.status, approval["waitingKind"], login.status, login["waitingKind"]]).toEqual(["waiting", "approval", "waiting", "login"]);
  expect(approval["anomaly"]).toEqual({ kind: "approval_stuck", since: approval.statusSince });
  expect(login["anomaly"]).toEqual({ kind: "approval_stuck", since: login.statusSince });
  const quota = agentOf(board, "t3")["anomaly"];
  expect([field(quota, "kind"), typeof field(quota, "since")]).toEqual(["quota_exhausted", "string"]);
});

it("#1124 AC-4 快照里带 anomaly 的 AI 排在同项目正常 working / idle / new_reply 之前，包含异常的项目排在无异常无 waiting 的项目之前", async () => {
  const calm = "/work/aaa-calm";
  const hot = "/work/zzz-hot";
  const core = new SceneCore([
    terminal("t1", { name: "aa-busy", cwd: hot, created_ms: NOW - 60 * MIN, status_ms: NOW - MIN }),
    terminal("t2", { name: "bb-idle", cwd: hot, status: { state: "idle", app: "claude-code" }, status_ms: NOW - MIN }),
    terminal("t3", { name: "cc-reply", cwd: hot, status: { state: "done", app: "claude-code" }, turn: 2, status_ms: NOW - MIN }),
    terminal("t4", { name: "zz-stuck", cwd: hot, created_ms: NOW - 60 * MIN, status_ms: NOW - 30 * MIN }),
    terminal("t5", { name: "aa-calm", cwd: calm, created_ms: NOW - 60 * MIN, status_ms: NOW - MIN }),
  ]);
  const board = await bootScene(core);
  const projects = snapshotProjects(board);
  expect(projects.map((p) => p.name)).toEqual(["zzz-hot", "aaa-calm"]);
  const rows = projects[0]?.agents ?? [];
  expect(rows.map((a) => a.status)).toEqual(["working", "working", "idle", "new_reply"]);
  expect(rows.map((a) => a.terminalId)).toEqual(["m1:t4", "m1:t1", "m1:t2", "m1:t3"]);
  expect(rows[0]?.["anomaly"]).toMatchObject({ kind: "stalled" });
});
