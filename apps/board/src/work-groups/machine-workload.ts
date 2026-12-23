import type { AgentSummary, MachineCode, ProjectGroup } from "@orca-board/contract";
import { parseKnownTeamRole } from "../terminals/tree/role-labels.ts";

interface MachineRoleCount {
  readonly roleLabel: string | null;
  readonly count: number;
}

interface MachineGroupWorkload {
  readonly groupLabel: string;
  readonly roles: readonly MachineRoleCount[];
}

interface MachineWorkload {
  readonly groups: readonly MachineGroupWorkload[];
  readonly ungroupedRoles: readonly MachineRoleCount[];
}

type RoleCounts = Map<string | null, number>;

const ROLE_ORDER: readonly string[] = [
  "liaison", "dispatcher", "lead", "worker", "reviewer", "verifier", "researcher", "side_reviewer", "prototyper",
];

function roleRank(roleLabel: string | null): number {
  if (roleLabel === null) return ROLE_ORDER.length + 1;
  const index = ROLE_ORDER.indexOf(roleLabel);
  return index === -1 ? ROLE_ORDER.length : index;
}

function toSortedRoles(counts: RoleCounts): readonly MachineRoleCount[] {
  return [...counts]
    .map(([roleLabel, count]) => ({ roleLabel, count }))
    .sort((a, b) => roleRank(a.roleLabel) - roleRank(b.roleLabel));
}

/** The work group an agent is a member of, by the same rule as the team tree; `null` when it is in none. */
function memberGroupLabel(agent: AgentSummary): string | null {
  const role = parseKnownTeamRole(agent.roleLabel);
  if (role === null || role === "liaison" || role === "dispatcher") return null;
  return agent.groupLabel !== null && agent.groupLabel.trim().length > 0 ? agent.groupLabel : null;
}

/** Collects the work groups and roles dispatched to one machine from the board snapshot; plain terminals do not count. */
export function collectMachineWorkload(projects: readonly ProjectGroup[], machineCode: MachineCode): MachineWorkload {
  const groups = new Map<string, RoleCounts>();
  const ungrouped: RoleCounts = new Map();
  for (const agent of projects.flatMap((project) => project.agents)) {
    if (agent.machineCode !== machineCode) continue;
    const groupLabel = memberGroupLabel(agent);
    const counts = groupLabel === null ? ungrouped : (groups.get(groupLabel) ?? new Map<string | null, number>());
    if (groupLabel !== null) groups.set(groupLabel, counts);
    const roleLabel = parseKnownTeamRole(agent.roleLabel) ?? agent.roleLabel;
    counts.set(roleLabel, (counts.get(roleLabel) ?? 0) + 1);
  }
  return {
    groups: [...groups].map(([groupLabel, counts]) => ({ groupLabel, roles: toSortedRoles(counts) })),
    ungroupedRoles: toSortedRoles(ungrouped),
  };
}
