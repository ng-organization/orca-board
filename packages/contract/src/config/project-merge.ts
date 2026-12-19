import { z } from "zod";

export const MERGE_METHODS = ["rebase", "squash", "merge"] as const;
export const MergeMethodSchema = z.enum(MERGE_METHODS);
export type MergeMethod = z.infer<typeof MergeMethodSchema>;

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
