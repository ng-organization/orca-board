import { describe, expect, it } from "vitest";
import { syncPrEditToCi } from "./check-pr-edit-sync.ts";
import {
  FakeGitHub,
  LABEL_AT_MS,
  PR,
  iso,
  makeRun,
} from "./fake-github-actions-test-fixture.ts";
import type { GitHubApiClientOptions } from "./github-api.ts";

const REPO = { owner: "o", repo: "r" } as const;
const HEAD_SHA = "aaaaaaa1";
const EDITED_AT = iso(LABEL_AT_MS);

function waitFor(github: FakeGitHub) {
  return { now: github.now, sleep: github.sleep };
}

function normalCiJobs(): readonly unknown[] {
  return [
    { id: 1, name: "pr-guard", status: "completed", conclusion: "success", steps: [] },
    {
      id: 2,
      name: "static",
      status: "completed",
      conclusion: "success",
      steps: [
        {
          name: "Evaluate PR linked issues and protected files",
          status: "completed",
          conclusion: "success",
        },
        {
          name: "Apply base branch check configs and tools for normal PR",
          status: "completed",
          conclusion: "success",
        },
      ],
    },
    { id: 3, name: "bug-regression", status: "completed", conclusion: "skipped", steps: [] },
  ];
}

function makePrEditClient(params: {
  readonly github: FakeGitHub;
  readonly currentBody: string;
  readonly issues: Readonly<Record<number, readonly string[]>>;
}): {
  readonly client: GitHubApiClientOptions;
  readonly fetchedIssues: number[];
} {
  const fetchedIssues: number[] = [];
  const json = (body: unknown): Response =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  const client: GitHubApiClientOptions = {
    repo: REPO,
    token: "test-token",
    fetchImpl: (url, init) => {
      const path = new URL(url).pathname.replace(/^\/repos\/[^/]+\/[^/]+/u, "");
      if (path === `/pulls/${String(PR)}`) {
        return Promise.resolve(
          json({
            number: PR,
            body: params.currentBody,
            merged: false,
            state: "open",
            draft: false,
            changed_files: 1,
            base: { sha: "1111111", ref: "main" },
            head: { sha: HEAD_SHA, ref: "feat/1606" },
          }),
        );
      }
      if (path === `/pulls/${String(PR)}/files`) {
        return Promise.resolve(
          json([{ filename: "apps/server/src/example.ts", status: "modified" }]),
        );
      }
      if (/^\/actions\/runs\/\d+\/jobs$/u.test(path)) {
        const jobs = normalCiJobs();
        return Promise.resolve(json({ total_count: jobs.length, jobs }));
      }
      const issueMatch = /^\/issues\/(\d+)$/u.exec(path);
      if (issueMatch?.[1] !== undefined) {
        const num = Number(issueMatch[1]);
        fetchedIssues.push(num);
        const labels = params.issues[num];
        if (labels === undefined) {
          return Promise.resolve(new Response(JSON.stringify({ message: "Not Found" }), { status: 404 }));
        }
        return Promise.resolve(
          json({
            number: num,
            state: "open",
            title: `工单 ${String(num)}`,
            labels: labels.map((name) => ({ name })),
          }),
        );
      }
      return params.github.fetchImpl(url, init);
    },
  };
  return { client, fetchedIssues };
}

describe("syncPrEditToCi", () => {
  it("仅改标题时不查工单、不触发重跑", async () => {
    const github = new FakeGitHub(makeRun({ id: 3001, workflow: "ci.yml" }));
    const { client, fetchedIssues } = makePrEditClient({
      github,
      currentBody: "Closes #10",
      issues: { 10: ["ready-for-agent"] },
    });

    const outcome = await syncPrEditToCi({
      client,
      prNumber: PR,
      editedAt: EDITED_AT,
      hasBodyChange: false,
      waitOptions: waitFor(github),
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.shouldRerun).toBe(false);
    expect(outcome.triggeredRunIds).toEqual([]);
    expect(fetchedIssues).toEqual([]);
    expect(github.requests).toEqual([]);
  });

  it("只改正文错别字、关联工单未变时不触发重跑", async () => {
    const github = new FakeGitHub(makeRun({ id: 3002, workflow: "ci.yml" }));
    const { client } = makePrEditClient({
      github,
      currentBody: "修好了拼写\nCloses #10",
      issues: { 10: ["ready-for-agent"] },
    });

    const outcome = await syncPrEditToCi({
      client,
      prNumber: PR,
      editedAt: EDITED_AT,
      hasBodyChange: true,
      waitOptions: waitFor(github),
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.shouldRerun).toBe(false);
    expect(github.requests).toEqual([]);
  });

  it("关联工单从普通单换成另一张普通单时不触发重跑", async () => {
    const github = new FakeGitHub(makeRun({ id: 3003, workflow: "ci.yml" }));
    const { client } = makePrEditClient({
      github,
      currentBody: "Closes #11",
      issues: { 10: ["ready-for-agent"], 11: ["ready-for-agent"] },
    });

    const outcome = await syncPrEditToCi({
      client,
      prNumber: PR,
      editedAt: EDITED_AT,
      hasBodyChange: true,
      waitOptions: waitFor(github),
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.shouldRerun).toBe(false);
    expect(github.requests).toEqual([]);
  });

  it("关联工单从普通单换成 bug 单时只重跑 ci.yml，不碰 pr-policy-guard.yml", async () => {
    const ciRun = makeRun({ id: 3004, workflow: "ci.yml" });
    const guardRun = makeRun({ id: 3005, workflow: "pr-policy-guard.yml" });
    const github = new FakeGitHub(ciRun, guardRun);
    const { client } = makePrEditClient({
      github,
      currentBody: "Closes #12",
      issues: { 10: ["ready-for-agent"], 12: ["bug"] },
    });

    const outcome = await syncPrEditToCi({
      client,
      prNumber: PR,
      editedAt: EDITED_AT,
      hasBodyChange: true,
      waitOptions: waitFor(github),
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.shouldRerun).toBe(true);
    expect(outcome.triggeredRunIds).toEqual([3004]);
  });

  it("关联工单从普通单换成 check-adjustment 单时触发重跑", async () => {
    const ciRun = makeRun({ id: 3006, workflow: "ci.yml" });
    const github = new FakeGitHub(ciRun);
    const { client } = makePrEditClient({
      github,
      currentBody: "Closes #13",
      issues: { 10: ["ready-for-agent"], 13: ["check-adjustment"] },
    });

    const outcome = await syncPrEditToCi({
      client,
      prNumber: PR,
      editedAt: EDITED_AT,
      hasBodyChange: true,
      waitOptions: waitFor(github),
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.shouldRerun).toBe(true);
    expect(outcome.triggeredRunIds).toEqual([3006]);
  });

  it("重跑被拒时报错并在 PR 上留言附带 gh run rerun 命令", async () => {
    const ciRun = makeRun({ id: 3007, workflow: "ci.yml" });
    const github = new FakeGitHub(ciRun);
    github.refuseRerun = true;
    const { client } = makePrEditClient({
      github,
      currentBody: "Closes #12",
      issues: { 10: ["ready-for-agent"], 12: ["bug"] },
    });

    const outcome = await syncPrEditToCi({
      client,
      prNumber: PR,
      editedAt: EDITED_AT,
      hasBodyChange: true,
      waitOptions: waitFor(github),
    });

    expect(outcome.ok).toBe(false);
    expect(github.comments).toHaveLength(1);
    expect(github.comments[0]?.target).toBe(PR);
    expect(github.comments[0]?.body).toContain("gh run rerun 3007");
  });

  it("最新一遍 ci.yml 已 completed 但任务清单缺 static 时，不等待直接按安全默认重跑", async () => {
    const ciRun = makeRun({ id: 3008, workflow: "ci.yml", status: "completed", conclusion: "success" });
    const github = new FakeGitHub(ciRun);
    const { client: baseClient } = makePrEditClient({
      github,
      currentBody: "Closes #12",
      issues: { 10: ["ready-for-agent"], 12: ["bug"] },
    });
    const client: GitHubApiClientOptions = {
      ...baseClient,
      fetchImpl: (url, init) => {
        const path = new URL(url).pathname.replace(/^\/repos\/[^/]+\/[^/]+/u, "");
        if (/^\/actions\/runs\/\d+\/jobs$/u.test(path)) {
          const jobs = [
            { id: 1, name: "pr-guard", status: "completed", conclusion: "success", steps: [] },
            { id: 2, name: "bug-regression", status: "completed", conclusion: "skipped", steps: [] },
          ];
          return Promise.resolve(
            new Response(JSON.stringify({ total_count: jobs.length, jobs }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
          );
        }
        return baseClient.fetchImpl?.(url, init) ?? github.fetchImpl(url, init);
      },
    };
    const sleepCalls: number[] = [];
    const outcome = await syncPrEditToCi({
      client,
      prNumber: PR,
      editedAt: EDITED_AT,
      hasBodyChange: true,
      waitOptions: {
        now: github.now,
        sleep: async (ms) => {
          sleepCalls.push(ms);
          await github.sleep(ms);
        },
      },
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.shouldRerun).toBe(true);
    expect(outcome.triggeredRunIds).toEqual([3008]);
    expect(sleepCalls).toEqual([]);
  });
});
