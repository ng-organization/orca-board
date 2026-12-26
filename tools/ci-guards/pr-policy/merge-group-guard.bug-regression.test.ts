// #1606 打回的测试：关联工单换成 bug 单以后，旧的绿结果没跑过回归检查，合并队列守卫要拦住。
import { expect, it } from "vitest";
import { PR } from "../github/fake-github-actions-test-fixture.ts";
import { prEditCiState } from "../github/pr-edit-ci-state-test-fixture.ts";
import { evaluateMergeGroupViaApi } from "./merge-group-guard.ts";

/** 判红和直接抛错都会让 guard 这项检查变红。 */
async function letsThrough(params: Parameters<typeof prEditCiState>[0]): Promise<boolean> {
  const [settled] = await Promise.allSettled([
    evaluateMergeGroupViaApi({
      client: prEditCiState(params).client,
      headRef: `refs/heads/gh-readonly-queue/main/pr-${String(PR)}-abcdef0`,
      baseRef: "refs/heads/main",
    }),
  ]);
  return settled.status === "fulfilled" && settled.value.ok;
}

it("开跑时是普通单、绿了以后换成 bug 单，回归检查没跑过，拦住", async () => {
  expect(await letsThrough({ bodyWhenCiRan: "Closes #10", bodyNow: "Closes #12" })).toBe(false);
});

it("查不到这个提交的 bug 回归检查跑没跑过，也拦住", async () => {
  expect(
    await letsThrough({ bodyWhenCiRan: "Closes #12", bodyNow: "Closes #12", unreadable: "/actions/runs" }),
  ).toBe(false);
});

it("一直是 bug 单、回归检查真跑过并且绿了，放行", async () => {
  expect(await letsThrough({ bodyWhenCiRan: "Closes #12", bodyNow: "Closes #12" })).toBe(true);
});
