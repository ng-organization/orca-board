// #1104 验收预写：验收标准 3 的保护阀 4（GraphQL 出错 / 带 errors / 结构无效 / 翻页超限时一次取消也不发、退出码非 0），
// 验收标准 4（取消回 409 视为已完成；回 500 记错后继续取消其余僵尸、最后非 0；无论有无僵尸都输出中文摘要）。
// 黑盒做法同 merge-queue-cleanup.integration.test.ts：本地假 GitHub + 真实子进程跑 cancel-stale-runs.ts。
import { afterEach, expect, it } from "vitest";
import {
  closeFakeGitHubs,
  fakeSha,
  graphqlPageBody,
  range,
  repoArgs,
  runCli,
  startFakeGitHub,
  summaryLineHas,
  uniqueSorted,
  type FakeReply,
  type FakeRun,
} from "./merge-queue-cleanup.integration-helper.ts";

afterEach(closeFakeGitHubs);

const CHINESE_RE = /\p{Script=Han}/u;
const SCANNED_RE = /扫描|在途|未完成|进行中|非完成/u;
const ACTIVE = fakeSha("resilience-active", 0);

function zombieRuns(base: number, count: number): FakeRun[] {
  return range(count).map((k): FakeRun => ({
    id: base + k,
    headSha: fakeSha(`resilience-zombie-${String(base)}`, k),
    workflow: k % 2 === 0 ? "ci" : "secrets",
    status: k % 2 === 0 ? "in_progress" : "queued",
  }));
}

interface FailSafeCase {
  readonly name: string;
  readonly reply: (requestIndex: number) => FakeReply | null;
}

const FAIL_SAFE_CASES: readonly FailSafeCase[] = [
  { name: "GraphQL 回 HTTP 500", reply: () => ({ status: 500, body: { message: "Server Error" } }) },
  {
    name: "GraphQL 回 errors（data 为 null）",
    reply: () => ({ status: 200, body: { data: null, errors: [{ type: "INTERNAL", message: "Something went wrong" }] } }),
  },
  {
    name: "GraphQL 回 errors（同时带看似正常的 data）",
    reply: () => ({ status: 200, body: { ...graphqlPageBody([ACTIVE], false), errors: [{ message: "partial failure" }] } }),
  },
  {
    name: "响应结构无效（entries.nodes 不是数组）",
    reply: () => ({
      status: 200,
      body: { data: { repository: { mergeQueue: { entries: { nodes: "oops", edges: "oops", pageInfo: { hasNextPage: false, endCursor: null } } } } } },
    }),
  },
  {
    name: "第 1 页正常、第 2 页 GraphQL 回 HTTP 502",
    reply: (i) => (i === 0 ? { status: 200, body: graphqlPageBody([ACTIVE], true, 0, 2) } : { status: 502, body: { message: "Bad Gateway" } }),
  },
  {
    name: "翻页超限（hasNextPage 永远为 true）",
    reply: (i) => ({ status: 200, body: graphqlPageBody([fakeSha("endless", i)], true, i, 1_000_000) }),
  },
];

it.each(FAIL_SAFE_CASES)("验收标准 3（保护阀 4）：$name 时一次取消也不发，退出码非 0", async ({ reply }) => {
  const fake = await startFakeGitHub({
    queues: { main: [ACTIVE] },
    runs: [{ id: 1001, headSha: ACTIVE }, ...zombieRuns(1100, 3)],
    graphqlReply: reply,
  });
  const res = await runCli([...repoArgs(fake), "--grace-seconds", "0"]);
  expect(res.signal, `CLI 4 秒内没结束被杀掉：${res.output}`).toBeNull();
  expect(fake.graphqlBodies.length, "应真的查过 GraphQL").toBeGreaterThan(0);
  expect(fake.cancelled).toEqual([]);
  expect(res.code, res.output).not.toBe(0);
});

it("验收标准 4：取消接口回 HTTP 409 视为已完成，不算失败，其余照常取消，退出码 0", async () => {
  const zombies = zombieRuns(2000, 3);
  const fake = await startFakeGitHub({
    queues: { main: [ACTIVE] },
    runs: [{ id: 2999, headSha: ACTIVE }, ...zombies],
    cancelStatus: (i) => (i === 0 ? 409 : 202),
  });
  const res = await runCli([...repoArgs(fake), "--grace-seconds", "0"]);
  expect(res.signal, res.output).toBeNull();
  expect(uniqueSorted(fake.cancelled)).toEqual(zombies.map((run) => run.id));
  expect(res.code, res.output).toBe(0);
});

it("验收标准 4：取消接口回 HTTP 500 时记错并继续取消其余僵尸，结束后退出码非 0", async () => {
  const zombies = zombieRuns(3000, 4);
  const fake = await startFakeGitHub({
    queues: { main: [ACTIVE] },
    runs: [{ id: 3999, headSha: ACTIVE }, ...zombies],
    cancelStatus: (i) => (i === 0 ? 500 : 202),
  });
  const res = await runCli([...repoArgs(fake), "--grace-seconds", "0"]);
  expect(res.signal, res.output).toBeNull();
  expect(uniqueSorted(fake.cancelled), "第一个取消失败后其余僵尸也要发取消").toEqual(zombies.map((run) => run.id));
  expect(res.output, "输出应记下取消失败的 run ID").toContain(String(fake.cancelled[0]));
  expect(res.code, res.output).not.toBe(0);
  expect(res.code, res.output).not.toBeNull();
});

it("验收标准 4：没有僵尸时一次取消也不发，退出码 0，并输出含活跃 SHA 数与在途运行数的中文摘要", async () => {
  const active = [ACTIVE, fakeSha("calm-active", 1), fakeSha("calm-active", 2)];
  const fake = await startFakeGitHub({
    queues: { main: active },
    runs: [
      { id: 4001, headSha: active[0] ?? "" },
      { id: 4002, headSha: active[1] ?? "", workflow: "secrets", status: "queued" },
      { id: 4003, headSha: fakeSha("calm-done", 0), status: "completed" },
      { id: 4004, headSha: fakeSha("calm-pr", 0), event: "pull_request" },
    ],
  });
  const res = await runCli([...repoArgs(fake), "--grace-seconds", "0"]);
  expect(res.code, res.output).toBe(0);
  expect(fake.cancelled).toEqual([]);
  expect(res.output).toMatch(CHINESE_RE);
  expect(res.output).toMatch(/取消/u);
  expect(summaryLineHas(res.output, /活跃/u, 3), "摘要应写活跃 SHA 数 3").toBe(true);
  expect(summaryLineHas(res.output, SCANNED_RE, 2), "摘要应写扫描到的在途运行数 2").toBe(true);
});

it("验收标准 4：摘要写明活跃 SHA 数、在途运行数、已取消 run ID 列表、跳过保护的运行数", async () => {
  const active = range(4).map((i) => fakeSha("summary-active", i));
  const protectSha = fakeSha("summary-protect", 0);
  const fake = await startFakeGitHub({
    queues: { main: active },
    runs: [
      { id: 71001, headSha: active[0] ?? "" },
      { id: 71002, headSha: active[3] ?? "", workflow: "merge-group-guard" },
      { id: 71003, headSha: fakeSha("summary-self", 0), workflow: "merge-queue-cancel-stale" },
      { id: 71004, headSha: protectSha, workflow: "secrets" },
      { id: 71005, headSha: fakeSha("summary-fresh", 0), ageSeconds: 1 },
      { id: 71006, headSha: fakeSha("summary-zombie", 0), status: "waiting" },
      { id: 71007, headSha: fakeSha("summary-zombie", 1), status: "pending", workflow: "secrets" },
    ],
  });
  const args = ["--current-run-id", "71003", "--protect-sha", protectSha, "--grace-seconds", "300"];
  const res = await runCli([...repoArgs(fake), ...args]);
  expect(res.code, res.output).toBe(0);
  expect(uniqueSorted(fake.cancelled)).toEqual([71006, 71007]);
  expect(res.output).toMatch(CHINESE_RE);
  expect(res.output).toContain("71006");
  expect(res.output).toContain("71007");
  expect(summaryLineHas(res.output, /活跃/u, 4), "摘要应写活跃 SHA 数 4").toBe(true);
  expect(summaryLineHas(res.output, SCANNED_RE, 7), "摘要应写扫描到的在途运行数 7").toBe(true);
  expect(summaryLineHas(res.output, /跳过|保护/u, 3), "摘要应写跳过保护的运行数 3").toBe(true);
});
