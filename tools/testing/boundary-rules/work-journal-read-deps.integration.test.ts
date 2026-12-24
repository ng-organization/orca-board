// 验收测试：#1351 流水账只是历史，起角色、放行、合并、收尾的代码不许直接引用读它的那份（work-journal-read.ts）。
// 照 check-deps.acceptance.integration.test.ts 的做法，在临时目录造文件跑依赖检查；不认规则叫什么名字，只看哪几份被报出来。
import { beforeAll, expect, it } from "vitest";
import { cruiseTempWorkspace, initBaseCruiseOptions } from "../fixtures/check-deps-fixture.ts";

const SERVICE_DIR = "apps/server/src/service";
const READ_FILE = `${SERVICE_DIR}/work-journal-read.ts`;

const STORAGE = "../adapters/sqlite/sqlite-work-journal.ts";

const BLOCKED = [
  // 起角色
  "work-group-spawn", "work-group-spawn-account", "work-group-spawn-checks", "work-group-spawn-launch", "work-group-lead-launch",
  "work-group-supervisor-relaunch",
  // 放行
  "work-group-queue",
  // 合并
  "work-group-merge", "work-group-merge-doc", "work-group-merge-watcher",
  // 收尾
  "work-group-disband-cleanup", "work-group-cleanup", "work-group-cleanup-exec", "work-group-orphan-cleanup", "work-group-reap",
].map((name) => `${SERVICE_DIR}/${name}.ts`);

/** 补记要读，进度总览只显示；自己的服务小文件当然要引。 */
const ALLOWED = ["work-journal-backfill", "work-journal.part", "overview.part", "work-group-service"].map((name) => `${SERVICE_DIR}/${name}.ts`);

async function filesReported(files: readonly string[], target: string): Promise<{ readonly exitCode: number; readonly from: string[]; readonly report: string }> {
  const outcome = await cruiseTempWorkspace({
    [READ_FILE]: "export function listOpen(): number {\n  return 0;\n}\n",
    [`${SERVICE_DIR}/work-journal-write.ts`]: "export function recordEntry(): number {\n  return 0;\n}\n",
    "apps/server/src/adapters/sqlite/sqlite-work-journal.ts": "export function getWorkJournal(): number {\n  return 0;\n}\n",
    ...Object.fromEntries(files.map((file) => [file, `import * as journal from "${target.startsWith("../") ? target : `./${target}`}";\nexport const used = journal;\n`])),
  });
  const from = [...new Set(outcome.result.summary.violations.map((violation) => violation.from))].sort();
  return { exitCode: outcome.exitCode, from, report: outcome.errLongOutput };
}

beforeAll(initBaseCruiseOptions);

it("起角色、放行、合并、收尾的代码直接引用读流水账的那份，依赖检查就红，每一份都报出来", async () => {
  const outcome = await filesReported(BLOCKED, "work-journal-read.ts");
  expect(outcome.from).toEqual([...BLOCKED].sort());
  expect(outcome.exitCode).not.toBe(0);
  expect(outcome.report).toContain("work-journal-read.ts");
});

it("守护（现在就绿）：补记、进度总览这些别的服务文件引用读的那份不红；合并代码引用记的那份也不红", async () => {
  expect(await filesReported(ALLOWED, "work-journal-read.ts")).toMatchObject({ exitCode: 0, from: [] });
  expect(await filesReported(BLOCKED, "work-journal-write.ts")).toMatchObject({ exitCode: 0, from: [] });
});

it("绕过读的那份、直接引用存储里的 sqlite-work-journal.ts，依赖检查一样红，每一份都报出来", async () => {
  const outcome = await filesReported(BLOCKED, STORAGE);
  expect(outcome.from).toEqual([...BLOCKED].sort());
  expect(outcome.exitCode).not.toBe(0);
  expect(outcome.report).toContain("sqlite-work-journal.ts");
});

it("守护（现在就绿）：流水账自己的几份服务文件引用存储那份不红", async () => {
  const own = ["work-journal-read", "work-journal-write", "work-journal-service", "work-journal-pending", "work-journal-progress"]
    .map((name) => `${SERVICE_DIR}/${name}.ts`);
  expect(await filesReported(own, STORAGE)).toMatchObject({ exitCode: 0, from: [] });
});
