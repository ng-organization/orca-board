import { z } from "zod";
import {
  AgentActivityEventSchema,
  AgentRemovedEventSchema,
  AgentUpsertedEventSchema,
  SnapshotEventSchema,
  type BoardEventApplyDecision,
} from "../agents/events.ts";
import { EventSeqSchema, IsoTimestampSchema } from "../shared/identifiers.ts";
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

export const SEGMENT5_EVENT_KINDS = ["questions_changed"] as const;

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

export const Segment5BoardEventSchema = z.discriminatedUnion("kind", [
  SnapshotEventSchema,
  AgentUpsertedEventSchema,
  AgentRemovedEventSchema,
  AgentActivityEventSchema,
  TerminalUpsertedEventSchema,
  TerminalRemovedEventSchema,
  ConversationUpdatedEventSchema,
  QuestionsChangedEventSchema,
  AlertTriggeredEventSchema,
  VapidRotatedEventSchema,
  PushDeliveryAlertEventSchema,
]);
export type Segment5BoardEvent = z.infer<typeof Segment5BoardEventSchema>;

type Segment5OrAlertEphemeralEvent =
  | QuestionsChangedEvent
  | AlertTriggeredEvent
  | VapidRotatedEvent
  | PushDeliveryAlertEvent;

function isSegment5OrAlertEphemeralEvent(
  event: Segment5BoardEvent,
): event is Segment5OrAlertEphemeralEvent {
  return (
    event.kind === "questions_changed" ||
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
