// 手机上组里正好一个负责人时不画工作组那一行：层数、键盘左右、组名标签都照画出来的走；谁挂在谁下面不变。
import { AgentSummarySchema, type AgentSummary } from "@orca-board/contract";
import { expect, it } from "vitest";
import { flattenProjectTreeRows, resolveTreeKeyAction, type FlatTreeRow } from "./terminal-tree-rows.ts";
import { buildTerminalTree } from "./terminal-tree.ts";

const PROJECT = "local:m1:aaaaaaaaaaaaaaaa";

function agent(id: string, role: string, group: string | null): AgentSummary {
  return AgentSummarySchema.parse({
    id: `m1:${id}`, terminalId: `m1:${id}`, machineCode: "m1", machineLabel: null, projectId: PROJECT, name: id,
    provider: "claude_code", status: "idle", waitingKind: null, statusSince: "2026-12-09T09:00:00.000Z",
    activity: null, turnSeq: 1, parentTerminalId: null, roleLabel: role, groupLabel: group,
  });
}

function rowsOf(agents: readonly AgentSummary[], foldSingleLeadGroups: boolean): readonly FlatTreeRow[] {
  const [section] = buildTerminalTree([{ kind: "local", id: PROJECT, machineCode: "m1", name: "demo", agents: [...agents] }]);
  if (section === undefined) throw new Error("expected one project");
  return flattenProjectTreeRows(section, new Set(), { foldSingleLeadGroups });
}

const keyOf = (id: string): string => `terminal-m1:${id}`;
const outline = (rows: readonly FlatTreeRow[]): readonly string[] => rows.map((row) => `${String(row.depth)} ${row.key}`);
const TEAM = [agent("s1", "dispatcher", null), agent("l1", "lead", "wg-a"), agent("w1", "worker.simple", "wg-a")];

it("正好一个负责人：组行不画，负责人和工人各上移一层；电脑照旧画", () => {
  expect(outline(rowsOf(TEAM, true))).toEqual([`0 ${keyOf("s1")}`, `1 ${keyOf("l1")}`, `2 ${keyOf("w1")}`]);
  expect(outline(rowsOf(TEAM, false))).toEqual([`0 ${keyOf("s1")}`, "1 team-group-wg-a", `2 ${keyOf("l1")}`, `3 ${keyOf("w1")}`]);
});

it("键盘：在负责人上按左到调度，在调度上按右到负责人", () => {
  const rows = rowsOf(TEAM, true);
  expect(resolveTreeKeyAction(rows, 1, "ArrowLeft")).toEqual({ type: "focus", rowKey: keyOf("s1"), index: 0 });
  expect(resolveTreeKeyAction(rows, 0, "ArrowRight")).toEqual({ type: "focus", rowKey: keyOf("l1"), index: 1 });
});

it("组名没了自己的一行，就留在负责人身上，组员不重复带", () => {
  const suppressed = rowsOf(TEAM, true).flatMap((row) => (row.kind === "terminal" ? [[row.key, row.suppressGroupLabel]] : []));
  expect(suppressed).toEqual([[keyOf("s1"), false], [keyOf("l1"), false], [keyOf("w1"), true]]);
});

it("没有负责人的组只有一个组员时照旧画组行", () => {
  expect(outline(rowsOf([agent("w1", "worker.simple", "wg-a")], true))).toEqual(["0 team-group-wg-a", `1 ${keyOf("w1")}`]);
});
