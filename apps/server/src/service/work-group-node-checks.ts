import type { SpawnWorkGroupInput, WorkflowNode } from "@orca-board/contract";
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
] as const;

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
