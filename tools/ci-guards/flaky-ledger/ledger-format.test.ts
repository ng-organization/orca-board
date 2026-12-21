import { parseJson } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  DAY_MS,
  LEDGER_TITLE,
  collectLedgerRecords,
  extractPrNumberFromQueueBranch,
  findLastClosedAtMs,
  formatFlakyIssueBody,
  formatLedgerComment,
  issueMatchesFailure,
  parseLedgerRecordFromComment,
  selectEffectiveOccurrences,
  textContainsRunReference,
  type FlakyIssueRef,
  type LedgerRecord,
} from "./ledger-format.ts";
import { recordMergeQueueFlaky } from "./record-merge-queue-flaky.ts";

const REPO_SLUG = "acme-test/flaky-fixture";
const T0 = Date.parse("2026-11-02T12:00:00.000Z");

const mkRecord = (runId: number, atMs: number, key: string, displayName: string): LedgerRecord => ({
  version: 1,
  runId,
  recordedAt: new Date(atMs).toISOString(),
  headBranch: "gh-readonly-queue/main/pr-1-aaaa",
  headSha: "a".repeat(40),
  prNumber: 1,
  failures: [{ kind: "test-file", key, displayName }],
});

it("从合并队列临时分支解析 PR 号", () => {
  expect(extractPrNumberFromQueueBranch(`gh-readonly-queue/main/pr-4321-${"b".repeat(40)}`)).toBe(4321);
  expect(extractPrNumberFromQueueBranch("gh-readonly-queue/main/pr-99")).toBe(99);
  expect(extractPrNumberFromQueueBranch("feat/not-queue")).toBeNull();
});

it("台账评论往返序列化并按 runId 去重，且去除 ANSI", () => {
  const rec: LedgerRecord = {
    version: 1,
    runId: 61001,
    recordedAt: new Date(T0).toISOString(),
    headBranch: `gh-readonly-queue/main/pr-4321-${"b".repeat(40)}`,
    headSha: "a".repeat(40),
    prNumber: 4321,
    failures: [
      {
        kind: "test-file",
        key: "apps/server/src/\u001b[31mflaky.integration.test.ts\u001b[39m",
        displayName: "flaky.integration.test.ts",
      },
    ],
  };
  const comment = formatLedgerComment(REPO_SLUG, rec);
  expect(comment).not.toContain("\u001b");
  expect(comment).toContain("PR：#4321");
  expect(comment).toContain("/actions/runs/61001");

  const parsed = parseLedgerRecordFromComment(comment);
  expect(parsed?.runId).toBe(61001);
  expect(parsed?.failures[0]?.key).toBe("apps/server/src/flaky.integration.test.ts");
  expect(collectLedgerRecords([comment, comment, "普通说明评论"])).toHaveLength(1);
});

it("按 7 天滑窗精确边界与最后一次关单时间筛选有效失败记录", () => {
  const key = "apps/server/src/flaky.integration.test.ts";
  const records = [
    mkRecord(1, T0 - 7 * DAY_MS - 1, key, "flaky.integration.test.ts"),
    mkRecord(2, T0 - 7 * DAY_MS, key, "flaky.integration.test.ts"),
    mkRecord(3, T0 - DAY_MS, key, "flaky.integration.test.ts"),
    mkRecord(3, T0 - DAY_MS, key, "flaky.integration.test.ts"),
    mkRecord(4, T0, key, "flaky.integration.test.ts"),
  ];

  const inWindow = selectEffectiveOccurrences({ records, failureKey: key, nowMs: T0, windowDays: 7, lastClosedAtMs: null });
  expect(inWindow.map((o) => o.runId)).toEqual([2, 3, 4]);

  const afterClose = selectEffectiveOccurrences({ records, failureKey: key, nowMs: T0, windowDays: 7, lastClosedAtMs: T0 - 2 * DAY_MS });
  expect(afterClose.map((o) => o.runId)).toEqual([3, 4]);
});

it("区分同名不同目录与路径前缀重叠的测试文件，兼容无路径老单与正文命中但标题非前缀工单", () => {
  const failureA = { kind: "test-file", key: "a/index.test.ts", displayName: "index.test.ts" } as const;
  const issueB: FlakyIssueRef = { number: 2, state: "open", title: "偶发失败：index.test.ts", body: "`b/index.test.ts` 偶发失败。", closedAt: null };
  const issueSubA: FlakyIssueRef = { number: 3, state: "open", title: "偶发失败：index.test.ts", body: "`sub/a/index.test.ts` 偶发失败。", closedAt: null };
  const issueA: FlakyIssueRef = { number: 4, state: "open", title: "偶发失败：index.test.ts", body: "`a/index.test.ts` 偶发失败。", closedAt: null };
  const legacyNoPath: FlakyIssueRef = { number: 5, state: "closed", title: "偶发失败：index.test.ts", body: "历史老单未写路径。", closedAt: new Date(T0).toISOString() };
  const ledger: FlakyIssueRef = { number: 1, state: "open", title: LEDGER_TITLE, body: failureA.key, closedAt: null };
  const bodyHitOtherTitle: FlakyIssueRef = { number: 6, state: "open", title: "合并队列里 index 偶发超时", body: `\`${failureA.key}\` 偶发失败。`, closedAt: null };
  const otherTitleOverlap: FlakyIssueRef = { number: 7, state: "open", title: "合并队列里 sub/a/index 偶发超时", body: "`sub/a/index.test.ts` 偶发失败。", closedAt: null };
  const otherTitleDiffDir: FlakyIssueRef = { number: 8, state: "open", title: "合并队列里 b/index 偶发超时", body: "`b/index.test.ts` 偶发失败。", closedAt: null };
  const closedLedger: FlakyIssueRef = { number: 9, state: "closed", title: LEDGER_TITLE, body: failureA.key, closedAt: new Date(T0).toISOString() };

  expect(issueMatchesFailure(ledger, 1, failureA)).toBe(false);
  expect(issueMatchesFailure(closedLedger, 1, failureA)).toBe(false);
  expect(issueMatchesFailure(bodyHitOtherTitle, 1, failureA)).toBe(true);
  expect(issueMatchesFailure(otherTitleOverlap, 1, failureA)).toBe(false);
  expect(issueMatchesFailure(otherTitleDiffDir, 1, failureA)).toBe(false);
  expect(issueMatchesFailure(issueB, 1, failureA)).toBe(false);
  expect(issueMatchesFailure(issueSubA, 1, failureA)).toBe(false);
  expect(issueMatchesFailure(issueA, 1, failureA)).toBe(true);
  expect(issueMatchesFailure(legacyNoPath, 1, failureA)).toBe(true);
  expect(findLastClosedAtMs([legacyNoPath])).toBe(T0);
});

it("生成包含约定关键词的偶发失败工单正文并识别 run 链接", () => {
  const body = formatFlakyIssueBody({
    repoSlug: REPO_SLUG,
    failure: { kind: "test-file", key: "a.test.ts", displayName: "a.test.ts" },
    windowDays: 7,
    occurrences: [{ runId: 101, recordedAt: new Date(T0).toISOString(), recordedAtMs: T0, headBranch: "b", prNumber: 42 }],
  });
  for (const part of ["AGENTS.md", "复现", "自动重跑", "时限", "PR #42", "/actions/runs/101"]) {
    expect(body).toContain(part);
  }
  expect(textContainsRunReference(body, 101)).toBe(true);
  expect(textContainsRunReference(body, 102)).toBe(false);
});

it("未关闭已有工单会补齐 7 天窗口内所有尚未记录的新失败 run 链接", async () => {
  const key = "apps/server/src/flaky-backfill.test.ts";
  const posted: { readonly issue: number; readonly body: string }[] = [];
  const ledgerRec1 = formatLedgerComment(REPO_SLUG, mkRecord(11, T0 - 2 * DAY_MS, key, "flaky-backfill.test.ts"));
  const ledgerRec2 = formatLedgerComment(REPO_SLUG, mkRecord(12, T0 - DAY_MS, key, "flaky-backfill.test.ts"));
  const json = (data: unknown, status = 200): Promise<Response> => Promise.resolve(new Response(JSON.stringify(data), { status }));
  const outcome = await recordMergeQueueFlaky({
    runId: 13,
    nowIso: new Date(T0).toISOString(),
    windowDays: 7,
    threshold: 2,
    client: {
      repo: { owner: "acme-test", repo: "flaky-fixture" },
      token: "tok",
      apiBase: "https://api.github.com",
      fetchImpl: (url, init) => {
        if (init?.method === "POST" && url.includes("/comments")) {
          const match = /\/issues\/(?<num>\d+)\/comments/u.exec(url);
          const rawBody = typeof init.body === "string" ? init.body : "";
          const body = parseJson(rawBody, z.object({ body: z.string() })).body;
          posted.push({ issue: Number(match?.groups?.["num"]), body });
          return json({ id: posted.length, body }, 201);
        }
        if (url.endsWith("/actions/runs/13")) {
          return json({ id: 13, event: "merge_group", status: "completed", conclusion: "failure", head_branch: "gh-readonly-queue/main/pr-13-aaaa", head_sha: "a".repeat(40), updated_at: new Date(T0).toISOString() });
        }
        if (url.includes("/actions/runs/13/jobs")) {
          return json({ jobs: [{ id: 1301, name: "test-unit", conclusion: "failure" }] });
        }
        if (url.endsWith("/actions/jobs/1301/logs")) {
          return Promise.resolve(new Response(`FAIL [unit] ${key} > case`, { status: 200 }));
        }
        if (url.includes("/search/issues") && decodeURIComponent(url).includes(LEDGER_TITLE)) {
          return json({ items: [{ number: 1, state: "open", title: LEDGER_TITLE, body: "" }] });
        }
        if (url.includes("/issues/1/comments")) {
          return json([{ id: 1, body: ledgerRec1 }, { id: 2, body: ledgerRec2 }]);
        }
        if (url.includes("/search/issues")) {
          return json({ items: [{ number: 2, state: "open", title: "偶发失败：flaky-backfill.test.ts", body: `\`${key}\`` }] });
        }
        if (url.includes("/issues/2/comments")) {
          return json([{ id: 3, body: `https://github.com/${REPO_SLUG}/actions/runs/11` }]);
        }
        return json({ message: "unexpected" }, 404);
      },
    },
  });
  expect(outcome.commentedIssueNumbers).toEqual([2]);
  const issue2Bodies = posted.filter((p) => p.issue === 2).map((p) => p.body);
  expect(issue2Bodies).toHaveLength(2);
  expect(issue2Bodies[0]).toContain("/actions/runs/12");
  expect(issue2Bodies[1]).toContain("/actions/runs/13");
});
