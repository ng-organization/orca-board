import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import { expect, it } from "vitest";
import { parseDocument } from "yaml";
import { z } from "zod";
import { LEDGER_TITLE } from "./ledger-format.ts";
import { recordMergeQueueFlaky } from "./record-merge-queue-flaky.ts";

const T0 = Date.parse("2026-11-02T12:00:00.000Z");
const FLAKY_KEY = "apps/server/src/concurrent-flaky.integration.test.ts";
const WORKFLOW_PATH = resolve(import.meta.dirname, "../../../.github/workflows/merge-queue-flaky-ledger.yml");

interface MemIssue {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly state: "open" | "closed";
  readonly labels: readonly string[];
  readonly comments: { readonly id: number; readonly body: string }[];
}

interface ConcurrentState {
  readonly issues: MemIssue[];
  nextIssueNumber: number;
  nextCommentId: number;
  readonly beforeLedgerWrite: () => Promise<void>;
  readonly afterLedgerWrite: () => Promise<void>;
  readonly beforeSecondSearch: () => Promise<void>;
  readonly onIssueCreated: () => void;
}

function createBarrier(parties: number): () => Promise<void> {
  let arrived = 0;
  let release: (() => void) | null = null;
  const gate = new Promise<void>((res) => {
    release = res;
  });
  return async () => {
    arrived += 1;
    if (arrived >= parties && release !== null) release();
    await gate;
  };
}

const json = (data: unknown, status = 200): Promise<Response> =>
  Promise.resolve(new Response(JSON.stringify(data), { status }));

function handlePostIssue(state: ConcurrentState, rawBody: unknown): Promise<Response> {
  const payload = parseJson(typeof rawBody === "string" ? rawBody : "", z.object({
    title: z.string(), body: z.string(), labels: z.array(z.string()).optional(),
  }));
  const created: MemIssue = {
    number: state.nextIssueNumber++, title: payload.title, body: payload.body,
    state: "open", labels: payload.labels ?? [], comments: [],
  };
  state.issues.push(created);
  state.onIssueCreated();
  return json(created, 201);
}

async function handlePostComment(state: ConcurrentState, url: string, rawBody: unknown): Promise<Response> {
  const num = Number(/\/issues\/(?<num>\d+)\/comments/u.exec(url)?.groups?.["num"]);
  const issue = state.issues.find((i) => i.number === num);
  if (issue === undefined) return json({ message: "not found" }, 404);
  const body = parseJson(typeof rawBody === "string" ? rawBody : "", z.object({ body: z.string() })).body;
  if (issue.title === LEDGER_TITLE) await state.beforeLedgerWrite();
  const comment = { id: state.nextCommentId++, body };
  issue.comments.push(comment);
  if (issue.title === LEDGER_TITLE) await state.afterLedgerWrite();
  return json(comment, 201);
}

async function handleSearchIssues(
  state: ConcurrentState,
  searchCounts: Map<string, number>,
  url: string,
): Promise<Response> {
  const q = decodeURIComponent(url);
  if (q.includes(LEDGER_TITLE)) return json({ items: state.issues.filter((i) => i.title === LEDGER_TITLE) });
  const count = (searchCounts.get(q) ?? 0) + 1;
  searchCounts.set(q, count);
  if (q.includes('"concurrent-flaky.integration.test.ts"') && count >= 3) {
    await state.beforeSecondSearch();
  }
  return json({ items: state.issues.filter((i) => i.title.startsWith("偶发失败：")) });
}

function createConcurrentFetch(
  state: ConcurrentState,
): NonNullable<Parameters<typeof recordMergeQueueFlaky>[0]["client"]["fetchImpl"]> {
  const searchCounts = new Map<string, number>();
  return (url, init) => {
    if (init?.method === "POST" && url.endsWith("/issues")) return handlePostIssue(state, init.body);
    if (init?.method === "POST" && url.includes("/comments")) return handlePostComment(state, url, init.body);
    if (url.includes("/search/issues")) return handleSearchIssues(state, searchCounts, url);
    if (url.includes("/logs")) return Promise.resolve(new Response(`FAIL [integration] ${FLAKY_KEY} > case`, { status: 200 }));
    if (url.includes("/jobs")) return json({ jobs: [{ id: 1, name: "test-integration", conclusion: "failure" }] });
    const runId = /\/actions\/runs\/(?<id>\d+)$/u.exec(url)?.groups?.["id"];
    if (runId !== undefined) {
      return json({
        id: Number(runId), event: "merge_group", status: "completed", conclusion: "failure",
        head_branch: `gh-readonly-queue/main/pr-${runId}-aaaa`, head_sha: "a".repeat(40),
        updated_at: new Date(T0).toISOString(),
      });
    }
    const issueNum = /\/issues\/(?<num>\d+)\/comments/u.exec(url)?.groups?.["num"];
    if (issueNum !== undefined) return json(state.issues.find((i) => i.number === Number(issueNum))?.comments ?? []);
    return json({ message: "unexpected" }, 404);
  };
}

it("两个并发 run 交错写入台账：写后重拉不漏算第二次，开单前复查不重复开单", async () => {
  const bothReadInitial = createBarrier(2);
  const bothWroteLedger = createBarrier(2);
  let releaseSecondRecheck: (() => void) | null = null;
  const secondRecheckGate = new Promise<void>((res) => {
    releaseSecondRecheck = res;
  });
  let recheckEntered = 0;
  const issues: MemIssue[] = [{
    number: 1, title: LEDGER_TITLE, body: "ledger", state: "open", labels: [], comments: [],
  }];
  const state: ConcurrentState = {
    issues,
    nextIssueNumber: 2,
    nextCommentId: 1,
    beforeLedgerWrite: bothReadInitial,
    afterLedgerWrite: bothWroteLedger,
    beforeSecondSearch: async () => {
      recheckEntered += 1;
      if (recheckEntered > 1) await secondRecheckGate;
    },
    onIssueCreated: () => {
      releaseSecondRecheck?.();
    },
  };
  const client = {
    repo: { owner: "acme-test", repo: "flaky-fixture" },
    token: "tok",
    apiBase: "https://api.github.com",
    fetchImpl: createConcurrentFetch(state),
  };

  const [res1, res2] = await Promise.all([
    recordMergeQueueFlaky({ client, runId: 101, nowIso: new Date(T0).toISOString(), windowDays: 7, threshold: 2 }),
    recordMergeQueueFlaky({ client, runId: 102, nowIso: new Date(T0).toISOString(), windowDays: 7, threshold: 2 }),
  ]);

  const flakyIssues = state.issues.filter((i) => i.title.startsWith("偶发失败："));
  expect(flakyIssues).toHaveLength(1);
  expect(flakyIssues[0]?.body).toContain("/actions/runs/101");
  expect(flakyIssues[0]?.body).toContain("/actions/runs/102");
  expect([res1.createdIssueNumbers.length, res2.createdIssueNumbers.length].sort()).toEqual([0, 1]);
  expect(state.issues[0]?.comments).toHaveLength(2);
});

it("工作流 concurrency 按 run 隔离，且 workflow_dispatch 仅限默认分支触发并显式检出默认分支", () => {
  const raw = readFileSync(WORKFLOW_PATH, "utf8");
  const wf = z.looseObject({
    concurrency: z.object({ group: z.string(), "cancel-in-progress": z.boolean() }),
    jobs: z.object({
      record: z.looseObject({
        if: z.string(),
        steps: z.array(z.looseObject({ uses: z.string().optional(), with: z.record(z.string(), z.unknown()).optional() })),
      }),
    }),
  }).parse(parseDocument(raw).toJS());

  expect(wf.concurrency.group).toContain("github.event.workflow_run.id || inputs.run_id || github.run_id");
  expect(wf.concurrency["cancel-in-progress"]).toBe(false);
  expect(wf.jobs.record.if).toContain("workflow_dispatch");
  expect(wf.jobs.record.if).toContain("github.event.repository.default_branch");

  const checkout = wf.jobs.record.steps.find((s) => s.uses?.startsWith("actions/checkout@") === true);
  expect(checkout?.with?.["ref"]).toBe("${{ github.event.repository.default_branch }}");
  expect(checkout?.with?.["persist-credentials"]).toBe(false);
});

it("只下载失败的测试类 job 日志；没有失败的测试类 job 时一份日志也不下载，直接跳过", async () => {
  const runWithFailingJobs = async (names: readonly string[]): Promise<{ readonly skipped: boolean; readonly logUrls: readonly string[] }> => {
    const logUrls: string[] = [];
    const jobs = names.map((name, idx) => ({ id: idx + 1, name, conclusion: "failure" }));
    const issues: MemIssue[] = [{ number: 1, title: LEDGER_TITLE, body: "ledger", state: "open", labels: [], comments: [] }];
    const noWait = (): Promise<void> => Promise.resolve();
    const baseFetch = createConcurrentFetch({
      issues, nextIssueNumber: 2, nextCommentId: 1, beforeLedgerWrite: noWait, afterLedgerWrite: noWait,
      beforeSecondSearch: noWait, onIssueCreated: () => undefined,
    });
    const outcome = await recordMergeQueueFlaky({
      client: {
        repo: { owner: "acme-test", repo: "flaky-fixture" }, token: "tok", apiBase: "https://api.github.com",
        fetchImpl: (url, init) => {
          if (url.includes("/logs")) logUrls.push(url);
          return url.includes("/runs/") && url.includes("/jobs") ? json({ jobs }) : baseFetch(url, init);
        },
      },
      runId: 201, nowIso: new Date(T0).toISOString(), windowDays: 7, threshold: 2,
    });
    return { skipped: outcome.skippedReason !== null, logUrls };
  };

  const mixed = await runWithFailingJobs(["static", "test-e2e (3)", "check"]);
  expect(mixed.skipped).toBe(false);
  expect(mixed.logUrls).toHaveLength(1);
  expect(mixed.logUrls[0]).toContain("/jobs/2/logs");
  expect(await runWithFailingJobs(["static", "pr-guard", "check"])).toEqual({ skipped: true, logUrls: [] });
});
