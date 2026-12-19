// #891 验收预写（母单 #888 第 4 条）：package.json 的 check:dup 这一个入口要依次跑两道重复代码检查。
// - AC2：在本仓直接跑 package.json 里真实的 check:dup 那一行：返回 0，输出里非测试代码、测试文件两道都报了结果；
// - AC3：搭一个小样本仓库（拷 package.json 和 tools/ 下全部非测试文件，node_modules 指回本仓），
//   apps/ packages/ 里只放样例，在里面跑同一行 check:dup：非测试样例埋重复必红、测试样例埋重复必红，消除后都变绿。
//   两道各红过一次，说明哪一道都没被跳过。
// 不绑死入口脚本叫什么、放在哪：只认 package.json 里 check:dup 那一行，和 tools/quality 下的两份配置。
// 要起整条检查的子进程，所以放 e2e。
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const CONFIG_PATHS = ["tools/quality/jscpd.json", "tools/quality/jscpd-tests.json"] as const;
// 输出里认得出两道：要么印出各自的配置文件名，要么写明「非测试」和「测试」。
const CODE_GATE_MARK = /jscpd\.json|非测试/u;
const TESTS_GATE_MARK = /jscpd-tests\.json|(?<!非)测试/u;

const SAMPLE_PATHS = {
  appCode: "apps/sample/src/widget.ts",
  appTest: "apps/sample/src/widget.test.ts",
  pkgCode: "packages/sample/src/helper.ts",
  pkgTest: "packages/sample/src/helper.test.ts",
} as const;
type SampleKey = keyof typeof SAMPLE_PATHS;
const SAMPLE_KEYS: readonly SampleKey[] = ["appCode", "appTest", "pkgCode", "pkgTest"];

interface SampleRepo {
  readonly repo: string;
  readonly texts: Readonly<Record<SampleKey, string>>;
}

interface ShellRun {
  readonly status: number;
  readonly output: string;
}

const PackageSchema = z.object({ scripts: z.record(z.string(), z.string()) });
const LimitsSchema = z.object({
  minLines: z.number().optional(),
  minTokens: z.number().optional(),
});

const workDirs: string[] = [];

afterEach(async () => {
  const dirs = workDirs.splice(0);
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function checkDupLine(repo: string): Promise<string> {
  const { scripts } = parseJson(await readFile(join(repo, "package.json"), "utf8"), PackageSchema);
  const line = scripts["check:dup"];
  if (line === undefined || line.trim().length === 0) {
    throw new Error("package.json 缺 check:dup 脚本");
  }
  return line;
}

function runShellLine(line: string, cwd: string): ShellRun {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST")),
  );
  const result = spawnSync("sh", ["-c", line], {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: {
      ...inherited,
      PATH: [join(cwd, "node_modules", ".bin"), process.env["PATH"] ?? ""].join(delimiter),
      NO_COLOR: "1",
    },
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  const output = stripVTControlCharacters(`${result.stdout}${result.stderr}`);
  return { status: result.status ?? 1, output };
}

async function runCheckDup(repo: string): Promise<ShellRun> {
  return runShellLine(await checkDupLine(repo), repo);
}

function keepInMirror(source: string): boolean {
  const name = basename(source);
  return name !== "node_modules" && !/\.test\.tsx?$/u.test(name);
}

async function buildMirrorRepo(): Promise<string> {
  const work = await mkdtemp(join(tmpdir(), "orca-dup-entry-"));
  workDirs.push(work);
  const repo = join(work, "repo");
  await cp(join(REPO_ROOT, "tools"), join(repo, "tools"), { recursive: true, filter: keepInMirror });
  await cp(join(REPO_ROOT, "package.json"), join(repo, "package.json"));
  await symlink(join(REPO_ROOT, "node_modules"), join(repo, "node_modules"), "dir");
  return repo;
}

// 样例的行数要同时超过两份配置的 minLines 和 minTokens（每行十来个记号），且不少于 10 行。
async function rowsNeeded(repo: string): Promise<number> {
  const limits = await Promise.all(
    CONFIG_PATHS.map(async (rel) => parseJson(await readFile(join(repo, rel), "utf8"), LimitsSchema)),
  );
  const lineFloor = Math.max(10, ...limits.map((limit) => limit.minLines ?? 0));
  const tokenFloor = Math.max(50, ...limits.map((limit) => limit.minTokens ?? 0));
  return lineFloor + Math.ceil(tokenFloor / 10) + 5;
}

// seed 不同，每行的字面量就不同，样例之间互不重复；整份照抄才算重复。
function sampleRows(name: string, rows: number, seed: number): string {
  const lines = [`export const ${name} = [`];
  for (let row = 0; row < rows; row += 1) {
    lines.push(
      `  { id: ${String(seed * 1000 + row)}, weight: ${String(seed + row * 7)}, tag: "${name}-${String(row)}" },`,
    );
  }
  lines.push("];", "");
  return lines.join("\n");
}

async function writeSamples(repo: string, texts: Partial<Record<SampleKey, string>>): Promise<void> {
  for (const key of SAMPLE_KEYS) {
    const text = texts[key];
    if (text === undefined) {
      continue;
    }
    const target = join(repo, SAMPLE_PATHS[key]);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text, "utf8");
  }
}

async function cleanSampleRepo(): Promise<SampleRepo> {
  const repo = await buildMirrorRepo();
  const rows = await rowsNeeded(repo);
  const texts: Record<SampleKey, string> = {
    appCode: sampleRows("widgetRows", rows, 13),
    appTest: sampleRows("widgetCases", rows, 37),
    pkgCode: sampleRows("helperRows", rows, 59),
    pkgTest: sampleRows("helperCases", rows, 83),
  };
  await writeSamples(repo, texts);
  return { repo, texts };
}

interface PlantRuns {
  readonly before: ShellRun;
  readonly planted: ShellRun;
  readonly after: ShellRun;
}

// 干净时跑一次 → 把 copyFrom 整份抄进 target 再跑一次 → 还原后再跑一次。
async function runAroundPlant(
  sample: SampleRepo,
  target: SampleKey,
  copyFrom: SampleKey,
): Promise<PlantRuns> {
  const before = await runCheckDup(sample.repo);
  await writeSamples(sample.repo, { [target]: sample.texts[copyFrom] });
  const planted = await runCheckDup(sample.repo);
  await writeSamples(sample.repo, { [target]: sample.texts[target] });
  const after = await runCheckDup(sample.repo);
  return { before, planted, after };
}

it("AC2：在本仓跑 package.json 里真实的 check:dup 那一行返回 0，输出里非测试代码、测试文件两道都报了结果", async () => {
  const run = await runCheckDup(REPO_ROOT);
  expect(run.status, run.output).toBe(0);
  expect(run.output, "输出里看不出跑了非测试代码那道").toMatch(CODE_GATE_MARK);
  expect(run.output, "输出里看不出跑了测试文件那道").toMatch(TESTS_GATE_MARK);
});

it("AC3①：经 check:dup 入口，样本仓库里非测试样例埋 10+ 行重复必红，消除后变绿", async () => {
  const { before, planted, after } = await runAroundPlant(await cleanSampleRepo(), "pkgCode", "appCode");
  expect(before.status, before.output).toBe(0);
  expect(planted.status, `非测试样例埋了重复却没红：\n${planted.output}`).not.toBe(0);
  expect(after.status, after.output).toBe(0);
});

it("AC3②：经 check:dup 入口，样本仓库里测试样例埋超过阈值的重复必红，消除后变绿", async () => {
  const { before, planted, after } = await runAroundPlant(await cleanSampleRepo(), "pkgTest", "appTest");
  expect(before.status, before.output).toBe(0);
  expect(planted.status, `测试样例埋了重复却没红：\n${planted.output}`).not.toBe(0);
  expect(after.status, after.output).toBe(0);
});
