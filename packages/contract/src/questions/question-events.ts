import { z } from "zod";
import {
  AgentActivityEventSchema,
  AgentRemovedEventSchema,
  AgentUpsertedEventSchema,
  SnapshotEventSchema,
  type BoardEventApplyDecision,
} from "../agents/events.ts";
import { IssueNumberSchema } from "../shared/collaboration-identifiers.ts";
import { EventSeqSchema, IsoTimestampSchema, ProjectIdSchema } from "../shared/identifiers.ts";
import {
  ALL_EVENT_KINDS,
  ConversationUpdatedEventSchema,
  TerminalRemovedEventSchema,
  TerminalUpsertedEventSchema,
  applyEphemeralEventSeq,
  shouldApplySegment3BoardEvent,
} from "../terminals/terminal-events.ts";
import {
  ALERT_EVENT_KINDS,
  AlertTriggeredEventSchema,
  PushDeliveryAlertEventSchema,
  VapidRotatedEventSchema,
  type AlertTriggeredEvent,
  type PushDeliveryAlertEvent,
  type VapidRotatedEvent,
} from "../alerts/alert-events.ts";
import { QuestionIdSchema } from "./question-identifiers.ts";

export const SEGMENT5_EVENT_KINDS = ["questions_changed", "inbox_changed", "journal_changed"] as const;

export const ALL_SEGMENT5_EVENT_KINDS = [
  ...ALL_EVENT_KINDS,
  ...SEGMENT5_EVENT_KINDS,
  ...ALERT_EVENT_KINDS,
] as const;
export const AllSegment5EventKindSchema = z.enum(ALL_SEGMENT5_EVENT_KINDS);
export type AllSegment5EventKind = z.infer<typeof AllSegment5EventKindSchema>;

/**
 * Ephemeral summary hint emitted on the shared board SSE stream whenever the
 * in-memory pending-question queue changes (ADR 0017: pending questions are
 * never persisted to SQLite, so raw command/question text never enters durable
 * board_events). Like `agent_activity` and `conversation_updated`, it does not
 * advance durable `seq`.
 */
export const QuestionsChangedEventSchema = z.strictObject({
  kind: z.literal("questions_changed"),
  seq: EventSeqSchema,
  serverTime: IsoTimestampSchema,
  pendingCount: z.number().int().nonnegative(),
  changeKind: z.enum(["registered", "answered", "cancelled"]),
  questionId: QuestionIdSchema.nullable(),
});
export type QuestionsChangedEvent = z.infer<typeof QuestionsChangedEventSchema>;

/** Says that a report inbox changed, without its content; `groupId` is `dispatch` for the dispatch inbox. */
export const InboxChangedEventSchema = z.strictObject({
  kind: z.literal("inbox_changed"),
  seq: EventSeqSchema,
  serverTime: IsoTimestampSchema,
  projectId: ProjectIdSchema.nullable(),
  groupId: z.string().min(1).max(32),
});
export type InboxChangedEvent = z.infer<typeof InboxChangedEventSchema>;

/** Says that the work journal has a new entry for this issue, without its content; `issue` is null for a disbanded group. */
export const JournalChangedEventSchema = z.strictObject({
  kind: z.literal("journal_changed"),
  seq: EventSeqSchema,
  serverTime: IsoTimestampSchema,
  projectId: ProjectIdSchema,
  issue: IssueNumberSchema.nullable(),
});
export type JournalChangedEvent = z.infer<typeof JournalChangedEventSchema>;

export const Segment5BoardEventSchema = z.discriminatedUnion("kind", [
  SnapshotEventSchema,
  AgentUpsertedEventSchema,
  AgentRemovedEventSchema,
  AgentActivityEventSchema,
  TerminalUpsertedEventSchema,
  TerminalRemovedEventSchema,
  ConversationUpdatedEventSchema,
  QuestionsChangedEventSchema,
  InboxChangedEventSchema,
  JournalChangedEventSchema,
  AlertTriggeredEventSchema,
  VapidRotatedEventSchema,
  PushDeliveryAlertEventSchema,
]);
export type Segment5BoardEvent = z.infer<typeof Segment5BoardEventSchema>;

type Segment5OrAlertEphemeralEvent =
  | QuestionsChangedEvent
  | InboxChangedEvent
  | JournalChangedEvent
  | AlertTriggeredEvent
  | VapidRotatedEvent
  | PushDeliveryAlertEvent;

function isSegment5OrAlertEphemeralEvent(
  event: Segment5BoardEvent,
): event is Segment5OrAlertEphemeralEvent {
  return (
    event.kind === "questions_changed" ||
    event.kind === "inbox_changed" ||
    event.kind === "journal_changed" ||
    event.kind === "alert_triggered" ||
    event.kind === "vapid_rotated" ||
    event.kind === "push_delivery_alert"
  );
}

export function shouldApplySegment5BoardEvent(
  event: Segment5BoardEvent,
  lastAppliedDurableSeq: number | null,
): BoardEventApplyDecision {
  if (!isSegment5OrAlertEphemeralEvent(event)) {
    return shouldApplySegment3BoardEvent(event, lastAppliedDurableSeq);
  }
  if (lastAppliedDurableSeq === null) {
    return { apply: false, nextDurableSeq: null, resync: true };
  }
  return applyEphemeralEventSeq(event.seq, lastAppliedDurableSeq);
}
