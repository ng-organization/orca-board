// #1056 验收测试（#1007 子单 3）标准 4：merge_method_allowed 全链路——本机 orchestration.toml 的
// [projects."<owner>/<repo>"].merge_method 写了仓库禁用的合入方式时，workGroups.merge 拒绝执行 gh pr merge。
//
// 对接口 / 选项的最小约定（工人照此接）：
// - 后台从隔离数据目录的 config/orchestration.toml 读本机覆写；workGroups.merge 先经 githubMergeAdapter 读仓库允许的方式，
//   再用 checkMergeMethodAllowed 校验覆写。不允许时返回非 2xx，错误文字带配置文件与精确行号（<source>:<line>，
//   source 是那份 orchestration.toml 的路径）和仓库允许的方式；整个过程不调 gh pr merge、不留等待任务。
// - 要求合并队列的仓库同样要拒（覆写写错了就是配置错，不因走队列放过）。
// - 覆写是仓库允许的方式时照常合入，gh pr merge 带对应的策略旗标。
// 埋错守卫：把 checkMergeMethodAllowed 改成放过禁用方式时，「要求合并队列」那一例会真去调 gh pr merge，
// 「非队列」那一例的报错不再带 <source>:<line>，两例都会红。
import { afterEach, expect, it } from "vitest";
import { createHarness, runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import {
  OVERRIDE_LINE,
  PR,
  adapterFor,
  bootMerge,
  createFakeGithub,
  directGreen,
  expectRefused,
  mergeOutput,
  mergeRequest,
  mergeTasks,
  mergeToml,
  prState,
  runMergeCleanups,
} from "./work-groups-merge-1056-test-fixture.ts";

afterEach(async () => {
  await runMergeCleanups();
  await runCleanups();
});

const STRATEGY_FLAGS: readonly string[] = ["--rebase", "--squash", "--merge", "-r", "-s", "-m"];
const ONLY_REBASE = ["rebase"] as const;

it.each([
  { label: "非合并队列仓库", state: directGreen(ONLY_REBASE) },
  { label: "要求合并队列的仓库", state: prState({ requiresMergeQueue: true, rollupState: "SUCCESS" }, ONLY_REBASE) },
])("标准4：本机覆写 merge_method = \"squash\"、仓库只允许 rebase 时拒合并（$label），报错带 orchestration.toml:<行号> 与允许的 rebase，不调 gh pr merge", async ({ state }) => {
  const h = await createHarness();
  const github = createFakeGithub({ beforeMerge: [state], afterMerge: [PR.merged] });
  const server = await bootMerge(h, { adapter: adapterFor(github), toml: mergeToml("squash") });
  const { groupId } = await startGroup(server);

  const res = await mergeRequest(server, groupId);
  expectRefused(res, "合入方式不被仓库允许");
  expect(res.text, "报错应带配置文件与精确行号").toMatch(new RegExp(`orchestration\\.toml:${String(OVERRIDE_LINE)}(?!\\d)`, "u"));
  expect(res.text, "报错应写明仓库允许的方式").toMatch(/\brebase\b/u);
  expect(github.mergeCalls(), "不应执行 gh pr merge").toEqual([]);
  expect(mergeTasks(h, groupId)).toEqual([]);
});

it("标准4：本机覆写 merge_method = \"merge\" 且仓库允许时，按覆写的方式合入（gh pr merge 只带 --merge 策略旗标）", async () => {
  const h = await createHarness();
  const github = createFakeGithub({ beforeMerge: [directGreen()], afterMerge: [PR.merged] });
  const server = await bootMerge(h, { adapter: adapterFor(github), toml: mergeToml("merge") });
  const { groupId } = await startGroup(server);

  const out = mergeOutput(await mergeRequest(server, groupId), "workGroups.merge");
  expect(out.status).toBe("merged");
  const calls = github.mergeCalls();
  expect(calls).toHaveLength(1);
  expect((calls[0] ?? []).filter((arg) => STRATEGY_FLAGS.includes(arg))).toEqual(["--merge"]);
});
