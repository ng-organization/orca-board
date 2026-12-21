import { z } from "zod";
import { IsoTimestampSchema } from "./identifiers.ts";

export const MAX_WAITING_CHILDREN_NAMES = 5;

export const WaitingOnMergeQueueSchema = z.strictObject({
  kind: z.literal("merge_queue"),
  prNumber: z.number().int().positive(),
  position: z.number().int().positive().nullable(),
  since: IsoTimestampSchema,
});
export type WaitingOnMergeQueue = z.infer<typeof WaitingOnMergeQueueSchema>;

export const WaitingOnChildrenSchema = z.strictObject({
  kind: z.literal("children"),
  count: z.number().int().positive(),
  names: z.array(z.string().min(1).max(120)).max(MAX_WAITING_CHILDREN_NAMES),
  since: IsoTimestampSchema,
});
export type WaitingOnChildren = z.infer<typeof WaitingOnChildrenSchema>;

export const WaitingOnOwnerSchema = z.strictObject({
  kind: z.literal("owner"),
  since: IsoTimestampSchema,
});
export type WaitingOnOwner = z.infer<typeof WaitingOnOwnerSchema>;

export const AgentWaitingOnSchema = z.discriminatedUnion("kind", [
  WaitingOnMergeQueueSchema,
  WaitingOnChildrenSchema,
  WaitingOnOwnerSchema,
]);
export type AgentWaitingOn = z.infer<typeof AgentWaitingOnSchema>;

export const AgentAnomalyKindSchema = z.enum([
  "stalled",
  "done_idle",
  "quota_exhausted",
  "approval_stuck",
]);
export type AgentAnomalyKind = z.infer<typeof AgentAnomalyKindSchema>;

export const AgentAnomalySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("stalled"), since: IsoTimestampSchema }),
  z.strictObject({ kind: z.literal("done_idle"), since: IsoTimestampSchema }),
  z.strictObject({
    kind: z.literal("quota_exhausted"),
    since: IsoTimestampSchema,
  }),
  z.strictObject({
    kind: z.literal("approval_stuck"),
    since: IsoTimestampSchema,
  }),
]);
export type AgentAnomaly = z.infer<typeof AgentAnomalySchema>;
