// #845 验收预写（端到端，在临时仓库副本里真跑 package.json 的 lint 脚本）：
// AC1：分批覆盖的文件 === eslint . 会查的文件；新增未归批的文件 / 顶层目录时覆盖校验立刻报错退出非 0 并列出漏掉的路径；
// AC2：每批独立 eslint --max-warnings=0 子进程、至少 2 批，任一批失败整体非 0，错误与告警都拦；
// AC3：不传参数跑覆盖校验 + 全部批次；显式传文件路径（pnpm run lint -- <文件>）只对该文件跑 eslint 并给对退出码。
// 夹具做法见 lint-batches.acceptance.e2e-helper.ts：批次模式下 eslint 子进程被探针接管、按模式直接退出，不真跑全仓 lint；
// 显式路径模式放行真跑，被测文件旁放一份只含它的小 tsconfig，避免冷启动整仓类型服务。
// 对实现的约定（不绑内部函数名）：eslint 子进程经 node 跑 eslint/bin/eslint.js（node_modules/.bin/eslint、
// pnpm exec eslint、process.execPath + eslint.js 都算），且子进程环境继承 NODE_OPTIONS 与其他环境变量（可追加，不可整个替换）；
// 覆盖校验在拉起第一个批次之前完成。
// @reads-real-docs: createRepoCopy 把整个仓库复制成临时副本，复制时会读到文档
import { rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { ESLint, type Linter } from "eslint";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import {
  REPO_ROOT,
  createRepoCopy,
  hasMaxWarningsZero,
  isCoveredByRuns,
  removeRepoCopy,
  runLintScript,
  syncCopyIndex,
  writeCopyFile,
  type EslintRun,
  type RepoCopy,
} from "./lint-batches.acceptance.e2e-helper.ts";

const repoRequire = createRequire(import.meta.url);
const CLEAN_MODULE = "export const lintBatchesProbe = 1;\n";
const PROBE_DIR = "tools/zz-lint-probe-845";
const PROBE_TSCONFIG = `${JSON.stringify({ extends: "../../tsconfig.base.json", compilerOptions: { types: [] }, include: ["*.ts"] })}\n`;
const GOOD_SOURCE = "export function add(left: number, right: number): number {\n  return left + right;\n}\n";
const TYPED_ERROR_SOURCE = "export function pick(text: string): number {\n  if (text) {\n    return 1;\n  }\n  return 0;\n}\n";
const WARNING_ONLY_SOURCE = `// eslint-disable-next-line no-console\n${GOOD_SOURCE}`;
const LOOSENING_FLAGS = ["--rule", "-c", "--config", "--no-config-lookup", "--quiet", "--no-ignore", "--report-unused-disable-directives-severity"];

let copy: RepoCopy;
let createdCopy: RepoCopy | undefined;
let oracle: ESLint | undefined;
const cleanupPaths: string[] = [];

beforeAll(async () => {
  copy = createRepoCopy();
  createdCopy = copy;
  // 预热：加载 eslint.config.ts 并完成配置归一化，避免这部分耗时记进第一条用例
  await filterLintedByEslintDot(["eslint.config.ts"]);
});

afterEach(() => {
  while (cleanupPaths.length > 0) {
    const path = cleanupPaths.pop();
    if (path !== undefined) rmSync(join(copy.root, path), { recursive: true, force: true });
  }
  syncCopyIndex(copy.root);
});

afterAll(() => {
  removeRepoCopy(createdCopy);
});

function inject(cleanupPath: string, files: readonly (readonly [string, string])[]): void {
  cleanupPaths.push(cleanupPath);
  for (const [file, content] of files) writeCopyFile(copy, file, content);
  syncCopyIndex(copy.root);
}

function isFlatConfigList(value: unknown): value is Linter.Config[] {
  return Array.isArray(value) && value.every((item) => typeof item === "object" && item !== null);
}

function getOracle(): ESLint {
  if (oracle !== undefined) return oracle;
  const loaded: unknown = repoRequire(join(REPO_ROOT, "eslint.config.ts"));
  const config: unknown = typeof loaded === "object" && loaded !== null && "default" in loaded ? loaded.default : loaded;
  if (!isFlatConfigList(config)) throw new Error("eslint.config.ts 默认导出不是 Flat Config 数组");
  oracle = new ESLint({ cwd: copy.root, overrideConfigFile: true, baseConfig: config });
  return oracle;
}

/** 与 eslint . 同一套规则（同一份 eslint.config.ts、同一仓库根）判断：这些文件里哪些会被 eslint . 查 */
async function filterLintedByEslintDot(files: readonly string[]): Promise<string[]> {
  const linted: string[] = [];
  for (const file of files) {
    const config: unknown = await getOracle().calculateConfigForFile(join(copy.root, file));
    if (config !== undefined) linted.push(file);
  }
  return linted;
}

function describeRuns(runs: readonly EslintRun[]): string {
  return JSON.stringify(runs.map((run) => run.args)).slice(0, 2000);
}

it("AC1 / AC3：干净仓库上不传参数，覆盖校验通过、全部批次跑完退出 0，eslint . 会查的每个文件都落在某个批次里", async () => {
  const result = await runLintScript(copy, "pass", []);
  expect(result.exitCode, result.output).toBe(0);
  const expected = await filterLintedByEslintDot(copy.files);
  expect(expected.length).toBeGreaterThan(1000);
  const uncovered = expected.filter((file) => !isCoveredByRuns(result.eslintRuns, file));
  expect(uncovered, `这些文件 eslint . 会查，但没有任何批次查；批次：${describeRuns(result.eslintRuns)}`).toEqual([]);
});

it("AC2：不传参数时拉起至少 2 个独立 eslint 子进程，每批带 --max-warnings=0、不把 . 整仓塞给一个进程、不带放宽参数", async () => {
  const result = await runLintScript(copy, "pass", []);
  expect(result.exitCode, result.output).toBe(0);
  const runs = result.eslintRuns;
  expect(new Set(runs.map((run) => run.pid)).size, describeRuns(runs)).toBeGreaterThanOrEqual(2);
  expect(runs.filter((run) => !hasMaxWarningsZero(run.args)).map((run) => run.args)).toEqual([]);
  expect(runs.filter((run) => run.targets.includes("")).map((run) => run.args)).toEqual([]);
  const loosened = runs.filter((run) => run.args.some((arg) => LOOSENING_FLAGS.some((flag) => arg === flag || arg.startsWith(`${flag}=`))));
  expect(loosened.map((run) => run.args)).toEqual([]);
});

it("AC1：新增未归批的顶层目录（含 .ts 与 .mjs）时，覆盖校验在拉起任何批次前报错退出非 0，并列出漏掉的文件", async () => {
  inject("zz-unbatched-845", [
    ["zz-unbatched-845/probe.ts", CLEAN_MODULE],
    ["zz-unbatched-845/probe.mjs", CLEAN_MODULE],
  ]);
  expect(await filterLintedByEslintDot(["zz-unbatched-845/probe.ts", "zz-unbatched-845/probe.mjs"])).toHaveLength(2);
  const result = await runLintScript(copy, "pass", []);
  expect(result.exitCode, result.output).not.toBe(0);
  expect(result.output).toContain("zz-unbatched-845/probe.ts");
  expect(result.output).toContain("zz-unbatched-845/probe.mjs");
  expect(result.eslintRuns.map((run) => run.args), "覆盖校验没过却已拉起批次").toEqual([]);
});

const ANYWHERE_CASES = [
  { name: "仓库根新增 .ts 文件", cleanup: "zz-unbatched-845.ts", file: "zz-unbatched-845.ts" },
  { name: "仓库根新增 .mjs 文件", cleanup: "zz-unbatched-845.mjs", file: "zz-unbatched-845.mjs" },
  { name: "apps/ 下新增应用目录", cleanup: "apps/zz-unbatched-845", file: "apps/zz-unbatched-845/src/probe.ts" },
  { name: "packages/ 下新增包目录", cleanup: "packages/zz-unbatched-845", file: "packages/zz-unbatched-845/src/probe.ts" },
  { name: "tools/ 下新增功能目录", cleanup: "tools/zz-unbatched-845", file: "tools/zz-unbatched-845/probe.ts" },
  { name: "点目录下新增脚本", cleanup: ".github/zz-unbatched-845.mjs", file: ".github/zz-unbatched-845.mjs" },
] as const;

for (const item of ANYWHERE_CASES) {
  it(`AC1：${item.name}时绝不静默跳过——要么覆盖校验报错退出非 0 并列出它，要么它落在某个批次里`, async () => {
    inject(item.cleanup, [[item.file, CLEAN_MODULE]]);
    expect(await filterLintedByEslintDot([item.file]), "前提：eslint . 会查这个文件").toEqual([item.file]);
    const result = await runLintScript(copy, "pass", []);
    const reported = result.exitCode !== 0 && result.output.includes(item.file) && result.eslintRuns.length === 0;
    const covered = result.exitCode === 0 && isCoveredByRuns(result.eslintRuns, item.file);
    const detail = `退出码 ${String(result.exitCode)}；批次：${describeRuns(result.eslintRuns)}\n${result.output}`;
    expect(reported || covered, detail).toBe(true);
  });
}

it("AC1：eslint 忽略目录（dist、coverage、node_modules）里的文件不算漏也不算多，覆盖校验照常通过", async () => {
  inject("apps/server/dist", [["apps/server/dist/zz-845.ts", CLEAN_MODULE]]);
  inject("coverage", [["coverage/zz-845.ts", CLEAN_MODULE]]);
  inject("packages/contract/coverage", [["packages/contract/coverage/zz-845.js", CLEAN_MODULE]]);
  inject("tools/zz-845-ignored", [["tools/zz-845-ignored/node_modules/zz/index.js", CLEAN_MODULE]]);
  const result = await runLintScript(copy, "pass", []);
  expect(result.exitCode, result.output).toBe(0);
  expect(result.eslintRuns.length).toBeGreaterThanOrEqual(2);
});

it("AC2：第一个批次失败时，分批执行器以非 0 退出", async () => {
  const result = await runLintScript(copy, "fail-first", []);
  expect(result.eslintRuns.length).toBeGreaterThanOrEqual(1);
  expect(result.exitCode, result.output).not.toBe(0);
});

it("AC2：只有后面某个批次失败、其余都通过时，分批执行器仍以非 0 退出", async () => {
  const result = await runLintScript(copy, "fail-second", []);
  expect(result.eslintRuns.length, describeRuns(result.eslintRuns)).toBeGreaterThanOrEqual(2);
  expect(result.exitCode, result.output).not.toBe(0);
});

function injectExplicitProbe(fileName: string, source: string): string {
  const file = `${PROBE_DIR}/${fileName}`;
  inject(PROBE_DIR, [
    [`${PROBE_DIR}/tsconfig.json`, PROBE_TSCONFIG],
    [file, source],
  ]);
  return file;
}

it("AC3：显式传一个合法文件路径（pnpm run lint -- <文件>）时，只对该文件跑一个 eslint --max-warnings=0 并退出 0", async () => {
  const file = injectExplicitProbe("good.ts", GOOD_SOURCE);
  const result = await runLintScript(copy, "real", [file]);
  expect(result.exitCode, result.output).toBe(0);
  expect(result.eslintRuns.map((run) => run.targets)).toEqual([[file]]);
  expect(result.eslintRuns.every((run) => hasMaxWarningsZero(run.args))).toBe(true);
});

it("AC2 / AC3：显式传含类型感知 lint 错误的文件时退出非 0，并报出该规则", async () => {
  const file = injectExplicitProbe("typed-error.ts", TYPED_ERROR_SOURCE);
  const result = await runLintScript(copy, "real", [file]);
  expect(result.exitCode, result.output).not.toBe(0);
  expect(result.output).toContain("@typescript-eslint/strict-boolean-expressions");
});

it("AC2 / AC3：显式传只有告警的文件时也退出非 0（--max-warnings=0 仍生效）", async () => {
  const file = injectExplicitProbe("warning-only.ts", WARNING_ONLY_SOURCE);
  const result = await runLintScript(copy, "real", [file]);
  expect(result.exitCode, result.output).not.toBe(0);
  expect(result.output).toContain("noInlineConfig");
});
