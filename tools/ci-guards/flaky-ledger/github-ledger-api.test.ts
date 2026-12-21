import { expect, it } from "vitest";
import {
  downloadJobLog,
  listIssueComments,
  listWorkflowRunJobs,
  searchMatchingFlakyIssues,
  type LedgerGitHubClient,
} from "./github-ledger-api.ts";

function makeClient(fetchImpl: NonNullable<LedgerGitHubClient["fetchImpl"]>): LedgerGitHubClient {
  return {
    repo: { owner: "acme-test", repo: "flaky-fixture" },
    token: "secret-token",
    apiBase: "https://api.github.com",
    fetchImpl,
  };
}

it("downloadJobLog 在 302 跳转时剥离 Authorization 头", async () => {
  const seenAuth: (string | null)[] = [];
  const client = makeClient((url, init) => {
    seenAuth.push(new Headers(init?.headers).get("authorization"));
    if (url.endsWith("/actions/jobs/77/logs")) {
      return Promise.resolve(
        new Response(null, { status: 302, headers: { location: "https://logs.example.invalid/job-77.txt" } }),
      );
    }
    return Promise.resolve(new Response("job log body", { status: 200 }));
  });
  expect(await downloadJobLog(client, 77)).toBe("job log body");
  expect(seenAuth).toEqual(["Bearer secret-token", null]);
});

it("downloadJobLog 在重定向循环超跳数时报错", async () => {
  const client = makeClient(() =>
    Promise.resolve(new Response(null, { status: 302, headers: { location: "https://logs.example.invalid/loop" } })),
  );
  await expect(downloadJobLog(client, 78)).rejects.toThrow(/跳转次数超过上限/u);
});

it("downloadJobLog 在缺少 Location 头或遇到非法协议时报错", async () => {
  const missingLocation = makeClient(() => Promise.resolve(new Response(null, { status: 302 })));
  await expect(downloadJobLog(missingLocation, 79)).rejects.toThrow(/缺少 Location/u);

  const badProtocol = makeClient(() =>
    Promise.resolve(new Response(null, { status: 302, headers: { location: "ftp://logs.example.invalid/file" } })),
  );
  await expect(downloadJobLog(badProtocol, 80)).rejects.toThrow(/协议不安全/u);

  const nonLoopbackHttp = makeClient(() =>
    Promise.resolve(new Response(null, { status: 302, headers: { location: "http://logs.example.invalid/file" } })),
  );
  await expect(downloadJobLog(nonLoopbackHttp, 81)).rejects.toThrow(/协议不安全/u);
});

it("listWorkflowRunJobs 支持跨页拉取完整列表", async () => {
  const page1Jobs = [...Array.from({ length: 100 }).keys()].map((i) => ({ id: i + 1, name: `job-${String(i + 1)}`, conclusion: "success" }));
  const page2Jobs = [{ id: 101, name: "test-unit", conclusion: "failure" }];
  const client = makeClient((url) => {
    if (new URL(url).searchParams.get("page") === "1") {
      return Promise.resolve(
        new Response(JSON.stringify({ jobs: page1Jobs }), {
          status: 200,
          headers: { link: '<https://api.github.com/repos/acme-test/flaky-fixture/actions/runs/9/jobs?per_page=100&page=2>; rel="next"' },
        }),
      );
    }
    return Promise.resolve(new Response(JSON.stringify({ jobs: page2Jobs }), { status: 200 }));
  });
  const jobs = await listWorkflowRunJobs(client, 9);
  expect(jobs).toHaveLength(101);
  expect(jobs[100]?.name).toBe("test-unit");
});

it("searchMatchingFlakyIssues 过滤 PR 后仍按原始条数继续翻页", async () => {
  const page1Items = [
    ...[...Array.from({ length: 99 }).keys()].map((i) => ({ number: i + 1, state: "open", title: `PR ${String(i + 1)}`, body: "", pull_request: {} })),
    { number: 200, state: "open", title: "偶发失败：a.test.ts", body: "src/a.test.ts" },
  ];
  const page2Items = [{ number: 201, state: "closed", title: "偶发失败：a.test.ts", body: "src/a.test.ts", closed_at: "2026-11-01T00:00:00.000Z" }];
  let calls = 0;
  const client = makeClient((url) => {
    calls += 1;
    if (new URL(url).searchParams.get("page") === "1") {
      return Promise.resolve(
        new Response(JSON.stringify({ items: page1Items }), {
          status: 200,
          headers: { link: '<https://api.github.com/search/issues?q=foo&per_page=100&page=2>; rel="next"' },
        }),
      );
    }
    return Promise.resolve(new Response(JSON.stringify({ items: page2Items }), { status: 200 }));
  });
  const matched = await searchMatchingFlakyIssues(client, "a.test.ts", "a.test.ts");
  expect(calls).toBe(2);
  expect(matched.map((i) => i.number)).toEqual([201, 200]);
});

it("listIssueComments 拒绝不同源 Link next 并在超过页数上限时抛错", async () => {
  const crossOrigin = makeClient(() =>
    Promise.resolve(
      new Response(JSON.stringify([...Array.from({ length: 100 }).keys()].map((i) => ({ id: i + 1, body: "c" }))), {
        status: 200,
        headers: { link: '<https://evil.example.invalid/comments?page=2>; rel="next"' },
      }),
    ),
  );
  await expect(listIssueComments(crossOrigin, 5)).rejects.toThrow(/不同源分页地址/u);

  let page = 1;
  const endless = makeClient(() => {
    page += 1;
    return Promise.resolve(
      new Response(JSON.stringify([...Array.from({ length: 100 }).keys()].map((i) => ({ id: i + 1, body: "c" }))), {
        status: 200,
        headers: { link: `<https://api.github.com/repos/acme-test/flaky-fixture/issues/5/comments?per_page=100&page=${String(page)}>; rel="next"` },
      }),
    );
  });
  await expect(listIssueComments(endless, 5)).rejects.toThrow(/分页超过上限/u);
});
