// 待实现（同目录 part-placement.ts）的约定：checkPartPlacement(files: readonly string[]) 收仓库相对路径清单，
// 返回放错地方的 *.part.ts，每份一条 { path, message }；message 写明该放哪。不是 *.part.ts 的一律不管。
import { expect, it } from "vitest";
import { z } from "zod";

const MODULE_PATH = "./part-placement.ts";
const ViolationsSchema = z.array(z.object({ path: z.string(), message: z.string() }));

async function misplacedParts(files: readonly string[]): Promise<z.infer<typeof ViolationsSchema>> {
  const loaded: unknown = await import(MODULE_PATH);
  const check: unknown = typeof loaded === "object" && loaded !== null ? Reflect.get(loaded, "checkPartPlacement") : null;
  if (typeof check !== "function") throw new Error(`${MODULE_PATH} 没有导出函数 checkPartPlacement`);
  return ViolationsSchema.parse(Reflect.apply(check, undefined, [files]));
}

const WELL_PLACED = [
  "packages/contract/src/work-groups/watchdog.part.ts",
  "apps/server/src/service/watchdog.part.ts",
  "apps/server/src/api/watchdog.part.ts",
  // 后台这两处各层子文件夹都收（testing/ 除外）；契约只收功能文件夹下一层。
  "apps/server/src/service/work-groups/watchdog.part.ts",
  "apps/server/src/api/work-groups/watchdog.part.ts",
  "packages/i18n/zh-CN/watchdog.part.ts",
  "packages/i18n/en/watchdog.part.ts",
  "apps/server/src/adapters/sqlite/migrations/0019-watchdog.part.ts",
];

const NOT_PARTS = [
  "packages/contract/src/work-groups/watchdog.part.test.ts",
  "packages/contract/src/testing/fake-contract.ts",
  "apps/board/src/shared/watchdog-part.ts",
  "tools/layout/part.ts",
];

const CONTRACT = "packages/contract/src/";
const SERVICE = "apps/server/src/service/";
const API = "apps/server/src/api/";
const ZH = "packages/i18n/zh-CN/";
const EN = "packages/i18n/en/";
const MIGRATIONS = "apps/server/src/adapters/sqlite/migrations/";
const EVERY_PLACE = [CONTRACT, SERVICE, API, ZH, EN, MIGRATIONS];

// 放错的文件 → 报错里至少要写到的正确位置；看不出本意的，把能放的地方都列出来。
const MISPLACED: Readonly<Record<string, readonly string[]>> = {
  "packages/contract/src/testing/watchdog.part.ts": [CONTRACT],
  "packages/contract/src/work-groups/testing/watchdog.part.ts": [CONTRACT],
  "packages/contract/src/work-groups/nested/watchdog.part.ts": [CONTRACT],
  "packages/contract/src/watchdog.part.ts": [CONTRACT],
  "packages/contract/src/work-groups/watchdog-test-fixture.part.ts": [CONTRACT],
  "apps/server/src/service/testing/watchdog.part.ts": [SERVICE],
  "apps/server/src/service/work-groups/testing/watchdog.part.ts": [SERVICE],
  "apps/server/src/service/watchdog-test-fixture.part.ts": [SERVICE],
  "apps/server/src/api/testing/watchdog.part.ts": [API],
  "packages/i18n/zh-CN/nested/watchdog.part.ts": [ZH],
  "packages/i18n/en/nested/watchdog.part.ts": [EN],
  "apps/server/src/adapters/sqlite/migrations/nested/0019-watchdog.part.ts": [MIGRATIONS],
  "apps/server/src/adapters/sqlite/0019-watchdog.part.ts": [MIGRATIONS],
  "apps/server/src/adapters/sqlite/migrations/watchdog.part.ts": [MIGRATIONS],
  "apps/server/src/testing/watchdog.part.ts": [SERVICE, API],
  "packages/i18n/src/watchdog.part.ts": [ZH, EN],
  "apps/board/src/quota/watchdog.part.ts": EVERY_PLACE,
  "tools/layout/watchdog.part.ts": EVERY_PLACE,
};

it("第 6 条：放在设计稿那张表里的小文件，和不是 *.part.ts 的文件，都不报", async () => {
  expect(await misplacedParts([...WELL_PLACED, ...NOT_PARTS])).toEqual([]);
});

it("第 6 条：放进 testing/、放深一层、放到表外、名字带 -test-fixture 的都报出来，写明文件和该放哪", async () => {
  const violations = await misplacedParts([...WELL_PLACED, ...NOT_PARTS, ...Object.keys(MISPLACED)]);
  expect(violations.map((v) => v.path).sort()).toEqual(Object.keys(MISPLACED).sort());

  // 报错里照抄一遍错的路径不算写明该放哪，先去掉再比。
  const missingHints = violations.flatMap(({ path, message }) => {
    const advice = message.replaceAll(path, "");
    return (MISPLACED[path] ?? []).filter((place) => !advice.includes(place)).map((place) => `${path} 没写 ${place}`);
  });
  expect(missingHints).toEqual([]);
});
