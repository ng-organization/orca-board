import { z } from "zod";

export const MERGE_METHODS = ["rebase", "squash", "merge"] as const;
export const MergeMethodSchema = z.enum(MERGE_METHODS);
export type MergeMethod = z.infer<typeof MergeMethodSchema>;

export const ORCHESTRATION_MERGE_DEFAULTS = {
  defaultWaitMinutes: 120,
  pollIntervalSeconds: 60,
  githubRetryAttempts: 5,
  githubRetryBackoffSeconds: 10,
} as const;

export const WorktreeParentDirSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine((value) => value.trim().length > 0, "worktree parent dir must not be blank")
  .refine((value) => !/\p{Cc}/u.test(value), "worktree parent dir must not contain control characters")
  .refine(
    (value) => value.startsWith("/") && !value.split(/[\\/]/u).includes(".."),
    "worktree parent dir must be an absolute path without '..' segments",
  );

export const OrchestrationWorktreeConfigSchema = z.strictObject({
  parentDirs: z.array(WorktreeParentDirSchema).max(64).default([]),
});
export type OrchestrationWorktreeConfig = z.infer<
  typeof OrchestrationWorktreeConfigSchema
>;

export const OrchestrationMergeConfigSchema = z.strictObject({
  defaultWaitMinutes: z
    .number()
    .int()
    .min(1)
    .max(1440)
    .default(ORCHESTRATION_MERGE_DEFAULTS.defaultWaitMinutes),
  pollIntervalSeconds: z
    .number()
    .int()
    .min(1)
    .max(600)
    .default(ORCHESTRATION_MERGE_DEFAULTS.pollIntervalSeconds),
  githubRetryAttempts: z
    .number()
    .int()
    .min(1)
    .max(20)
    .default(ORCHESTRATION_MERGE_DEFAULTS.githubRetryAttempts),
  githubRetryBackoffSeconds: z
    .number()
    .int()
    .min(1)
    .max(120)
    .default(ORCHESTRATION_MERGE_DEFAULTS.githubRetryBackoffSeconds),
});
export type OrchestrationMergeConfig = z.infer<
  typeof OrchestrationMergeConfigSchema
>;

export type RejectedPathReason = "empty" | "absolute" | "parent" | "wildcard";

/** The names in a claim path, with "./" and repeated or trailing "/" dropped. */
export function claimPathSegments(raw: string): readonly string[] {
  return raw.split("/").filter((segment) => segment !== "" && segment !== ".");
}

/** Only `*`, `?` and `{a,b}` are wildcards: brackets are part of real file names. */
const CLAIM_PATH_WILDCARD = /[*?]|\{[^{}]*,[^{}]*\}/u;

/** Why a path may not name a claimed or generated file, or null when it may. */
export function rejectClaimPath(raw: string): RejectedPathReason | null {
  if (raw.startsWith("/")) return "absolute";
  const segments = claimPathSegments(raw);
  if (segments.includes("..")) return "parent";
  if (CLAIM_PATH_WILDCARD.test(raw)) return "wildcard";
  return segments.length === 0 ? "empty" : null;
}

/** A file or folder a program writes, and the command that writes it again. */
export const GeneratedFileSchema = z.strictObject({
  path: z.string().superRefine((value, ctx) => {
    const reason = rejectClaimPath(value);
    if (reason !== null) ctx.addIssue({ code: "custom", message: `generated file path "${value}" is not allowed: ${reason}` });
  }).transform((value) => claimPathSegments(value).join("/")),
  command: z.string().refine((value) => value.trim().length > 0, "generated file command must not be blank"),
});
export type GeneratedFile = z.infer<typeof GeneratedFileSchema>;

export const ProjectMergeOverrideSchema = z.strictObject({
  id: z
    .string()
    .min(1)
    .max(200)
    .refine(
      (value) => value.trim().length > 0,
      "project override id must not be blank",
    ),
  mergeMethod: MergeMethodSchema.optional(),
  generatedFiles: z.array(GeneratedFileSchema).optional(),
});
export type ProjectMergeOverride = z.infer<typeof ProjectMergeOverrideSchema>;

export const ProjectOverridesTableSchema = z
  .array(ProjectMergeOverrideSchema)
  .superRefine((entries, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (entry === undefined) continue;
      const trimmed = entry.id.trim();
      const dedupeKey = trimmed.includes("/") ? trimmed.toLowerCase() : trimmed;
      if (seen.has(dedupeKey)) {
        ctx.addIssue({
          code: "custom",
          path: [i, "id"],
          message: `duplicate project override id "${entry.id}"`,
        });
      }
      seen.add(dedupeKey);
    }
  });
export type ProjectOverridesTable = z.infer<typeof ProjectOverridesTableSchema>;

export const RepoAllowedMergeMethodsSchema = z.strictObject({
  allowRebaseMerge: z.boolean(),
  allowSquashMerge: z.boolean(),
  allowMergeCommit: z.boolean(),
});
export type RepoAllowedMergeMethods = z.infer<
  typeof RepoAllowedMergeMethodsSchema
>;

export type InferMergeMethodResult =
  | { readonly ok: true; readonly method: MergeMethod }
  | { readonly ok: false; readonly error: string };

function isMethodAllowed(
  repoAllowed: RepoAllowedMergeMethods,
  method: MergeMethod,
): boolean {
  switch (method) {
    case "rebase":
      return repoAllowed.allowRebaseMerge;
    case "squash":
      return repoAllowed.allowSquashMerge;
    case "merge":
      return repoAllowed.allowMergeCommit;
  }
}

/**
 * Infers the effective merge method for a repository from its allowed flags,
 * preferring `rebase` → `squash` → `merge` when multiple are enabled. Rejects
 * an override that specifies a method disallowed by the repository.
 */
export function inferProjectMergeMethod(
  repoAllowed: RepoAllowedMergeMethods,
  override?: string,
): InferMergeMethodResult {
  const allowedList = MERGE_METHODS.filter((method) =>
    isMethodAllowed(repoAllowed, method),
  );
  if (override !== undefined) {
    const parsedOverride = MergeMethodSchema.safeParse(override);
    if (!parsedOverride.success) {
      return {
        ok: false,
        error: `invalid merge method override "${override}" (expected one of: ${MERGE_METHODS.join(", ")})`,
      };
    }
    if (!isMethodAllowed(repoAllowed, parsedOverride.data)) {
      const allowedText =
        allowedList.length > 0 ? allowedList.join(", ") : "none";
      return {
        ok: false,
        error: `merge method override "${parsedOverride.data}" is not allowed by the repository (allowed: ${allowedText})`,
      };
    }
    return { ok: true, method: parsedOverride.data };
  }
  const preferred = allowedList[0];
  if (preferred === undefined) {
    return {
      ok: false,
      error: "repository does not allow any supported merge method",
    };
  }
  return { ok: true, method: preferred };
}

export const DEFAULT_ORCHESTRATION_LIMITS = {
  stallMinutes: 20,
  backgroundWaitMinutes: 60,
  quotaRelaunchGapMinutes: 10,
  newGroupGraceSeconds: 180,
  supervisorIntervalSeconds: 30,
  gcSweepGapSeconds: 300,
  accountQuotaCapPct: 100, fiveHourQuotaCapPct: 90, burnBeforeResetHours: 12, borrowMinRemainingPct: 10, quotaMaxStaleSeconds: 1800,
  claimMaxFiles: 60,
} as const;

export const OrchestrationLimitsSchema = z.strictObject({
  stallMinutes: z.number().int().min(1).max(1440).default(DEFAULT_ORCHESTRATION_LIMITS.stallMinutes),
  /** How long a running background command may go without new output before the parent is woken. */
  backgroundWaitMinutes: z.number().int().min(1).max(1440).default(DEFAULT_ORCHESTRATION_LIMITS.backgroundWaitMinutes),
  quotaRelaunchGapMinutes: z.number().int().min(1).max(1440).default(DEFAULT_ORCHESTRATION_LIMITS.quotaRelaunchGapMinutes),
  newGroupGraceSeconds: z.number().int().min(0).max(3600).default(DEFAULT_ORCHESTRATION_LIMITS.newGroupGraceSeconds),
  supervisorIntervalSeconds: z.number().int().min(1).max(600).default(DEFAULT_ORCHESTRATION_LIMITS.supervisorIntervalSeconds),
  gcSweepGapSeconds: z.number().int().min(0).max(86400).default(DEFAULT_ORCHESTRATION_LIMITS.gcSweepGapSeconds),
  accountQuotaCapPct: z.number().int().min(1).max(100).default(DEFAULT_ORCHESTRATION_LIMITS.accountQuotaCapPct),
  fiveHourQuotaCapPct: z.number().int().min(1).max(100).default(DEFAULT_ORCHESTRATION_LIMITS.fiveHourQuotaCapPct),
  burnBeforeResetHours: z.number().int().min(0).max(168).default(DEFAULT_ORCHESTRATION_LIMITS.burnBeforeResetHours),
  borrowMinRemainingPct: z.number().int().min(1).max(100).default(DEFAULT_ORCHESTRATION_LIMITS.borrowMinRemainingPct),
  quotaMaxStaleSeconds: z.number().int().min(60).max(86400).default(DEFAULT_ORCHESTRATION_LIMITS.quotaMaxStaleSeconds),
  /** How many existing files the folders in one ticket's file claim may cover together. */
  claimMaxFiles: z.number().int().min(1).default(DEFAULT_ORCHESTRATION_LIMITS.claimMaxFiles),
});
export type OrchestrationLimits = z.infer<typeof OrchestrationLimitsSchema>;

export const DEFAULT_MAIN_AHEAD_IGNORE_PATTERNS = ["docs/**", "*.md"] as const;

function noControlPathSchema(label: string) {
  return z
    .string()
    .min(1)
    .max(1024)
    .refine((value) => value.trim().length > 0, `${label} must not be blank`)
    .refine((value) => !/\p{Cc}/u.test(value), `${label} must not contain control characters`);
}

function noWhitespaceTokenSchema(maxLength: number, label: string) {
  return z
    .string()
    .min(1)
    .max(maxLength)
    .refine((value) => !/[\s\p{Cc}]/u.test(value), `${label} must not contain whitespace or control characters`);
}

export const MainAheadWatchEntrySchema = z.strictObject({
  id: z
    .string()
    .regex(
      /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/u,
      "mainAhead watch id must match ^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$",
    ),
  repoDir: noControlPathSchema("repoDir"),
  deployedDir: noControlPathSchema("deployedDir"),
  remote: noWhitespaceTokenSchema(64, "remote").default("origin"),
  branch: noWhitespaceTokenSchema(128, "branch").default("main"),
  ignorePatterns: z
    .array(z.string().min(1).max(200))
    .max(64)
    .default(() => [...DEFAULT_MAIN_AHEAD_IGNORE_PATTERNS]),
});
export type MainAheadWatchEntry = z.infer<typeof MainAheadWatchEntrySchema>;

export const MainAheadWatchTableSchema = z
  .array(MainAheadWatchEntrySchema)
  .superRefine((entries, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (entry === undefined) continue;
      if (seen.has(entry.id)) {
        ctx.addIssue({
          code: "custom",
          path: [i, "id"],
          message: `duplicate mainAhead watch id "${entry.id}"`,
        });
      }
      seen.add(entry.id);
    }
  });
export type MainAheadWatchTable = z.infer<typeof MainAheadWatchTableSchema>;
