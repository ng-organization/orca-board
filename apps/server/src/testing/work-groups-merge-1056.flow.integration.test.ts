// #1056 验收测试（#1007 子单 3）标准 1、标准 2：经 HTTP 走完整后台合入流程（真后台 + 假 herdr-core + 假 GitHub 子进程）。
//
// 对接口 / 选项的最小约定（工人照此接）：
// - POST /api/work-groups/{groupId}/merge（契约 workGroups.merge），交办人凭证；body { pr, waitMinutes?, headCommit?, wait? }，
//   wait 默认 true：等到终态才返回。返回 200 + MergeWorkGroupOutput，至少带 status（merged | waiting | closed | ejected | timed_out）、
//   prUrl、failedChecks（{ name, conclusion, url? }[]）。头提交对不上、合入方式不允许等「拒合并」一律非 2xx 错误。
// - StartServerOptions 新增可选 githubMergeAdapter（#1018 的 GithubMergeAdapter）与 mergePollIntervalMs（后台轮询间隔毫秒，
//   测试传 25）。项目远端经 projectResolver.lookupRemoteRepo(projectId) 取得。
// - 终态写进 oin-<groupId>：合入是 kind "done"（links 带 PR 链接），被踢出是 kind "stuck"（条目里写明失败检查名称与链接），
//   并经 sendToTerminal 叫醒 owg-<groupId>.leadTerminalId 当前那个负责人终端。
// 只看外面看得到的：HTTP 返回、假 gh 收到的参数、herdr-core 里的 oin- 文档、终端 send 记录。
import { afterEach, describe, expect, it } from "vitest";
import { HEAD_SHA, MERGE_PR_URL, MERGE_REPO_SLUG, STALE_SHA } from "../adapters/github-merge-fake-gh-test-fixture.ts";
import { LEAD, createHarness, runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import {
  FAILED_CHECKS,
  HTML_ERROR,
  PR,
  adapterFor,
  bootMerge,
  createFakeGithub,
  entriesOfKind,
  expectDoneEntry,
  expectRefused,
  expectStuckEntry,
  mergeOutput,
  mergeRequest,
  mergeTasks,
  runMergeCleanups,
  type GhScript,
} from "./work-groups-merge-1056-test-fixture.ts";

afterEach(async () => {
  await runMergeCleanups();
  await runCleanups();
});

function hasFlagValue(argv: readonly string[], flag: string, value: string): boolean {
  const at = argv.indexOf(flag);
  return (at !== -1 && argv[at + 1] === value) || argv.includes(`${flag}=${value}`);
}

async function setup(script: GhScript) {
  const h = await createHarness();
  const github = createFakeGithub(script);
  const server = await bootMerge(h, { adapter: adapterFor(github) });
  const { groupId } = await startGroup(server);
  return { h, github, server, groupId };
}

describe("#1056 标准1：要求合并队列的仓库，入队 / 自动合并 / head 守卫", () => {
  it("标准1：检查全绿时只入队一次（gh pr merge 带 -R、--match-head-commit、不带 --auto），等到合入后返回 merged，oin- 写入带 PR 链接的 done 并叫醒负责人", async () => {
    const { h, github, server, groupId } = await setup({ beforeMerge: [PR.queueGreen], afterMerge: [PR.inQueue, PR.merged] });
    const out = mergeOutput(await mergeRequest(server, groupId), "workGroups.merge");
    expect(out.status).toBe("merged");
    expect(out.prUrl).toBe(MERGE_PR_URL);
    const calls = github.mergeCalls();
    expect(calls, "应只入队一次").toHaveLength(1);
    const argv = calls[0] ?? [];
    expect(hasFlagValue(argv, "-R", MERGE_REPO_SLUG), argv.join(" ")).toBe(true);
    expect(hasFlagValue(argv, "--match-head-commit", HEAD_SHA), argv.join(" ")).toBe(true);
    expect(argv).not.toContain("--auto");
    await expectDoneEntry(h, groupId);
    expect(h.core.sendsTo(LEAD).length, "合入后应叫醒负责人").toBeGreaterThanOrEqual(1);
  });

  it("标准1：检查未绿时开 --auto 自动合并，等到合入后返回 merged，oin- 写入带 PR 链接的 done", async () => {
    const { h, github, server, groupId } = await setup({ beforeMerge: [PR.queuePending], afterMerge: [PR.autoMergePending, PR.autoMergePending, PR.merged] });
    const out = mergeOutput(await mergeRequest(server, groupId), "workGroups.merge");
    expect(out.status).toBe("merged");
    const calls = github.mergeCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0] ?? []).toContain("--auto");
    expect(hasFlagValue(calls[0] ?? [], "--match-head-commit", HEAD_SHA)).toBe(true);
    await expectDoneEntry(h, groupId);
  });

  it("标准1：调用方给的 headCommit 与 PR 当前头提交不同时拒合并（非 2xx），不调 gh pr merge，不留等待任务、不写 done", async () => {
    const { h, github, server, groupId } = await setup({ beforeMerge: [PR.queueGreen], afterMerge: [PR.merged] });
    const res = await mergeRequest(server, groupId, { headCommit: STALE_SHA });
    expectRefused(res, "head 变了");
    expect(res.text).toMatch(/head/iu);
    expect(github.mergeCalls()).toEqual([]);
    expect(mergeTasks(h, groupId).filter((task) => task["status"] === "waiting")).toEqual([]);
    expect(entriesOfKind(h, groupId, "done")).toEqual([]);
  });

  it("标准1：gh pr merge 因 PR 头提交被改报错时拒合并（非 2xx），不当成已入队、不写 done", async () => {
    const headModified = { exitCode: 1, stderr: "GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)\n" };
    const { h, github, server, groupId } = await setup({ beforeMerge: [PR.queueGreen], merge: headModified });
    const res = await mergeRequest(server, groupId, { headCommit: HEAD_SHA });
    expectRefused(res, "gh pr merge 报 head 被改");
    expect(github.mergeCalls()).toHaveLength(1);
    expect(mergeTasks(h, groupId).filter((task) => task["status"] === "waiting")).toEqual([]);
    expect(entriesOfKind(h, groupId, "done")).toEqual([]);
  });
});

describe("#1056 标准2：读 GitHub 失败不判被踢出；真被踢出带失败检查", () => {
  it("标准2：入队后轮询期间连续 5 次回 HTML 网页报错，不判被踢出、不提前失败，恢复后照常合入并写 done", async () => {
    const after = [PR.inQueue, HTML_ERROR, HTML_ERROR, HTML_ERROR, HTML_ERROR, HTML_ERROR, PR.merged];
    const { h, github, server, groupId } = await setup({ beforeMerge: [PR.queueGreen], afterMerge: after });
    const before = github.graphqlCallCount();
    const out = mergeOutput(await mergeRequest(server, groupId), "workGroups.merge");
    expect(out.status).toBe("merged");
    expect(github.graphqlCallCount() - before, "5 次网页报错都应被读到过").toBeGreaterThanOrEqual(after.length);
    expect(github.mergeCalls(), "读不到时不应重新入队").toHaveLength(1);
    expect(entriesOfKind(h, groupId, "stuck")).toEqual([]);
    await expectDoneEntry(h, groupId);
  });

  it("标准2：真被踢出时返回 ejected 并列出失败检查名称与链接，oin- 写入带失败检查名称和链接的 stuck 并叫醒负责人", async () => {
    const { h, server, groupId } = await setup({ beforeMerge: [PR.queueGreen], afterMerge: [PR.inQueue, PR.ejected] });
    const out = mergeOutput(await mergeRequest(server, groupId), "workGroups.merge");
    expect(out.status).toBe("ejected");
    const listed = out.failedChecks.map((check) => ({ name: check.name, url: check.url ?? null }));
    expect(listed).toEqual(expect.arrayContaining(FAILED_CHECKS.map((check) => ({ name: check.name, url: check.url }))));
    await expectStuckEntry(h, groupId);
    expect(entriesOfKind(h, groupId, "done")).toEqual([]);
    expect(h.core.sendsTo(LEAD).length, "被踢出后应叫醒负责人").toBeGreaterThanOrEqual(1);
  });
});
