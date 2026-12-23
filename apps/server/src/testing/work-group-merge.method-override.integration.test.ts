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

// 三种情形共用一个后台，各包一层软断言：前一种不对或抛错，后面的照跑、各自报；断言只比这一段新增的。
it("本机覆写 squash：仓库只允许 rebase 时不管要不要排队都拒合并（报错带 orchestration.toml:<行号> 与 rebase，不调 gh pr merge），仓库允许时只带 --squash 合入", async () => {
  const { h, github, server, groupId } = await bootMergeGroup({ beforeMerge: [REFUSED_REPOS[0].state], afterMerge: [PR.merged] }, mergeToml("squash"));

  for (const { label, state } of REFUSED_REPOS) {
    await expect.soft((async () => {
      github.replan({ beforeMerge: [state], afterMerge: [PR.merged], forgetMerge: true });
      const callsBefore = github.mergeCalls();
      const tasksBefore = mergeTasks(h, groupId);
      const res = await mergeRequest(server, groupId);
      expectRefused(res, `${label}：合入方式不被仓库允许`);
      expect.soft(res.text, `${label}：报错应带配置文件与精确行号`).toMatch(new RegExp(`orchestration\\.toml:${String(OVERRIDE_LINE)}(?!\\d)`, "u"));
      expect.soft(res.text, `${label}：报错应写明仓库允许的方式`).toMatch(/\brebase\b/u);
      expect.soft(github.mergeCalls(), `${label}：不应执行 gh pr merge`).toEqual(callsBefore);
      expect.soft(mergeTasks(h, groupId), `${label}：不应留下等待任务`).toEqual(tasksBefore);
    })(), label).resolves.toBeUndefined();
  }

  await expect.soft((async () => {
    github.replan({ beforeMerge: [directGreen()], afterMerge: [PR.merged], forgetMerge: true });
    const callsBefore = github.mergeCalls().length;
    const out = mergeOutput(await mergeRequest(server, groupId), "workGroups.merge");
    expect.soft(out.status).toBe("merged");
    const calls = github.mergeCalls().slice(callsBefore);
    expect.soft(calls).toHaveLength(1);
    expect.soft((calls[0] ?? []).filter((arg) => STRATEGY_FLAGS.includes(arg))).toEqual(["--squash"]);
  })(), "仓库允许 squash").resolves.toBeUndefined();
});
