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
