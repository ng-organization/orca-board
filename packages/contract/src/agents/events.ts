import { z } from "zod";
import {
  AgentIdSchema,
  EventSeqSchema,
  IsoTimestampSchema,
  PositiveEventSeqSchema,
  ProjectIdSchema,
  extractMachineCode,
  isProjectCompatibleWithMachine,
} from "../shared/identifiers.ts";
import {
  AgentSummarySchema,
  ProjectGroupSchema,
  ProjectSummarySchema,
  checkConsistentMachineReachability,
  checkUniqueProjects,
} from "./schemas.ts";
import {
  AgentAnomalySchema,
  AgentWaitingOnSchema,
  SnapshotReasonSchema,
} from "../shared/vocabulary.ts";

export const SubscribeEventsInputSchema = z.strictObject({
  afterSeq: EventSeqSchema.optional(),
});
export type SubscribeEventsInput = z.infer<typeof SubscribeEventsInputSchema>;

export const SnapshotEventSchema = z
  .strictObject({
    kind: z.literal("snapshot"),
    seq: EventSeqSchema,
    serverTime: IsoTimestampSchema,
    reason: SnapshotReasonSchema,
    projects: z.array(ProjectGroupSchema),
    stallMinutes: z.number().int().positive().optional(),
  })
  .superRefine((event, ctx) => {
    checkUniqueProjects(event.projects, ctx);
    checkConsistentMachineReachability(event.projects, ctx);
  });
export type SnapshotEvent = z.infer<typeof SnapshotEventSchema>;

export const AgentUpsertedEventSchema = z
  .strictObject({
    kind: z.literal("agent_upserted"),
    seq: PositiveEventSeqSchema,
    serverTime: IsoTimestampSchema,
    project: ProjectSummarySchema,
    agent: AgentSummarySchema,
  })
  .superRefine((event, ctx) => {
    if (event.agent.projectId !== event.project.id) {
      ctx.addIssue({
        code: "custom",
        path: ["agent", "projectId"],
        message: "agent projectId must match event project id",
      });
    }
    if (
      event.project.kind === "local" &&
      event.agent.machineCode !== event.project.machineCode
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["agent", "machineCode"],
        message: "agent in local project must match project machineCode",
      });
    }
  });
export type AgentUpsertedEvent = z.infer<typeof AgentUpsertedEventSchema>;

export const AgentRemovedEventSchema = z
  .strictObject({
    kind: z.literal("agent_removed"),
    seq: PositiveEventSeqSchema,
    serverTime: IsoTimestampSchema,
    agentId: AgentIdSchema,
    projectId: ProjectIdSchema,
  })
  .superRefine((event, ctx) => {
    const agentMachine = extractMachineCode(event.agentId);
    if (!isProjectCompatibleWithMachine(event.projectId, agentMachine)) {
      ctx.addIssue({
        code: "custom",
        path: ["projectId"],
        message: "local projectId must match removed agent machineCode",
      });
    }
  });
export type AgentRemovedEvent = z.infer<typeof AgentRemovedEventSchema>;

export const AgentActivityEventSchema = z.strictObject({
  kind: z.literal("agent_activity"),
  seq: EventSeqSchema,
  serverTime: IsoTimestampSchema,
  agentId: AgentIdSchema,
  activity: z.string().min(1).max(500).nullable(),
  lastActivityAt: IsoTimestampSchema.optional(),
  waitingOn: AgentWaitingOnSchema.nullable().optional(),
  anomaly: AgentAnomalySchema.nullable().optional(),
});
export type AgentActivityEvent = z.infer<typeof AgentActivityEventSchema>;

export const BoardEventSchema = z.discriminatedUnion("kind", [
  SnapshotEventSchema,
  AgentUpsertedEventSchema,
  AgentRemovedEventSchema,
  AgentActivityEventSchema,
]);
export type BoardEvent = z.infer<typeof BoardEventSchema>;

export type SseResumeAction =
  | "initial_snapshot"
  | "resync_snapshot"
  | "replay";

export interface SseResumeCursorState {
  readonly afterSeq: number | undefined;
  readonly oldestRetainedSeq: number | null;
  readonly latestSeq: number;
}

export function decideSseResumeAction(
  state: SseResumeCursorState,
): SseResumeAction {
  if (state.afterSeq === undefined) {
    return "initial_snapshot";
  }
  if (state.latestSeq === 0 || state.afterSeq > state.latestSeq) {
    return "resync_snapshot";
  }
  if (state.afterSeq === state.latestSeq) {
    return "replay";
  }
  if (
    state.oldestRetainedSeq === null ||
    state.afterSeq < state.oldestRetainedSeq - 1
  ) {
    return "resync_snapshot";
  }
  return "replay";
}

export interface BoardEventApplyDecision {
  readonly apply: boolean;
  readonly nextDurableSeq: number | null;
  readonly resync: boolean;
}

export function shouldApplyBoardEvent(
  event: BoardEvent,
  lastAppliedDurableSeq: number | null,
): BoardEventApplyDecision {
  if (event.kind === "snapshot") {
    return { apply: true, nextDurableSeq: event.seq, resync: false };
  }
  if (lastAppliedDurableSeq === null) {
    return { apply: false, nextDurableSeq: null, resync: true };
  }
  if (event.kind === "agent_activity") {
    if (event.seq < lastAppliedDurableSeq) {
      return {
        apply: false,
        nextDurableSeq: lastAppliedDurableSeq,
        resync: false,
      };
    }
    if (event.seq > lastAppliedDurableSeq) {
      return {
        apply: false,
        nextDurableSeq: lastAppliedDurableSeq,
        resync: true,
      };
    }
    return {
      apply: true,
      nextDurableSeq: lastAppliedDurableSeq,
      resync: false,
    };
  }
  if (event.seq <= lastAppliedDurableSeq) {
    return {
      apply: false,
      nextDurableSeq: lastAppliedDurableSeq,
      resync: false,
    };
  }
  if (event.seq > lastAppliedDurableSeq + 1) {
    return {
      apply: false,
      nextDurableSeq: lastAppliedDurableSeq,
      resync: true,
    };
  }
  return { apply: true, nextDurableSeq: event.seq, resync: false };
}
