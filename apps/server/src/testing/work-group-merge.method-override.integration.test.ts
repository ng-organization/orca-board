// 证明本机 orchestration.toml 里 [projects."<owner>/<repo>"].merge_method 真的一路接到合并请求和 `gh pr merge`。
// 各种「仓库允许什么、覆写写了什么」该挑哪种，枚举在 service/work-group-node-checks.merge-method.test.ts。
import { afterEach, expect, it } from "vitest";
import { PR, directGreen, prState, runMergeCleanups } from "./work-group-merge-fake-github-test-fixture.ts";
import { OVERRIDE_LINE, bootMergeGroup, expectRefused, mergeOutput, mergeRequest, mergeTasks, mergeToml } from "./work-group-merge-test-fixture.ts";
import { runCleanups } from "./work-groups-805-test-fixture.ts";

afterEach(async () => {
  await runMergeCleanups();
  await runCleanups();
});

const STRATEGY_FLAGS: readonly string[] = ["--rebase", "--squash", "--merge", "-r", "-s", "-m"];
const ONLY_REBASE = ["rebase"] as const;
const REFUSED_REPOS = [
  { label: "非合并队列仓库", state: directGreen(ONLY_REBASE) },
  { label: "要求合并队列的仓库", state: prState({ requiresMergeQueue: true, rollupState: "SUCCESS" }, ONLY_REBASE) },
] as const;

it("本机覆写 squash：仓库只允许 rebase 时不管要不要排队都拒合并（报错带 orchestration.toml:<行号> 与 rebase，不调 gh pr merge），仓库允许时只带 --squash 合入", async () => {
  const { h, github, server, groupId } = await bootMergeGroup({ beforeMerge: [REFUSED_REPOS[0].state], afterMerge: [PR.merged] }, mergeToml("squash"));

  for (const { label, state } of REFUSED_REPOS) {
    github.replan({ beforeMerge: [state], afterMerge: [PR.merged] });
    const res = await mergeRequest(server, groupId);
    expectRefused(res, `${label}：合入方式不被仓库允许`);
    expect(res.text, `${label}：报错应带配置文件与精确行号`).toMatch(new RegExp(`orchestration\\.toml:${String(OVERRIDE_LINE)}(?!\\d)`, "u"));
    expect(res.text, `${label}：报错应写明仓库允许的方式`).toMatch(/\brebase\b/u);
    expect(github.mergeCalls(), `${label}：不应执行 gh pr merge`).toEqual([]);
    expect(mergeTasks(h, groupId), label).toEqual([]);
  }

  github.replan({ beforeMerge: [directGreen()], afterMerge: [PR.merged] });
  const out = mergeOutput(await mergeRequest(server, groupId), "workGroups.merge");
  expect(out.status).toBe("merged");
  const calls = github.mergeCalls();
  expect(calls).toHaveLength(1);
  expect((calls[0] ?? []).filter((arg) => STRATEGY_FLAGS.includes(arg))).toEqual(["--squash"]);
});
