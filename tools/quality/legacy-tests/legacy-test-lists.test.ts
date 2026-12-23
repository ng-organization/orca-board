// 出错路径：源码解析不了、清单不是合法 JSON，都要报出来并说清是哪个文件，不能当没事。
import { expect, it } from "vitest";
import { buildLegacyListTexts, checkLegacyTestLists } from "./legacy-test-lists.ts";
import { NUMBERED_TEST_LIST, SOURCE_TEXT_READ_LIST } from "./test-file-scope.ts";

const TEST_FILE = "apps/server/src/service/work-groups/queue.test.ts";

function reader(texts: Readonly<Record<string, string>>): (filePath: string) => Promise<string | null> {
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
