// #1085 验收测试（#1011 子单 3）标准 3：POST /api/side/start 起出来的旁活终端送进看板团队树（#1046）后，
// 直接挂在主对接（liaison）下面，不多出 `group:side` 工作组行。
// 终端输入用与 side.start 契约（#1085 评论「接口与数据契约约定」第 2 节）相同的一组标签构造；
// 标签到终端摘要沿用后台既有约定：orca.role → roleLabel、group → groupLabel。
// 旁活的 parent 故意各不相同（没有 / 调度 / 没有）：要的是「挂在主对接下面」，不看 parent。
import type { AgentSummary, ProjectGroup } from "@orca-board/contract";
import { expect, it } from "vitest";
import { buildTreeEntriesAndRawParents, collectNonBaseTerminals, type TreeEntry } from "./team-tree-roles.ts";

const PROJECT = "local:m1:1085108510851085";
const LIAISON = "m1:t2";
const DISPATCHER = "m1:t1";
const WORK_GROUP = "wg-1085-a1b2c3";
const SIDES = [
  { id: "m1:t81", role: "side_reviewer", parent: null },
  { id: "m1:t82", role: "researcher", parent: DISPATCHER },
  { id: "m1:t83", role: "prototyper", parent: null },
] as const;

/** side.start 下发给 terminal.run 的标签（契约第 2 节）。 */
function sideStartLabels(role: string, id: string): Readonly<Record<string, string>> {
  return {
    group: "side", "orca.managed": "1", "orca.side": "1", "orca.role": role, "orca.provider": "agy",
    "orca.name": `side ${role}`, "orca.model": "gemini-4-neon-high", "orca.side.output": `/data/side/${id}/report.md`,
  };
}

function agent(id: string, name: string, labels: Readonly<Record<string, string>>, parent: string | null): AgentSummary {
  return {
    id, terminalId: id, machineCode: "m1", machineLabel: null, projectId: PROJECT, name, provider: "claude_code",
    statusSince: "2026-12-20T09:00:00.000Z", activity: null, turnSeq: 1, parentTerminalId: parent,
    roleLabel: labels["orca.role"] ?? null, groupLabel: labels["group"] ?? null, status: "idle", waitingKind: null,
  };
}

function projectWithSides(): ProjectGroup {
  return {
    kind: "local", id: PROJECT, machineCode: "m1", name: "orca-1085",
    agents: [
      agent(LIAISON, "liaison", { "orca.role": "liaison" }, null),
      agent(DISPATCHER, "dispatcher", { "orca.role": "dispatcher", group: "dispatch" }, LIAISON),
      agent("m1:t11", "lead", { "orca.role": "lead", group: WORK_GROUP }, DISPATCHER),
      agent("m1:t12", "worker", { "orca.role": "worker.simple", group: WORK_GROUP }, "m1:t11"),
      ...SIDES.map((side) => agent(side.id, side.role, sideStartLabels(side.role, side.id), side.parent)),
    ],
  };
}

function describeEntry(entry: TreeEntry | undefined): string | null {
  if (entry === undefined) return null;
  return entry.kind === "group" ? `group:${entry.groupName}` : entry.terminalId;
}

interface TreeView {
  /** 每个终端在团队树里的上级（终端编号，或 `group:<组名>`，没有上级为 null）。 */
  readonly parents: ReadonlyMap<string, string | null>;
  /** 树里的工作组行（组名）。 */
  readonly groupRows: readonly string[];
}

function viewTree(project: ProjectGroup): TreeView {
  const { entriesByKey, parents } = buildTreeEntriesAndRawParents(collectNonBaseTerminals([project]));
  const parentOf = new Map<string, string | null>();
  const groupRows: string[] = [];
  for (const [key, entry] of entriesByKey) {
    if (entry.kind === "group") {
      groupRows.push(entry.groupName);
      continue;
    }
    const parentKey = parents.get(key) ?? null;
    parentOf.set(entry.terminalId, parentKey === null ? null : describeEntry(entriesByKey.get(parentKey)));
  }
  return { parents: parentOf, groupRows };
}

it("#1085 标准3：带 side.start 标签（group=side、orca.role=side_reviewer/researcher/prototyper）的 3 个旁活终端都直接挂在主对接下面，不生成 group:side 工作组行", () => {
  const tree = viewTree(projectWithSides());
  expect({
    sides: SIDES.map((side) => ({ role: side.role, parent: tree.parents.get(side.id) ?? null })),
    groupRows: tree.groupRows,
  }).toEqual({
    sides: SIDES.map((side) => ({ role: side.role, parent: LIAISON })),
    groupRows: [WORK_GROUP],
  });
});
