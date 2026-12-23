// #1257 验收共用：看板快照里的 projects（真实形状，过一遍接口的 schema）。
import {
  AgentSummarySchema,
  PlainTerminalSummarySchema,
  ProjectGroupSchema,
  type AgentSummary,
  type PlainTerminalSummary,
  type ProjectGroup,
} from "@orca-board/contract";

export const REPO_A = "repo:1111111111111111";
export const REPO_B = "repo:2222222222222222";

interface LabelSpec {
  readonly role: string | null;
  readonly group?: string | null;
  readonly machine?: string;
  readonly project?: string;
}

let nextId = 0;

function sharedFields(spec: LabelSpec) {
  nextId += 1;
  const machineCode = spec.machine ?? "m1";
  return {
    id: `${machineCode}:t${String(nextId)}`, machineCode, machineLabel: null, projectId: spec.project ?? REPO_A,
    name: `Agent ${String(nextId)}`, parentTerminalId: null, roleLabel: spec.role, groupLabel: spec.group ?? null,
  };
}

export function agent(spec: LabelSpec & { readonly reachable?: boolean }): AgentSummary {
  const shared = sharedFields(spec);
  return AgentSummarySchema.parse({
    ...shared, terminalId: shared.id, provider: "claude_code", status: "working", waitingKind: null,
    statusSince: "2026-12-22T09:00:00.000Z", activity: null, turnSeq: 1,
    ...(spec.reachable === false ? { machineReachable: false } : {}),
  });
}

export function plainTerminal(spec: LabelSpec): PlainTerminalSummary {
  return PlainTerminalSummarySchema.parse({
    ...sharedFields(spec), title: null, command: "zsh", startedAt: "2026-12-22T09:00:00.000Z",
  });
}

export function repoProject(id: string, agents: readonly AgentSummary[], terminals: readonly PlainTerminalSummary[] = []): ProjectGroup {
  return ProjectGroupSchema.parse({ kind: "remote_repo", id, machineCode: null, name: "orca-board", agents, terminals });
}
