import { expect, it } from "vitest";
import type { GitHubApiClientOptions } from "../github/github-api.ts";
import {
  evaluateMergeGroupViaApi,
  extractPrNumbersFromHeadRef,
  resolveMergeGroupPrNumbers,
} from "./merge-group-guard.ts";

const REPO = { owner: "ng-technology-llc", repo: "orca-board" } as const;

interface MockRoute {
  readonly match: (url: string) => boolean;
  readonly body: unknown;
  readonly status?: number;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createMockClient(routes: readonly MockRoute[]): GitHubApiClientOptions {
  return {
    repo: REPO,
    token: "test-token",
    fetchImpl: (url) => {
      const hit = routes.find((route) => route.match(url));
      return Promise.resolve(
        hit !== undefined
          ? jsonResponse(hit.body, hit.status ?? 200)
          : jsonResponse({ message: `Unexpected URL: ${url}` }, 404),
      );
    },
  };
}

function prRoutes(params: {
  readonly prNumber: number;
  readonly body: string;
  readonly issueNumber?: number;
  readonly issueLabels?: readonly string[];
  readonly files?: readonly { readonly filename: string; readonly status: string }[];
}): readonly MockRoute[] {
  const { prNumber, body, issueNumber, issueLabels = ["ready-for-agent"] } = params;
  const files = params.files ?? [{ filename: "apps/server/src/example.ts", status: "modified" }];
  const routes: MockRoute[] = [
    {
      match: (u) => u.endsWith(`/pulls/${String(prNumber)}`),
      body: {
        number: prNumber,
        body,
        merged: false,
        changed_files: files.length,
        base: { sha: "1111111", ref: "main" },
        head: { sha: `head${String(prNumber)}0`, ref: `feat/${String(prNumber)}` },
      },
    },
    {
      match: (u) => u.endsWith(`/pulls/${String(prNumber)}/files?per_page=100&page=1`),
      body: files,
    },
  ];
  if (issueNumber !== undefined) {
    routes.push({
      match: (u) => u.endsWith(`/issues/${String(issueNumber)}`),
      body: {
        number: issueNumber,
        state: "open",
        title: `工单 ${String(issueNumber)}`,
        labels: issueLabels.map((name) => ({ name })),
      },
    });
  }
  return routes;
}

it("extractPrNumbersFromHeadRef 从标准 gh-readonly-queue head_ref 解析 PR 编号", () => {
  expect(
    extractPrNumbersFromHeadRef("refs/heads/gh-readonly-queue/main/pr-4242-2222222222222222222222222222222222222222"),
  ).toEqual([4242]);
  expect(extractPrNumbersFromHeadRef("gh-readonly-queue/main/pr-7-abcdef0")).toEqual([7]);
});

it("extractPrNumbersFromHeadRef 无法识别的 ref 返回空数组", () => {
  expect(extractPrNumbersFromHeadRef("")).toEqual([]);
  expect(extractPrNumbersFromHeadRef("refs/heads/main")).toEqual([]);
  expect(extractPrNumbersFromHeadRef("refs/heads/feat/pr-0-abc")).toEqual([]);
});

it("resolveMergeGroupPrNumbers 合并 head_ref 与 compare 提交关联 PR，并去重排序", async () => {
  const client = createMockClient([
    {
      match: (u) => u.includes("/compare/base111...head222"),
      body: { total_commits: 2, commits: [{ sha: "aaaaaaa" }, { sha: "bbbbbbb" }] },
    },
    {
      match: (u) => u.endsWith("/commits/aaaaaaa/pulls?per_page=100&page=1"),
      body: [{ number: 205 }, { number: 101 }],
    },
    {
      match: (u) => u.endsWith("/commits/bbbbbbb/pulls?per_page=100&page=1"),
      body: [{ number: 101 }],
    },
  ]);
  const prNumbers = await resolveMergeGroupPrNumbers({
    client,
    headRef: "refs/heads/gh-readonly-queue/main/pr-205-head222",
    baseSha: "base111",
    headSha: "head222",
  });
  expect(prNumbers).toEqual([101, 205]);
});

it("resolveMergeGroupPrNumbers 解析不出任何 PR 编号时 fail-closed 抛错", async () => {
  const client = createMockClient([
    {
      match: (u) => u.includes("/compare/base111...head222"),
      body: { total_commits: 0, commits: [] },
    },
  ]);
  await expect(
    resolveMergeGroupPrNumbers({
      client,
      headRef: "refs/heads/gh-readonly-queue/main/unknown",
      baseSha: "base111",
      headSha: "head222",
    }),
  ).rejects.toThrow(/fail-closed/u);
});

it("resolveMergeGroupPrNumbers 只传 baseSha 或只传 headSha 时 fail-closed 抛错", async () => {
  const client = createMockClient([]);
  await expect(
    resolveMergeGroupPrNumbers({
      client,
      headRef: "refs/heads/gh-readonly-queue/main/pr-10-abc",
      baseSha: "base111",
      headSha: "",
    }),
  ).rejects.toThrow(/不完整/u);
});

it("resolveMergeGroupPrNumbers 在 compare API 失败或截断时 fail-closed 抛错", async () => {
  const failClient = createMockClient([
    { match: (u) => u.includes("/compare/"), body: { message: "Server Error" }, status: 500 },
  ]);
  await expect(
    resolveMergeGroupPrNumbers({
      client: failClient,
      headRef: "refs/heads/gh-readonly-queue/main/pr-10-abc",
      baseSha: "base111",
      headSha: "head222",
    }),
  ).rejects.toThrow(/HTTP 500/u);

  const truncatedClient = createMockClient([
    {
      match: (u) => u.includes("/compare/"),
      body: { total_commits: 260, commits: [{ sha: "aaaaaaa" }] },
    },
  ]);
  await expect(
    resolveMergeGroupPrNumbers({
      client: truncatedClient,
      headRef: "refs/heads/gh-readonly-queue/main/pr-10-abc",
      baseSha: "base111",
      headSha: "head222",
    }),
  ).rejects.toThrow(/260/u);
});

it("resolveMergeGroupPrNumbers 在 commit pulls API 失败时 fail-closed 抛错", async () => {
  const client = createMockClient([
    {
      match: (u) => u.includes("/compare/"),
      body: { total_commits: 1, commits: [{ sha: "aaaaaaa" }] },
    },
    {
      match: (u) => u.includes("/commits/aaaaaaa/pulls"),
      body: { message: "Forbidden" },
      status: 403,
    },
  ]);
  await expect(
    resolveMergeGroupPrNumbers({
      client,
      headRef: "refs/heads/gh-readonly-queue/main/pr-10-abc",
      baseSha: "base111",
      headSha: "head222",
    }),
  ).rejects.toThrow(/HTTP 403/u);
});

it("evaluateMergeGroupViaApi 单 PR 队列合规时返回 ok=true", async () => {
  const client = createMockClient([
    {
      match: (u) => u.includes("/compare/base111...head222"),
      body: { total_commits: 1, commits: [{ sha: "ccccccc" }] },
    },
    {
      match: (u) => u.endsWith("/commits/ccccccc/pulls?per_page=100&page=1"),
      body: [{ number: 51 }],
    },
    ...prRoutes({ prNumber: 51, body: "Closes #11", issueNumber: 11 }),
  ]);
  const res = await evaluateMergeGroupViaApi({
    client,
    headRef: "refs/heads/gh-readonly-queue/main/pr-51-head222",
    baseSha: "base111",
    headSha: "head222",
  });
  expect(res.ok).toBe(true);
  expect(res.prNumbers).toEqual([51]);
});

it("evaluateMergeGroupViaApi 多 PR 队列全部合规时返回 ok=true，仅传 headRef 也可校验", async () => {
  const multiClient = createMockClient([
    {
      match: (u) => u.includes("/compare/base111...head222"),
      body: { total_commits: 2, commits: [{ sha: "ccccccc" }, { sha: "ddddddd" }] },
    },
    {
      match: (u) => u.endsWith("/commits/ccccccc/pulls?per_page=100&page=1"),
      body: [{ number: 61 }],
    },
    {
      match: (u) => u.endsWith("/commits/ddddddd/pulls?per_page=100&page=1"),
      body: [{ number: 62 }],
    },
    ...prRoutes({ prNumber: 61, body: "Closes #11", issueNumber: 11 }),
    ...prRoutes({ prNumber: 62, body: "Closes #12", issueNumber: 12 }),
  ]);
  const multiRes = await evaluateMergeGroupViaApi({
    client: multiClient,
    headRef: "refs/heads/gh-readonly-queue/main/pr-62-head222",
    baseSha: "base111",
    headSha: "head222",
  });
  expect(multiRes.ok).toBe(true);
  expect(multiRes.prNumbers).toEqual([61, 62]);

  const headOnlyRes = await evaluateMergeGroupViaApi({
    client: multiClient,
    headRef: "refs/heads/gh-readonly-queue/main/pr-61-head222",
    baseSha: "",
    headSha: "",
  });
  expect(headOnlyRes.ok).toBe(true);
  expect(headOnlyRes.prNumbers).toEqual([61]);
});

it("evaluateMergeGroupViaApi 多 PR 队列中任一 PR 违规即返回 ok=false", async () => {
  const client = createMockClient([
    {
      match: (u) => u.includes("/compare/base111...head222"),
      body: { total_commits: 2, commits: [{ sha: "ccccccc" }, { sha: "ddddddd" }] },
    },
    {
      match: (u) => u.endsWith("/commits/ccccccc/pulls?per_page=100&page=1"),
      body: [{ number: 71 }],
    },
    {
      match: (u) => u.endsWith("/commits/ddddddd/pulls?per_page=100&page=1"),
      body: [{ number: 72 }],
    },
    ...prRoutes({ prNumber: 71, body: "Closes #21", issueNumber: 21 }),
    ...prRoutes({
      prNumber: 72,
      body: "Closes #22",
      issueNumber: 22,
      files: [{ filename: ".github/workflows/ci.yml", status: "modified" }],
    }),
  ]);
  const res = await evaluateMergeGroupViaApi({
    client,
    headRef: "refs/heads/gh-readonly-queue/main/pr-72-head222",
    baseSha: "base111",
    headSha: "head222",
  });
  expect(res.ok).toBe(false);
  expect(res.prNumbers).toEqual([71, 72]);
  expect(res.results.find((r) => r.prNumber === 71)?.evaluation.ok).toBe(true);
  expect(res.results.find((r) => r.prNumber === 72)?.evaluation.ok).toBe(false);
});
