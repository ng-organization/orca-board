import { z } from "zod";
import { AccountAliasSchema, AccountSelectionStrategySchema } from "../config/roles.ts";
import {
  ACCOUNT_SELECTION_MAX_SKIPPED_SAMPLE, AccountSelectionQuotaDataStatusSchema,
} from "./account-selection-schemas.ts";
import { IsoTimestampSchema } from "../shared/identifiers.ts";
import { RoleIdSchema } from "../shared/vocabulary.ts";
import { QuotaUnavailableReasonSchema } from "./quota-schemas.ts";

const ReasonCodeSchema = z.string().min(1).max(80);

/**
 * Roster read-side view of an account selection record. Same shape as the strict write-side
 * `AccountSelectionRecordSchema`, but skip reason codes are opaque strings so a roster written by a
 * newer minor version (extra reason codes) still loads and keeps the unknown codes untouched.
 */
export const AccountSelectionRecordReadSchema = z.strictObject({
  strategy: AccountSelectionStrategySchema,
  quotaDataStatus: AccountSelectionQuotaDataStatusSchema,
  quotaUnavailableReason: QuotaUnavailableReasonSchema.optional(),
  selectedAlias: AccountAliasSchema.nullable(),
  borrowedExpiring: z.boolean(),
  totalCandidates: z.number().int().nonnegative(),
  skippedByReason: z.record(ReasonCodeSchema, z.number().int().nonnegative()),
  skippedSample: z
    .array(
      z.strictObject({
        accountAlias: AccountAliasSchema,
        reason: ReasonCodeSchema,
        allReasons: z.array(ReasonCodeSchema).min(1).optional(),
        liveLoad: z.number().int().nonnegative().optional(),
      }),
    )
    .max(ACCOUNT_SELECTION_MAX_SKIPPED_SAMPLE),
});
export type AccountSelectionRecordRead = z.infer<typeof AccountSelectionRecordReadSchema>;

export const ACCOUNT_SELECTION_FAILURES_MAX = 5;

/** One failed pick kept in the roster ring buffer: no percentages, paths, e-mails or raw stderr. */
export const AccountSelectionFailureRecordSchema = z.strictObject({
  role: RoleIdSchema,
  at: IsoTimestampSchema,
  code: z.string().min(1).max(80),
  message: z.string().min(1).max(500),
  accountSelection: AccountSelectionRecordReadSchema.optional(),
});
export type AccountSelectionFailureRecord = z.infer<typeof AccountSelectionFailureRecordSchema>;
