import type { RepoAllowedMergeMethods } from "@orca-board/contract";
import { loadOrchestrationConfig } from "@orca-board/host-runtime";
import { describe, expect, it } from "vitest";
import { checkMergeMethodAllowed, resolveSpawnWorkflowNode, type CheckMergeMethodAllowedResult } from "./work-group-node-checks.ts";

// 挑合并方式的枚举只在这里；配置文件一路接到 `gh pr merge` 由 testing/work-group-merge.method-override.integration.test.ts 证明。

const REPO_SLUG = "example/repo";
const PROJECT_ID = "example-repo";

const ONLY_REBASE: RepoAllowedMergeMethods = { allowRebaseMerge: true, allowSquashMerge: false, allowMergeCommit: false };
const ONLY_SQUASH: RepoAllowedMergeMethods = { allowRebaseMerge: false, allowSquashMerge: true, allowMergeCommit: false };
const REBASE_AND_SQUASH: RepoAllowedMergeMethods = { allowRebaseMerge: true, allowSquashMerge: true, allowMergeCommit: false };
const NONE_ALLOWED: RepoAllowedMergeMethods = { allowRebaseMerge: false, allowSquashMerge: false, allowMergeCommit: false };

// 第 5 行是 [projects."example/repo"] 的 merge_method。
const SQUASH_OVERRIDE_LINE = 5;
const SQUASH_OVERRIDE_TOML = [
  "# local orchestration override",
  "[merge]",
  "poll_interval_seconds = 30",
  "[projects.\"example/repo\"]",
  "merge_method = \"squash\"",
  "",
].join("\n");

async function runCheck(repoAllowed: RepoAllowedMergeMethods, localOverrideToml?: string): Promise<CheckMergeMethodAllowedResult> {
  const loaded = await loadOrchestrationConfig(localOverrideToml === undefined ? undefined : { localOverrideToml });
  return checkMergeMethodAllowed({ ...loaded, repoAllowed, repoSlug: REPO_SLUG, projectId: PROJECT_ID });
}

describe("默认流程表的 merge 节点可用", () => {
  it("resolveSpawnWorkflowNode 接收默认 merge 节点（checks 含 merge_method_allowed）返回 ok: true", async () => {
    const { workflow } = await loadOrchestrationConfig();
    const mergeNode = workflow.find((node) => node.id === "merge");
    expect(mergeNode?.checks).toContain("merge_method_allowed");
    if (mergeNode === undefined) return;
    const result = resolveSpawnWorkflowNode(workflow, {
      groupId: "wg-123-a1b2c3",
      role: mergeNode.ownerRole,
      workflowNode: "merge",
    });
    expect(result).toMatchObject({ ok: true, node: { id: "merge" } });
    expect(JSON.stringify(result)).not.toContain("unsupported spawn check");
  });
});

describe("merge_method_allowed 校验与行号报错", () => {
  it("无本机覆写、仓库只允许 squash 时推断为 squash", async () => {
    expect(await runCheck(ONLY_SQUASH)).toEqual({ ok: true, method: "squash", overridden: false });
  });

  it("无本机覆写、仓库允许 rebase 和 squash 时优先推断为 rebase", async () => {
    expect(await runCheck(REBASE_AND_SQUASH)).toEqual({ ok: true, method: "rebase", overridden: false });
  });

  it("无本机覆写、仓库全部禁止时返回失败", async () => {
    expect((await runCheck(NONE_ALLOWED)).ok).toBe(false);
  });

  it("本机覆写 squash 且仓库允许时返回覆写方式（不按 rebase 优先推断）", async () => {
    expect(await runCheck(REBASE_AND_SQUASH, SQUASH_OVERRIDE_TOML)).toEqual({ ok: true, method: "squash", overridden: true });
  });

  it("本机覆写 squash 但仓库只允许 rebase 时返回失败，报错含 orchestration.toml:<行号> 和仓库允许的方式", async () => {
    const outcome = await runCheck(ONLY_REBASE, SQUASH_OVERRIDE_TOML);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.message).toContain(`orchestration.toml:${String(SQUASH_OVERRIDE_LINE)}`);
    expect(outcome.message).toContain("rebase");
  });
});
