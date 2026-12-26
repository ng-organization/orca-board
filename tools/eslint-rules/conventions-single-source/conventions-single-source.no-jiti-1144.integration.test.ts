// #1144 验收预写：「约定只在一处定」验收夹具 createCheckOnlyEslint 不再交给 ESLint 自己去磁盘找 eslint.config.ts、
// 再用 jiti 在整次运行共用、开跑时为空的 TMPDIR 下冷转译整串 TS 配置（CI 上 moved-packages 首条用例撞 5s 超时的根因），
// 改为和 tools/testing/fixtures/eslint-runner.ts 一样复用进程里已加载的仓库配置（overrideConfigFile: true + baseConfig）。
// 同时零放松：只跑这条检查的 eslint 对每条违规照样报、对定它的包里照样不报，报出的每一条和整仓语法级 eslint 逐条一致。
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ESLint, type Linter } from "eslint";
import tseslint from "typescript-eslint";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { REPO_ROOT, createSyntaxOnlyRepoEslint } from "../../testing/fixtures/eslint-runner.ts";
import {
  CASES,
  OWNER_DIRS,
  PROBES,
  collectCaseOutcomes,
  createCheckOnlyEslint,
  lintAt,
  type OwnerPackage,
} from "./conventions-single-source.acceptance-test-fixture.ts";

const REPO_ESLINT_CONFIG = join(REPO_ROOT, "eslint.config.ts");
const OUTSIDE_PATH = "apps/server/src/conventions-sample.ts";
const OWNERS: readonly OwnerPackage[] = ["host-runtime", "contract", "leak-scan"];
// createCheckOnlyEslint 按规则集缓存实例；多带一个仓库里不存在的规则名，拿到一份从没检查过的新实例，实际跑哪些规则不变。
const FRESH_INSTANCE_MARKER = "orca/fresh-instance-marker-1144";

const reference = createSyntaxOnlyRepoEslint();
let checkRuleIds: ReadonlySet<string> = new Set();

beforeAll(async () => {
  ({ checkRuleIds } = await collectCaseOutcomes());
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function describeMessages(messages: readonly Linter.LintMessage[]): readonly string[] {
  return messages.map((m) => `${m.ruleId ?? "fatal"}@${String(m.line)}:${String(m.column)} ${m.message}`);
}

async function checkOnlyMessages(code: string, path: string): Promise<readonly string[]> {
  return describeMessages(await lintAt(createCheckOnlyEslint(checkRuleIds), code, path));
}

async function referenceMessages(code: string, path: string): Promise<readonly string[]> {
  const messages = await lintAt(reference, code, path);
  return describeMessages(messages.filter((m) => m.ruleId === null || checkRuleIds.has(m.ruleId)));
}

it("#1144 探针自证：不带 overrideConfigFile 的 ESLint 会去磁盘找到仓库 eslint.config.ts（找到就会交给 jiti 加载）", async () => {
  const discovering = new ESLint({ cwd: REPO_ROOT, overrideConfig: [tseslint.configs.disableTypeChecked] });
  expect(await discovering.findConfigFile()).toBe(REPO_ESLINT_CONFIG);
});

it("#1144 根因：createCheckOnlyEslint 不去磁盘找 eslint.config.ts，和 eslint-runner.ts 一样复用进程里已加载的仓库配置", async () => {
  expect([...checkRuleIds], "仓库 eslint 配置里找不到这条检查").not.toEqual([]);
  const eslint = createCheckOnlyEslint(checkRuleIds);
  expect(await eslint.findConfigFile(), "仍会自己找到 eslint.config.ts 并用 jiti 冷转译（缺 overrideConfigFile: true）").toBeUndefined();
  expect(await eslint.findConfigFile(join(REPO_ROOT, OUTSIDE_PATH)), `检查 ${OUTSIDE_PATH} 时仍会自己找配置文件`).toBeUndefined();
});

it("#1144 根因：在全新的空 TMPDIR 下第一次用 createCheckOnlyEslint 检查，不落任何 jiti 冷转译缓存", async () => {
  const cached = createCheckOnlyEslint(checkRuleIds);
  const fresh = createCheckOnlyEslint(new Set([...checkRuleIds, FRESH_INSTANCE_MARKER]));
  expect(fresh).not.toBe(cached);
  expect(createCheckOnlyEslint(checkRuleIds)).toBe(cached);
  expect(await fresh.findConfigFile(), "仍会自己找到 eslint.config.ts（第一次检查必走 jiti）").toBeUndefined();
  const isolatedTmp = await mkdtemp(join(tmpdir(), "orca-1144-jiti-"));
  try {
    vi.stubEnv("TMPDIR", isolatedTmp);
    const messages = await lintAt(fresh, PROBES.contract, OUTSIDE_PATH);
    expect(messages, `${OUTSIDE_PATH} 写死 "/api" 没被拦`).not.toEqual([]);
    expect(existsSync(join(isolatedTmp, "jiti")), "第一次检查在空 TMPDIR 下落了 jiti 冷转译缓存").toBe(false);
  } finally {
    vi.unstubAllEnvs();
    await rm(isolatedTmp, { recursive: true, force: true });
  }
});

for (const item of CASES) {
  it(`#1144 零放松：${item.name}——只跑这条检查照样报，且和整仓语法级 eslint 逐条一致（${item.path}）`, async () => {
    const violation = await checkOnlyMessages(item.violation, item.path);
    expect(violation, `${item.path} 写死约定没被拦`).not.toEqual([]);
    expect(violation).toEqual(await referenceMessages(item.violation, item.path));
    expect(await checkOnlyMessages(item.control, item.path)).toEqual(await referenceMessages(item.control, item.path));
  });
}

for (const owner of OWNERS) {
  it(`#1144 零放松：${owner} 的约定写在 ${OUTSIDE_PATH} 照样报，且和整仓语法级 eslint 逐条一致`, async () => {
    const messages = await checkOnlyMessages(PROBES[owner], OUTSIDE_PATH);
    expect(messages, `${OUTSIDE_PATH} 写死 ${owner} 的约定没被拦`).not.toEqual([]);
    expect(messages).toEqual(await referenceMessages(PROBES[owner], OUTSIDE_PATH));
  });

  it(`#1144 不误报：${owner} 的约定写在定它的 ${OWNER_DIRS[owner]} 里不报`, async () => {
    const path = `${OWNER_DIRS[owner]}src/conventions-sample.ts`;
    expect(await checkOnlyMessages(PROBES[owner], path)).toEqual([]);
    expect(await referenceMessages(PROBES[owner], path)).toEqual([]);
  });
}
