import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  REPO_ROOT,
  cleanupWorkDirs,
  createSmallLayoutRepo,
  findListAnchor,
  isListed,
  runSmallChecksInProcess,
  workspaceDirs,
  writeFiles,
} from "../testing/fixtures/layout-acceptance.e2e-helper.ts";

const WORK_PREFIX = join(tmpdir(), "orca-acceptance-210-");
const MOD = "export const VALUE = 1;\n";
const workDirs: string[] = [];

afterEach(async () => {
  await cleanupWorkDirs(workDirs, WORK_PREFIX);
});

function linesMentioning(output: string, needle: string): string[] {
  return output.split("\n").filter((line) => line.includes(needle));
}

function violations(pkg: string, feature: string): Readonly<Record<string, string>> {
  return {
    [`${pkg}/src/${feature}/segment9-x.ts`]: MOD,
    [`${pkg}/src/shared/single-user-sample.ts`]: "export const SINGLE_USER_SAMPLE = 1;\n",
    [`${pkg}/src/${feature}/single-user-consumer.ts`]:
      'import { SINGLE_USER_SAMPLE } from "../shared/single-user-sample.ts";\n\nexport const SINGLE_USER_DOUBLE = SINGLE_USER_SAMPLE * 2;\n',
  };
}

interface ViolationReport {
  readonly failed: boolean;
  readonly output: string;
  readonly batchWordLines: readonly string[];
  readonly singleUserSharedLines: readonly string[];
}

async function checkWithViolations(pkg: string, feature: string): Promise<ViolationReport> {
  const small = await createSmallLayoutRepo({ prefix: WORK_PREFIX, includeHostRuntime: false });
  workDirs.push(small.work);
  await writeFiles(small.repo, violations(pkg, feature));
  const { failed, output } = await runSmallChecksInProcess(small);
  const sharedLines = linesMentioning(output, `${pkg}/src/shared/single-user-sample.ts`);
  return {
    failed,
    output,
    batchWordLines: linesMentioning(output, `${pkg}/src/${feature}/segment9-x.ts`),
    singleUserSharedLines: sharedLines.filter((line) => line.includes(feature)),
  };
}

async function firstFeatureDir(pkg: string): Promise<string> {
  const src = join(REPO_ROOT, pkg, "src");
  const dirs = (await readdir(src, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && !["shared", "testing", "node_modules"].includes(entry.name))
    .map((entry) => entry.name)
    .sort();
  return dirs[0] ?? "leak-guard";
}

it("第 4 条：packages/ 下每个包都登记在 tools/layout/opened-blocks.ts 的已打开块清单里", async () => {
  const anchor = await findListAnchor(REPO_ROOT);
  expect(relative(REPO_ROOT, anchor.file)).toBe("tools/layout/opened-blocks.ts");
  const packages = await workspaceDirs(["packages"]);
  expect(packages.filter((pkg) => !isListed(anchor, pkg)), "这些包还没打开").toEqual([]);
});

it("第 4 条：packages/ 下每个包都真的在查——各放一个 src/sample-utils.ts，每个包的都被报出来", async () => {
  const small = await createSmallLayoutRepo({ prefix: WORK_PREFIX, includeHostRuntime: false });
  workDirs.push(small.work);
  const packages = await workspaceDirs(["packages"]);
  await writeFiles(small.repo, Object.fromEntries(packages.map((pkg) => [`${pkg}/src/sample-utils.ts`, MOD])));
  const result = await runSmallChecksInProcess(small);
  expect(result.failed, result.output).toBe(true);
  const unreported = packages.filter((pkg) => linesMentioning(result.output, `${pkg}/src/sample-utils`).length === 0);
  expect(unreported, `这些包放了违规文件却没报：\n${result.output}`).toEqual([]);
});


it("第 4 条：contract 里故意违反一次——api-definition/segment9-x.ts、只被 api-definition 一个功能引的 shared/ 文件，各被报出、检查变红", async () => {
  const report = await checkWithViolations("packages/contract", "api-definition");
  expect(report.failed, report.output).toBe(true);
  expect(report.batchWordLines, report.output).not.toEqual([]);
  expect(report.singleUserSharedLines, report.output).not.toEqual([]);
});

it("第 4 条：leak-scan 里故意违反一次——功能文件夹里的 segment9-x.ts、只被这一个功能引的 shared/ 文件，各被报出、检查变红", async () => {
  const report = await checkWithViolations("packages/leak-scan", await firstFeatureDir("packages/leak-scan"));
  expect(report.failed, report.output).toBe(true);
  expect(report.batchWordLines, report.output).not.toEqual([]);
  expect(report.singleUserSharedLines, report.output).not.toEqual([]);
});
