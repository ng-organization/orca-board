import { join } from "node:path";
import extractDepcruiseOptions from "dependency-cruiser/config-utl/extract-depcruise-options";
import { beforeAll, expect, it } from "vitest";
import {
  REPO_ROOT,
  cruiseTempWorkspace,
  initBaseCruiseOptions,
} from "../../testing/fixtures/check-deps-fixture.ts";

const ruleComments = new Map<string, string>();

beforeAll(async () => {
  await initBaseCruiseOptions();
  const options = await extractDepcruiseOptions(join(REPO_ROOT, ".dependency-cruiser.mjs"));
  for (const rule of options.ruleSet?.forbidden ?? []) {
    if (rule.name !== undefined) ruleComments.set(rule.name, rule.comment ?? "");
  }
});

const importing = (specifier: string): string => `import * as dep from "${specifier}";\nexport const part = dep;\n`;
const READS_FILES = 'import { readdirSync } from "node:fs";\nexport const list = readdirSync;\n';

it("第 2 条：小文件引自己包的入口或 contract.ts 被拦下，报错写明只引定义用的模块和自己功能里的文件", async () => {
  const base = {
    "packages/contract/src/api-definition/contract.ts": "export const contract = {};\n",
    "packages/contract/src/api-definition/contract-part.ts": "export const define = 1;\n",
    "packages/contract/src/work-groups/schema.ts": "export const schema = 1;\n",
    "packages/i18n/src/types.ts": "export const define = 1;\n",
  };
  const blocked = {
    "packages/contract/src/work-groups/by-path.part.ts": importing("../index.ts"),
    "packages/contract/src/work-groups/by-name.part.ts": importing("@orca-board/contract"),
    "packages/contract/src/work-groups/by-contract.part.ts": importing("../api-definition/contract.ts"),
    "packages/i18n/zh-CN/by-path.part.ts": importing("../src/index.ts"),
    "apps/server/src/service/by-path.part.ts": importing("../index.ts"),
  };
  const allowed = {
    "packages/contract/src/work-groups/definition.part.ts": importing("../api-definition/contract-part.ts"),
    "packages/contract/src/work-groups/own-feature.part.ts": importing("./schema.ts"),
    "packages/contract/src/work-groups/ordinary.ts": importing("../api-definition/contract.ts"),
    "packages/i18n/zh-CN/definition.part.ts": importing("../src/types.ts"),
    // 别的包的入口照旧能引，拦的只是自己包的。
    "apps/server/src/service/other-package.part.ts": importing("@orca-board/contract"),
  };
  const outcome = await cruiseTempWorkspace({ ...base, ...blocked, ...allowed });
  const { violations } = outcome.result.summary;
  expect(outcome.exitCode).not.toBe(0);
  expect([...new Set(violations.map((v) => v.from))].sort()).toEqual(Object.keys(blocked).sort());

  const withoutHint = Object.keys(blocked).filter(
    (file) =>
      !violations.some((v) => {
        const comment = ruleComments.get(v.rule.name) ?? "";
        return v.from === file && comment.includes("定义") && comment.includes("自己功能");
      }),
  );
  expect(withoutHint).toEqual([]);
});

it("第 3 条：契约包里只有扫目录的那一个文件能引 node:*，别的文件照旧被拦", async () => {
  const blocked = [
    "packages/contract/src/api-definition/part-modules.bundled.ts",
    "packages/contract/src/api-definition/other-modules.node.ts",
    "packages/contract/src/quota/part-modules.node.ts",
    "packages/contract/src/quota/watchdog.part.ts",
  ];
  const outcome = await cruiseTempWorkspace({
    "packages/contract/src/api-definition/part-modules.node.ts": READS_FILES,
    ...Object.fromEntries(blocked.map((file) => [file, READS_FILES])),
  });
  const { violations } = outcome.result.summary;
  expect(violations.map((v) => `${v.rule.name} ${v.from}`).sort()).toEqual(
    blocked.map((file) => `contract-no-node-core ${file}`).sort(),
  );
});
