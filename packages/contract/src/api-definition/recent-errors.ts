import { z } from "zod";
import {
  RECENT_ERROR_STEP_MAX_LENGTH,
  RECENT_ERROR_SUMMARY_MAX_LENGTH,
  RecentErrorIdSchema,
} from "./errors.ts";
import { defineProcedure } from "./procedure.ts";
import { IsoTimestampSchema } from "../shared/identifiers.ts";

/** 页面照原因码从词典取字；没有原因码的记录显示 `summary`。 */
export const RecentErrorReasonSchema = z.strictObject({
  code: z.enum([
    "role_cli_unreachable",
    "role_cli_records_unreadable",
    "role_cli_launch_files_missing",
    "role_cli_write_failed",
    "role_cli_disk_full",
  ]),
  /** 可以只给前几个；总数看 `count`。 */
  names: z.array(z.string().min(1)).min(1),
  count: z.number().int().min(1),
});
export type RecentErrorReason = z.infer<typeof RecentErrorReasonSchema>;

export const RecentErrorEntrySchema = z.strictObject({
  errorId: RecentErrorIdSchema,
  step: z.string().min(1).max(RECENT_ERROR_STEP_MAX_LENGTH),
  summary: z.string().min(1).max(RECENT_ERROR_SUMMARY_MAX_LENGTH),
  retryable: z.boolean(),
  count: z.number().int().min(1),
  firstSeenAt: IsoTimestampSchema,
  lastSeenAt: IsoTimestampSchema,
  reason: RecentErrorReasonSchema.optional(),
});
export type RecentErrorEntry = z.infer<typeof RecentErrorEntrySchema>;

export const ListRecentErrorsOutputSchema = z.strictObject({
  items: z.array(RecentErrorEntrySchema),
});
export type ListRecentErrorsOutput = z.infer<typeof ListRecentErrorsOutputSchema>;

export const listRecentErrorsProcedure = defineProcedure({
  method: "GET",
  path: "/board/recent-errors",
  summary: "List recent unexpected server errors",
  description:
    "Owner-only endpoint returning deduplicated recent unexpected server errors ordered by most recent occurrence first, with short error IDs, failing step names, sanitized single-line summaries, retryability, occurrence counts, and first/last seen timestamps.",
  tags: ["board"],
  access: {
    auth: "bearer",
    allowedIdentities: ["owner"],
  },
  cli: { exposeToAiCli: false },
  scope: { owner: "all" },
}).output(ListRecentErrorsOutputSchema);
