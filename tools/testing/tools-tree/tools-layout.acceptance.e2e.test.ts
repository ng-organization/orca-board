import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  OPENED_BLOCKS_FILE,
  REPO_ROOT,
  cleanupWorkDirs,
  createSmallLayoutRepo,
  findListAnchor,
  isListed,
  runSmallChecksInProcess,
  writeFiles,
} from "../fixtures/layout-acceptance.e2e-helper.ts";

const WORK_PREFIX = join(tmpdir(), "orca-acceptance-221-");
const MOD = "export const VALUE = 1;\n";
const THEME_VIOLATION_FILE = "tools/i18n/x-helpers.ts";
const ROOT_VIOLATION_FILE = "tools/unregistered-entry.ts";
const workDirs: string[] = [];

afterEach(async () => {
  await cleanupWorkDirs(workDirs, WORK_PREFIX);
});

function linesMentioning(output: string, needle: string): string[] {
  return output.split("\n").filter((line) => line.includes(needle));
}

async function checkWithExtraFile(rel: string): Promise<{ failed: boolean; output: string; reported: readonly string[] }> {
  const small = await createSmallLayoutRepo({ prefix: WORK_PREFIX, includeHostRuntime: false });
  workDirs.push(small.work);
  await writeFiles(small.repo, { [rel]: MOD });
  const { failed, output } = await runSmallChecksInProcess(small);
  return { failed, output, reported: linesMentioning(output, rel) };
}

it("第 6 条：tools 登记在 tools/layout/opened-blocks.ts 的已打开块清单里", async () => {
  const anchor = await findListAnchor(REPO_ROOT);
  expect(isListed(anchor, "tools"), `${OPENED_BLOCKS_FILE} 里还没有 "tools" 这一行`).toBe(true);
});


it("第 6 条：故意违反——主题文件夹里放 tools/i18n/x-helpers.ts，检查变红并点名这个文件", async () => {
  const result = await checkWithExtraFile(THEME_VIOLATION_FILE);
  expect(result.failed, result.output).toBe(true);
  expect(result.reported, result.output).not.toEqual([]);
});

it("第 6 条：故意违反——tools 根上放一个没登记的 tools/unregistered-entry.ts，检查变红并点名这个文件", async () => {
  const result = await checkWithExtraFile(ROOT_VIOLATION_FILE);
  expect(result.failed, result.output).toBe(true);
  expect(result.reported, result.output).not.toEqual([]);
});
