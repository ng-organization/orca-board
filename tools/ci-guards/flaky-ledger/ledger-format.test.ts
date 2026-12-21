import { expect, it } from "vitest";
import { downloadJobLog } from "./github-ledger-api.ts";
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

const REPO_SLUG = "acme-test/flaky-fixture";
const T0 = Date.parse("2026-11-02T12:00:00.000Z");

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

    const deduped = collectLedgerRecords([comment, comment, "普通说明评论"]);
    expect(deduped).toHaveLength(1);
  });

  it("按 7 天滑窗与最后一次关单时间筛选有效失败记录", () => {
    const key = "apps/server/src/flaky.integration.test.ts";
    const mk = (runId: number, atMs: number): LedgerRecord => ({
      version: 1,
      runId,
      recordedAt: new Date(atMs).toISOString(),
      headBranch: "gh-readonly-queue/main/pr-1-aaaa",
      headSha: "a".repeat(40),
      prNumber: 1,
      failures: [{ kind: "test-file", key, displayName: "flaky.integration.test.ts" }],
    });
    const records = [
      mk(1, T0 - 8 * DAY_MS),
      mk(2, T0 - 3 * DAY_MS),
      mk(3, T0 - DAY_MS),
      mk(3, T0 - DAY_MS),
      mk(4, T0),
    ];

    const inWindow = selectEffectiveOccurrences({
      records,
      failureKey: key,
      nowMs: T0,
      windowDays: 7,
      lastClosedAtMs: null,
    });
    expect(inWindow.map((o) => o.runId)).toEqual([2, 3, 4]);

    const afterClose = selectEffectiveOccurrences({
      records,
      failureKey: key,
      nowMs: T0,
      windowDays: 7,
      lastClosedAtMs: T0 - 2 * DAY_MS,
    });
    expect(afterClose.map((o) => o.runId)).toEqual([3, 4]);
  });

  it("正确匹配同测试工单并排除台账工单本身", () => {
    const failure = {
      kind: "test-file",
      key: "apps/server/src/flaky.integration.test.ts",
      displayName: "flaky.integration.test.ts",
    } as const;
    const ledger: FlakyIssueRef = {
      number: 1,
      state: "open",
      title: LEDGER_TITLE,
      body: failure.key,
      closedAt: null,
    };
    const matchedByTitle: FlakyIssueRef = {
      number: 2,
      state: "closed",
      title: "偶发失败：flaky.integration.test.ts",
      body: "",
      closedAt: new Date(T0).toISOString(),
    };
    const unrelated: FlakyIssueRef = {
      number: 3,
      state: "open",
      title: "普通需求",
      body: failure.key,
      closedAt: null,
    };

    expect(issueMatchesFailure(ledger, 1, failure)).toBe(false);
    expect(issueMatchesFailure(matchedByTitle, 1, failure)).toBe(true);
    expect(issueMatchesFailure(unrelated, 1, failure)).toBe(false);
    expect(findLastClosedAtMs([matchedByTitle])).toBe(T0);
  });

  it("生成包含约定关键词的偶发失败工单正文并识别 run 链接", () => {
    const body = formatFlakyIssueBody({
      repoSlug: REPO_SLUG,
      failure: { kind: "test-file", key: "a.test.ts", displayName: "a.test.ts" },
      windowDays: 7,
      occurrences: [
        { runId: 101, recordedAt: new Date(T0).toISOString(), recordedAtMs: T0, headBranch: "b", prNumber: 42 },
      ],
    });
    for (const part of ["AGENTS.md", "复现", "自动重跑", "时限", "PR #42", "/actions/runs/101"]) {
      expect(body).toContain(part);
    }
    expect(textContainsRunReference(body, 101)).toBe(true);
    expect(textContainsRunReference(body, 102)).toBe(false);
  });

  it("downloadJobLog 在 302 跳转时剥离 Authorization 头", async () => {
    const seenAuth: (string | null)[] = [];
    const text = await downloadJobLog(
      {
        repo: { owner: "acme-test", repo: "flaky-fixture" },
        token: "secret-token",
        apiBase: "https://api.github.com",
        fetchImpl: (url, init) => {
          const headers = new Headers(init?.headers);
          seenAuth.push(headers.get("authorization"));
          if (url.endsWith("/actions/jobs/77/logs")) {
            return Promise.resolve(
              new Response(null, {
                status: 302,
                headers: { location: "https://logs.example.invalid/job-77.txt" },
              }),
            );
          }
          return Promise.resolve(new Response("job log body", { status: 200 }));
        },
      },
      77,
    );
    expect(text).toBe("job log body");
    expect(seenAuth).toEqual(["Bearer secret-token", null]);
  });
