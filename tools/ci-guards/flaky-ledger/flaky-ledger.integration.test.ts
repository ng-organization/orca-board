// #1105 验收测试：合并队列偶发失败自动记入台账、同一测试 7 天内第二次失败自动开单。
// 工作流按静态内容查（验收标准 1）；记账程序当黑盒：真实子进程跑
// node tools/ci-guards/flaky-ledger/record-merge-queue-flaky.ts，对着 127.0.0.1 随机端口上的假 GitHub，
// 只看假 GitHub 里最终的台账工单、自动开的单与评论（验收标准 2–4）。
// 验收标准 5 的「全仓 pnpm run check 通过」在验收时整套跑，这里只核对紧挨源码的单元测试存在。
import { readdirSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkWorkflows } from "../../workflows/check-workflows.ts";
import { evaluateWorkflowFilePolicies } from "../../workflows/policy.ts";
import {
  DAY_MS, LEDGER_TITLE, REPO, T0, createLedgerScenario, type LedgerScenario,
} from "./flaky-ledger.cli-scenario.integration-helper.ts";
import {
  NOISE_TEXTS, disposedResponseLines, vitestFailureLines,
} from "./flaky-ledger.log-fixtures.integration-helper.ts";
import {
  REPO_ROOT, WORKFLOW_REL_PATH, allUsesRefs, checkoutSteps, checkoutTargetsDefaultBranch, dispatchContext,
  dispatchInputNames, jobPermissionEscalations, jobsThatRun, loadFlakyLedgerWorkflow, runScripts,
  workflowRunContext, workflowRunTrigger,
} from "./flaky-ledger.workflow.integration-helper.ts";

const RUN = (n: number): number => 61_000_000_100 + n;
const runLink = (id: number): string => `/actions/runs/${String(id)}`;
const ESC_CHAR = "\u001b";
const HOUR_MS = 3_600_000;

function singleFailure(path: string): Readonly<Record<string, readonly string[]>> {
  return {
    "test-integration": vitestFailureLines([
      { format: "badge-project", project: "integration", path, tests: ["偶发套件 > 偶发用例"] },
    ]),
  };
}

function useScenario(): { readonly sc: () => LedgerScenario } {
  let current: LedgerScenario | null = null;
  beforeAll(async () => {
    current = await createLedgerScenario();
  });
  afterAll(async () => {
    await current?.gh.close();
  });
  return {
    sc: () => {
      if (current === null) throw new Error("假 GitHub 场景没起来");
      return current;
    },
  };
}

const commentsWith = (bodies: readonly string[], needle: string): number =>
  bodies.filter((b) => b.includes(needle)).length;

describe("验收标准 1：主干信任根、最小权限与策略合规", () => {
  it("验收标准 1：监听 ci 的 workflow_run completed，job 级 if 只放行 merge_group 且 failure，另可 workflow_dispatch 手填 run_id", () => {
    const { wf } = loadFlakyLedgerWorkflow();
    expect(workflowRunTrigger(wf)).toMatchObject({ workflows: ["ci"], types: ["completed"] });
    expect(dispatchInputNames(wf)).toContain("run_id");
    expect(jobsThatRun(wf, workflowRunContext("merge_group", "failure")).length).toBeGreaterThan(0);
    for (const [event, conclusion] of [
      ["merge_group", "success"], ["merge_group", "cancelled"], ["pull_request", "failure"], ["push", "failure"],
    ] as const) {
      expect(jobsThatRun(wf, workflowRunContext(event, conclusion)), `${event} / ${conclusion}`).toEqual([]);
    }
    expect(jobsThatRun(wf, dispatchContext()).length).toBeGreaterThan(0);
  });

  it("验收标准 1：只检出默认分支主干，不检出合并队列临时提交或 PR 代码", () => {
    const { wf } = loadFlakyLedgerWorkflow();
    const steps = checkoutSteps(wf);
    expect(steps.length).toBeGreaterThan(0);
    expect(steps.filter((s) => !checkoutTargetsDefaultBranch(s))).toEqual([]);
    const gitCheckoutRe = /\bgit\s+(?:checkout|switch|fetch|pull|worktree)\b|\bgh\s+pr\s+checkout\b/u;
    expect(runScripts(wf).filter((script) => gitCheckoutRe.test(script))).toEqual([]);
  });

  it("验收标准 1：顶层 permissions 只含 contents: read、actions: read、issues: write，job 级不越权，第三方 action 钉死 40 位 SHA", () => {
    const { wf } = loadFlakyLedgerWorkflow();
    expect(wf.permissions).toEqual({ contents: "read", actions: "read", issues: "write" });
    expect(jobPermissionEscalations(wf)).toEqual([]);
    const thirdParty = allUsesRefs(wf).filter((u) => !u.startsWith("./"));
    expect(thirdParty.length).toBeGreaterThan(0);
    expect(thirdParty.filter((u) => !/^[^@\s]+@[0-9a-f]{40}$/u.test(u))).toEqual([]);
  });

  it("验收标准 1：evaluateWorkflowFilePolicies 零违规，check:workflows（含 actionlint）对该文件通过", async () => {
    const file = { path: WORKFLOW_REL_PATH, content: loadFlakyLedgerWorkflow().content };
    expect(evaluateWorkflowFilePolicies(file)).toEqual([]);
    const result = await checkWorkflows({ cwd: REPO_ROOT, workflowFiles: [file] });
    expect(result.violations).toEqual([]);
  });
});

describe("验收标准 2：可靠提取失败测试标识（三种 FAIL 格式、跳过 check、剥离 ANSI、去重）", () => {
  const { sc } = useScenario();
  const failing = {
    "test-unit": vitestFailureLines([{
      format: "bracket-project", project: "unit", path: "packages/contract/src/alpha.test.ts",
      tests: ["alpha 套件 > 第一种情况", "alpha 套件 > 第二种情况"],
    }]),
    "test-integration": vitestFailureLines([{
      format: "badge-project", project: "integration", path: "apps/server/src/adapters/beta.integration.test.ts",
      tests: ["beta 超时升级 > 超时后杀掉整个进程组"],
    }]),
    "test-e2e (2)": vitestFailureLines([{
      format: "no-project", project: "e2e", path: "tools/testing/gamma/gamma.e2e.test.ts", tests: ["gamma 场景"],
    }]),
  };

  it("验收标准 2：只从失败的非 check job 提取三种格式的 FAIL 文件路径，同一 run 同一文件只算一次", async () => {
    sc().addRun({ id: RUN(1), pr: 4321, atMs: T0, failing });
    await sc().record(RUN(1), T0);
    const ledger = sc().ledgerCommentsText();
    for (const path of [
      "packages/contract/src/alpha.test.ts", "apps/server/src/adapters/beta.integration.test.ts",
      "tools/testing/gamma/gamma.e2e.test.ts",
    ]) {
      expect(ledger, sc().diag()).toContain(path);
    }
    for (const noise of NOISE_TEXTS) expect(ledger).not.toContain(noise);
    expect(ledger).not.toContain(ESC_CHAR);
    expect(sc().flakyIssues()).toEqual([]);
  });

  it("验收标准 2：第二次失败后按提取出的文件名各开一单，标题精确为「偶发失败：<文件名>」", async () => {
    sc().addRun({ id: RUN(2), pr: 5432, atMs: T0 + DAY_MS, failing });
    await sc().record(RUN(2), T0 + DAY_MS);
    const titles = sc().flakyIssues().map((i) => i.title).sort((a, b) => a.localeCompare(b));
    expect(titles, sc().diag()).toEqual([
      "偶发失败：alpha.test.ts", "偶发失败：beta.integration.test.ts", "偶发失败：gamma.e2e.test.ts",
    ]);
  });
});

describe("验收标准 2：失败的测试 job 没有标准 FAIL 行时提取故障键", () => {
  const { sc } = useScenario();
  const failing = { "test-e2e (3)": disposedResponseLines() };

  it("验收标准 2：清理阶段报 Error: apiResponse.json: Response has been disposed 时记成故障键写进台账，不静默忽略", async () => {
    sc().addRun({ id: RUN(11), pr: 4321, atMs: T0, failing });
    await sc().record(RUN(11), T0);
    const ledger = sc().ledgerCommentsText();
    expect(ledger.toLowerCase(), sc().diag()).toContain("response has been disposed");
    expect(ledger).not.toContain(ESC_CHAR);
    for (const noise of NOISE_TEXTS) expect(ledger).not.toContain(noise);
  });

  it("验收标准 2：同一故障键第二次出现时按故障键开单", async () => {
    sc().addRun({ id: RUN(12), pr: 5432, atMs: T0 + DAY_MS, failing });
    await sc().record(RUN(12), T0 + DAY_MS);
    const titles = sc().flakyIssues().map((i) => i.title);
    expect(titles, sc().diag()).toHaveLength(1);
    expect(titles[0]?.toLowerCase()).toContain("response has been disposed");
    expect(titles[0]).not.toContain(ESC_CHAR);
  });
});

describe("验收标准 3：自动维护合并队列偶发失败台账（幂等）", () => {
  const { sc } = useScenario();
  const path = "apps/server/src/ledger-only.integration.test.ts";

  it("验收标准 3：台账工单不存在时自动创建，评论写明测试键、run ID、run 链接、时间、临时分支与 PR 号", async () => {
    const run = sc().addRun({ id: RUN(21), pr: 4321, atMs: T0, failing: singleFailure(path) });
    await sc().record(RUN(21), T0);
    expect(sc().ledgerIssues(), sc().diag()).toHaveLength(1);
    const ledger = sc().ledgerCommentsText();
    for (const part of [path, String(RUN(21)), runLink(RUN(21)), "2026-11-02", run.headBranch]) {
      expect(ledger).toContain(part);
    }
    expect(sc().mentionsPr(ledger, 4321)).toBe(true);
  });

  it("验收标准 3：同一 run_id 再执行一次不重复写台账评论，也不按两次计数开单", async () => {
    const before = sc().ledgerIssues()[0]?.comments.length;
    await sc().record(RUN(21), T0 + 60_000);
    expect(sc().ledgerIssues(), sc().diag()).toHaveLength(1);
    expect(sc().ledgerIssues()[0]?.comments.length).toBe(before);
    expect(sc().flakyIssues()).toEqual([]);
  });
});

describe("验收标准 3：已有台账工单时复用", () => {
  const { sc } = useScenario();

  it("验收标准 3：已有同名台账工单时往它下面追加评论，不另开台账", async () => {
    const existing = sc().seedIssue({
      title: LEDGER_TITLE, body: "合并队列偶发失败台账，由程序自动维护。", createdAtMs: T0 - 3 * DAY_MS,
      comments: ["说明：本单评论由记账程序写入。"],
    });
    sc().addRun({ id: RUN(31), pr: 4321, atMs: T0, failing: singleFailure("apps/server/src/reuse.integration.test.ts") });
    await sc().record(RUN(31), T0);
    expect(sc().ledgerIssues().map((i) => i.number), sc().diag()).toEqual([existing.number]);
    expect(commentsWith(existing.comments.map((c) => c.body), runLink(RUN(31)))).toBeGreaterThan(0);
  });
});

describe("验收标准 4：7 天内第 1 次只记台账，第 2 次自动开单", () => {
  const { sc } = useScenario();
  const path = "apps/server/src/adapters/flaky-a.integration.test.ts";
  const args = ["--days", "7", "--threshold", "2"];

  it("验收标准 4：7 天内第 1 次失败只记台账，不开「偶发失败：」单", async () => {
    sc().addRun({ id: RUN(41), pr: 4321, atMs: T0, failing: singleFailure(path) });
    await sc().record(RUN(41), T0, args);
    expect(sc().ledgerCommentsText(), sc().diag()).toContain(runLink(RUN(41)));
    expect(sc().flakyIssues()).toEqual([]);
  });

  it("验收标准 4：第 2 次失败自动开单：标题、ready-for-agent 标签、两次 run 链接与 PR 号、先复现不重跑不放宽时限", async () => {
    sc().addRun({ id: RUN(42), pr: 5432, atMs: T0 + 2 * DAY_MS, failing: singleFailure(path) });
    await sc().record(RUN(42), T0 + 2 * DAY_MS, args);
    const issues = sc().flakyIssues();
    expect(issues.map((i) => i.title), sc().diag()).toEqual(["偶发失败：flaky-a.integration.test.ts"]);
    expect(issues[0]?.labels).toContain("ready-for-agent");
    const body = issues[0]?.body ?? "";
    for (const part of [runLink(RUN(41)), runLink(RUN(42)), "AGENTS.md", "复现", "自动重跑", "时限"]) {
      expect(body).toContain(part);
    }
    expect([sc().mentionsPr(body, 4321), sc().mentionsPr(body, 5432)]).toEqual([true, true]);
  });

  it("验收标准 4：同一 run_id 重复执行不重复开单", async () => {
    await sc().record(RUN(42), T0 + 2 * DAY_MS + 60_000, args);
    expect(sc().flakyIssues(), sc().diag()).toHaveLength(1);
  });
});

describe("验收标准 4：已有未关闭的同测试工单时追加链接", () => {
  const { sc } = useScenario();
  const path = "apps/server/src/flaky-open.integration.test.ts";

  it("验收标准 4：已有未关闭的「偶发失败：<文件名>」单时，把新失败的 run 链接追加成评论，不另开单", async () => {
    const open = sc().seedIssue({
      title: "偶发失败：flaky-open.integration.test.ts", body: `\`${path}\` 最近 7 天偶发红 2 次。`,
      createdAtMs: T0 - DAY_MS, comments: [`又红了：https://github.com/${REPO}/actions/runs/60999999999`],
    });
    sc().addRun({ id: RUN(51), pr: 4321, atMs: T0, failing: singleFailure(path) });
    await sc().record(RUN(51), T0);
    expect(sc().flakyIssues().map((i) => i.number), sc().diag()).toEqual([open.number]);
    expect(commentsWith(open.comments.map((c) => c.body), runLink(RUN(51)))).toBe(1);
  });

  it("验收标准 4：同一 run_id 再执行不重复追加评论；下一次失败照常追加，仍不另开单", async () => {
    await sc().record(RUN(51), T0 + 60_000);
    sc().addRun({ id: RUN(52), pr: 5432, atMs: T0 + DAY_MS, failing: singleFailure(path) });
    await sc().record(RUN(52), T0 + DAY_MS);
    expect(sc().flakyIssues(), sc().diag()).toHaveLength(1);
    const bodies = sc().flakyIssues()[0]?.comments.map((c) => c.body) ?? [];
    expect([commentsWith(bodies, runLink(RUN(51))), commentsWith(bodies, runLink(RUN(52)))]).toEqual([1, 1]);
  });
});

describe("验收标准 4：只有已关闭的同测试工单时只算关单之后的失败", () => {
  const { sc } = useScenario();
  const path = "tools/testing/flaky-closed/flaky-closed.integration.test.ts";
  const title = "偶发失败：flaky-closed.integration.test.ts";
  let closedNumber = 0;

  it("验收标准 4：关单前 1 次加关单后 1 次，合起来不重开单", async () => {
    sc().addRun({ id: RUN(61), pr: 4321, atMs: T0, failing: singleFailure(path) });
    await sc().record(RUN(61), T0);
    closedNumber = sc().seedIssue({
      title, body: `\`${path}\` 偶发失败，已查清修好。`, createdAtMs: T0 + HOUR_MS, closedAtMs: T0 + 2 * HOUR_MS,
    }).number;
    sc().addRun({ id: RUN(62), pr: 5432, atMs: T0 + DAY_MS, failing: singleFailure(path) });
    await sc().record(RUN(62), T0 + DAY_MS);
    expect(sc().flakyIssues().map((i) => [i.number, i.state]), sc().diag()).toEqual([[closedNumber, "closed"]]);
  });

  it("验收标准 4：关单后满 2 次才自动开新单，正文含关单后的两次 run 链接", async () => {
    sc().addRun({ id: RUN(63), pr: 6543, atMs: T0 + 2 * DAY_MS, failing: singleFailure(path) });
    await sc().record(RUN(63), T0 + 2 * DAY_MS);
    const open = sc().flakyIssues().filter((i) => i.state === "open");
    expect(open.map((i) => i.title), sc().diag()).toEqual([title]);
    expect(open[0]?.number).not.toBe(closedNumber);
    expect(open[0]?.labels).toContain("ready-for-agent");
    expect(open[0]?.body).toContain(runLink(RUN(62)));
    expect(open[0]?.body).toContain(runLink(RUN(63)));
  });
});

describe("验收标准 4：超过 7 天窗口的旧台账记录不计入", () => {
  const { sc } = useScenario();
  const path = "apps/server/src/flaky-window.integration.test.ts";

  it("验收标准 4：相隔 8 天的两次失败不开单", async () => {
    sc().addRun({ id: RUN(71), pr: 4321, atMs: T0, failing: singleFailure(path) });
    await sc().record(RUN(71), T0);
    sc().addRun({ id: RUN(72), pr: 5432, atMs: T0 + 8 * DAY_MS, failing: singleFailure(path) });
    await sc().record(RUN(72), T0 + 8 * DAY_MS);
    expect(sc().ledgerCommentsText(), sc().diag()).toContain(runLink(RUN(72)));
    expect(sc().flakyIssues()).toEqual([]);
  });

  it("验收标准 4：窗口内再失败一次才开单，正文只列 7 天内的 run", async () => {
    sc().addRun({ id: RUN(73), pr: 6543, atMs: T0 + 9 * DAY_MS, failing: singleFailure(path) });
    await sc().record(RUN(73), T0 + 9 * DAY_MS);
    const issues = sc().flakyIssues();
    expect(issues.map((i) => i.title), sc().diag()).toEqual(["偶发失败：flaky-window.integration.test.ts"]);
    expect([runLink(RUN(71)), runLink(RUN(72)), runLink(RUN(73))].map((l) => issues[0]?.body.includes(l)))
      .toEqual([false, true, true]);
  });
});

it("验收标准 5：flaky-ledger 目录里有紧挨源码的单元测试（*.test.ts，非 integration / e2e）", () => {
  const unitTests = readdirSync(import.meta.dirname).filter(
    (f) => f.endsWith(".test.ts") && !/\.(?:integration|e2e)\.test\.ts$/u.test(f),
  );
  expect(unitTests.length).toBeGreaterThan(0);
});
