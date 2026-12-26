import { z } from "zod";
import {
  AgentActivityEventSchema,
  AgentRemovedEventSchema,
  AgentUpsertedEventSchema,
  SnapshotEventSchema,
  shouldApplyBoardEvent,
  type BoardEventApplyDecision,
} from "../agents/events.ts";
import {
  AgentIdSchema,
  EventSeqSchema,
  IsoTimestampSchema,
  PositiveEventSeqSchema,
  ProjectIdSchema,
  TerminalIdSchema,
  extractMachineCode,
  isProjectCompatibleWithMachine,
} from "../shared/identifiers.ts";
import { ProjectSummarySchema } from "../agents/schemas.ts";
import { PlainTerminalSummarySchema } from "./terminals.ts";
import { EVENT_KINDS } from "../shared/vocabulary.ts";

export const SEGMENT3_EVENT_KINDS = [
  "terminal_upserted",
  "terminal_removed",
  "conversation_updated",
] as const;

export const ALL_EVENT_KINDS = [
  ...EVENT_KINDS,
  ...SEGMENT3_EVENT_KINDS,
] as const;
export const AllEventKindSchema = z.enum(ALL_EVENT_KINDS);
export type AllEventKind = z.infer<typeof AllEventKindSchema>;

export const TerminalUpsertedEventSchema = z
  .strictObject({
    kind: z.literal("terminal_upserted"),
    seq: PositiveEventSeqSchema,
    serverTime: IsoTimestampSchema,
    project: ProjectSummarySchema,
    terminal: PlainTerminalSummarySchema,
  })
  .superRefine((event, ctx) => {
    if (event.terminal.projectId !== event.project.id) {
      ctx.addIssue({
        code: "custom",
        path: ["terminal", "projectId"],
        message: "terminal projectId must match event project id",
      });
    }
    if (
      event.project.kind === "local" &&
      event.terminal.machineCode !== event.project.machineCode
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["terminal", "machineCode"],
        message: "terminal in local project must match project machineCode",
      });
    }
  });
export type TerminalUpsertedEvent = z.infer<typeof TerminalUpsertedEventSchema>;

export const TerminalRemovedEventSchema = z
  .strictObject({
    kind: z.literal("terminal_removed"),
    seq: PositiveEventSeqSchema,
    serverTime: IsoTimestampSchema,
    terminalId: TerminalIdSchema,
    projectId: ProjectIdSchema,
  })
  .superRefine((event, ctx) => {
    const machine = extractMachineCode(event.terminalId);
    if (!isProjectCompatibleWithMachine(event.projectId, machine)) {
      ctx.addIssue({
        code: "custom",
        path: ["projectId"],
        message: "local projectId must match removed terminal machineCode",
      });
    }
  });
export type TerminalRemovedEvent = z.infer<typeof TerminalRemovedEventSchema>;

export const ConversationUpdatedEventSchema = z.strictObject({
  kind: z.literal("conversation_updated"),
  seq: EventSeqSchema,
  serverTime: IsoTimestampSchema,
  agentId: AgentIdSchema,
  conversationSeq: PositiveEventSeqSchema,
});
export type ConversationUpdatedEvent = z.infer<
  typeof ConversationUpdatedEventSchema
>;

export const Segment3BoardEventSchema = z.discriminatedUnion("kind", [
  SnapshotEventSchema,
  AgentUpsertedEventSchema,
  AgentRemovedEventSchema,
  AgentActivityEventSchema,
  TerminalUpsertedEventSchema,
  TerminalRemovedEventSchema,
  ConversationUpdatedEventSchema,
]);
export type Segment3BoardEvent = z.infer<typeof Segment3BoardEventSchema>;

export function applyEphemeralEventSeq(
  seq: number,
  lastAppliedDurableSeq: number,
): BoardEventApplyDecision {
  if (seq < lastAppliedDurableSeq) {
    return { apply: false, nextDurableSeq: lastAppliedDurableSeq, resync: false };
  }
  if (seq > lastAppliedDurableSeq) {
    return { apply: false, nextDurableSeq: lastAppliedDurableSeq, resync: true };
  }
  return { apply: true, nextDurableSeq: lastAppliedDurableSeq, resync: false };
}

function applyDurableEventSeq(
  seq: number,
  lastAppliedDurableSeq: number,
): BoardEventApplyDecision {
  if (seq <= lastAppliedDurableSeq) {
    return { apply: false, nextDurableSeq: lastAppliedDurableSeq, resync: false };
  }
  if (seq > lastAppliedDurableSeq + 1) {
    return { apply: false, nextDurableSeq: lastAppliedDurableSeq, resync: true };
  }
  return { apply: true, nextDurableSeq: seq, resync: false };
}

export function shouldApplySegment3BoardEvent(
  event: Segment3BoardEvent,
  lastAppliedDurableSeq: number | null,
): BoardEventApplyDecision {
  if (
    event.kind === "snapshot" ||
    event.kind === "agent_upserted" ||
    event.kind === "agent_removed" ||
    event.kind === "agent_activity"
  ) {
    return shouldApplyBoardEvent(event, lastAppliedDurableSeq);
  }
  if (lastAppliedDurableSeq === null) {
    return { apply: false, nextDurableSeq: null, resync: true };
  }
  if (event.kind === "conversation_updated") {
    return applyEphemeralEventSeq(event.seq, lastAppliedDurableSeq);
  }
  return applyDurableEventSeq(event.seq, lastAppliedDurableSeq);
}
