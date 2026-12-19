// #891 验收预写（母单 #888 第 4 条）：重复代码检查分两道——非测试代码照旧 0 重复，测试文件另用一份独立阈值的配置。
// 这一份直接拿两份真实配置跑 jscpd：
// - AC1：tools/quality/jscpd.json 的口径一点不放宽（threshold 0、gitignore false、照旧排除 *.test.ts(x)），埋 10+ 行重复必红；
// - AC2：tools/quality/jscpd-tests.json 存在、是合法 JSON、gitignore false、threshold 是 (0, 5] 之间的数，且紧贴主干实测值；
// - AC3：测试样例里埋超过阈值的重复必红、消除后变绿；它只数测试文件（含 .test.tsx），
//   非测试文件和 node_modules、dist、coverage 下的测试文件都不算。
// 要起 jscpd 二进制子进程，所以放 integration。
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import { runJscpd } from "jscpd";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const CODE_CONFIG = join(REPO_ROOT, "tools", "quality", "jscpd.json");
const TESTS_CONFIG = join(REPO_ROOT, "tools", "quality", "jscpd-tests.json");
const SCAN_TARGETS = ["apps", "packages", "tools"] as const;
// 「紧贴」：阈值最多比主干实测的测试文件重复率高 0.5 个百分点，不能随手给个大数。
const TIGHT_MARGIN = 0.5;
const TESTS_THRESHOLD_CEILING = 5;

// 主干上 jscpd.json 现有的口径（reporters 是输出形式，不算口径，不锁）。
const ORIGINAL_CODE_RULES = {
  threshold: 0,
  minLines: 10,
  minTokens: 50,
  gitignore: false,
  ignore: [
    "**/node_modules/**",
    "**/dist/**",
    "**/coverage/**",
    "**/*.test.ts",
    "**/*.test.tsx",
  ],
} as const;

const JscpdConfigSchema = z.object({
  threshold: z.number(),
  minLines: z.number().optional(),
  minTokens: z.number().optional(),
  gitignore: z.boolean(),
});
type JscpdConfig = z.infer<typeof JscpdConfigSchema>;

const ReportSchema = z.object({
  statistics: z.object({
    total: z.object({
      clones: z.number(),
      percentage: z.number(),
      sources: z.number(),
    }),
  }),
});
type JscpdReport = z.infer<typeof ReportSchema>;

interface JscpdRun {
  readonly status: number;
  readonly output: string;
}

const tempDirs: string[] = [];

afterEach(async () => {
  const dirs = tempDirs.splice(0);
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(label: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `orca-dup-${label}-`));
  tempDirs.push(dir);
  return dir;
}

async function plantFiles(root: string, files: Readonly<Record<string, string>>): Promise<void> {
  for (const [relPath, text] of Object.entries(files)) {
    const target = join(root, relPath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text, "utf8");
  }
}

async function readConfig(path: string): Promise<JscpdConfig> {
  return parseJson(await readFile(path, "utf8"), JscpdConfigSchema);
}

function jscpd(args: readonly string[]): JscpdRun {
  const result = runJscpd([...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  return { status: result.status ?? 1, output: `${result.stdout}${result.stderr}` };
}

async function jscpdWithReport(
  args: readonly string[],
): Promise<{ readonly run: JscpdRun; readonly report: JscpdReport }> {
  const outDir = await makeTempDir("report");
  const run = jscpd(["--reporters", "json", "--output", outDir, ...args]);
  const reportText = await readFile(join(outDir, "jscpd-report.json"), "utf8");
  return { run, report: parseJson(reportText, ReportSchema) };
}

// 生成一段整块可复制的函数；seed 不同，每行的字面量就不同，互相之间不算重复。
function codeBlock(name: string, lineCount: number, seed: number): string {
  const body = Array.from(
    new Array<number>(lineCount).keys(),
    (index) =>
      `  acc = acc * ${String(seed + index)} + values[${String(index % 5)}] - ${String(seed * 3 + index)};`,
  );
  return [
    `export function ${name}(values: readonly number[]): number {`,
    "  let acc = 0;",
    ...body,
    "  return acc;",
    "}",
    "",
  ].join("\n");
}

function sortedCopy(items: readonly string[]): string[] {
  return [...items].sort((left, right) => left.localeCompare(right));
}

// 行数同时超过两份配置的 minLines 和 minTokens（每行约 12 个记号），且不少于 10 行。
function blockLinesFor(configs: readonly JscpdConfig[]): number {
  const minLines = Math.max(10, ...configs.map((config) => config.minLines ?? 0));
  const minTokens = Math.max(50, ...configs.map((config) => config.minTokens ?? 0));
  return minLines + Math.ceil(minTokens / 10) + 5;
}

it("AC1：非测试代码那道的口径不放宽——threshold 0、gitignore false、minLines/minTokens 与排除清单都跟主干一样", async () => {
  const raw = parseJson(
    await readFile(CODE_CONFIG, "utf8"),
    z.record(z.string(), z.unknown()),
  );
  const rules = Object.fromEntries(Object.entries(raw).filter(([key]) => key !== "reporters"));
  const ignore = z.array(z.string()).parse(rules["ignore"]);
  expect({ ...rules, ignore: sortedCopy(ignore) }).toEqual({
    ...ORIGINAL_CODE_RULES,
    ignore: sortedCopy(ORIGINAL_CODE_RULES.ignore),
  });
});

it("AC1 / AC3①：按 jscpd.json 检查，非测试样例埋 10+ 行重复必红；消除后变绿，且测试文件里的重复照旧不算", async () => {
  const codeConfig = await readConfig(CODE_CONFIG);
  const dir = await makeTempDir("code");
  const lines = blockLinesFor([codeConfig]);
  const duplicated = codeBlock("sumUp", lines, 7);
  const testCopy = codeBlock("checkUp", lines, 41);
  await plantFiles(dir, {
    "src/first.ts": duplicated,
    "src/second.ts": duplicated,
    "src/first.test.ts": testCopy,
    "src/second.test.ts": testCopy,
  });

  const bad = jscpd(["--config", CODE_CONFIG, dir]);
  expect(bad.status, bad.output).not.toBe(0);

  await plantFiles(dir, { "src/second.ts": codeBlock("sumDown", lines, 19) });
  const good = jscpd(["--config", CODE_CONFIG, dir]);
  expect(good.status, good.output).toBe(0);
});

it("AC2：tools/quality/jscpd-tests.json 存在、是合法 JSON、gitignore 为 false、threshold 是 (0, 5] 之间的数", async () => {
  expect(existsSync(TESTS_CONFIG), "缺 tools/quality/jscpd-tests.json（测试文件那道的独立配置）").toBe(true);
  const config = await readConfig(TESTS_CONFIG);
  expect(config.gitignore).toBe(false);
  expect(Number.isFinite(config.threshold)).toBe(true);
  expect(config.threshold).toBeGreaterThan(0);
  expect(config.threshold).toBeLessThanOrEqual(TESTS_THRESHOLD_CEILING);
});

it("AC2：测试那道的 threshold 紧贴主干实测——不低于全仓测试文件实测重复率，高出不超过 0.5 个百分点", async () => {
  const config = await readConfig(TESTS_CONFIG);
  const { report } = await jscpdWithReport([
    "--config",
    TESTS_CONFIG,
    "--threshold",
    "100",
    ...SCAN_TARGETS,
  ]);
  const measured = report.statistics.total.percentage;
  expect(report.statistics.total.sources, "jscpd-tests.json 在本仓一个测试文件都没扫到").toBeGreaterThan(0);
  expect(measured).toBeGreaterThan(0);
  expect(config.threshold, `实测 ${String(measured)}%`).toBeGreaterThanOrEqual(measured);
  expect(config.threshold - measured, `实测 ${String(measured)}%`).toBeLessThanOrEqual(TIGHT_MARGIN);
});

it("AC3②：按 jscpd-tests.json 检查，一对测试样例埋超过阈值和最小行数/记号数的重复必红；消除后变绿", async () => {
  const testsConfig = await readConfig(TESTS_CONFIG);
  const dir = await makeTempDir("tests");
  const lines = blockLinesFor([testsConfig]);
  const duplicated = codeBlock("verifyAll", lines, 23);
  await plantFiles(dir, {
    "src/alpha.test.ts": duplicated,
    "src/beta.test.ts": duplicated,
  });

  const bad = jscpd(["--config", TESTS_CONFIG, dir]);
  expect(bad.status, bad.output).not.toBe(0);

  await plantFiles(dir, { "src/beta.test.ts": codeBlock("verifyNone", lines, 31) });
  const good = jscpd(["--config", TESTS_CONFIG, dir]);
  expect(good.status, good.output).toBe(0);
});

it("AC3③：jscpd-tests.json 只数测试文件（含 .test.tsx）——非测试文件和 node_modules、dist、coverage 下的重复都不计入", async () => {
  const testsConfig = await readConfig(TESTS_CONFIG);
  const dir = await makeTempDir("scope");
  const lines = blockLinesFor([testsConfig]);
  const nonTestCopy = codeBlock("sharedLogic", lines, 7);
  const onlyTest = codeBlock("onlyTsCase", lines, 101);
  await plantFiles(dir, {
    "src/one.ts": nonTestCopy,
    "src/two.ts": nonTestCopy,
    "src/three.tsx": nonTestCopy,
    "src/only.test.ts": onlyTest,
    "src/view.test.tsx": codeBlock("onlyTsxCase", lines, 211),
    "node_modules/pkg/copy.test.ts": onlyTest,
    "dist/copy.test.ts": onlyTest,
    "coverage/copy.test.ts": onlyTest,
  });

  const { run, report } = await jscpdWithReport(["--config", TESTS_CONFIG, dir]);
  expect(run.status, run.output).toBe(0);
  expect(report.statistics.total.clones, run.output).toBe(0);
  expect(report.statistics.total.sources, "应只扫到 src/only.test.ts 和 src/view.test.tsx 两个").toBe(2);
});
