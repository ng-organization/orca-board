import { describe, expect, it } from "vitest";
import type { LinkedIssueRecord } from "../pr-policy/policy.ts";
import {
  classifyLinkedIssueKinds,
  didLinkedIssueKindsChange,
  syncPrEditToCi,
} from "./check-pr-edit-sync.ts";
import {
  FakeGitHub,
  PR,
  makeRun,
} from "./fake-github-actions-test-fixture.ts";
import type { GitHubApiClientOptions } from "./github-api.ts";

const REPO = { owner: "o", repo: "r" } as const;
const HEAD_SHA = "aaaaaaa1";
const EDITED_AT = "2026-12-25T00:05:00Z";

function waitFor(github: FakeGitHub) {
  return { now: github.now, sleep: github.sleep };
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
      if (url.endsWith(`/pulls/${String(PR)}`)) {
        return Promise.resolve(
          json({
            number: PR,
            body: params.currentBody,
            merged: false,
            state: "open",
            base: { sha: "1111111", ref: "main" },
            head: { sha: HEAD_SHA, ref: "feat/1606" },
          }),
        );
      }
      const issueMatch = /\/issues\/(\d+)$/u.exec(url);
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

function issue(number: number, labels: readonly string[]): LinkedIssueRecord {
  return { kind: "issue", number, state: "open", title: `工单 ${String(number)}`, labels };
}

describe("classifyLinkedIssueKinds / didLinkedIssueKindsChange", () => {
  it("正确识别普通单、bug 单、check-adjustment 单及组合", () => {
    expect(classifyLinkedIssueKinds([issue(1, ["ready-for-agent"])])).toEqual({
      isBug: false,
      isCheckAdjustment: false,
    });
    expect(classifyLinkedIssueKinds([issue(2, ["bug"])])).toEqual({
      isBug: true,
      isCheckAdjustment: false,
    });
    expect(classifyLinkedIssueKinds([issue(3, ["check-adjustment"])])).toEqual({
      isBug: false,
      isCheckAdjustment: true,
    });
    expect(classifyLinkedIssueKinds([issue(2, ["bug"]), issue(3, ["check-adjustment"])])).toEqual({
      isBug: true,
      isCheckAdjustment: true,
    });
    expect(classifyLinkedIssueKinds([{ kind: "not_found", number: 99 }])).toEqual({
      isBug: false,
      isCheckAdjustment: false,
    });
  });

  it("只在 isBug 或 isCheckAdjustment 变化时返回 true", () => {
    const normal = { isBug: false, isCheckAdjustment: false };
    const bug = { isBug: true, isCheckAdjustment: false };
    const adjustment = { isBug: false, isCheckAdjustment: true };
    expect(didLinkedIssueKindsChange(normal, normal)).toBe(false);
    expect(didLinkedIssueKindsChange(normal, bug)).toBe(true);
    expect(didLinkedIssueKindsChange(bug, normal)).toBe(true);
    expect(didLinkedIssueKindsChange(normal, adjustment)).toBe(true);
    expect(didLinkedIssueKindsChange(adjustment, normal)).toBe(true);
    expect(didLinkedIssueKindsChange(bug, adjustment)).toBe(true);
  });
});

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
      previousBody: "",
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
    const { client, fetchedIssues } = makePrEditClient({
      github,
      currentBody: "修好了拼写\nCloses #10",
      issues: { 10: ["ready-for-agent"] },
    });

    const outcome = await syncPrEditToCi({
      client,
      prNumber: PR,
      editedAt: EDITED_AT,
      hasBodyChange: true,
      previousBody: "修好了拼写错别字\nCloses #10",
      waitOptions: waitFor(github),
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.shouldRerun).toBe(false);
    expect(fetchedIssues).toEqual([]);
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
      previousBody: "Closes #10",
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
      previousBody: "Closes #10",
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
      previousBody: "Closes #10",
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
      previousBody: "Closes #10",
      waitOptions: waitFor(github),
    });

    expect(outcome.ok).toBe(false);
    expect(github.comments).toHaveLength(1);
    expect(github.comments[0]?.target).toBe(PR);
    expect(github.comments[0]?.body).toContain("gh run rerun 3007");
  });
});
