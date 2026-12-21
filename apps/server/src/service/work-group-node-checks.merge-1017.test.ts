import type { RepoAllowedMergeMethods } from "@orca-board/contract";
import { loadOrchestrationConfig } from "@orca-board/host-runtime";
import { describe, expect, it } from "vitest";
import * as nodeChecks from "./work-group-node-checks.ts";

// #1017 验收测试（merge_method_allowed 检查）。小单没写死函数签名，测试这样定：
// - checkMergeMethodAllowed 从 work-group-node-checks.ts 导出（可以是转出别的模块的），
//   预写时还没有，按名字现取；可同步可异步。
// - 它接收一个输入对象：repoAllowed（RepoAllowedMergeMethods，也接受名为 repoAllowedMergeMethods）、
//   repoSlug、projectId，以及跟 loadOrchestrationConfig() 返回值同名的项目覆写与来源字段
//   （测试把加载结果整个展开进输入，另外也放在 config 字段下）。
// - 结果形如 { ok: true, method } 或 { ok: false, ... }；失败时报错文字可以放在任意字段。
// - 本机覆写用 localOverrideToml 传入，来源记为 "orchestration.toml"。

type CheckOutcome = { readonly ok: true; readonly method: unknown } | { readonly ok: false; readonly text: string };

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

function outcomeOf(raw: unknown): CheckOutcome {
  const ok: unknown = typeof raw === "object" && raw !== null ? Reflect.get(raw, "ok") : undefined;
  if (ok === true && typeof raw === "object" && raw !== null) {
    const method: unknown = Reflect.get(raw, "method") ?? Reflect.get(raw, "mergeMethod");
    return { ok: true, method };
  }
  return { ok: false, text: JSON.stringify(raw) };
}

async function runCheck(repoAllowed: RepoAllowedMergeMethods, localOverrideToml?: string): Promise<CheckOutcome> {
  const loaded = await loadOrchestrationConfig(localOverrideToml === undefined ? undefined : { localOverrideToml });
  const fn: unknown = Reflect.get(nodeChecks, "checkMergeMethodAllowed");
  if (typeof fn !== "function") throw new Error("work-group-node-checks.ts 没有导出 checkMergeMethodAllowed");
  const input = {
    ...loaded,
    config: loaded,
    repoAllowed,
    repoAllowedMergeMethods: repoAllowed,
    repoSlug: REPO_SLUG,
    projectId: PROJECT_ID,
  };
  const raw: unknown = await Reflect.apply(fn, undefined, [input]);
  return outcomeOf(raw);
}

describe("验收 3：默认流程表的 merge 节点可用", () => {
  it("验收3-resolveSpawnWorkflowNode 接收默认 merge 节点（checks 含 merge_method_allowed）返回 ok: true", async () => {
    const { workflow } = await loadOrchestrationConfig();
    const mergeNode = workflow.find((node) => node.id === "merge");
    expect(mergeNode?.checks).toContain("merge_method_allowed");
    if (mergeNode === undefined) return;
    const result = nodeChecks.resolveSpawnWorkflowNode(workflow, {
      groupId: "wg-1017-a1b2c3",
      role: mergeNode.ownerRole,
      workflowNode: "merge",
    });
    expect(result).toMatchObject({ ok: true, node: { id: "merge" } });
    expect(JSON.stringify(result)).not.toContain("unsupported spawn check");
  });
});

describe("验收 4：merge_method_allowed 校验与行号报错", () => {
  it("验收4-无本机覆写、仓库只允许 squash 时推断为 squash", async () => {
    expect(await runCheck(ONLY_SQUASH)).toEqual({ ok: true, method: "squash" });
  });

  it("验收4-无本机覆写、仓库允许 rebase 和 squash 时优先推断为 rebase", async () => {
    expect(await runCheck(REBASE_AND_SQUASH)).toEqual({ ok: true, method: "rebase" });
  });

  it("验收4-无本机覆写、仓库全部禁止时返回失败", async () => {
    expect((await runCheck(NONE_ALLOWED)).ok).toBe(false);
  });

  it("验收4-本机覆写 squash 且仓库允许时返回覆写方式（不按 rebase 优先推断）", async () => {
    expect(await runCheck(REBASE_AND_SQUASH, SQUASH_OVERRIDE_TOML)).toEqual({ ok: true, method: "squash" });
  });

  it("验收4-本机覆写 squash 但仓库只允许 rebase 时返回失败，报错含 orchestration.toml:<行号> 和仓库允许的方式", async () => {
    const outcome = await runCheck(ONLY_REBASE, SQUASH_OVERRIDE_TOML);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.text).toContain(`orchestration.toml:${String(SQUASH_OVERRIDE_LINE)}`);
    expect(outcome.text).toContain("rebase");
  });
});
