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
  status = 200,
): MockRoute {
  const encoded = encodeURIComponent(branch);
  return {
    match: (u) => u.endsWith(`/rules/branches/${encoded}`),
    body: rules,
    status,
  };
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

it("parseQueueHeadRef 精确解析标准 gh-readonly-queue head_ref（兼容可选 refs/heads/）", () => {
  expect(
    parseQueueHeadRef(
      "refs/heads/gh-readonly-queue/main/pr-751-2222222222222222222222222222222222222222",
      "refs/heads/main",
    ),
  ).toEqual({ branch: "main", prNumber: 751 });

  expect(parseQueueHeadRef("gh-readonly-queue/release/v1/pr-42-abcdef0", "release/v1")).toEqual({
    branch: "release/v1",
    prNumber: 42,
  });

  expect(parseQueueHeadRef("gh-readonly-queue/main/pr-7-abcdef0")).toEqual({
    branch: "main",
    prNumber: 7,
  });
});

it("parseQueueHeadRef 对格式不符、缺少 PR 编号、多 pr-<num> 或分支不一致均 fail-closed 抛错", () => {
  expect(() => parseQueueHeadRef("")).toThrow(/fail-closed/u);
  expect(() => parseQueueHeadRef("refs/heads/main")).toThrow(/fail-closed/u);
  expect(() => parseQueueHeadRef("refs/heads/feat/pr-751-abcdef0")).toThrow(/fail-closed/u);
  expect(() => parseQueueHeadRef("refs/heads/gh-readonly-queue/main/unknown")).toThrow(
    /fail-closed/u,
  );
  expect(() => parseQueueHeadRef("refs/heads/gh-readonly-queue/main/pr-0-abcdef0")).toThrow(
    /fail-closed/u,
  );
  expect(() => parseQueueHeadRef("refs/heads/gh-readonly-queue/main/pr-751-nothex")).toThrow(
    /fail-closed/u,
  );
  expect(() =>
    parseQueueHeadRef("refs/heads/gh-readonly-queue/main/pr-10-abc/pr-11-def"),
  ).toThrow(/多个 pr-<num>/u);
  expect(() =>
    parseQueueHeadRef("refs/heads/gh-readonly-queue/main/pr-10-a1b2-pr-11-c3d4"),
  ).toThrow(/多个 pr-<num>/u);
  expect(() =>
    parseQueueHeadRef("refs/heads/gh-readonly-queue/other/pr-751-abcdef0", "refs/heads/main"),
  ).toThrow(/不一致/u);
});

it("assertMergeQueueAllGreen 仅在存在 merge_queue 且全部为 ALLGREEN 时放行", () => {
  expect(() => {
    assertMergeQueueAllGreen([ALLGREEN_RULE], "main");
  }).not.toThrow();
  expect(() => {
    assertMergeQueueAllGreen([], "main");
  }).toThrow(/未启用 merge_queue/u);
  expect(() => {
    assertMergeQueueAllGreen([{ type: "pull_request" }], "main");
  }).toThrow(/未启用 merge_queue/u);
  expect(() => {
    assertMergeQueueAllGreen([{ type: "merge_queue" }], "main");
  }).toThrow(/ALLGREEN/u);
  expect(() => {
    assertMergeQueueAllGreen(
      [{ type: "merge_queue", parameters: { grouping_strategy: "HEADGREEN" } }],
      "main",
    );
  }).toThrow(/HEADGREEN/u);
  expect(() => {
    assertMergeQueueAllGreen(
      [
        ALLGREEN_RULE,
        { type: "merge_queue", parameters: { grouping_strategy: "HEADGREEN" } },
      ],
      "main",
    );
  }).toThrow(/HEADGREEN/u);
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
    baseRef: "refs/heads/main",
  });
  expect(res.ok).toBe(true);
  expect(res.branch).toBe("main");
  expect(res.prNumbers).toEqual([751]);
  expect(requestedUrls.some((u) => u.includes("/compare/"))).toBe(false);
  expect(requestedUrls.some((u) => u.includes("/commits/"))).toBe(false);
});

it("evaluateMergeGroupViaApi 在规则未启用、HEADGREEN、或 API 错误时 fail-closed 抛错", async () => {
  const emptyRulesClient = createMockClient([branchRulesRoute("main", [])]);
  await expect(
    evaluateMergeGroupViaApi({
      client: emptyRulesClient,
      headRef: "refs/heads/gh-readonly-queue/main/pr-751-abcdef0",
      baseRef: "refs/heads/main",
    }),
  ).rejects.toThrow(/未启用 merge_queue/u);

  const headGreenClient = createMockClient([
    branchRulesRoute("main", [
      { type: "merge_queue", parameters: { grouping_strategy: "HEADGREEN" } },
    ]),
  ]);
  await expect(
    evaluateMergeGroupViaApi({
      client: headGreenClient,
      headRef: "refs/heads/gh-readonly-queue/main/pr-751-abcdef0",
      baseRef: "refs/heads/main",
    }),
  ).rejects.toThrow(/ALLGREEN/u);

  const httpErrorClient = createMockClient([
    branchRulesRoute("main", { message: "Forbidden" }, 403),
  ]);
  await expect(
    evaluateMergeGroupViaApi({
      client: httpErrorClient,
      headRef: "refs/heads/gh-readonly-queue/main/pr-751-abcdef0",
      baseRef: "refs/heads/main",
    }),
  ).rejects.toThrow(/HTTP 403/u);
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
