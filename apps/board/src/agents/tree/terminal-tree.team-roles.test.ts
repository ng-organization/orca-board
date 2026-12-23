import type {
  AgentSummary,
  PlainTerminalSummary,
  ProjectGroup,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import { resolveTreeRowLabels } from "../../terminals/tree/role-labels.ts";
import {
  flattenProjectTreeRows,
  resolveTreeKeyAction,
  type FlatTreeRow,
} from "./terminal-tree-rows.ts";
import { buildTerminalTree } from "./terminal-tree.ts";

const ALPHA_ID = "local:m1:aaaaaaaaaaaaaaaa";

function agent(
  id: string,
  name: string,
  opts: Partial<AgentSummary> = {},
): AgentSummary {
  return {
    id, terminalId: opts.terminalId ?? id, machineCode: "m1", machineLabel: null,
    projectId: opts.projectId ?? ALPHA_ID, name, provider: "claude_code",
    statusSince: "2026-12-09T09:00:00.000Z", activity: null, turnSeq: 1,
    parentTerminalId: opts.parentTerminalId ?? null,
    roleLabel: opts.roleLabel ?? null, groupLabel: opts.groupLabel ?? null,
    status: "idle", waitingKind: null,
  };
}

function plain(
  id: string,
  name: string,
  opts: Partial<PlainTerminalSummary> = {},
): PlainTerminalSummary {
  return {
    id, machineCode: "m1", machineLabel: null, projectId: ALPHA_ID, name,
    command: "bash", title: null, startedAt: "2026-12-09T09:00:00.000Z",
    parentTerminalId: opts.parentTerminalId ?? null,
    roleLabel: opts.roleLabel ?? null, groupLabel: opts.groupLabel ?? null,
  };
}

function formatRows(rows: readonly FlatTreeRow[]): readonly string[] {
  return rows.map((r) => {
    if (r.kind === "terminal") {
      return `${r.node.item.terminalId}@${String(r.depth)}:${r.guides.join(",")}`;
    }
    if (r.kind === "team_group") {
      return `group(${r.groupName})@${String(r.depth)}:${r.guides.join(",")}`;
    }
    return `toggle(${r.toggleId},${String(r.count)})@${String(r.depth)}:${r.guides.join(",")}`;
  });
}

function buildMultiRoleProject(): ProjectGroup {
  return {
    kind: "local",
    id: ALPHA_ID,
    machineCode: "m1",
    name: "alpha",
    agents: [
      agent("m1:q2", "z-liaison", { roleLabel: "liaison" }),
      agent("m1:q1", "a-liaison", { roleLabel: "liaison" }),
      agent("m1:s2", "z-disp", { roleLabel: "dispatcher" }),
      agent("m1:s1", "a-disp", { roleLabel: "dispatcher" }),
      agent("m1:l2", "z-lead", { roleLabel: "lead", groupLabel: "g-live" }),
      agent("m1:l1", "a-lead", { roleLabel: "lead", groupLabel: "g-live" }),
      agent("m1:w1", "w1", { roleLabel: "worker.simple", groupLabel: "g-live" }),
      agent("m1:c", "child-of-base", { parentTerminalId: "m1:b2" }),
    ],
    terminals: [
      plain("m1:b1", "base-1", { roleLabel: "base", parentTerminalId: "m1:s2" }),
      plain("m1:b2", "base-2", { roleLabel: "base", parentTerminalId: "m1:b1" }),
      plain("m1:p-lead", "plain-lead", { roleLabel: "lead", groupLabel: "g-plain" }),
      plain("m1:p-w", "plain-worker", { roleLabel: "worker", groupLabel: "g-plain" }),
    ],
  };
}

/** Same project with exactly one liaison, one dispatcher, and one lead per group. */
function buildSingleRoleProject(): ProjectGroup {
  const multi = buildMultiRoleProject();
  const dropped = new Set(["m1:q2", "m1:s2", "m1:l2", "m1:c"]);
  return { ...multi, agents: multi.agents.filter((a) => !dropped.has(a.id)) };
}

it("anchors under nobody when a project has several liaisons/dispatchers/leads, unwraps chained base terminals, and keeps siblings ordered", () => {
  const [section] = buildTerminalTree([buildMultiRoleProject()]);
  expect(section).toBeDefined();
  if (section === undefined) return;
  const collapsed = flattenProjectTreeRows(section, new Set());
  expect(formatRows(collapsed)).toEqual([
    "m1:s1@0:",
    "m1:q1@0:",
    "m1:s2@0:",
    "m1:c@1:elbow",
    "m1:q2@0:",
    "group(g-live)@0:",
    "m1:l1@1:tee",
    "m1:w1@1:tee",
    "m1:l2@1:elbow",
    `toggle(${ALPHA_ID},2)@0:`,
  ]);
  expect(section.agentCount).toBe(8);
  expect(section.plainCount).toBe(2);
  expect(section.collapsedPlainCount).toBe(2);
  const gLiveIndex = collapsed.findIndex((r) => r.kind === "team_group" && r.groupName === "g-live");
  expect(resolveTreeKeyAction(collapsed, gLiveIndex, "Enter")).toBeNull();
  expect(resolveTreeKeyAction(collapsed, gLiveIndex, "ArrowRight")).toEqual({
    type: "focus", rowKey: "terminal-m1:l1", index: gLiveIndex + 1,
  });
});

it("collapses plain-only groups behind the dispatcher's plain toggle and expands them with group row", () => {
  const [section] = buildTerminalTree([buildSingleRoleProject()]);
  expect(section).toBeDefined();
  if (section === undefined) return;
  const expanded = flattenProjectTreeRows(section, new Set(["m1:s1"]));
  expect(formatRows(expanded)).toEqual([
    "m1:q1@0:",
    "m1:s1@1:elbow",
    "group(g-live)@2:blank,tee",
    "m1:l1@3:blank,pipe,elbow",
    "m1:w1@4:blank,pipe,blank,elbow",
    "toggle(m1:s1,2)@2:blank,tee",
    "group(g-plain)@2:blank,elbow",
    "m1:p-lead@3:blank,blank,elbow",
    "m1:p-w@4:blank,blank,blank,elbow",
  ]);
});

it("collapses plain-only groups behind the project's plain toggle when no liaison or dispatcher is unique", () => {
  const [section] = buildTerminalTree([buildMultiRoleProject()]);
  expect(section).toBeDefined();
  if (section === undefined) return;
  const expanded = flattenProjectTreeRows(section, new Set([ALPHA_ID]));
  expect(formatRows(expanded)).toEqual([
    "m1:s1@0:",
    "m1:q1@0:",
    "m1:s2@0:",
    "m1:c@1:elbow",
    "m1:q2@0:",
    "group(g-live)@0:",
    "m1:l1@1:tee",
    "m1:w1@1:tee",
    "m1:l2@1:elbow",
    `toggle(${ALPHA_ID},2)@0:`,
    "group(g-plain)@0:",
    "m1:p-lead@1:elbow",
    "m1:p-w@2:blank,elbow",
  ]);
});

it("places side roles and non-team groupLabel=side entries under the only liaison without creating a side group row", () => {
  const project: ProjectGroup = {
    kind: "local",
    id: ALPHA_ID,
    machineCode: "m1",
    name: "alpha",
    agents: [
      agent("m1:q1", "a-liaison", { roleLabel: "liaison" }),
      agent("m1:s1", "a-disp", { roleLabel: "dispatcher" }),
      agent("m1:rs", "b-researcher", { roleLabel: "researcher", groupLabel: "side", parentTerminalId: "m1:s1" }),
      agent("m1:custom", "c-custom-side", { roleLabel: "ad_hoc", groupLabel: "side", parentTerminalId: "m1:s1" }),
      agent("m1:unlabeled", "d-unlabeled-side", { roleLabel: null, groupLabel: "side" }),
    ],
  };
  const [section] = buildTerminalTree([project]);
  expect(section).toBeDefined();
  if (section === undefined) return;
  const rows = flattenProjectTreeRows(section, new Set());
  expect(formatRows(rows)).toEqual([
    "m1:q1@0:",
    "m1:s1@1:tee",
    "m1:rs@1:tee",
    "m1:custom@1:tee",
    "m1:unlabeled@1:elbow",
  ]);
});

it("keeps known team roles with groupLabel=side in a regular team group and falls back side entries to root without liaison", () => {
  const betaId = "local:m1:bbbbbbbbbbbbbbbb";
  const withKnownTeamSideGroup: ProjectGroup = {
    kind: "local",
    id: ALPHA_ID,
    machineCode: "m1",
    name: "alpha",
    agents: [
      agent("m1:q1", "a-liaison", { roleLabel: "liaison" }),
      agent("m1:w1", "a-worker", { roleLabel: "worker.simple", groupLabel: "side" }),
    ],
  };
  const withoutLiaison: ProjectGroup = {
    kind: "local",
    id: betaId,
    machineCode: "m1",
    name: "beta",
    agents: [
      agent("m1:s2", "a-disp", { projectId: betaId, roleLabel: "dispatcher" }),
      agent("m1:pt", "b-proto", { projectId: betaId, roleLabel: "prototyper", groupLabel: "side", parentTerminalId: "m1:s2" }),
      agent("m1:ad", "c-adhoc", { projectId: betaId, roleLabel: "helper", groupLabel: "side", parentTerminalId: "m1:s2" }),
    ],
  };
  const sections = buildTerminalTree([withKnownTeamSideGroup, withoutLiaison]);
  const alpha = sections.find((s) => s.project.id === ALPHA_ID);
  const beta = sections.find((s) => s.project.id === betaId);
  expect(alpha).toBeDefined();
  expect(beta).toBeDefined();
  if (alpha === undefined || beta === undefined) return;

  expect(formatRows(flattenProjectTreeRows(alpha, new Set()))).toEqual([
    "m1:q1@0:",
    "group(side)@1:elbow",
    "m1:w1@2:blank,elbow",
  ]);
  expect(formatRows(flattenProjectTreeRows(beta, new Set()))).toEqual([
    "m1:s2@0:",
    "m1:pt@0:",
    "m1:ad@0:",
  ]);
});

it("suppresses redundant side group label for side roles while keeping localized role labels and non-side groups", () => {
  expect(resolveTreeRowLabels("zh-CN", "researcher", "side", false)).toEqual({
    roleLabel: "调研",
    groupLabel: null,
    hideRoleTag: false,
  });
  expect(resolveTreeRowLabels("en", "side_reviewer", "side", false)).toEqual({
    roleLabel: "Side reviewer",
    groupLabel: null,
    hideRoleTag: false,
  });
  expect(resolveTreeRowLabels("zh-CN", "prototyper", "side", false)).toEqual({
    roleLabel: "原型",
    groupLabel: null,
    hideRoleTag: false,
  });
  expect(resolveTreeRowLabels("zh-CN", "ad_hoc", "side", false)).toEqual({
    roleLabel: "ad_hoc",
    groupLabel: null,
    hideRoleTag: false,
  });
  expect(resolveTreeRowLabels("zh-CN", "worker.simple", "side", false)).toEqual({
    roleLabel: "工人",
    groupLabel: "side",
    hideRoleTag: false,
  });
  expect(resolveTreeRowLabels("zh-CN", "worker_complex", "g-live", false).roleLabel).toBe("工人");
});
