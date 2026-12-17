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

function makeAgent(
  overrides: Partial<AgentSummary> & {
    readonly id: string;
    readonly name: string;
    readonly projectId: string;
  },
): AgentSummary {
  const base = {
    id: overrides.id,
    terminalId: overrides.terminalId ?? overrides.id,
    machineCode: "m1",
    machineLabel: null,
    projectId: overrides.projectId,
    name: overrides.name,
    provider: "claude_code" as const,
    statusSince: overrides.statusSince ?? "2026-12-09T09:00:00.000Z",
    activity: null,
    turnSeq: 1,
    parentTerminalId: overrides.parentTerminalId ?? null,
    roleLabel: overrides.roleLabel ?? null,
    groupLabel: overrides.groupLabel ?? null,
  };
  if (overrides.status === "waiting") {
    return { ...base, status: "waiting", waitingKind: overrides.waitingKind ?? "approval" };
  }
  return { ...base, status: overrides.status ?? "idle", waitingKind: null };
}

function makePlain(
  overrides: Partial<PlainTerminalSummary> & {
    readonly id: string;
    readonly name: string;
    readonly projectId: string;
  },
): PlainTerminalSummary {
  return {
    id: overrides.id,
    machineCode: "m1",
    machineLabel: null,
    projectId: overrides.projectId,
    name: overrides.name,
    command: overrides.command ?? "bash",
    title: overrides.title ?? null,
    startedAt: overrides.startedAt ?? "2026-12-09T09:00:00.000Z",
    parentTerminalId: overrides.parentTerminalId ?? null,
    roleLabel: overrides.roleLabel ?? null,
    groupLabel: overrides.groupLabel ?? null,
  };
}

function makeProject(
  id: string,
  name: string,
  agents: readonly AgentSummary[],
  terminals?: readonly PlainTerminalSummary[],
): ProjectGroup {
  return {
    kind: "local",
    id,
    machineCode: "m1",
    name,
    agents: [...agents],
    ...(terminals !== undefined && terminals.length > 0 ? { terminals: [...terminals] } : {}),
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

const ALPHA_ID = "local:m1:aaaaaaaaaaaaaaaa";
const BETA_ID = "local:m1:bbbbbbbbbbbbbbbb";
const GAMMA_ID = "local:m1:cccccccccccccccc";

function makeMainProjects(): readonly ProjectGroup[] {
  return [
    makeProject(
      ALPHA_ID,
      "alpha-repo",
      [
        makeAgent({ id: "m1:t1", name: "lead", projectId: ALPHA_ID, roleLabel: "planner", groupLabel: "squad-a" }),
        makeAgent({ id: "m1:t2", name: "mid", projectId: ALPHA_ID, parentTerminalId: "m1:t1", roleLabel: "coder" }),
        makeAgent({ id: "m1:t3", name: "leaf", projectId: ALPHA_ID, parentTerminalId: "m1:t2" }),
      ],
      [makePlain({ id: "m1:t8", name: "idle-shell", projectId: ALPHA_ID, parentTerminalId: "m1:t1" })],
    ),
    makeProject(
      BETA_ID,
      "beta-repo",
      [
        makeAgent({ id: "m1:t4", name: "orphan", projectId: BETA_ID, parentTerminalId: "m1:t9", groupLabel: "squad-b" }),
        makeAgent({ id: "m1:t5", name: "cross", projectId: BETA_ID, parentTerminalId: "m1:t1" }),
        makeAgent({ id: "m1:t7", name: "hosted-ai", projectId: BETA_ID, parentTerminalId: "m1:t6" }),
      ],
      [
        makePlain({ id: "m1:t6", name: "host-shell", projectId: BETA_ID }),
        makePlain({ id: "m1:t11", name: "loose-shell", projectId: BETA_ID }),
      ],
    ),
  ];
}

it("builds multi-generation lineage, cross-project children, node access, and dynamic child-toggle guides", () => {
  const sections = buildTerminalTree(makeMainProjects());
  expect(sections.map((s) => s.project.name)).toEqual(["alpha-repo", "beta-repo"]);
  const alpha = sections[0];
  expect(alpha).toBeDefined();
  if (alpha === undefined) return;
  expect(alpha.agentCount).toBe(4);
  expect(alpha.plainCount).toBe(1);

  const collapsed = flattenProjectTreeRows(alpha, new Set());
  expect(formatRows(collapsed)).toEqual([
    "m1:t1@0:",
    "m1:t5@1:tee",
    "m1:t2@1:tee",
    "m1:t3@2:pipe,elbow",
    "toggle(m1:t1,1)@1:elbow",
  ]);
  const rootRow = collapsed[0];
  expect(
    rootRow?.kind === "terminal"
      ? {
          subtreeAgentCount: rootRow.node.subtreeAgentCount,
          visibleChildren: rootRow.node.visibleChildren.length,
          collapsedPlainChildren: rootRow.node.collapsedPlainChildren.length,
        }
      : null,
  ).toEqual({ subtreeAgentCount: 4, visibleChildren: 2, collapsedPlainChildren: 1 });

  expect(formatRows(flattenProjectTreeRows(alpha, new Set(["m1:t1"])))).toEqual([
    "m1:t1@0:",
    "m1:t5@1:tee",
    "m1:t2@1:tee",
    "m1:t3@2:pipe,elbow",
    "toggle(m1:t1,1)@1:tee",
    "m1:t8@1:elbow",
  ]);
});

it("keeps orphans and AI-hosting plain terminals visible while collapsing plain-only roots into the same tree", () => {
  const sections = buildTerminalTree(makeMainProjects());
  const beta = sections[1];
  expect(beta).toBeDefined();
  if (beta === undefined) return;
  expect(beta.agentCount).toBe(2);
  expect(beta.plainCount).toBe(2);
  expect(beta.collapsedPlainCount).toBe(1);
  expect(formatRows(flattenProjectTreeRows(beta, new Set()))).toEqual([
    "m1:t4@0:",
    "m1:t6@0:",
    "m1:t7@1:elbow",
    `toggle(${BETA_ID},1)@0:`,
  ]);
  expect(formatRows(flattenProjectTreeRows(beta, new Set([BETA_ID])))).toEqual([
    "m1:t4@0:",
    "m1:t6@0:",
    "m1:t7@1:elbow",
    `toggle(${BETA_ID},1)@0:`,
    "m1:t11@0:",
  ]);
});

it("re-sorts project cards and updates waiting counts based on post-tree cross-project descendants", () => {
  const sections = buildTerminalTree([
    makeProject(BETA_ID, "beta", [
      makeAgent({
        id: "m1:wait-cross", name: "wait-cross", projectId: BETA_ID,
        parentTerminalId: "m1:zeta-root", status: "waiting", statusSince: "2026-12-09T08:00:00.000Z",
      }),
      makeAgent({ id: "m1:beta-idle", name: "beta-idle", projectId: BETA_ID, status: "idle" }),
    ]),
    makeProject(GAMMA_ID, "gamma", [
      makeAgent({
        id: "m1:gamma-wait", name: "gamma-wait", projectId: GAMMA_ID,
        status: "waiting", statusSince: "2026-12-09T09:00:00.000Z",
      }),
    ]),
    makeProject(ALPHA_ID, "zeta", [
      makeAgent({ id: "m1:zeta-root", name: "zeta-root", projectId: ALPHA_ID, status: "idle" }),
    ]),
  ]);

  expect(sections.map((s) => ({ name: s.project.name, waiting: s.waitingCount }))).toEqual([
    { name: "zeta", waiting: 1 },
    { name: "gamma", waiting: 1 },
    { name: "beta", waiting: 0 },
  ]);
});

it("omits a project card when all of its terminals hang under another project", () => {
  const sections = buildTerminalTree([
    makeProject(ALPHA_ID, "alpha", [makeAgent({ id: "m1:t1", name: "root", projectId: ALPHA_ID })]),
    makeProject(BETA_ID, "beta", [makeAgent({ id: "m1:t2", name: "child", projectId: BETA_ID, parentTerminalId: "m1:t1" })]),
  ]);
  expect(sections.map((s) => s.project.name)).toEqual(["alpha"]);
  expect(sections[0]?.agentCount).toBe(2);
});

it("keeps multi-level plain ancestors visible and expands nested plain-only roots with guides", () => {
  const [hostSection] = buildTerminalTree([
    makeProject(
      ALPHA_ID, "alpha",
      [makeAgent({ id: "m1:t3", name: "deep-ai", projectId: ALPHA_ID, parentTerminalId: "m1:t2" })],
      [
        makePlain({ id: "m1:t1", name: "outer-shell", projectId: ALPHA_ID }),
        makePlain({ id: "m1:t2", name: "inner-shell", projectId: ALPHA_ID, parentTerminalId: "m1:t1" }),
      ],
    ),
  ]);
  expect(hostSection).toBeDefined();
  if (hostSection === undefined) return;
  expect(formatRows(flattenProjectTreeRows(hostSection, new Set()))).toEqual([
    "m1:t1@0:", "m1:t2@1:elbow", "m1:t3@2:blank,elbow",
  ]);

  const [plainOnly] = buildTerminalTree([
    makeProject(BETA_ID, "beta", [], [
      makePlain({ id: "m1:p1", name: "shell-1", projectId: BETA_ID }),
      makePlain({ id: "m1:p2", name: "shell-2", projectId: BETA_ID, parentTerminalId: "m1:p1" }),
    ]),
  ]);
  expect(plainOnly?.collapsedPlainCount).toBe(2);
  if (plainOnly === undefined) return;
  expect(formatRows(flattenProjectTreeRows(plainOnly, new Set([BETA_ID])))).toEqual([
    `toggle(${BETA_ID},2)@0:`, "m1:p1@0:", "m1:p2@1:elbow",
  ]);
});

it("breaks 2-node, self-loop, and tail-into-cycle loops deterministically without duplicates", () => {
  const [section] = buildTerminalTree([
    makeProject(ALPHA_ID, "alpha", [
      makeAgent({ id: "m1:b", name: "loop-b", projectId: ALPHA_ID, parentTerminalId: "m1:a" }),
      makeAgent({ id: "m1:a", name: "loop-a", projectId: ALPHA_ID, parentTerminalId: "m1:b" }),
      makeAgent({ id: "m1:tail", name: "tail", projectId: ALPHA_ID, parentTerminalId: "m1:b" }),
      makeAgent({ id: "m1:self", name: "self-loop", projectId: ALPHA_ID, parentTerminalId: "m1:self" }),
    ]),
  ]);
  expect(section).toBeDefined();
  if (section === undefined) return;
  expect(formatRows(flattenProjectTreeRows(section, new Set()))).toEqual([
    "m1:a@0:", "m1:b@1:elbow", "m1:tail@2:blank,elbow", "m1:self@0:",
  ]);
});

it("sorts waiting agents before non-waiting agents, agents before plain terminals, and resolves tree keys", () => {
  const [section] = buildTerminalTree([
    makeProject(
      ALPHA_ID, "alpha",
      [
        makeAgent({ id: "m1:root", name: "root", projectId: ALPHA_ID }),
        makeAgent({ id: "m1:idle", name: "a-idle", projectId: ALPHA_ID, parentTerminalId: "m1:root", status: "idle" }),
        makeAgent({ id: "m1:wait", name: "z-wait", projectId: ALPHA_ID, parentTerminalId: "m1:root", status: "waiting" }),
        makeAgent({ id: "m1:sub-ai", name: "sub", projectId: ALPHA_ID, parentTerminalId: "m1:plain-host" }),
      ],
      [makePlain({ id: "m1:plain-host", name: "0-plain-host", projectId: ALPHA_ID, parentTerminalId: "m1:root" })],
    ),
  ]);
  expect(section).toBeDefined();
  if (section === undefined) return;
  const rows = flattenProjectTreeRows(section, new Set());
  expect(rows.map((r) => (r.kind === "terminal" ? r.node.item.terminalId : ""))).toEqual([
    "m1:root", "m1:wait", "m1:idle", "m1:plain-host", "m1:sub-ai",
  ]);
  expect(resolveTreeKeyAction(rows, 0, "ArrowRight")).toEqual({
    type: "focus", rowKey: "terminal-m1:wait", index: 1,
  });
  expect(resolveTreeKeyAction(rows, 4, "ArrowLeft")).toEqual({
    type: "focus", rowKey: "terminal-m1:plain-host", index: 3,
  });
  expect(resolveTreeKeyAction(rows, 4, "Home")).toEqual({
    type: "focus", rowKey: "terminal-m1:root", index: 0,
  });
  expect(resolveTreeKeyAction(rows, 0, "End")).toEqual({
    type: "focus", rowKey: "terminal-m1:sub-ai", index: 4,
  });
});
