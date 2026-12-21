import {
  inferProjectMergeMethod,
  type MergeMethod,
  type ProjectMergeOverride,
  type ProjectOverridesTable,
  type RepoAllowedMergeMethods,
  type SpawnWorkGroupInput,
  type WorkflowNode,
} from "@orca-board/contract";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { WorkGroupServiceError } from "./work-group-access.ts";
import {
  checkPretestsUnchanged,
  type CheckPretestsUnchangedInput,
  type PretestsCheckDeps,
  type PretestsCheckResult,
} from "./work-group-pretests-git.ts";

export {
  checkPretestsUnchanged,
  type CheckPretestsUnchangedInput,
  type PretestsCheckDeps,
  type PretestsCheckResult,
};

export const WORKFLOW_NODE_SPAWN_CHECK_IDS = [
  "pretests_unchanged",
  "vendor_differs_from_worker",
  "model_id_available",
  "merge_method_allowed",
] as const;

export interface MergeMethodOverrideOrigin {
  readonly source: string;
  readonly line: number | null;
  readonly path?: string;
}

export interface CheckMergeMethodAllowedInput {
  readonly repoAllowed?: RepoAllowedMergeMethods;
  readonly repoAllowedMergeMethods?: RepoAllowedMergeMethods;
  readonly repoSlug?: string;
  readonly projectId?: string;
  readonly projectOverrides?: ProjectOverridesTable;
  readonly projectMergeMethodOrigins?: Readonly<Record<string, MergeMethodOverrideOrigin>>;
  readonly config?: {
    readonly projectOverrides?: ProjectOverridesTable;
    readonly projectMergeMethodOrigins?: Readonly<Record<string, MergeMethodOverrideOrigin>>;
  };
}

export type CheckMergeMethodAllowedResult =
  | { readonly ok: true; readonly method: MergeMethod; readonly overridden: boolean }
  | {
      readonly ok: false;
      readonly reason: "missing_repo_allowed" | "no_allowed_merge_method" | "merge_method_disallowed";
      readonly message: string;
      readonly origin?: MergeMethodOverrideOrigin;
    };

function findProjectMergeOverride(
  overrides: readonly ProjectMergeOverride[],
  repoSlug?: string,
  projectId?: string,
): ProjectMergeOverride | undefined {
  const normalizedSlug = repoSlug?.trim().toLowerCase();
  if (normalizedSlug !== undefined && normalizedSlug.length > 0) {
    const bySlug = overrides.find(
      (entry) => entry.mergeMethod !== undefined && entry.id.trim().toLowerCase() === normalizedSlug,
    );
    if (bySlug !== undefined) return bySlug;
  }
  const normalizedProjectId = projectId?.trim();
  if (normalizedProjectId !== undefined && normalizedProjectId.length > 0) {
    return overrides.find(
      (entry) => entry.mergeMethod !== undefined && entry.id.trim() === normalizedProjectId,
    );
  }
  return undefined;
}

function formatOriginLocation(origin: MergeMethodOverrideOrigin | undefined): string | null {
  if (origin === undefined) return null;
  return origin.line !== null ? `${origin.source}:${String(origin.line)}` : origin.source;
}

/**
 * Resolves and validates the effective merge method for a repository against
 * optional local project overrides, preferring `rebase -> squash -> merge`
 * when no override is configured and reporting `source:line` on disallowed overrides.
 */
export function checkMergeMethodAllowed(input: CheckMergeMethodAllowedInput): CheckMergeMethodAllowedResult {
  const repoAllowed = input.repoAllowed ?? input.repoAllowedMergeMethods;
  if (repoAllowed === undefined) {
    return {
      ok: false,
      reason: "missing_repo_allowed",
      message: "Repository allowed merge methods are required for merge_method_allowed check.",
    };
  }
  const overrides = input.projectOverrides ?? input.config?.projectOverrides ?? [];
  const origins = input.projectMergeMethodOrigins ?? input.config?.projectMergeMethodOrigins ?? {};
  const matched = findProjectMergeOverride(overrides, input.repoSlug, input.projectId);
  if (matched === undefined || matched.mergeMethod === undefined) {
    const inferred = inferProjectMergeMethod(repoAllowed);
    return inferred.ok
      ? { ok: true, method: inferred.method, overridden: false }
      : { ok: false, reason: "no_allowed_merge_method", message: inferred.error };
  }
  const checked = inferProjectMergeMethod(repoAllowed, matched.mergeMethod);
  if (checked.ok) {
    return { ok: true, method: checked.method, overridden: true };
  }
  const origin = origins[matched.id];
  const location = formatOriginLocation(origin);
  const message = location !== null
    ? `${checked.error} (configured at ${location})`
    : checked.error;
  return {
    ok: false,
    reason: "merge_method_disallowed",
    message,
    ...(origin !== undefined ? { origin } : {}),
  };
}

const KNOWN_SPAWN_NODE_CHECKS: ReadonlySet<string> = new Set(WORKFLOW_NODE_SPAWN_CHECK_IDS);

export function resolveSpawnWorkflowNode(
  workflow: readonly WorkflowNode[],
  input: SpawnWorkGroupInput,
): { readonly ok: true; readonly node: WorkflowNode | undefined } | WorkGroupServiceError {
  if (input.workflowNode === undefined) return { ok: true, node: undefined };
  const node = workflow.find((item) => item.id === input.workflowNode);
  if (node === undefined) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      field: "workflowNode",
      message: `Unknown workflow node "${input.workflowNode}" in work group "${input.groupId}" locked workflow table.`,
    };
  }
  for (const checkId of node.checks) {
    if (!KNOWN_SPAWN_NODE_CHECKS.has(checkId)) {
      return {
        ok: false,
        code: "INVALID_INPUT",
        field: "workflowNode",
        message: `Workflow node "${node.id}" declares unsupported spawn check "${checkId}".`,
      };
    }
  }
  if (node.checks.includes("pretests_unchanged")) {
    const p = input.pretests;
    if (p === undefined || p.repoPath.trim().length === 0 || p.pretestsCommit.trim().length === 0 || p.headCommit.trim().length === 0) {
      return {
        ok: false,
        code: "INVALID_INPUT",
        field: "pretests",
        message: `Workflow node "${node.id}" check "pretests_unchanged" requires pretests ({ repoPath, pretestsCommit, headCommit }).`,
      };
    }
  }
  return { ok: true, node };
}

export async function runPretestsWorkflowGate(
  client: Pick<HerdrClientPort, "execOnMachine">,
  machine: string,
  node: WorkflowNode,
  pretests: SpawnWorkGroupInput["pretests"],
): Promise<{ readonly ok: true } | WorkGroupServiceError> {
  if (pretests === undefined) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      field: "pretests",
      message: `Workflow node "${node.id}" check "pretests_unchanged" requires pretests ({ repoPath, pretestsCommit, headCommit }).`,
    };
  }
  const checked = await checkPretestsUnchanged(
    { client },
    { machine, repoPath: pretests.repoPath, pretestsCommit: pretests.pretestsCommit, headCommit: pretests.headCommit },
  );
  if (!checked.ok) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      field: "pretests",
      message: `Workflow node "${node.id}" check "pretests_unchanged" failed: ${checked.message}`,
    };
  }
  return { ok: true };
}
