import { expect, it } from "vitest";
import { syncIssueLabelChangeToOpenPrs } from "./check-issue-label-sync.ts";
import {
  fetchCompareMergeBase,
  fetchFileContentAtRef,
  fetchIssueDetails,
  fetchPullRequestDetails,
  fetchPullRequestFiles,
  type GitHubApiClientOptions,
} from "./github-api.ts";

const LABEL_CHANGE = { issueNumber: 48, labelChangedAt: "2026-12-23T00:00:00Z" } as const;
const REPO = { owner: "ng-technology-llc", repo: "orca-board" } as const;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createPrMockClient(): GitHubApiClientOptions {
  const b64Pkg = Buffer.from('{"name":"@orca-board/server"}', "utf8").toString("base64");
  const routes: readonly { readonly match: (url: string) => boolean; readonly body: unknown; readonly status?: number }[] = [
    {
      match: (u) => u.endsWith("/pulls/88"),
      body: { number: 88, body: "Closes #55", merged: false, changed_files: 2, base: { sha: "1111111", ref: "main" }, head: { sha: "2222222", ref: "feat/55" } },
    },
    {
      match: (u) => u.endsWith("/pulls/88/files?per_page=100&page=1"),
      body: [
        { filename: "apps/server/package.json", status: "modified" },
        { filename: "apps/server/src/moved.ts", previous_filename: "eslint.config.ts", status: "renamed" },
      ],
    },
    {
      match: (u) => u.endsWith("/issues/55"),
      body: { number: 55, state: "open", title: "后台服务", labels: [{ name: "ready-for-agent" }] },
    },
    {
      match: (u) => u.endsWith("/issues/404"),
      body: { message: "Not Found" },
      status: 404,
    },
    {
      match: (u) => u.endsWith("/issues/88"),
      body: { number: 88, state: "open", title: "这是一个 PR", labels: [], pull_request: {} },
    },
    {
      match: (u) => u.includes("/compare/1111111...2222222"),
      body: { merge_base_commit: { sha: "0000000" } },
    },
    {
      match: (u) => u.includes("/contents/apps/server/package.json?ref=0000000"),
      body: { type: "file", encoding: "base64", content: b64Pkg },
    },
  ];
  return {
    repo: REPO,
    token: "test-token",
    fetchImpl: (url) => {
      const hit = routes.find((r) => r.match(url));
      return Promise.resolve(
        hit !== undefined
          ? jsonResponse(hit.body, hit.status ?? 200)
          : jsonResponse({ message: "Unexpected URL" }, 404),
      );
    },
  };
}

it("fetchPullRequestDetails 与 fetchPullRequestFiles 正确解析改名两端、merge-base 与文件内容", async () => {
  const client = createPrMockClient();
  const pr = await fetchPullRequestDetails(client, 88);
  expect(pr.body).toBe("Closes #55");
  expect(pr.baseSha).toBe("1111111");

  const files = await fetchPullRequestFiles(client, 88, pr.changedFilesCount);
  expect(files.changedFiles.map((f) => `${f.status}:${f.path}`)).toEqual([
    "modified:apps/server/package.json",
    "deleted:eslint.config.ts",
    "added:apps/server/src/moved.ts",
  ]);
  expect(files.packageJsonRefMap.get("apps/server/package.json")).toEqual({
    basePath: "apps/server/package.json",
    headPath: "apps/server/package.json",
  });
  expect(await fetchCompareMergeBase(client, "1111111", "2222222")).toBe("0000000");
  expect(
    await fetchFileContentAtRef(client, "apps/server/package.json", "0000000"),
  ).toBe('{"name":"@orca-board/server"}');
});

it("fetchIssueDetails 准确区分正常工单、不存在工单与 Pull Request", async () => {
  const client = createPrMockClient();
  expect(await fetchIssueDetails(client, 55)).toEqual({
    kind: "issue",
    number: 55,
    state: "open",
    title: "后台服务",
    labels: ["ready-for-agent"],
  });
  expect(await fetchIssueDetails(client, 404)).toEqual({
    kind: "not_found",
    number: 404,
  });
  expect((await fetchIssueDetails(client, 88)).kind).toBe("pull_request");
});

/** 复查 PR 与运行、强制取消、留言这几种后续请求。 */
function labelSyncFollowUpResponse(url: string, method: string): Response {
  if (method === "GET" && url.endsWith("/pulls/91")) {
    return jsonResponse({ number: 91, body: "Closes #48", base: { sha: "1111111", ref: "main" }, head: { sha: "aaaaaaa", ref: "feat/48" } });
  }
  if (method === "GET" && url.endsWith("/actions/runs/1005")) {
    return jsonResponse({ id: 1005, name: "ci", path: ".github/workflows/ci.yml", event: "pull_request", status: "completed", head_sha: "aaaaaaa" });
  }
  if (method === "POST" && url.endsWith("/actions/runs/1006/force-cancel")) {
    return new Response("", { status: 202 });
  }
  if (method === "POST" && url.endsWith("/issues/91/comments")) {
    return jsonResponse({ id: 1 }, 201);
  }
  return jsonResponse({ message: "Unexpected" }, 500);
}

function createLabelSyncMockClient(params: {
  readonly cancelCalls: string[];
  readonly rerunCalls: string[];
  readonly run1006Statuses: readonly string[];
  readonly rerun1005Status?: number;
}): GitHubApiClientOptions {
  let pollIdx = 0;
  return {
    repo: REPO,
    token: "test-token",
    fetchImpl: (url, init) => {
      if (url.includes("/pulls?state=open")) {
        return Promise.resolve(
          jsonResponse([
            { number: 91, body: "Closes #48", head: { sha: "aaaaaaa" } },
            { number: 92, body: "Closes #55", head: { sha: "bbbbbbb" } },
          ]),
        );
      }
      if (url.includes("/actions/runs?head_sha=aaaaaaa")) {
        return Promise.resolve(
          jsonResponse({
            workflow_runs: [
              { id: 1001, name: "ci", path: ".github/workflows/ci.yml", event: "pull_request", status: "completed", head_sha: "aaaaaaa" },
              { id: 1005, name: "ci", path: ".github/workflows/ci.yml", event: "pull_request", status: "completed", head_sha: "aaaaaaa" },
              { id: 1006, name: "pr-policy-guard", path: ".github/workflows/pr-policy-guard.yml", event: "pull_request_target", status: "in_progress", head_sha: "aaaaaaa" },
            ],
          }),
        );
      }
      if (init?.method === "POST" && url.endsWith("/actions/runs/1006/cancel")) {
        params.cancelCalls.push(url);
        return Promise.resolve(new Response("", { status: 202 }));
      }
      if (url.endsWith("/actions/runs/1006")) {
        const status = params.run1006Statuses[Math.min(pollIdx, params.run1006Statuses.length - 1)] ?? "in_progress";
        pollIdx += 1;
        return Promise.resolve(
          jsonResponse({ id: 1006, name: "pr-policy-guard", path: ".github/workflows/pr-policy-guard.yml", event: "pull_request_target", status, head_sha: "aaaaaaa" }),
        );
      }
      if (init?.method === "POST" && url.endsWith("/actions/runs/1005/rerun")) {
        params.rerunCalls.push(url);
        return Promise.resolve(new Response("", { status: params.rerun1005Status ?? 201 }));
      }
      if (init?.method === "POST" && url.endsWith("/actions/runs/1006/rerun")) {
        params.rerunCalls.push(url);
        return Promise.resolve(new Response("", { status: 201 }));
      }
      return Promise.resolve(labelSyncFollowUpResponse(url, init?.method ?? "GET"));
    },
  };
}

it("syncIssueLabelChangeToOpenPrs 取消并等待在途工作流完成后重跑，忽略无关标签", async () => {
  const cancelCalls: string[] = [];
  const rerunCalls: string[] = [];
  let clock = 0;
  const waitOptions = {
    pollIntervalMs: 1_000,
    timeoutMs: 10_000,
    now: (): number => clock,
    sleep: (ms: number): Promise<void> => {
      clock += ms;
      return Promise.resolve();
    },
  };
  const client = createLabelSyncMockClient({
    cancelCalls,
    rerunCalls,
    run1006Statuses: ["in_progress", "completed"],
  });

  const ignored = await syncIssueLabelChangeToOpenPrs({
    client,
    ...LABEL_CHANGE,
    labelName: "documentation",
    waitOptions,
  });
  expect(ignored.ok).toBe(true);
  expect(ignored.matchedPrNumbers).toEqual([]);

  const synced = await syncIssueLabelChangeToOpenPrs({
    client,
    ...LABEL_CHANGE,
    labelName: "bug",
    waitOptions,
  });
  expect(synced.ok).toBe(true);
  expect(synced.matchedPrNumbers).toEqual([91]);
  expect(synced.triggeredRunIds).toEqual([1005, 1006]);
  expect(cancelCalls).toHaveLength(1);
  expect(rerunCalls).toHaveLength(2);
});

it("syncIssueLabelChangeToOpenPrs 在重跑失败或在途等待超时时返回 ok: false", async () => {
  let clock = 0;
  const waitOptions = {
    pollIntervalMs: 5_000,
    timeoutMs: 5_000,
    now: (): number => clock,
    sleep: (ms: number): Promise<void> => {
      clock += ms;
      return Promise.resolve();
    },
  };
  const client = createLabelSyncMockClient({
    cancelCalls: [],
    rerunCalls: [],
    run1006Statuses: ["in_progress", "in_progress", "in_progress"],
    rerun1005Status: 500,
  });

  const failed = await syncIssueLabelChangeToOpenPrs({
    client,
    ...LABEL_CHANGE,
    labelName: "check-adjustment",
    waitOptions,
  });
  expect(failed.ok).toBe(false);
  expect(failed.errors.some((e) => e.includes("HTTP 500"))).toBe(true);
  expect(failed.errors.some((e) => e.includes("超时"))).toBe(true);
});
