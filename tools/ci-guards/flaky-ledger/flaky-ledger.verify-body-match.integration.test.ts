// #1105 验收打回的测试：验收标准 4「按测试名搜索仓库已有同测试工单（state=all，
// 标题 `偶发失败：<测试名>` 或正文中命中同一测试标识）」。
// 标题不是「偶发失败：」开头、但正文写了同一测试文件完整路径的工单，也算同测试工单：
// 未关闭时把新失败 run 链接追加到它下面、不另开单；已关闭时只算它关单之后的失败。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DAY_MS, T0, createLedgerScenario, type LedgerScenario } from "./flaky-ledger.cli-scenario.integration-helper.ts";
import { vitestFailureLines } from "./flaky-ledger.log-fixtures.integration-helper.ts";

const RUN = (n: number): number => 61_000_000_900 + n;
const runLink = (id: number): string => `/actions/runs/${String(id)}`;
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

describe("验收：打回的测试 — 验收标准 4：正文命中同一测试标识的未关闭工单算同测试工单", () => {
  const { sc } = useScenario();
  const path = "apps/server/src/flaky-body-hit.integration.test.ts";

  it("验收标准 4：标题不是「偶发失败：」开头、正文写了同一测试路径的未关闭工单，新失败追加到它下面，不另开单", async () => {
    const open = sc().seedIssue({
      title: "合并队列里 body-hit 集成测试偶发 20 秒超时",
      body: `\`${path}\` 在 CI 上偶发 20 秒超时，正在查。`,
      createdAtMs: T0 - DAY_MS,
    });
    sc().addRun({ id: RUN(1), pr: 4321, atMs: T0, failing: singleFailure(path) });
    await sc().record(RUN(1), T0);
    sc().addRun({ id: RUN(2), pr: 5432, atMs: T0 + DAY_MS, failing: singleFailure(path) });
    await sc().record(RUN(2), T0 + DAY_MS);
    expect(sc().flakyIssues().map((i) => i.title), sc().diag()).toEqual([]);
    const bodies = open.comments.map((c) => c.body);
    expect([commentsWith(bodies, runLink(RUN(1))), commentsWith(bodies, runLink(RUN(2)))]).toEqual([1, 1]);
  });
});

describe("验收：打回的测试 — 验收标准 4：正文命中同一测试标识的已关闭工单按关单时间重算", () => {
  const { sc } = useScenario();
  const path = "tools/testing/flaky-body-closed/flaky-body-closed.integration.test.ts";

  it("验收标准 4：标题不是「偶发失败：」开头、正文写了同一测试路径的已关闭工单，关单前 1 次加关单后 1 次不开新单", async () => {
    sc().addRun({ id: RUN(11), pr: 4321, atMs: T0, failing: singleFailure(path) });
    await sc().record(RUN(11), T0);
    sc().seedIssue({
      title: "flaky-body-closed 集成测试在合并队列偶发失败（已修）",
      body: `\`${path}\` 偶发失败，已查清修好。`,
      createdAtMs: T0 + HOUR_MS,
      closedAtMs: T0 + 2 * HOUR_MS,
    });
    sc().addRun({ id: RUN(12), pr: 5432, atMs: T0 + DAY_MS, failing: singleFailure(path) });
    await sc().record(RUN(12), T0 + DAY_MS);
    expect(sc().flakyIssues().map((i) => i.title), sc().diag()).toEqual([]);
  });
});
