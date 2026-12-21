import { describe, expect, it } from "vitest";
import { parseCleanupArgs } from "./cancel-stale-runs.ts";
import {
  classifyInFlightRuns,
  formatCleanupSummary,
  matchesTargetBranch,
  parseLinkNextUrl,
  parseMergeQueuePageShas,
  resolveSameOriginNextUrl,
  type InFlightRun,
} from "./cleanup-policy.ts";
import { runMergeQueueCleanup } from "./github-client.ts";

const NOW_MS = Date.parse("2026-12-21T09:00:00Z");

function makeRun(overrides: Partial<InFlightRun> & { readonly id: number }): InFlightRun {
  return {
    event: "merge_group",
    status: "in_progress",
    headBranch: `gh-readonly-queue/main/pr-${String(overrides.id)}-sha`,
    headSha: "a".repeat(40),
    createdAt: "2026-12-21T08:50:00Z",
    ...overrides,
  };
}

describe("classifyInFlightRuns", () => {
  it("区分活跃、三类保护与僵尸运行", () => {
    const activeSha = "1".repeat(40);
    const protectSha = "2".repeat(40);
    const staleSha = "3".repeat(40);
    const runs: InFlightRun[] = [
      makeRun({ id: 1, headSha: activeSha.toUpperCase() }),
      makeRun({ id: 2, headSha: staleSha }),
      makeRun({ id: 3, headSha: protectSha.toUpperCase() }),
      makeRun({ id: 4, headSha: staleSha, createdAt: "2026-12-21T08:59:45Z" }),
      makeRun({ id: 5, headSha: staleSha, createdAt: "not-a-timestamp" }),
      makeRun({ id: 6, headSha: staleSha, createdAt: "2026-12-21T08:59:00Z" }),
    ];
    const result = classifyInFlightRuns(runs, {
      activeShas: new Set([activeSha]),
      currentRunId: 2,
      protectSha,
      graceSeconds: 30,
      nowMs: NOW_MS,
    });
    expect(result.activeRuns.map((r) => r.id)).toEqual([1]);
    expect(result.skippedRuns.map((s) => [s.run.id, s.reason])).toEqual([
      [2, "current_run_id"],
      [3, "protect_sha"],
      [4, "grace_period"],
      [5, "invalid_created_at"],
    ]);
    expect(result.staleRuns.map((r) => r.id)).toEqual([6]);
  });

  it("graceSeconds 为 0 时不做宽限期保护", () => {
    const run = makeRun({ id: 10, createdAt: "2026-12-21T09:00:00Z" });
    const result = classifyInFlightRuns([run], {
      activeShas: new Set(),
      currentRunId: null,
      protectSha: null,
      graceSeconds: 0,
      nowMs: NOW_MS,
    });
    expect(result.staleRuns.map((r) => r.id)).toEqual([10]);
  });
});

describe("parseMergeQueuePageShas", () => {
  it("提取非空 oid 并忽略空节点或空 headCommit", () => {
    const page = parseMergeQueuePageShas({
      data: {
        repository: {
          mergeQueue: {
            entries: {
              pageInfo: { hasNextPage: true, endCursor: "c-2" },
              nodes: [
                { headCommit: { oid: "ABCD".repeat(10) } },
                { headCommit: null },
                null,
              ],
            },
          },
        },
      },
    });
    expect(page).toEqual({
      shas: ["abcd".repeat(10)],
      hasNextPage: true,
      endCursor: "c-2",
    });
  });

  it("存在 errors 或缺少 mergeQueue 时抛错（fail-safe）", () => {
    expect(() =>
      parseMergeQueuePageShas({
        data: {
          repository: {
            mergeQueue: {
              entries: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [],
              },
            },
          },
        },
        errors: [{ message: "boom" }],
      }),
    ).toThrow(/errors/u);
    expect(() =>
      parseMergeQueuePageShas({ data: { repository: { mergeQueue: null } } }),
    ).toThrow(/mergeQueue/u);
  });
});

describe("parseLinkNextUrl & matchesTargetBranch", () => {
  it("解析 rel=next 链接", () => {
    expect(
      parseLinkNextUrl('<https://example.test/p?page=2>; rel="next", <https://example.test/p?page=4>; rel="last"'),
    ).toBe("https://example.test/p?page=2");
    expect(parseLinkNextUrl('<https://example.test/p?page=1>; rel="prev"')).toBeNull();
    expect(parseLinkNextUrl(null)).toBeNull();
  });

  it("仅匹配 gh-readonly-queue/<targetBranch>/ 前缀，空值或未知前缀按 fail-safe 跳过", () => {
    expect(matchesTargetBranch("gh-readonly-queue/main/pr-1-abc", "main")).toBe(true);
    expect(matchesTargetBranch("gh-readonly-queue/release/v2/pr-2-abc", "release/v2")).toBe(true);
    expect(matchesTargetBranch("gh-readonly-queue/main/pr-1-abc", "release/v2")).toBe(false);
    expect(matchesTargetBranch("feature/other", "main")).toBe(false);
    expect(matchesTargetBranch("", "main")).toBe(false);
    expect(matchesTargetBranch(null, "main")).toBe(false);
  });

  it("resolveSameOriginNextUrl 允许同源或相对路径，拒绝异源地址", () => {
    expect(
      resolveSameOriginNextUrl('<https://api.github.com/repos/o/r/actions/runs?page=2>; rel="next"', "https://api.github.com"),
    ).toBe("https://api.github.com/repos/o/r/actions/runs?page=2");
    expect(
      resolveSameOriginNextUrl('</repos/o/r/actions/runs?page=2>; rel="next"', "https://api.github.com"),
    ).toBe("https://api.github.com/repos/o/r/actions/runs?page=2");
    expect(() =>
      resolveSameOriginNextUrl('<https://evil.example/repos/o/r/actions/runs?page=2>; rel="next"', "https://api.github.com"),
    ).toThrow(/异源/u);
  });
});

describe("parseCleanupArgs & formatCleanupSummary", () => {
  it("解析默认值与空 protect-sha", () => {
    const config = parseCleanupArgs(["--repo", "org/repo", "--protect-sha", ""]);
    expect(config).toEqual({
      repo: { owner: "org", repo: "repo" },
      branch: "main",
      apiBase: "https://api.github.com",
      graphqlUrl: "https://api.github.com/graphql",
      currentRunId: null,
      protectSha: null,
      graceSeconds: 30,
    });
  });

  it("拒绝非法参数与负数宽限期", () => {
    expect(() => parseCleanupArgs(["--unknown", "1"])).toThrow(/未识别/u);
    expect(() => parseCleanupArgs(["--grace-seconds", "-1"])).toThrow(/非负整数/u);
  });

  it("输出中文摘要与失败明细", () => {
    const text = formatCleanupSummary({
      branch: "main",
      activeShaCount: 3,
      scannedInFlightCount: 6,
      skippedProtectedCount: 1,
      cancelledRunIds: [101],
      alreadyCompletedRunIds: [102],
      failedCancels: [{ runId: 103, status: 500, message: "HTTP 500" }],
    });
    expect(text).toContain("活跃 SHA 数：3");
    expect(text).toContain("扫描到的在途运行数：6");
    expect(text).toContain("跳过保护的运行数：1");
    expect(text).toContain("101, 102");
    expect(text).toContain("run 103：HTTP 500");
  });
});

function makeDisconnectFetch(requestedCancels: number[]) {
  return (input: string, init?: RequestInit): Promise<Response> => {
    if (input.endsWith("/graphql")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: { repository: { mergeQueue: { entries: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    if ((init?.method ?? "GET") === "GET") {
      const runs = input.includes("status=in_progress")
        ? [
            { id: 901, event: "merge_group", status: "in_progress", head_branch: "gh-readonly-queue/main/pr-1-a", head_sha: "a".repeat(40), created_at: "2026-12-21T08:00:00Z" },
            { id: 902, event: "merge_group", status: "in_progress", head_branch: "gh-readonly-queue/main/pr-2-b", head_sha: "b".repeat(40), created_at: "2026-12-21T08:00:00Z" },
          ]
        : [];
      return Promise.resolve(new Response(JSON.stringify({ workflow_runs: runs }), { status: 200, headers: { "content-type": "application/json" } }));
    }
    const runId = Number(/\/runs\/(\d+)\/cancel$/u.exec(input)?.[1] ?? "0");
    requestedCancels.push(runId);
    if (runId === 901) return Promise.reject(new TypeError("fetch failed: socket hang up"));
    return Promise.resolve(new Response("{}", { status: 202 }));
  };
}

describe("runMergeQueueCleanup 容错与安全", () => {
  it("单条取消遭遇网络异常时记为 status: 0 并继续取消其余僵尸运行", async () => {
    const requestedCancels: number[] = [];
    const outcome = await runMergeQueueCleanup({
      client: {
        repo: { owner: "example-org", repo: "orca-board" },
        token: "fake-token",
        apiBase: "https://api.github.com",
        graphqlUrl: "https://api.github.com/graphql",
        fetchImpl: makeDisconnectFetch(requestedCancels),
      },
      branch: "main",
      currentRunId: null,
      protectSha: null,
      graceSeconds: 0,
      nowMs: NOW_MS,
    });

    expect(requestedCancels).toEqual([901, 902]);
    expect(outcome.cancelledRunIds).toEqual([902]);
    expect(outcome.failedCancels).toEqual([
      {
        runId: 901,
        status: 0,
        message: "网络请求或超时失败（fetch failed: socket hang up）",
      },
    ]);
    expect(formatCleanupSummary(outcome)).toContain("run 901：网络请求或超时失败");
  });
});
