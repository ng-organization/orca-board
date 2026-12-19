// #194 验收预写：第 1 条「约定只在一处定」检查。
// 不绑规则名：同一路径下「违规写法」比「对照写法」多报出来的规则，就当作这条检查；
// 照仓库现有 lint 规则测试的做法，用仓库真实的 eslint.config.ts、不带类型信息跑。
// 用例表和认定办法在 conventions-single-source.acceptance-test-fixture.ts；
// 第 2 条（全仓扫描）在 conventions-single-source.repo-scan.acceptance.e2e.test.ts。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as contractExports from "@orca-board/contract";
import { parseJson } from "@orca-board/contract";
import * as hostRuntimeExports from "@orca-board/host-runtime";
import * as leakScanExports from "@orca-board/leak-scan";
import { beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { REPO_ROOT } from "../../testing/fixtures/eslint-runner.ts";
import {
  CASES,
  collectCaseOutcomes,
  type CaseOutcomes,
  type OwnerPackage,
} from "./conventions-single-source.acceptance-test-fixture.ts";

let caseOutcomes: CaseOutcomes = { outcomes: new Map(), checkRuleIds: new Set() };

const OWNER_MODULES: Readonly<Record<OwnerPackage, object>> = {
  "host-runtime": hostRuntimeExports,
  contract: contractExports,
  "leak-scan": leakScanExports,
};

function exportedValueNames(owner: OwnerPackage): readonly string[] {
  return Object.keys(OWNER_MODULES[owner]).filter((name) => name.length >= 4 && !owner.includes(name.toLowerCase()));
}

beforeAll(async () => {
  caseOutcomes = await collectCaseOutcomes();
});

function mentionsExport(message: string, names: readonly string[]): boolean {
  return names.some((name) => new RegExp(`(?:^|[^A-Za-z0-9_$])${name}(?:[^A-Za-z0-9_$]|$)`, "u").test(message));
}

for (const item of CASES) {
  it(`${item.name}：变红，报错写明该引 ${item.owner} 的哪个导出`, () => {
    const messages = (caseOutcomes.outcomes.get(item.name)?.checkMessages ?? []).map((m) => m.message);
    expect(messages, "这一处违规没有被任何检查拦下").not.toEqual([]);
    const names = exportedValueNames(item.owner);
    const pointing = messages.filter((m) => m.includes(item.owner) && mentionsExport(m, names));
    expect(pointing, `报错里没写明 @orca-board/${item.owner} 的导出：${messages.join(" | ")}`).not.toEqual([]);
  });
}

it("第 1 条：检查跑在 pnpm run check 里（check 跑分批 lint，lint 仍用仓库 eslint.config.ts 查全仓）", () => {
  const pkg = parseJson(
    readFileSync(join(REPO_ROOT, "package.json"), "utf8"),
    z.object({ scripts: z.record(z.string(), z.string()) }),
  );
  expect(pkg.scripts["check"]?.split("&&").map((s) => s.trim())).toContain("pnpm run lint");
  const lintScript = pkg.scripts["lint"] ?? "";
  const match = /^node tools\/run-with-ci-env\.ts node (tools\/quality\/[\w./-]+\.ts)(?:\s+[^&|;]*)?$/u.exec(lintScript);
  expect(match, `lint 应经 tools/run-with-ci-env.ts 调用 tools/quality/ 下的分批脚本，实际为：${lintScript}`).not.toBeNull();
  expect(existsSync(join(REPO_ROOT, match?.[1] ?? ""))).toBe(true);
  expect([...caseOutcomes.checkRuleIds], "仓库 eslint 配置里找不到这条检查").not.toEqual([]);
});
