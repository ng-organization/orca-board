// #1131 验收测试：合并队列失败 run 里只有测试类 job（test-unit / test-integration / test-e2e 分片）的失败
// 记入偶发失败台账、7 天内第 2 次自动开带 ready-for-agent 的「偶发失败：」单；
// static、pr-guard、bug-regression 的真实 lint / 类型 / 守卫测试报错连续两次失败也不记账、不开单。
// 进程内直接调 recordMergeQueueFlaky，对着 127.0.0.1 随机端口上的假 GitHub（每个用例一台），
// 同时核对返回结果与假 GitHub 里最终的台账评论和自动开的单。
import { afterAll, describe, expect, it } from "vitest";
import { parseGitHubRepoSlug } from "../../quality/stopgap-github.ts";
import { buildFakeGitHubToken } from "../../testing/fixtures/guard-runner.ts";
import {
  DAY_MS, REPO, T0, createLedgerScenario, type LedgerScenario,
} from "./flaky-ledger.cli-scenario.integration-helper.ts";
import { disposedResponseLines, vitestFailureLines } from "./flaky-ledger.log-fixtures.integration-helper.ts";
import { recordMergeQueueFlaky, type RecordFlakyOutcome } from "./record-merge-queue-flaky.ts";

const RUN = (n: number): number => 61_000_001_300 + n;
const runLink = (id: number): string => `/actions/runs/${String(id)}`;
const READY_LABEL = "ready-for-agent";
const SECOND_FAILURE_MS = T0 + 2 * DAY_MS;

type FailingJobs = Readonly<Record<string, readonly string[]>>;

const openedScenarios: LedgerScenario[] = [];
afterAll(async () => {
  await Promise.all(openedScenarios.map((scenario) => scenario.gh.close()));
});

async function openScenario(): Promise<LedgerScenario> {
  const scenario = await createLedgerScenario();
  openedScenarios.push(scenario);
  return scenario;
}

function recordAt(sc: LedgerScenario, runId: number, atMs: number): Promise<RecordFlakyOutcome> {
  sc.gh.state.nowMs = atMs;
  return recordMergeQueueFlaky({
    client: { repo: parseGitHubRepoSlug(REPO), token: buildFakeGitHubToken(), apiBase: sc.gh.baseUrl },
    runId,
    nowIso: new Date(atMs).toISOString(),
    windowDays: 7,
    threshold: 2,
  });
}

interface TwoFailures {
  readonly first: RecordFlakyOutcome;
  readonly flakyTitlesAfterFirst: readonly string[];
  readonly second: RecordFlakyOutcome;
}

/** 同样的失败在 7 天窗口内出现两次：第 1 次在 T0，第 2 次在 T0 + 2 天。 */
async function failTwiceWithinWindow(sc: LedgerScenario, base: number, failing: FailingJobs): Promise<TwoFailures> {
  sc.addRun({ id: RUN(base), pr: 4321, atMs: T0, failing });
  const first = await recordAt(sc, RUN(base), T0);
  const flakyTitlesAfterFirst = sc.flakyIssues().map((issue) => issue.title);
  sc.addRun({ id: RUN(base + 1), pr: 5432, atMs: SECOND_FAILURE_MS, failing });
  const second = await recordAt(sc, RUN(base + 1), SECOND_FAILURE_MS);
  return { first, flakyTitlesAfterFirst, second };
}

const lintAndTypeErrorLines = (job: string): readonly string[] => [
  `##[group]Run pnpm run ${job === "static" ? "lint" : "check"}`,
  `/home/runner/work/orca-board/orca-board/apps/server/src/${job}-sample.ts`,
  "  12:7  error  'unused' is assigned a value but never used  @typescript-eslint/no-unused-vars",
  "\u001b[31mError: ESLint failed with 1 error\u001b[39m",
  `apps/server/src/${job}-sample.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.`,
  "##[error]Type error: Type 'string' is not assignable to type 'number'.",
];

const guardTestPath = (job: string): string => `tools/${job}/${job}-guard.test.ts`;

function nonTestJobLines(job: string, withFailLine: boolean): readonly string[] {
  const failLine = `\u001b[41m FAIL \u001b[49m [unit] ${guardTestPath(job)} > 守卫 > 真实报错`;
  return [
    ...lintAndTypeErrorLines(job),
    ...(withFailLine ? [failLine, "AssertionError: expected 1 to be 0 // Object.is equality"] : []),
    "##[error]Process completed with exit code 1.",
  ];
}

const NON_TEST_CASES = ["static", "pr-guard", "bug-regression"].flatMap((job, idx) => [
  { job, withFailLine: false, base: idx * 10 },
  { job, withFailLine: true, base: idx * 10 + 5 },
]);

describe("#1131 验收：static / pr-guard / bug-regression 失败不记台账、不开「偶发失败」单", () => {
  it.each(NON_TEST_CASES)(
    "$job 同一报错 7 天内连续两次在 merge_group 失败（日志带 FAIL 行：$withFailLine）：两次都跳过",
    async ({ job, withFailLine, base }) => {
      const sc = await openScenario();
      const { first, second } = await failTwiceWithinWindow(sc, base, { [job]: nonTestJobLines(job, withFailLine) });
      for (const outcome of [first, second]) {
        expect({
          wroteLedgerComment: outcome.wroteLedgerComment,
          failureKeys: outcome.failureKeys,
          createdIssueNumbers: outcome.createdIssueNumbers,
          commentedIssueNumbers: outcome.commentedIssueNumbers,
        }, sc.diag()).toEqual({ wroteLedgerComment: false, failureKeys: [], createdIssueNumbers: [], commentedIssueNumbers: [] });
      }
      expect(sc.flakyIssues().map((issue) => issue.title), sc.diag()).toEqual([]);
      const ledger = sc.ledgerCommentsText();
      for (const needle of [runLink(RUN(base)), runLink(RUN(base + 1)), "ESLint", "Type error", guardTestPath(job)]) {
        expect(ledger, `台账里不该出现 ${needle}`).not.toContain(needle);
      }
    },
  );
});

describe("#1131 验收：同一 run 里 static 与 test-e2e (3) 同时失败，只记 test-e2e", () => {
  const e2ePath = "tools/testing/mixed-static/mixed-static.e2e.test.ts";
  const failing: FailingJobs = {
    static: nonTestJobLines("static", true),
    "test-e2e (3)": vitestFailureLines([{ format: "no-project", project: "e2e", path: e2ePath, tests: ["混合场景"] }]),
  };

  it("两次失败都只提取 test-e2e 的失败项；第 2 次只对 test-e2e 失败项开单，static 不记账不开单", async () => {
    const sc = await openScenario();
    const { first, flakyTitlesAfterFirst, second } = await failTwiceWithinWindow(sc, 100, failing);
    expect(first.failureKeys, sc.diag()).toEqual([e2ePath]);
    expect(first.wroteLedgerComment).toBe(true);
    expect(first.createdIssueNumbers).toEqual([]);
    expect(flakyTitlesAfterFirst).toEqual([]);
    expect(second.failureKeys, sc.diag()).toEqual([e2ePath]);
    expect(second.createdIssueNumbers).toHaveLength(1);
    const flaky = sc.flakyIssues();
    expect(flaky.map((issue) => issue.title), sc.diag()).toEqual(["偶发失败：mixed-static.e2e.test.ts"]);
    expect(flaky[0]?.labels).toContain(READY_LABEL);
    expect(second.createdIssueNumbers).toEqual([flaky[0]?.number]);
    const ledger = sc.ledgerCommentsText();
    for (const needle of [e2ePath, runLink(RUN(100)), runLink(RUN(101))]) expect(ledger).toContain(needle);
    for (const needle of ["ESLint", "Type error", guardTestPath("static")]) {
      expect(ledger, `台账里不该出现 ${needle}`).not.toContain(needle);
    }
  });
});

describe("#1131 验收：test-unit / test-integration / test-e2e (2) 失败照常记账，7 天内第 2 次自动开单", () => {
  const unitPath = "packages/contract/src/ledger-unit-sample.test.ts";
  const e2ePath = "tools/testing/shard-two/shard-two.e2e.test.ts";
  const integrationFaultKey = "test-integration: apiResponse.json: Response has been disposed";
  const failing: FailingJobs = {
    "test-unit": vitestFailureLines([{ format: "bracket-project", project: "unit", path: unitPath, tests: ["单元 > 偶发"] }]),
    "test-integration": disposedResponseLines(),
    "test-e2e (2)": vitestFailureLines([{ format: "badge-project", project: "e2e", path: e2ePath, tests: ["分片二"] }]),
  };
  const sorted = (items: readonly string[]): readonly string[] => [...items].sort((a, b) => a.localeCompare(b));

  it("第 1 次三项都记入台账不开单；第 2 次三项各自动开一张带 ready-for-agent 的「偶发失败：」单", async () => {
    const sc = await openScenario();
    const { first, flakyTitlesAfterFirst, second } = await failTwiceWithinWindow(sc, 200, failing);
    const expectedKeys = sorted([unitPath, integrationFaultKey, e2ePath]);
    expect(sorted(first.failureKeys), sc.diag()).toEqual(expectedKeys);
    expect(first.wroteLedgerComment).toBe(true);
    expect(first.createdIssueNumbers).toEqual([]);
    expect(flakyTitlesAfterFirst).toEqual([]);
    expect(sorted(second.failureKeys), sc.diag()).toEqual(expectedKeys);
    expect(second.wroteLedgerComment).toBe(true);
    expect(second.createdIssueNumbers).toHaveLength(3);
    const flaky = sc.flakyIssues();
    expect(sorted(flaky.map((issue) => issue.title)), sc.diag()).toEqual(sorted([
      "偶发失败：ledger-unit-sample.test.ts", "偶发失败：shard-two.e2e.test.ts", `偶发失败：${integrationFaultKey}`,
    ]));
    expect(flaky.filter((issue) => !issue.labels.includes(READY_LABEL))).toEqual([]);
    expect(sorted(flaky.map((issue) => String(issue.number)))).toEqual(sorted(second.createdIssueNumbers.map(String)));
    const ledger = sc.ledgerCommentsText();
    for (const needle of [...expectedKeys, runLink(RUN(200)), runLink(RUN(201))]) expect(ledger).toContain(needle);
  });
});
