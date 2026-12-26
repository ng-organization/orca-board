// #1124 验收测试（契约与共享排序）：AC-1 新字段的契约校验与 OpenAPI 同步、AC-4 排序前置。
// 新字段（lastActivityAt / waitingOn / anomaly / stallMinutes）一律经 safeParse 与运行时读取：
// 功能未写时测试跑不过，但能过类型检查与 lint，补齐后无需改动。
// 看板快照 schema：包入口导出了 BoardSnapshotSchema 就测它，否则测 GET /agents 的 ListAgentsOutputSchema。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";
import * as contractExports from "../index.ts";
import {
  AgentSummarySchema,
  ListAgentsOutputSchema,
  ProjectSummarySchema,
  compareAgentSummaries,
  compareProjectGroups,
  groupAndSortProjectAgents,
  parseJson,
  type AgentSummary,
  type ProjectSummary,
} from "../index.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const T0 = "2026-12-21T09:00:00.000Z";
const T_ACTIVE = "2026-12-21T11:57:00.000Z";
const T_STALL = "2026-12-21T11:30:00.000Z";
const PROJECT_ID = "repo:0123456789abcdef";

type Json = Readonly<Record<string, unknown>>;

function agentJson(index: number, name: string, patch: Json = {}): Json {
  const id = `m1:t${String(index)}`;
  return {
    id, terminalId: id, machineCode: "m1", machineLabel: null, projectId: PROJECT_ID, name,
    parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code",
    statusSince: T0, activity: null, turnSeq: 1, status: "working", waitingKind: null, ...patch,
  };
}

const WAITING = { status: "waiting", waitingKind: "approval" } as const;

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

function accepts(json: Json): boolean {
  return AgentSummarySchema.safeParse(json).success;
}

function parsedAgent(json: Json): AgentSummary {
  const parsed = AgentSummarySchema.safeParse(json);
  if (!parsed.success) throw new Error(`#1124 AgentSummarySchema rejected ${JSON.stringify(json)}: ${parsed.error.message}`);
  return parsed.data;
}

it("#1124 AC-1 AgentSummarySchema 接受合法 lastActivityAt、拒绝非时间戳，且不带新字段的旧结构照旧通过", () => {
  expect(accepts(agentJson(1, "alpha"))).toBe(true);
  expect(parsedAgent(agentJson(1, "alpha", { lastActivityAt: T_ACTIVE }))).toMatchObject({ lastActivityAt: T_ACTIVE });
  for (const bad of ["three minutes ago", 1_766_000_000_000, null]) {
    expect(accepts(agentJson(1, "alpha", { lastActivityAt: bad })), `lastActivityAt=${JSON.stringify(bad)}`).toBe(false);
  }
});

const GOOD_WAITING_ON: readonly Json[] = [
  { kind: "merge_queue", prNumber: 42, position: 3, since: T0 },
  { kind: "merge_queue", prNumber: 42, position: null, since: T0 },
  { kind: "children", count: 2, names: ["wk-alpha", "wk-bravo"], since: T_ACTIVE },
  { kind: "children", count: 5, names: ["a", "b", "c", "d", "e"], since: T_ACTIVE },
  { kind: "owner", since: T_ACTIVE },
];

const BAD_WAITING_ON: readonly unknown[] = [
  { kind: "merge_queue", position: 3, since: T0 },
  { kind: "merge_queue", prNumber: "42", position: 3, since: T0 },
  { kind: "merge_queue", prNumber: 42, position: "3", since: T0 },
  { kind: "children", count: "2", names: ["wk-alpha"], since: T0 },
  { kind: "children", count: 6, names: ["a", "b", "c", "d", "e", "f"], since: T0 },
  { kind: "children", count: 1, names: "wk-alpha", since: T0 },
  { kind: "owner" },
  { kind: "owner", since: "soon" },
  { kind: "reviewer", since: T0 },
  "merge_queue",
];

it("#1124 AC-1 AgentSummarySchema 接受 waitingOn 的 merge_queue / children / owner / null 并原样保留，拒绝非法结构", () => {
  for (const waitingOn of [...GOOD_WAITING_ON, null]) {
    const parsed = parsedAgent(agentJson(1, "alpha", { waitingOn }));
    expect(field(parsed, "waitingOn"), JSON.stringify(waitingOn)).toEqual(waitingOn);
  }
  expect(accepts(agentJson(1, "alpha", { ...WAITING, waitingOn: { kind: "owner", since: T0 } }))).toBe(true);
  for (const waitingOn of BAD_WAITING_ON) {
    expect(accepts(agentJson(1, "alpha", { waitingOn })), `waitingOn=${JSON.stringify(waitingOn)}`).toBe(false);
  }
});

const ANOMALY_KINDS = ["stalled", "done_idle", "quota_exhausted", "approval_stuck"] as const;

it("#1124 AC-1 AgentSummarySchema 接受 anomaly 的 stalled / done_idle / quota_exhausted / approval_stuck / null，拒绝非法结构", () => {
  for (const kind of ANOMALY_KINDS) {
    const anomaly = { kind, since: T_STALL };
    expect(field(parsedAgent(agentJson(1, "alpha", { anomaly })), "anomaly"), kind).toEqual(anomaly);
  }
  expect(field(parsedAgent(agentJson(1, "alpha", { anomaly: null })), "anomaly")).toBeNull();
  const stuck = { ...WAITING, waitingOn: { kind: "owner", since: T0 }, anomaly: { kind: "approval_stuck", since: T0 } };
  expect(accepts(agentJson(1, "alpha", stuck))).toBe(true);
  const bad: readonly unknown[] = [{ kind: "slow", since: T0 }, { kind: "stalled" }, { kind: "stalled", since: 5 }, { since: T0 }, "stalled"];
  for (const anomaly of bad) {
    expect(accepts(agentJson(1, "alpha", { anomaly })), `anomaly=${JSON.stringify(anomaly)}`).toBe(false);
  }
});

interface SafeParser {
  readonly safeParse: (input: unknown) => { readonly success: boolean };
}

function isSafeParser(value: unknown): value is SafeParser {
  return typeof value === "object" && value !== null && typeof Reflect.get(value, "safeParse") === "function";
}

function boardSnapshotSchema(): SafeParser {
  const exported = field(contractExports, "BoardSnapshotSchema");
  return isSafeParser(exported) ? exported : ListAgentsOutputSchema;
}

const PROJECT_GROUP = { kind: "remote_repo", id: PROJECT_ID, machineCode: null, name: "widgets", agents: [agentJson(1, "alpha")] };
const SNAPSHOT_BASES: readonly Json[] = [
  { serverTime: T_ACTIVE, latestSeq: 7, projects: [PROJECT_GROUP] },
  { kind: "snapshot", seq: 7, serverTime: T_ACTIVE, reason: "initial", projects: [PROJECT_GROUP] },
];

it("#1124 AC-1 BoardSnapshotSchema 接受可选 stallMinutes（不带也通过），拒绝非数字", () => {
  const schema = boardSnapshotSchema();
  const base = SNAPSHOT_BASES.find((candidate) => schema.safeParse(candidate).success);
  expect(base, "board snapshot schema should accept a plain snapshot without stallMinutes").toBeDefined();
  expect(schema.safeParse({ ...base, stallMinutes: 20 }).success, "stallMinutes = 20").toBe(true);
  expect(schema.safeParse({ ...base, stallMinutes: "20" }).success, "stallMinutes = \"20\"").toBe(false);
});

it("#1124 AC-1 OpenAPI 已随契约同步：AgentSummary 带 lastActivityAt / waitingOn / anomaly，文档里有各取值", () => {
  const text = readFileSync(resolve(REPO_ROOT, "docs/reference/openapi.json"), "utf8");
  const doc = parseJson(text, z.unknown());
  const summary = JSON.stringify(field(field(field(doc, "components"), "schemas"), "AgentSummary") ?? null);
  for (const name of ["lastActivityAt", "waitingOn", "anomaly"]) {
    expect(summary.includes(`"${name}"`), `components.schemas.AgentSummary should declare "${name}"`).toBe(true);
  }
  for (const kind of ["merge_queue", "children", "owner", "stalled", "done_idle", "quota_exhausted", "approval_stuck"]) {
    expect(text.includes(`"${kind}"`), `openapi.json should mention "${kind}"`).toBe(true);
  }
});

function sortedNames(agents: readonly AgentSummary[]): string[] {
  return [...agents].sort(compareAgentSummaries).map((agent) => agent.name);
}

const ROW_AGENTS: readonly Json[] = [
  agentJson(1, "alpha", { lastActivityAt: T_ACTIVE }),
  agentJson(2, "bravo", { status: "idle", lastActivityAt: T_ACTIVE }),
  agentJson(3, "charlie", { status: "new_reply", lastActivityAt: T_ACTIVE }),
  agentJson(4, "zulu", { lastActivityAt: T_STALL, anomaly: { kind: "stalled", since: T_STALL } }),
  agentJson(5, "yankee", { ...WAITING, waitingOn: { kind: "owner", since: T0 }, anomaly: { kind: "approval_stuck", since: T0 } }),
  agentJson(6, "xray", { status: "error", anomaly: { kind: "quota_exhausted", since: T_STALL } }),
];

it("#1124 AC-4 compareAgentSummaries 把带 anomaly 的 AI 稳定排在正常 working / idle / new_reply 之前，正常的仍按名称", () => {
  const agents = ROW_AGENTS.map(parsedAgent);
  const orders = [agents, [...agents].reverse(), [agents[3], agents[0], agents[5], agents[2], agents[4], agents[1]]]
    .map((list) => sortedNames(list.filter((agent): agent is AgentSummary => agent !== undefined)));
  for (const order of orders) expect(order).toEqual(orders[0]);
  expect(new Set(orders[0]?.slice(0, 3))).toEqual(new Set(["zulu", "yankee", "xray"]));
  expect(orders[0]?.slice(3)).toEqual(["alpha", "bravo", "charlie"]);
});

function project(id: string, name: string): ProjectSummary {
  return ProjectSummarySchema.parse({ kind: "remote_repo", id, machineCode: null, name });
}

it("#1124 AC-4 包含异常 AI 的项目分组排在无异常、无 waiting 的项目之前；无异常项目仍按名称", () => {
  const projects = [project("repo:aaaaaaaaaaaaaaaa", "aaa-calm"), project("repo:bbbbbbbbbbbbbbbb", "bbb-calm"), project("repo:ffffffffffffffff", "zzz-hot")];
  const agents = [
    agentJson(1, "alpha", { projectId: "repo:aaaaaaaaaaaaaaaa", lastActivityAt: T_ACTIVE }),
    agentJson(2, "bravo", { projectId: "repo:bbbbbbbbbbbbbbbb", status: "idle", lastActivityAt: T_ACTIVE }),
    agentJson(3, "charlie", { projectId: "repo:ffffffffffffffff", lastActivityAt: T_ACTIVE }),
    agentJson(4, "zulu", { projectId: "repo:ffffffffffffffff", lastActivityAt: T_STALL, anomaly: { kind: "stalled", since: T_STALL } }),
  ].map(parsedAgent);
  const groups = groupAndSortProjectAgents(new Map(projects.map((p) => [p.id, p])), agents);
  expect(groups.map((group) => group.name)).toEqual(["zzz-hot", "aaa-calm", "bbb-calm"]);
  expect(groups[0]?.agents.map((agent) => agent.name)).toEqual(["zulu", "charlie"]);
  const [hot, calm] = [groups[0], groups[1]];
  if (hot === undefined || calm === undefined) throw new Error("expected two project groups");
  expect(compareProjectGroups(hot, calm)).toBeLessThan(0);
  expect(compareProjectGroups(calm, hot)).toBeGreaterThan(0);
});

it("等待中的 AI 按最早开始等待排序，普通 AI 按名称而不是编号排序", () => {
  const waitingLate = agentJson(1, "alpha", { ...WAITING, statusSince: T_STALL });
  const waitingEarly = agentJson(2, "zulu", { ...WAITING, statusSince: T0 });
  const normalHigherId = agentJson(4, "bravo", { lastActivityAt: T_ACTIVE });
  const normalLowerId = agentJson(3, "charlie", { lastActivityAt: T_ACTIVE });
  const agents = [waitingLate, normalLowerId, waitingEarly, normalHigherId].map(parsedAgent);
  expect(sortedNames(agents)).toEqual(["zulu", "alpha", "bravo", "charlie"]);
});
