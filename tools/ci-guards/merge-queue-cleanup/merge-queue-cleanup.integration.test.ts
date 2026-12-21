// #1104 验收预写：验收标准 2（GraphQL / REST 都翻页、只取消不在活跃队列里的 merge_group 在途运行）、
// 验收标准 3 的保护阀 1–3（--current-run-id、--protect-sha、--grace-seconds 宽限期，含默认 30 秒）。
// 黑盒做法：起本地假 GitHub，真实运行 node tools/ci-guards/merge-queue-cleanup/cancel-stale-runs.ts，
// 只看取消请求打到了哪些 run、退出码和输出，不 import 工人尚未写出的业务源码。
// 保护阀 4（fail-safe）与验收标准 4（409 / 500 容错、中文摘要）见同目录 merge-queue-cleanup.resilience.integration.test.ts。
import { afterEach, expect, it } from "vitest";
import {
  IN_FLIGHT_STATUSES,
  MERGE_GROUP_WORKFLOWS,
  closeFakeGitHubs,
  fakeSha,
  range,
  repoArgs,
  runCli,
  startFakeGitHub,
  summaryLineHas,
  uniqueSorted,
  type FakeRun,
} from "./merge-queue-cleanup.integration-helper.ts";

afterEach(closeFakeGitHubs);

const SCANNED_RE = /扫描|在途|未完成|进行中|非完成/u;

interface BigScenario {
  readonly queue: readonly (string | null)[];
  readonly runs: readonly FakeRun[];
  readonly zombieIds: readonly number[];
  readonly activeCount: number;
  readonly inFlightCount: number;
}

/**
 * 120 个活跃条目（夹 3 条 headCommit 为空），GraphQL 每页最多 100 条 → 必须翻到第 2 页才知道后 20 个 SHA 活跃；
 * 112 个僵尸在途运行（107 个 in_progress，另有 queued / waiting / pending），REST 每页最多 100 条 → 必须翻页；
 * 另有活跃 SHA 的在途运行、僵尸 SHA 但已完成的运行、非 merge_group 事件的在途运行，都不该被取消。
 */
function bigScenario(): BigScenario {
  const active = range(120).map((i) => fakeSha("active", i));
  const queue = [...active.slice(0, 3), null, ...active.slice(3, 69), null, ...active.slice(69), null];
  const activeRuns = [0, 2, 40, 99, 105, 110, 115, 118, 119].map((i, k): FakeRun => ({
    id: 100 + k,
    headSha: active[i] ?? "",
    workflow: MERGE_GROUP_WORKFLOWS[k % 3] ?? "ci",
    status: IN_FLIGHT_STATUSES[k % 4] ?? "queued",
  }));
  const zombies = range(112).map((k): FakeRun => ({
    id: 5000 + k,
    headSha: fakeSha("zombie", k % 37),
    workflow: MERGE_GROUP_WORKFLOWS[k % 3] ?? "ci",
    status: k < 105 ? "in_progress" : (IN_FLIGHT_STATUSES[k % 4] ?? "queued"),
    ageSeconds: 120 + k * 7,
  }));
  const completed = range(30).map((k): FakeRun => ({
    id: 8000 + k,
    headSha: fakeSha("zombie", k),
    status: "completed",
    ageSeconds: 60 + k,
  }));
  const otherEvents = ["pull_request", "pull_request", "push", "push", "workflow_dispatch"].map(
    (event, k): FakeRun => ({ id: 9000 + k, headSha: fakeSha("not-queue", k), event }),
  );
  return {
    queue,
    runs: [...activeRuns, ...zombies, ...completed, ...otherEvents],
    zombieIds: zombies.map((run) => run.id),
    activeCount: active.length,
    inFlightCount: activeRuns.length + zombies.length,
  };
}

it("验收标准 2：GraphQL 与 REST 都翻页，恰好取消全部不在活跃队列里的 merge_group 在途运行，并在摘要列出", async () => {
  const scenario = bigScenario();
  const fake = await startFakeGitHub({ queues: { main: scenario.queue }, runs: scenario.runs });
  const res = await runCli([...repoArgs(fake), "--grace-seconds", "0"]);
  expect(res.signal, res.output).toBeNull();
  expect(res.code, res.output).toBe(0);
  expect(fake.authFailures).toEqual([]);
  expect(fake.graphqlBodies.length, "活跃条目超过 100 条，GraphQL 至少要翻 2 页").toBeGreaterThanOrEqual(2);
  expect(fake.graphqlBranches.every((branch) => branch === "main"), "默认应查 main 的合并队列").toBe(true);
  expect(uniqueSorted(fake.cancelled)).toEqual([...scenario.zombieIds]);
  expect(scenario.zombieIds.filter((id) => !res.output.includes(String(id))), "摘要应列出已取消的 run ID").toEqual([]);
  expect(summaryLineHas(res.output, /活跃/u, scenario.activeCount), `摘要应写活跃 SHA 数 ${String(scenario.activeCount)}`).toBe(true);
  expect(summaryLineHas(res.output, SCANNED_RE, scenario.inFlightCount), `摘要应写在途运行数 ${String(scenario.inFlightCount)}`).toBe(true);
});

it("验收标准 2：--branch 指定目标分支时按该分支的合并队列判活跃", async () => {
  const releaseActive = fakeSha("release-active", 0);
  const releaseZombie = fakeSha("release-zombie", 0);
  const fake = await startFakeGitHub({
    queues: { main: [fakeSha("main-active", 0)], "release/v2": [releaseActive] },
    runs: [
      { id: 301, headSha: releaseActive, baseBranch: "release/v2" },
      { id: 302, headSha: releaseZombie, baseBranch: "release/v2", workflow: "secrets" },
    ],
  });
  const res = await runCli([...repoArgs(fake), "--branch", "release/v2", "--grace-seconds", "0"]);
  expect(res.code, res.output).toBe(0);
  expect(fake.graphqlBranches.length).toBeGreaterThan(0);
  expect(fake.graphqlBranches.every((branch) => branch === "release/v2")).toBe(true);
  expect(fake.cancelled).toContain(302);
  expect(fake.cancelled).not.toContain(301);
});

it("验收标准 2：令牌也认 GH_TOKEN，给了 --graphql-url 就用它查合并队列", async () => {
  const active = fakeSha("gql-url-active", 0);
  const fake = await startFakeGitHub({
    queues: { main: [active] },
    runs: [
      { id: 401, headSha: active },
      { id: 402, headSha: fakeSha("gql-url-zombie", 0), workflow: "merge-group-guard", status: "waiting" },
    ],
    graphqlPath: "/alt/graphql",
  });
  const args = [...repoArgs(fake), "--graphql-url", `${fake.apiBase}/alt/graphql`, "--grace-seconds", "0"];
  const res = await runCli(args, "GH_TOKEN");
  expect(res.code, res.output).toBe(0);
  expect(fake.authFailures).toEqual([]);
  expect(uniqueSorted(fake.cancelled)).toEqual([402]);
});

it("验收标准 3（保护阀 1）：绝不取消 --current-run-id 指定的清理自身运行", async () => {
  const active = fakeSha("self-active", 0);
  const fake = await startFakeGitHub({
    queues: { main: [active] },
    runs: [
      { id: 501, headSha: fakeSha("self-own", 0), workflow: "merge-queue-cancel-stale" },
      { id: 502, headSha: fakeSha("self-zombie", 0) },
      { id: 503, headSha: active, workflow: "secrets" },
    ],
  });
  const res = await runCli([...repoArgs(fake), "--current-run-id", "501", "--grace-seconds", "0"]);
  expect(res.code, res.output).toBe(0);
  expect(uniqueSorted(fake.cancelled)).toEqual([502]);
});

it("验收标准 3（保护阀 2）：绝不取消 head_sha 等于 --protect-sha 的运行（哪怕它还不在 GraphQL 结果里）", async () => {
  const justQueued = fakeSha("protect-new", 0);
  const fake = await startFakeGitHub({
    queues: { main: [fakeSha("protect-active", 0)] },
    runs: [
      { id: 601, headSha: justQueued, workflow: "ci" },
      { id: 602, headSha: justQueued, workflow: "secrets", status: "queued" },
      { id: 603, headSha: justQueued, workflow: "merge-group-guard", status: "pending" },
      { id: 604, headSha: fakeSha("protect-zombie", 0) },
    ],
  });
  const res = await runCli([...repoArgs(fake), "--protect-sha", justQueued, "--grace-seconds", "0"]);
  expect(res.code, res.output).toBe(0);
  expect(uniqueSorted(fake.cancelled)).toEqual([604]);
});

it("验收标准 3（保护阀 3）：created_at 距今不足 --grace-seconds 的运行不取消，超过的照常取消", async () => {
  const fake = await startFakeGitHub({
    queues: { main: [fakeSha("grace-active", 0)] },
    runs: [
      { id: 701, headSha: fakeSha("grace-zombie", 0), ageSeconds: 20 },
      { id: 702, headSha: fakeSha("grace-zombie", 1), ageSeconds: 100, workflow: "secrets" },
      { id: 703, headSha: fakeSha("grace-zombie", 2), ageSeconds: 600 },
    ],
  });
  const res = await runCli([...repoArgs(fake), "--grace-seconds", "300"]);
  expect(res.code, res.output).toBe(0);
  expect(uniqueSorted(fake.cancelled)).toEqual([703]);
});

it("验收标准 3（保护阀 3）：不给 --grace-seconds 时默认宽限 30 秒", async () => {
  const fake = await startFakeGitHub({
    queues: { main: [fakeSha("default-grace-active", 0)] },
    runs: [
      { id: 801, headSha: fakeSha("default-grace-zombie", 0), ageSeconds: 5 },
      { id: 802, headSha: fakeSha("default-grace-zombie", 1), ageSeconds: 120, status: "queued" },
    ],
  });
  const res = await runCli(repoArgs(fake));
  expect(res.code, res.output).toBe(0);
  expect(uniqueSorted(fake.cancelled)).toEqual([802]);
});
