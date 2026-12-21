import {
  LOCAL_MACHINE_CODE,
  TerminalIdSchema,
  AgentIdSchema,
  type ProjectSummary,
} from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { HERDR_WHERE_LABEL, ORCA_NAME_LABEL } from "./board-helpers.ts";
import {
  projectFinishedTerminal,
  projectLiveTerminal,
  type ReconcileOutcome,
} from "./board-reconciler.ts";

// #696 验收：后台给 AI 取名时，`where` 标签以「<所属项目名> / 」开头就去掉这一截（这一行本来就挂在同名
// 项目下面）；只去所属项目自己的名字，别的斜杠照留；`orca.name` 手动起的名字不动。
// 从外面看：通过已导出的 projectLiveTerminal / projectFinishedTerminal 拿到的 summary.name。

const NOW_MS = Date.parse("2026-12-20T08:00:00.000Z");
const AGENT_ID = AgentIdSchema.parse("m1:t7");
const TERMINAL_ID = TerminalIdSchema.parse("m1:t7");
const OWN_PROJECT: ProjectSummary = {
  kind: "local",
  id: "local:m1:aaaaaaaaaaaaaaaa",
  machineCode: LOCAL_MACHINE_CODE,
  name: "orca-board",
};
const MACHINE = { machineCode: LOCAL_MACHINE_CODE, hcMachineName: null, machineLabel: "board-host", machineConnected: true } as const;
const PARENT_LABELS = { parentTerminalId: null, roleLabel: "lead", groupLabel: null } as const;

function liveTerminal(labels: Readonly<Record<string, string>>): HerdrTerminal {
  return {
    address: "t7", name: null, parent: null, labels: { ...labels }, argv: ["claude"],
    cwd: "/work/orca-board", state: "live", created_ms: NOW_MS - 120_000, title: "",
    turn: 1, reported: true, status: { state: "idle", app: "claude-code" }, status_ms: NOW_MS - 60_000,
    foreground: { pid: 4001, name: "claude", argv: ["claude"], cwd: "/work/orca-board" },
  };
}

function crashedTerminal(labels: Readonly<Record<string, string>>): HerdrTerminal {
  return {
    ...liveTerminal(labels), state: "finished", finished_ms: NOW_MS - 60_000,
    exit_code: 1, signal: null, reason: "exited", status: null, status_ms: null, foreground: null,
  };
}

function publishedName(outcome: ReconcileOutcome): string {
  if (outcome.action !== "publish") throw new Error(`expected a published row, got ${outcome.action}`);
  return outcome.summary.name;
}

function liveName(labels: Readonly<Record<string, string>>, project: ProjectSummary = OWN_PROJECT): string {
  return publishedName(projectLiveTerminal({
    terminal: liveTerminal(labels), machineInfo: MACHINE, agentId: AGENT_ID, terminalId: TERMINAL_ID,
    parentLabels: PARENT_LABELS, provider: "claude_code", prevSummary: undefined,
    nowIso: new Date(NOW_MS).toISOString(), project,
    store: createSqliteStore({ dbFile: ":memory:", backupsDir: "" }),
  }));
}

function crashedName(labels: Readonly<Record<string, string>>, project: ProjectSummary = OWN_PROJECT): string {
  return publishedName(projectFinishedTerminal({
    terminal: crashedTerminal(labels), machineInfo: MACHINE, agentId: AGENT_ID, terminalId: TERMINAL_ID,
    parentLabels: PARENT_LABELS, provider: "claude_code", nowDate: new Date(NOW_MS),
    crashedAgentRetentionHours: 24, project,
    store: createSqliteStore({ dbFile: ":memory:", backupsDir: "" }),
  }));
}

const where = (value: string): Readonly<Record<string, string>> => ({ [HERDR_WHERE_LABEL]: value });

describe.each([
  ["在跑的终端 projectLiveTerminal", liveName],
  ["崩掉还留着的终端 projectFinishedTerminal", crashedName],
] as const)("#696 期望第 1 条 取名去所属项目名前缀（%s）", (...[, nameOf]) => {
  it("带所属项目前缀：where「orca-board / 负责人：首页项目卡」挂在 orca-board 下，名字是「负责人：首页项目卡」", () => {
    expect(nameOf(where("orca-board / 负责人：首页项目卡"))).toBe("负责人：首页项目卡");
  });

  it("名字里本身含斜杠：where「orca-board / A / B」只去开头的项目名，留下「A / B」", () => {
    expect(nameOf(where("orca-board / A / B"))).toBe("A / B");
  });

  it("不带前缀：where「修复登录页」原样显示", () => {
    expect(nameOf(where("修复登录页"))).toBe("修复登录页");
  });

  it("别的项目前缀：where「other-repo / 负责人：首页项目卡」挂在 orca-board 下，原样保留", () => {
    expect(nameOf(where("other-repo / 负责人：首页项目卡"))).toBe("other-repo / 负责人：首页项目卡");
  });

  it("前缀按所属项目算：同一个 where「other-repo / 负责人：首页项目卡」挂在 other-repo 下时去掉前缀", () => {
    const otherProject: ProjectSummary = { ...OWN_PROJECT, id: "local:m1:bbbbbbbbbbbbbbbb", name: "other-repo" };
    expect(nameOf(where("other-repo / 负责人：首页项目卡"), otherProject)).toBe("负责人：首页项目卡");
  });

  it("orca.name 手动自定义名不剥前缀：「orca-board / 我起的名」原样显示", () => {
    expect(nameOf({ [ORCA_NAME_LABEL]: "orca-board / 我起的名", [HERDR_WHERE_LABEL]: "orca-board / 负责人：首页项目卡" }))
      .toBe("orca-board / 我起的名");
  });

  it.each(["orca-board / ", "orca-board /    ", "orca-board / \t "])(
    "去掉前缀后为空或只剩空白时不给空名字，保留原值（where %j）",
    (value) => {
      const name = nameOf(where(value));
      expect(name.trim().length, "名字不能是空串").toBeGreaterThan(0);
      expect(name, "保留原值（照现有清洗去掉首尾空白）").toBe("orca-board /");
    },
  );
});
