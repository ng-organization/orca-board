/** 标签变动以后重跑检查：留言不刷屏、说实话，等待不超时，中途有请求失败时怎么办。 */
import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import {
  FakeGitHub,
  LABEL_AT_MS,
  PR,
  iso,
  makeRun,
} from "./fake-github-actions-test-fixture.ts";
import { serverError, sync, type Intercept } from "./label-sync-test-fixture.ts";
import { createWaitPlan } from "./rerun-after-label-change.ts";

const MINUTE_MS = 60_000;
const NEVER_ENDS = { cancel: null, force: null } as const;

/** 让假 GitHub 能读回已有的留言。 */
function serveComments(github: FakeGitHub, login = "github-actions[bot]"): Intercept {
  return (method, path) =>
    method === "GET" && path === `/issues/${String(PR)}/comments`
      ? new Response(
          JSON.stringify(github.comments.map((comment) => ({ body: comment.body, user: { login } }))),
        )
      : null;
}

it("同一遍没重跑成的只留言一次；它又跑了一次还是没重跑成，才再留一条", async () => {
  const run = makeRun({ id: 1001, workflow: "ci.yml" });
  const github = new FakeGitHub(run);
  github.refuseRerun = true;
  const intercept = serveComments(github);

  expect((await sync(github, { intercept })).ok).toBe(false);
  expect((await sync(github, { intercept })).ok).toBe(false);
  expect(github.comments).toHaveLength(1);

  run.attempt = 2;
  expect((await sync(github, { intercept })).ok).toBe(false);
  expect(github.comments).toHaveLength(2);
});

it("别人贴了同样的隐藏记号，不能让提醒不出现", async () => {
  const github = new FakeGitHub(makeRun({ id: 1001, workflow: "ci.yml" }));
  github.refuseRerun = true;
  const intercept = serveComments(github, "someone-else");

  await sync(github, { intercept });
  await sync(github, { intercept });

  expect(github.comments).toHaveLength(2);
});

it("两遍都不结束：同时等，合成一条留言，两遍怎么重跑都写到", async () => {
  const github = new FakeGitHub(
    makeRun({ id: 1001, workflow: "ci.yml", endsAfterMs: NEVER_ENDS }),
    makeRun({ id: 1002, workflow: "pr-policy-guard.yml", endsAfterMs: NEVER_ENDS }),
  );
  const startedAtMs = github.now();

  const outcome = await sync(github);

  expect(outcome.errors).toHaveLength(2);
  expect(github.now() - startedAtMs).toBeLessThan(8 * MINUTE_MS);
  expect(github.comments).toHaveLength(1);
  expect(github.comments[0]?.body).toContain("gh run rerun 1001");
  expect(github.comments[0]?.body).toContain("gh run rerun 1002");
});

it("每段等得再久，也在总时限前停下来留言；总时限比工作流的时限至少短 5 分钟", async () => {
  const github = new FakeGitHub(makeRun({ id: 1001, workflow: "ci.yml", endsAfterMs: NEVER_ENDS }));
  const startedAtMs = github.now();
  const totalWaitMs = createWaitPlan({ now: () => 0 }).deadlineMs;

  await sync(github, { wait: { timeoutMs: 60 * MINUTE_MS } });

  expect(github.now() - startedAtMs).toBeLessThanOrEqual(totalWaitMs);
  expect(github.comments).toHaveLength(1);

  const file = new URL("../../../.github/workflows/sync-issue-label-ci.yml", import.meta.url);
  const workflow = z
    .object({ jobs: z.object({ "sync-label": z.object({ "timeout-minutes": z.number() }) }) })
    .parse(parseYaml(await readFile(file, "utf8")));
  const jobLimitMs = workflow.jobs["sync-label"]["timeout-minutes"] * MINUTE_MS;
  expect(jobLimitMs - totalWaitMs).toBeGreaterThanOrEqual(5 * MINUTE_MS);
});

it("等结束时偶尔一次没查到，接着等，照样重跑", async () => {
  const run = makeRun({ id: 1001, workflow: "ci.yml" });
  const github = new FakeGitHub(run);
  let failuresLeft = 1;

  const outcome = await sync(github, {
    intercept: (method, path) => {
      if (method !== "GET" || path !== "/actions/runs/1001" || failuresLeft === 0) return null;
      failuresLeft -= 1;
      return serverError();
    },
  });

  expect(failuresLeft).toBe(0);
  expect(outcome.errors).toEqual([]);
  expect(run).toMatchObject({ status: "in_progress", attempt: 2 });
  expect(github.actionsOn(run)).toEqual(["cancel", "rerun"]);
  expect(github.comments).toEqual([]);
});

it("查不到 PR 现在的头提交：不冒险重跑，留言让人来", async () => {
  const run = makeRun({ id: 1001, workflow: "ci.yml" });
  const github = new FakeGitHub(run);

  const outcome = await sync(github, {
    intercept: (method, path) =>
      method === "GET" && path === `/pulls/${String(PR)}` ? serverError() : null,
  });

  expect(outcome.ok).toBe(false);
  expect(github.actionsOn(run)).not.toContain("rerun");
  expect(github.comments[0]?.body).toContain("gh run rerun 1001");
});

it("查不到有哪些检查：什么都不取消，在 PR 上说清怎么找、怎么重跑", async () => {
  const github = new FakeGitHub(makeRun({ id: 1001, workflow: "ci.yml" }));

  const outcome = await sync(github, {
    intercept: (method, path) =>
      method === "GET" && path === "/actions/runs" ? serverError() : null,
  });

  expect(outcome.errors.join("\n")).toContain("HTTP 502（Server Error）");
  expect(github.requests).toEqual([]);
  expect(github.comments).toHaveLength(1);
  expect(github.comments[0]?.body).toContain(`gh run list --commit ${github.headSha}`);
});

it("本来就跑完的那遍重跑被拒：留言不谎称它被取消了", async () => {
  const github = new FakeGitHub(makeRun({ id: 1001, workflow: "ci.yml", status: "completed" }));
  github.refuseRerun = true;

  await sync(github);

  expect(github.comments).toHaveLength(1);
  expect(github.comments[0]?.body).toContain("gh run rerun 1001");
  expect(github.comments[0]?.body).not.toContain("取消");
});

it.each([
  { name: "偶尔一次", failures: 1, status: "fulfilled", expectedCalls: 2 },
  { name: "一直", failures: 9, status: "rejected", expectedCalls: 3 },
])("列 PR $name 失败：隔几秒再试，一直不行才报错", async ({ failures, status, expectedCalls }) => {
  const github = new FakeGitHub(makeRun({ id: 1001, workflow: "ci.yml" }));
  let calls = 0;
  const attempt = sync(github, {
    intercept: (method, path) => {
      if (method !== "GET" || path !== "/pulls") return null;
      calls += 1;
      return calls <= failures ? serverError() : null;
    },
  });

  const [settled] = await Promise.allSettled([attempt]);
  expect(settled.status).toBe(status);
  expect(calls).toBe(expectedCalls);
});

it.each([
  { name: "检查查得到", listFails: false, actions: ["cancel"] },
  { name: "检查也查不到", listFails: true, actions: [] },
])("PR 中途关掉、$name：不重跑、不留言", async ({ listFails, actions }) => {
  const run = makeRun({ id: 1001, workflow: "ci.yml" });
  const github = new FakeGitHub(run);
  const closed = { number: PR, body: "", state: "closed", base: { sha: "0000000", ref: "main" }, head: { sha: github.headSha, ref: "x" } };

  const outcome = await sync(github, {
    intercept: (method, path) => {
      if (listFails && path === "/actions/runs") return serverError();
      const readsPr = method === "GET" && path === `/pulls/${String(PR)}`;
      return readsPr ? new Response(JSON.stringify(closed)) : null;
    },
  });

  expect(outcome.ok).toBe(true);
  expect(github.actionsOn(run)).toEqual(actions);
  expect(github.comments).toEqual([]);
});

it("留言照实写：没取消到、自己跑完的不说被取消；检查名不用 PR 作者能改的 name", async () => {
  const run = makeRun({ id: 1001, workflow: "ci.yml", endsAfterMs: NEVER_ENDS });
  const github = new FakeGitHub(run);
  github.refuseRerun = true;
  github.onRequest.cancel = (): void => {
    Object.assign(run, { status: "completed", conclusion: "success" });
  };
  const renamed: Intercept = (method, path) => {
    if (method !== "GET" || path !== "/actions/runs") return null;
    const fields = {
      id: run.id,
      name: "@someone",
      path: ".github/workflows/ci.yml",
      event: "pull_request",
      status: run.status,
      conclusion: run.conclusion,
      head_sha: run.sha,
      run_started_at: iso(LABEL_AT_MS - MINUTE_MS),
    };
    return new Response(JSON.stringify({ workflow_runs: [fields] }));
  };

  await sync(github, { intercept: renamed });

  expect(github.comments).toHaveLength(1);
  expect(github.comments[0]?.body).toContain("**ci**");
  expect(github.comments[0]?.body).not.toContain("@someone");
  expect(github.comments[0]?.body).not.toContain("取消");
});
