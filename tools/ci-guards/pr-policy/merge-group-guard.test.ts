import { expect, it } from "vitest";
import type { GitHubApiClientOptions } from "../github/github-api.ts";
import {
  assertMergeQueueAllGreen,
  evaluateMergeGroupViaApi,
  parseQueueHeadRef,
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

function branchRulesRoute(
  branch: string,
  rules: unknown,
  options?: { readonly page?: number; readonly status?: number },
): MockRoute {
  const encoded = encodeURIComponent(branch);
  const page = options?.page ?? 1;
  return {
    match: (u) => u.endsWith(`/rules/branches/${encoded}?per_page=100&page=${String(page)}`),
    body: rules,
    status: options?.status ?? 200,
  };
}

function fillerRules(count: number): readonly { readonly type: string }[] {
  return Array.from({ length: count }, () => ({ type: "pull_request" }));
}

const ALLGREEN_RULE = {
  type: "merge_queue",
  parameters: {
    merge_method: "REBASE",
    grouping_strategy: "ALLGREEN",
  },
};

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

const MAIN_BASE = "refs/heads/main";
const SAMPLE_HEAD = "refs/heads/gh-readonly-queue/main/pr-751-abcdef0";

it("parseQueueHeadRef 精确解析标准 gh-readonly-queue head_ref（兼容可选 refs/heads/）", () => {
  expect(
    parseQueueHeadRef(
      "refs/heads/gh-readonly-queue/main/pr-751-2222222222222222222222222222222222222222",
      MAIN_BASE,
    ),
  ).toEqual({ branch: "main", prNumber: 751 });
  expect(parseQueueHeadRef("gh-readonly-queue/release/v1/pr-42-abcdef0", "release/v1")).toEqual({
    branch: "release/v1",
    prNumber: 42,
  });
  expect(parseQueueHeadRef("gh-readonly-queue/main/pr-7-abcdef0", MAIN_BASE)).toEqual({
    branch: "main",
    prNumber: 7,
  });
});

it("parseQueueHeadRef 对格式不符、缺少 PR 编号、前导 0、多 pr-<num>、空白 baseRef 或分支不一致均 fail-closed 抛错", () => {
  const invalidCases: readonly [string, string, RegExp][] = [
    ["", MAIN_BASE, /fail-closed/u],
    [MAIN_BASE, MAIN_BASE, /fail-closed/u],
    ["refs/heads/feat/pr-751-abcdef0", MAIN_BASE, /fail-closed/u],
    ["refs/heads/gh-readonly-queue/main/unknown", MAIN_BASE, /fail-closed/u],
    ["refs/heads/gh-readonly-queue/main/pr-0-abcdef0", MAIN_BASE, /fail-closed/u],
    ["refs/heads/gh-readonly-queue/main/pr-0751-abcdef0", MAIN_BASE, /fail-closed/u],
    ["refs/heads/gh-readonly-queue/main/pr-751-nothex", MAIN_BASE, /fail-closed/u],
    ["refs/heads/gh-readonly-queue/main/pr-10-abc/pr-11-def", MAIN_BASE, /多个 pr-<num>/u],
    ["refs/heads/gh-readonly-queue/main/pr-10-a1b2-pr-11-c3d4", MAIN_BASE, /多个 pr-<num>/u],
    ["refs/heads/gh-readonly-queue/other/pr-751-abcdef0", MAIN_BASE, /不一致/u],
    [SAMPLE_HEAD, "", /base_ref 为空/u],
    [SAMPLE_HEAD, "   ", /base_ref 为空/u],
    [SAMPLE_HEAD, "refs/heads/   ", /base_ref 为空/u],
  ];
  for (const [headRef, baseRef, pattern] of invalidCases) {
    expect(() => parseQueueHeadRef(headRef, baseRef)).toThrow(pattern);
  }
});

it("assertMergeQueueAllGreen 仅在存在 merge_queue 且全部为 ALLGREEN 时放行", () => {
  expect(() => { assertMergeQueueAllGreen([ALLGREEN_RULE], "main"); }).not.toThrow();
  const badCases: readonly [readonly { readonly type: string; readonly parameters?: Record<string, unknown> }[], RegExp][] = [
    [[], /未在 Repository Ruleset 中检测到目标分支的 merge_queue 规则/u],
    [[{ type: "pull_request" }], /经典分支保护里的队列设置无法通过该接口校验/u],
    [[{ type: "merge_queue" }], /ALLGREEN/u],
    [[{ type: "merge_queue", parameters: { grouping_strategy: "HEADGREEN" } }], /HEADGREEN/u],
    [[ALLGREEN_RULE, { type: "merge_queue", parameters: { grouping_strategy: "HEADGREEN" } }], /HEADGREEN/u],
  ];
  for (const [rules, pattern] of badCases) {
    expect(() => { assertMergeQueueAllGreen(rules, "main"); }).toThrow(pattern);
  }
});

it("evaluateMergeGroupViaApi 在 ALLGREEN 且单 PR 合规时返回 ok=true，不调用 compare 或 commits/pulls", async () => {
  const requestedUrls: string[] = [];
  const baseClient = createMockClient([
    branchRulesRoute("main", [ALLGREEN_RULE]),
    ...prRoutes({ prNumber: 751, body: "Closes #751", issueNumber: 751 }),
  ]);
  const client: GitHubApiClientOptions = {
    ...baseClient,
    fetchImpl: (url, init) => {
      requestedUrls.push(url);
      return (baseClient.fetchImpl ?? fetch)(url, init);
    },
  };

  const res = await evaluateMergeGroupViaApi({
    client,
    headRef: "refs/heads/gh-readonly-queue/main/pr-751-2222222222222222222222222222222222222222",
    baseRef: MAIN_BASE,
  });
  expect(res.ok).toBe(true);
  expect(res.branch).toBe("main");
  expect(res.prNumbers).toEqual([751]);
  expect(requestedUrls.some((u) => u.includes("/compare/"))).toBe(false);
  expect(requestedUrls.some((u) => u.includes("/commits/"))).toBe(false);
});

it("evaluateMergeGroupViaApi 在规则未启用、HEADGREEN、响应异常、空白 baseRef 或 API 错误时 fail-closed 抛错", async () => {
  const rejectCases: readonly [readonly MockRoute[], string, RegExp | undefined][] = [
    [[branchRulesRoute("main", [])], MAIN_BASE, /未在 Repository Ruleset 中检测到目标分支的 merge_queue 规则/u],
    [[branchRulesRoute("main", [])], "   ", /base_ref 为空/u],
    [[branchRulesRoute("main", [{ type: "merge_queue", parameters: { grouping_strategy: "HEADGREEN" } }])], MAIN_BASE, /ALLGREEN/u],
    [[branchRulesRoute("main", { rules: [ALLGREEN_RULE] })], MAIN_BASE, undefined],
    [[branchRulesRoute("main", [{ type: "merge_queue", parameters: null }])], MAIN_BASE, undefined],
    [[branchRulesRoute("main", { message: "Forbidden" }, { status: 403 })], MAIN_BASE, /HTTP 403/u],
  ];
  for (const [routes, baseRef, pattern] of rejectCases) {
    const assertion = expect(
      evaluateMergeGroupViaApi({ client: createMockClient(routes), headRef: SAMPLE_HEAD, baseRef }),
    ).rejects;
    await (pattern !== undefined ? assertion.toThrow(pattern) : assertion.toThrow());
  }
});

it("evaluateMergeGroupViaApi 对 /rules/branches 分页读全，并在超过分页上限时 fail-closed 报错", async () => {
  const twoPagePassClient = createMockClient([
    branchRulesRoute("main", fillerRules(100), { page: 1 }),
    branchRulesRoute("main", [ALLGREEN_RULE], { page: 2 }),
    ...prRoutes({ prNumber: 751, body: "Closes #751", issueNumber: 751 }),
  ]);
  const passRes = await evaluateMergeGroupViaApi({ client: twoPagePassClient, headRef: SAMPLE_HEAD, baseRef: MAIN_BASE });
  expect(passRes.ok).toBe(true);

  const twoPageHeadGreenClient = createMockClient([
    branchRulesRoute("main", [ALLGREEN_RULE, ...fillerRules(99)], { page: 1 }),
    branchRulesRoute("main", [{ type: "merge_queue", parameters: { grouping_strategy: "HEADGREEN" } }], { page: 2 }),
  ]);
  await expect(
    evaluateMergeGroupViaApi({ client: twoPageHeadGreenClient, headRef: SAMPLE_HEAD, baseRef: MAIN_BASE }),
  ).rejects.toThrow(/HEADGREEN/u);

  const overflowRoutes: MockRoute[] = [];
  for (let page = 1; page <= 10; page += 1) {
    overflowRoutes.push(
      branchRulesRoute("main", page === 1 ? [ALLGREEN_RULE, ...fillerRules(99)] : fillerRules(100), { page }),
    );
  }
  await expect(
    evaluateMergeGroupViaApi({ client: createMockClient(overflowRoutes), headRef: SAMPLE_HEAD, baseRef: MAIN_BASE }),
  ).rejects.toThrow(/分页上限/u);
});

it("evaluateMergeGroupViaApi 在单 PR 自身违反防改松策略时返回 ok=false", async () => {
  const client = createMockClient([
    branchRulesRoute("main", [ALLGREEN_RULE]),
    ...prRoutes({
      prNumber: 752,
      body: "Closes #22",
      issueNumber: 22,
      files: [{ filename: ".github/workflows/ci.yml", status: "modified" }],
    }),
  ]);
  const res = await evaluateMergeGroupViaApi({
    client,
    headRef: "refs/heads/gh-readonly-queue/main/pr-752-abcdef0",
    baseRef: "refs/heads/main",
  });
  expect(res.ok).toBe(false);
  expect(res.prNumbers).toEqual([752]);
  expect(res.results[0]?.evaluation.ok).toBe(false);
});
