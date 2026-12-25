// #891 验收预写（母单 #888 第 4 条）：重复代码检查分两道——非测试代码照旧 0 重复，测试文件另用一份独立阈值的配置。
// 这一份直接拿两份真实配置跑 jscpd：
// - AC1：tools/quality/jscpd.json 的口径一点不放宽（threshold 0、gitignore false、照旧排除 *.test.ts(x)），埋 10+ 行重复必红；
// - AC2：tools/quality/jscpd-tests.json 存在、是合法 JSON、gitignore false、threshold 是 (0, 5] 之间的数，且不低于本仓实测；
//   「上限要跟着主干降」由程序自己收紧（#1320，见 ../dup-ceiling/），不再在这里要求文件里的数紧贴实测；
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
import { DUP_GATES } from "../check-dup.ts";
import { DUP_CEILING_MARGIN } from "../dup-ceiling/dup-ceiling.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const CODE_CONFIG = join(REPO_ROOT, "tools", "quality", "jscpd.json");
const TESTS_CONFIG = join(REPO_ROOT, "tools", "quality", "jscpd-tests.json");
const SCAN_TARGETS = ["apps", "packages", "tools"] as const;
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

const ORIGINAL_TESTS_RULES = {
  threshold: 2.9,
  minLines: 10,
  minTokens: 50,
  gitignore: false,
  pattern: "**/*.test.{ts,tsx}",
  ignore: ["**/node_modules/**", "**/dist/**", "**/coverage/**"],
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

it("AC2：测试那道在本仓真的扫到了测试文件，threshold 不低于全仓测试文件实测重复率", async () => {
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

it("#1832 数值一字不差：jscpd-tests.json（threshold 2.9、minLines 10、minTokens 50）、收紧余量 0.5 与两道入口保持原值", async () => {
  const raw = parseJson(
    await readFile(TESTS_CONFIG, "utf8"),
    z.record(z.string(), z.unknown()),
  );
  const rules = Object.fromEntries(Object.entries(raw).filter(([key]) => key !== "reporters"));
  const ignore = z.array(z.string()).parse(rules["ignore"]);
  expect({ ...rules, ignore: sortedCopy(ignore) }).toEqual({
    ...ORIGINAL_TESTS_RULES,
    ignore: sortedCopy(ORIGINAL_TESTS_RULES.ignore),
  });
  expect(DUP_CEILING_MARGIN).toBe(0.5);
  expect(DUP_GATES).toEqual([
    { label: "非测试代码", configPath: "tools/quality/jscpd.json" },
    { label: "测试文件", configPath: "tools/quality/jscpd-tests.json" },
  ]);
});

it("#1832 非测试代码超一点就拦：总重复率低于 1% 时，不足最小行数的片段放过，刚达最小行数（0.77%）必红", async () => {
  const dir = await makeTempDir("code-tight-boundary");
  const leftBase = codeBlock("leftUnique", 700, 11);
  const rightBase = codeBlock("rightUnique", 700, 29);

  const justBelowPiece = codeBlock("tinyShared", 3, 503);
  await plantFiles(dir, {
    "src/left.ts": `${leftBase}${justBelowPiece}`,
    "src/right.ts": `${rightBase}${justBelowPiece}`,
  });
  const underMinLines = await jscpdWithReport(["--config", CODE_CONFIG, dir]);
  expect(underMinLines.run.status, underMinLines.run.output).toBe(0);
  expect(underMinLines.report.statistics.total.clones).toBe(0);

  const justAtEdgePiece = codeBlock("edgeShared", 4, 503);
  await plantFiles(dir, {
    "src/left.ts": `${leftBase}${justAtEdgePiece}`,
    "src/right.ts": `${rightBase}${justAtEdgePiece}`,
  });
  const atEdge = await jscpdWithReport(["--config", CODE_CONFIG, dir]);
  expect(atEdge.run.status, atEdge.run.output).not.toBe(0);
  expect(atEdge.report.statistics.total.clones).toBe(1);
  expect(atEdge.report.statistics.total.percentage).toBeGreaterThan(0);
  expect(atEdge.report.statistics.total.percentage).toBeLessThan(1);
});

it("#1832 测试文件超一点就拦：紧贴 2.9% 阈值，2.84%（<= 2.9%）放过，2.94%（刚过 2.9%、< 3.0%）必红", async () => {
  const dir = await makeTempDir("tests-tight-boundary");
  const alphaBase = codeBlock("alphaUnique", 480, 13);
  const betaBase = codeBlock("betaUnique", 480, 37);

  const underThresholdCopy = codeBlock("sharedUnder", 22, 701);
  await plantFiles(dir, {
    "src/alpha.test.ts": `${alphaBase}${underThresholdCopy}`,
    "src/beta.test.ts": `${betaBase}${underThresholdCopy}`,
  });
  const under = await jscpdWithReport(["--config", TESTS_CONFIG, dir]);
  expect(under.report.statistics.total.percentage).toBeGreaterThan(2.8);
  expect(under.report.statistics.total.percentage).toBeLessThanOrEqual(2.9);
  expect(under.run.status, under.run.output).toBe(0);

  const overThresholdCopy = codeBlock("sharedOver", 23, 709);
  await plantFiles(dir, {
    "src/alpha.test.ts": `${alphaBase}${overThresholdCopy}`,
    "src/beta.test.ts": `${betaBase}${overThresholdCopy}`,
  });
  const over = await jscpdWithReport(["--config", TESTS_CONFIG, dir]);
  expect(over.report.statistics.total.percentage).toBeGreaterThan(2.9);
  expect(over.report.statistics.total.percentage).toBeLessThan(3);
  expect(over.run.status, over.run.output).not.toBe(0);
});
