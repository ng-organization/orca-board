import { z } from "zod";
import {
  AgentIdSchema,
  EventSeqSchema,
  IsoTimestampSchema,
  LOCAL_MACHINE_CODE,
  LocalProjectIdSchema,
  MAX_AGENT_NAME_LENGTH,
  MachineCodeSchema,
  OTHER_PROJECT_ID,
  OtherProjectIdSchema,
  RESOLVING_PROJECT_ID,
  RemoteRepoProjectIdSchema,
  ResolvingProjectIdSchema,
  SharedTerminalSummaryFields,
  TerminalIdSchema,
  extractLocalProjectMachineCode,
  isProjectCompatibleWithMachine,
  isScopedToMachine,
} from "../shared/identifiers.ts";
import {
  checkConsistentMachineReachability,
  checkUniqueProjects,
  isAgentMachineReachable,
} from "./project-checks.ts";
import {
  PlainTerminalSummarySchema,
  checkProjectGroupTerminals,
} from "../terminals/terminals.ts";
import {
  AgentAnomalySchema,
  AgentProviderSchema,
  AgentStatusSchema,
  AgentWaitingOnSchema,
  NonWaitingAgentStatusSchema,
  WaitingKindSchema,
} from "../shared/vocabulary.ts";

export {
  checkConsistentMachineReachability,
  checkUniqueProjects,
  isAgentMachineReachable,
};

const AgentBaseFields = {
  id: AgentIdSchema,
  terminalId: TerminalIdSchema,
  ...SharedTerminalSummaryFields,
  customName: z.string().min(1).max(MAX_AGENT_NAME_LENGTH).nullable().optional(),
  defaultFolderName: z.string().min(1).max(MAX_AGENT_NAME_LENGTH).nullable().optional(),
  provider: AgentProviderSchema,
  statusSince: IsoTimestampSchema,
  activity: z.string().min(1).max(500).nullable(),
  turnSeq: z.number().int().nonnegative(),
  /**
   * Optional monotonic conversation sequence number (ADR 0015) carried on
   * snapshots/summaries so the board detects new conversation updates without
   * streaming full conversation blocks over the shared board SSE channel.
   */
  conversationSeq: EventSeqSchema.optional(),
  /**
   * Optional remote machine reachability indicator (ADR 0014):
   * omitted or `true` means reachable; `false` means the remote machine is
   * currently unreachable and this agent shows its last known status.
   * Local host (`m1`) cannot be marked unreachable.
   */
  machineReachable: z.boolean().optional(),
  lastActivityAt: IsoTimestampSchema.optional(),
  waitingOn: AgentWaitingOnSchema.nullable().optional(),
  anomaly: AgentAnomalySchema.nullable().optional(),
  instanceKey: z.string().min(1).max(128).optional(),
} as const;

const WaitingAgentSummarySchema = z.strictObject({
  ...AgentBaseFields,
  status: z.literal("waiting"),
  waitingKind: WaitingKindSchema,
});

const NonWaitingAgentSummarySchema = z.strictObject({
  ...AgentBaseFields,
  status: NonWaitingAgentStatusSchema,
  waitingKind: z.null(),
});

function checkAgentMachineConsistency(
  agent: {
    readonly id: string;
    readonly terminalId: string;
    readonly projectId: string;
    readonly machineCode: string;
    readonly machineReachable?: boolean | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  if (!isScopedToMachine(agent.id, agent.machineCode)) {
    ctx.addIssue({
      code: "custom",
      path: ["id"],
      message: "agent id must match machineCode prefix",
    });
  }
  if (!isScopedToMachine(agent.terminalId, agent.machineCode)) {
    ctx.addIssue({
      code: "custom",
      path: ["terminalId"],
      message: "terminalId must match machineCode prefix",
    });
  }
  if (!isProjectCompatibleWithMachine(agent.projectId, agent.machineCode)) {
    ctx.addIssue({
      code: "custom",
      path: ["projectId"],
      message: "local projectId must match agent machineCode",
    });
  }
  if (
    agent.machineCode === LOCAL_MACHINE_CODE &&
    agent.machineReachable === false
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["machineReachable"],
      message: "local machine m1 cannot be marked unreachable",
    });
  }
}

export const AgentSummarySchema = z
  .discriminatedUnion("status", [
    WaitingAgentSummarySchema,
    NonWaitingAgentSummarySchema,
  ])
  .superRefine(checkAgentMachineConsistency);
export type AgentSummary = z.infer<typeof AgentSummarySchema>;

const RemoteRepoProjectSummarySchema = z.strictObject({
  kind: z.literal("remote_repo"),
  id: RemoteRepoProjectIdSchema,
  machineCode: z.null(),
  name: z.string().min(1).max(200),
});

const LocalProjectSummarySchema = z
  .strictObject({
    kind: z.literal("local"),
    id: LocalProjectIdSchema,
    machineCode: MachineCodeSchema,
    name: z.string().min(1).max(200),
  })
  .superRefine((project, ctx) => {
    if (extractLocalProjectMachineCode(project.id) !== project.machineCode) {
      ctx.addIssue({
        code: "custom",
        path: ["id"],
        message: "local project id must match machineCode",
      });
    }
  });

const OtherProjectSummarySchema = z.strictObject({
  kind: z.literal("other"),
  id: OtherProjectIdSchema,
  machineCode: z.null(),
  name: z.string().min(1).max(200),
});

export const OTHER_PROJECT_SUMMARY = {
  kind: "other",
  id: OTHER_PROJECT_ID,
  machineCode: null,
  name: "Other",
} as const satisfies z.infer<typeof OtherProjectSummarySchema>;

const ResolvingProjectSummarySchema = z.strictObject({
  kind: z.literal("resolving"),
  id: ResolvingProjectIdSchema,
  machineCode: z.null(),
  name: z.string().min(1).max(200),
});

export const RESOLVING_PROJECT_SUMMARY = {
  kind: "resolving",
  id: RESOLVING_PROJECT_ID,
  machineCode: null,
  name: "Identifying project…",
} as const satisfies z.infer<typeof ResolvingProjectSummarySchema>;

export const ProjectSummarySchema = z.discriminatedUnion("kind", [
  RemoteRepoProjectSummarySchema,
  LocalProjectSummarySchema,
  OtherProjectSummarySchema,
  ResolvingProjectSummarySchema,
]);
export type ProjectSummary = z.infer<typeof ProjectSummarySchema>;

const RemoteRepoProjectGroupSchema = z.strictObject({
  kind: z.literal("remote_repo"),
  id: RemoteRepoProjectIdSchema,
  machineCode: z.null(),
  name: z.string().min(1).max(200),
  agents: z.array(AgentSummarySchema),
  terminals: z.array(PlainTerminalSummarySchema).optional(),
});

const LocalProjectGroupSchema = z.strictObject({
  kind: z.literal("local"),
  id: LocalProjectIdSchema,
  machineCode: MachineCodeSchema,
  name: z.string().min(1).max(200),
  agents: z.array(AgentSummarySchema),
  terminals: z.array(PlainTerminalSummarySchema).optional(),
});

const OtherProjectGroupSchema = z.strictObject({
  kind: z.literal("other"),
  id: OtherProjectIdSchema,
  machineCode: z.null(),
  name: z.string().min(1).max(200),
  agents: z.array(AgentSummarySchema),
  terminals: z.array(PlainTerminalSummarySchema).optional(),
});

const ResolvingProjectGroupSchema = z.strictObject({
  kind: z.literal("resolving"),
  id: ResolvingProjectIdSchema,
  machineCode: z.null(),
  name: z.string().min(1).max(200),
  agents: z.array(AgentSummarySchema),
  terminals: z.array(PlainTerminalSummarySchema).optional(),
});

function checkProjectGroupAgents(
  groupId: string,
  requiredMachineCode: string | null,
  agents: readonly AgentSummary[],
  ctx: z.RefinementCtx,
): void {
  const seenIds = new Set<string>();
  for (let i = 0; i < agents.length; i += 1) {
    const agent = agents[i];
    if (agent === undefined) {
      continue;
    }
    if (agent.projectId !== groupId) {
      ctx.addIssue({
        code: "custom",
        path: ["agents", i, "projectId"],
        message: "agent projectId must match enclosing project id",
      });
    }
    if (
      requiredMachineCode !== null &&
      agent.machineCode !== requiredMachineCode
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["agents", i, "machineCode"],
        message: "agent in local project must match project machineCode",
      });
    }
    if (seenIds.has(agent.id)) {
      ctx.addIssue({
        code: "custom",
        path: ["agents", i, "id"],
        message: "duplicate agent id within project group",
      });
    }
    seenIds.add(agent.id);
  }
}

export const ProjectGroupSchema = z
  .discriminatedUnion("kind", [
    RemoteRepoProjectGroupSchema,
    LocalProjectGroupSchema,
    OtherProjectGroupSchema,
    ResolvingProjectGroupSchema,
  ])
  .superRefine((group, ctx) => {
    const terminals = group.terminals ?? [];
    if (group.agents.length === 0 && terminals.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["agents"],
        message: "project group must contain at least one agent or plain terminal",
      });
    }
    if (
      group.kind === "local" &&
      extractLocalProjectMachineCode(group.id) !== group.machineCode
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["id"],
        message: "local project id must match machineCode",
      });
    }
    const reqMachine = group.kind === "local" ? group.machineCode : null;
    checkProjectGroupAgents(group.id, reqMachine, group.agents, ctx);
    if (terminals.length > 0) {
      const agentTermIds = new Set(group.agents.map((a) => a.terminalId));
      checkProjectGroupTerminals(group.id, reqMachine, agentTermIds, terminals, ctx);
    }
  });
export type ProjectGroup = z.infer<typeof ProjectGroupSchema>;

export const ListAgentsOutputSchema = z
  .strictObject({
    serverTime: IsoTimestampSchema,
    latestSeq: EventSeqSchema,
    projects: z.array(ProjectGroupSchema),
    stallMinutes: z.number().int().positive().optional(),
  })
  .superRefine((output, ctx) => {
    checkUniqueProjects(output.projects, ctx);
    checkConsistentMachineReachability(output.projects, ctx);
  });
export type ListAgentsOutput = z.infer<typeof ListAgentsOutputSchema>;

export const MarkAgentReadInputSchema = z.strictObject({
  agentId: AgentIdSchema,
  upToTurn: z.number().int().min(1).optional(),
});
export type MarkAgentReadInput = z.infer<typeof MarkAgentReadInputSchema>;

export const MarkAgentReadOutputSchema = z.strictObject({
  agentId: AgentIdSchema,
  readUpToTurn: z.number().int().nonnegative(),
  status: AgentStatusSchema,
  changed: z.boolean(),
});
export type MarkAgentReadOutput = z.infer<typeof MarkAgentReadOutputSchema>;
