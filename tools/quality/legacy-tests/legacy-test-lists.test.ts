// 出错路径：源码解析不了、清单不是合法 JSON、清单被删或换成符号链接，都要报出来并说清是哪个文件，不能当没事。
import { mkdtemp, rm, symlink, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { readRepoTrackedFileText } from "../check-shared.ts";
import { buildLegacyListTexts, checkLegacyTestLists } from "./legacy-test-lists.ts";
import { createSourceTextReadConfig } from "./source-text-read-config.ts";
import { NUMBERED_TEST_LIST, SOURCE_TEXT_READ_LIST } from "./test-file-scope.ts";

const TEST_FILE = "apps/server/src/service/work-groups/queue.test.ts";

function reader(texts: Readonly<Record<string, string | null>>): (filePath: string) => Promise<string | null> {
  return (filePath) => Promise.resolve(texts[filePath] ?? null);
}

it("测试源码解析不了时报错，写明文件和行号", async () => {
  const broken = 'import { readFileSync } from "node:fs";\nconst = readFileSync;\n';
  await expect(buildLegacyListTexts([TEST_FILE], reader({ [TEST_FILE]: broken }))).rejects.toThrow(`${TEST_FILE}:2 解析不了`);
});

it.each([NUMBERED_TEST_LIST, SOURCE_TEXT_READ_LIST])("%s 不是合法 JSON 或不是路径数组时报错，写明是哪份清单", async (list) => {
  for (const text of ["[", '{"files": []}', "[1]"]) {
    await expect(checkLegacyTestLists([], reader({ [list]: text }))).rejects.toThrow(`${list} 不是路径组成的 JSON 数组`);
  }
});

const LISTS = [NUMBERED_TEST_LIST, SOURCE_TEXT_READ_LIST];
const EMPTY_LISTS = Object.fromEntries(LISTS.map((list) => [list, "[]\n"]));

it.each(LISTS)("%s 换成指向加长清单的符号链接时报错；分叉点上没有它就放行", async (list) => {
  const dir = await mkdtemp(join(tmpdir(), "orca-legacy-lists-"));
  try {
    for (const path of LISTS) {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      if (path !== list) await writeFile(join(dir, path), "[]\n");
    }
    await writeFile(join(dir, "longer.json"), JSON.stringify([TEST_FILE]));
    await symlink(join(dir, "longer.json"), join(dir, list));
    const readCurrent = (path: string): Promise<string | null> => readRepoTrackedFileText(dir, path);

    const violations = await checkLegacyTestLists([], readCurrent, reader(EMPTY_LISTS));
    expect(violations.map((violation) => violation.path)).toEqual([list]);
    expect(violations[0]?.message).toContain("恢复成普通文件");
    expect(await checkLegacyTestLists([], readCurrent, reader({}))).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it.each(LISTS)("%s 被删掉时报错；基准取不到时也报错，不因为清单不在就跳过", async (list) => {
  const readCurrent = reader({ ...EMPTY_LISTS, [list]: null });
  const violations = await checkLegacyTestLists([], readCurrent, reader(EMPTY_LISTS));
  expect(violations.map((violation) => violation.path)).toEqual([list]);
  expect(violations[0]?.message).toContain("恢复成普通文件");

  const unreachable = await checkLegacyTestLists([], readCurrent, () => Promise.reject(new Error("算不出 merge-base")));
  expect(unreachable.map((violation) => violation.path)).toEqual(LISTS);
  expect(unreachable.every((violation) => violation.message.includes("算不出 merge-base"))).toBe(true);
});

it("没有存量清单文件时，读源码规则配置一个测试文件都不放过", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orca-legacy-no-list-"));
  try {
    expect(createSourceTextReadConfig(dir).ignores).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
