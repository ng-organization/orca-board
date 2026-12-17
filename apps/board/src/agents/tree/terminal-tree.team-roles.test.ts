import type {
  AgentSummary,
  PlainTerminalSummary,
  ProjectGroup,
} from "@orca-board/contract";
import { expect, it } from "vitest";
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
    projectId: ALPHA_ID, name, provider: "claude_code",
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

it("picks first liaison/dispatcher/lead as parent, unwraps chained base terminals, and keeps siblings ordered", () => {
  const [section] = buildTerminalTree([buildMultiRoleProject()]);
  expect(section).toBeDefined();
  if (section === undefined) return;
  expect(section.agentCount).toBe(8);
  expect(section.plainCount).toBe(2);
  expect(section.collapsedPlainCount).toBe(0);

  const collapsed = flattenProjectTreeRows(section, new Set());
  expect(formatRows(collapsed)).toEqual([
    "m1:q1@0:",
    "m1:s1@1:tee",
    "group(g-live)@2:pipe,tee",
    "m1:l1@3:pipe,pipe,tee",
    "m1:w1@4:pipe,pipe,pipe,elbow",
    "m1:l2@3:pipe,pipe,elbow",
    "toggle(m1:s1,2)@2:pipe,elbow",
    "m1:s2@1:elbow",
    "m1:c@2:blank,elbow",
    "m1:q2@0:",
  ]);
  const gLiveIndex = collapsed.findIndex((r) => r.kind === "team_group" && r.groupName === "g-live");
  expect(resolveTreeKeyAction(collapsed, gLiveIndex, "Enter")).toBeNull();
  expect(resolveTreeKeyAction(collapsed, gLiveIndex, "ArrowRight")).toEqual({
    type: "focus", rowKey: "terminal-m1:l1", index: gLiveIndex + 1,
  });
});

it("collapses plain-only groups behind parent plain toggle and expands them with group row", () => {
  const [section] = buildTerminalTree([buildMultiRoleProject()]);
  expect(section).toBeDefined();
  if (section === undefined) return;
  const expanded = flattenProjectTreeRows(section, new Set(["m1:s1"]));
  expect(formatRows(expanded)).toEqual([
    "m1:q1@0:",
    "m1:s1@1:tee",
    "group(g-live)@2:pipe,tee",
    "m1:l1@3:pipe,pipe,tee",
    "m1:w1@4:pipe,pipe,pipe,elbow",
    "m1:l2@3:pipe,pipe,elbow",
    "toggle(m1:s1,2)@2:pipe,tee",
    "group(g-plain)@2:pipe,elbow",
    "m1:p-lead@3:pipe,blank,elbow",
    "m1:p-w@4:pipe,blank,blank,elbow",
    "m1:s2@1:elbow",
    "m1:c@2:blank,elbow",
    "m1:q2@0:",
  ]);
});
