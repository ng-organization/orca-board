import { z } from "zod";

export const HERDR_DOC_NAME_MAX_LENGTH = 32;

const HERDR_DOC_NAME_PATTERN = /^[a-z0-9_-]{1,32}$/u;
const SLOT_HOLDER_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9./_:-]{0,135}$/u;
const PROJECT_SLOT_SCOPE_PATTERN =
  /^project:(?:repo:[0-9a-f]{16,64}|local:m[1-9][0-9]{0,5}:[0-9a-f]{16,64}|other)$/u;
const RESOURCE_SLOT_SCOPE_PATTERN =
  /^resource:[A-Za-z0-9][A-Za-z0-9._-]{0,127}:[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?::[A-Za-z0-9][A-Za-z0-9._-]{0,63})?$/u;

export const HerdrDocNameSchema = z
  .string()
  .min(1)
  .max(HERDR_DOC_NAME_MAX_LENGTH)
  .regex(
    HERDR_DOC_NAME_PATTERN,
    "herdr-core document name must be 1..32 chars of lowercase letters, digits, hyphens, or underscores",
  );
export type HerdrDocName = z.infer<typeof HerdrDocNameSchema>;

export const ORCA_SLOTS_DOC_NAME: HerdrDocName = "orca-slots";
export const WORK_GROUPS_INDEX_DOC_NAME: HerdrDocName = "owg-index";

export const SlotHolderRefSchema = z
  .string()
  .min(1)
  .max(136)
  .regex(
    SLOT_HOLDER_REF_PATTERN,
    "slot holder must be a terminal identifier or herdr terminal address",
  );
export type SlotHolderRef = z.infer<typeof SlotHolderRefSchema>;

export function isValidSlotScope(scope: string): boolean {
  return (
    PROJECT_SLOT_SCOPE_PATTERN.test(scope) ||
    RESOURCE_SLOT_SCOPE_PATTERN.test(scope)
  );
}

export const SlotScopeSchema = z
  .string()
  .min(9)
  .max(256)
  .refine(
    isValidSlotScope,
    "slot scope must be project:<projectId> or resource:<machineTarget>:<app>[:<accountAlias>]",
  );
export type SlotScope = z.infer<typeof SlotScopeSchema>;

export const SlotLimitSchema = z.number().int().min(1).max(256);
export type SlotLimit = z.infer<typeof SlotLimitSchema>;

export const SlotQueueItemSchema = z.strictObject({
  holder: SlotHolderRefSchema,
});
export type SlotQueueItem = z.infer<typeof SlotQueueItemSchema>;

export const SlotHolderViewSchema = z.strictObject({
  holder: SlotHolderRefSchema,
  offlineOccupied: z.boolean(),
});
export type SlotHolderView = z.infer<typeof SlotHolderViewSchema>;

export const SlotScopeRecordSchema = z.strictObject({
  scope: SlotScopeSchema,
  limit: SlotLimitSchema,
  holders: z.array(SlotQueueItemSchema),
  queue: z.array(SlotQueueItemSchema),
});
export type SlotScopeRecord = z.infer<typeof SlotScopeRecordSchema>;

export const OrcaSlotsDocSchema = z.strictObject({
  scopes: z.array(SlotScopeRecordSchema),
});
export type OrcaSlotsDoc = z.infer<typeof OrcaSlotsDocSchema>;

export const SlotScopeViewSchema = z.strictObject({
  scope: SlotScopeSchema,
  limit: SlotLimitSchema,
  holders: z.array(SlotHolderViewSchema),
  queue: z.array(SlotQueueItemSchema),
});
export type SlotScopeView = z.infer<typeof SlotScopeViewSchema>;

export const AcquireSlotInputSchema = z.strictObject({
  scope: SlotScopeSchema,
  holder: SlotHolderRefSchema,
  limit: SlotLimitSchema.optional(),
});
export type AcquireSlotInput = z.infer<typeof AcquireSlotInputSchema>;

export const AcquireSlotOutputSchema = z.strictObject({
  scope: SlotScopeSchema,
  holder: SlotHolderRefSchema,
  status: z.enum(["acquired", "queued"]),
  position: z.number().int().nonnegative(),
});
export type AcquireSlotOutput = z.infer<typeof AcquireSlotOutputSchema>;

export const ReleaseSlotInputSchema = z.strictObject({
  scope: SlotScopeSchema,
  holder: SlotHolderRefSchema,
  force: z.boolean().optional(),
});
export type ReleaseSlotInput = z.infer<typeof ReleaseSlotInputSchema>;

export const ReleaseSlotOutputSchema = z.strictObject({
  scope: SlotScopeSchema,
  holder: SlotHolderRefSchema,
  released: z.boolean(),
  promotedHolders: z.array(SlotHolderRefSchema),
});
export type ReleaseSlotOutput = z.infer<typeof ReleaseSlotOutputSchema>;

export const ListSlotsOutputSchema = z.strictObject({
  slots: z.array(SlotScopeViewSchema),
});
export type ListSlotsOutput = z.infer<typeof ListSlotsOutputSchema>;
