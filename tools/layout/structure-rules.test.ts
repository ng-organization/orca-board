import { expect, it } from "vitest";
import { checkBlockStructureAndNaming } from "./structure-rules.ts";

it("合规的功能分目录、后台三层与单功能包均零报错", () => {
  expect(
    checkBlockStructureAndNaming("packages/contract", [
      "packages/contract/package.json",
      "packages/contract/src/index.ts",
      "packages/contract/src/config/port.ts",
      "packages/contract/src/config/port.test.ts",
      "packages/contract/src/tar/archive.ts",
      "packages/contract/src/files/atomic-write.ts",
    ]),
  ).toEqual([]);

  expect(
    checkBlockStructureAndNaming("apps/server", [
      "apps/server/src/index.ts",
      "apps/server/src/api/questions/route.ts",
      "apps/server/src/service/questions/manager.ts",
      "apps/server/src/adapters/sqlite/store.ts",
    ]),
  ).toEqual([]);

  expect(
    checkBlockStructureAndNaming("packages/charters", [
      "packages/charters/src/index.ts",
      "packages/charters/src/render.ts",
      "packages/charters/src/render.test.ts",
    ]),
  ).toEqual([]);
});

it("拦下不在词表的目录、技术分类目录、acceptance/、分散说明与平铺无功能目录", () => {
  const violations = checkBlockStructureAndNaming("packages/contract", [
    "packages/contract/README.md",
    "packages/contract/src/index.ts",
    "packages/contract/src/frobnicate/a.ts",
    "packages/contract/src/components/b.ts",
    "packages/contract/src/acceptance/c.test.ts",
    "packages/contract/src/config/utils/d.ts",
    "packages/contract/src/loose.ts",
  ]);
  const byPath = new Map(violations.map((v) => [v.path, v.message]));
  expect(byPath.get("packages/contract/README.md")).toContain("docs/");
  expect(byPath.get("packages/contract/src/frobnicate")).toContain("tools/layout/vocabulary.ts");
  expect(byPath.get("packages/contract/src/components")).toContain("tools/layout/vocabulary.ts");
  expect(byPath.get("packages/contract/src/acceptance")).toContain(".acceptance.");
  expect(byPath.get("packages/contract/src/config/utils")).toContain("技术分类");
  expect(byPath.get("packages/contract/src/loose.ts")).toContain("index.ts");

  const flatPkg = checkBlockStructureAndNaming("packages/contract", [
    "packages/contract/src/index.ts",
    "packages/contract/src/port.ts",
    "packages/contract/src/paths.ts",
  ]);
  expect(flatPkg.some((v) => v.path === "packages/contract/src" && v.message.includes("tools/layout/vocabulary.ts"))).toBe(
    true,
  );
});

const LAYOUT_TARGETS = [
  { block: "packages/contract", entry: "packages/contract/src/index.ts", dir: "packages/contract/src/config" },
  { block: "apps/server", entry: "apps/server/src/index.ts", dir: "apps/server/src/service/questions" },
  { block: "apps/board", entry: "apps/board/src/index.ts", dir: "apps/board/src/questions" },
  { block: "tools", entry: "tools/run-with-ci-env.ts", dir: "tools/quality/lint" },
] as const;

function indices(count: number): readonly number[] {
  return [...new Array<number>(count).keys()];
}

it("去掉目录文件与子文件夹个数上限（永远成立 + 具体例子）：13 非测试文件、25 总文件、13 子文件夹及更大规模均放过", () => {
  for (const { block, entry, dir } of LAYOUT_TARGETS) {
    for (const count of [1, 12, 13, 25, 40]) {
      const nonTests = indices(count).map((idx) => `${dir}/item-${String(idx + 1)}.ts`);
      expect(checkBlockStructureAndNaming(block, [entry, ...nonTests])).toEqual([]);

      const withTests = indices(count).flatMap((idx) => [
        `${dir}/item-${String(idx + 1)}.ts`,
        `${dir}/item-${String(idx + 1)}.test.ts`,
      ]);
      expect(checkBlockStructureAndNaming(block, [entry, ...withTests])).toEqual([]);

      const subdirs = indices(count).map((idx) => `${dir}/sub-${String(idx + 1)}/entry.ts`);
      expect(checkBlockStructureAndNaming(block, [entry, ...subdirs])).toEqual([]);
    }
  }

  const thirteenNonTest = indices(13).map((idx) => `packages/contract/src/config/item-${String(idx + 1)}.ts`);
  expect(checkBlockStructureAndNaming("packages/contract", ["packages/contract/src/index.ts", ...thirteenNonTest])).toEqual([]);

  const twentyFiveFiles = [
    "packages/contract/src/index.ts",
    ...indices(12).flatMap((idx) => [
      `packages/contract/src/config/item-${String(idx + 1)}.ts`,
      `packages/contract/src/config/item-${String(idx + 1)}.test.ts`,
    ]),
    "packages/contract/src/config/item-1.extra.test.ts",
  ];
  expect(checkBlockStructureAndNaming("packages/contract", twentyFiveFiles)).toEqual([]);

  const thirteenSubdirs = indices(13).map((idx) => `packages/contract/src/config/sub-${String(idx + 1)}/entry.ts`);
  expect(checkBlockStructureAndNaming("packages/contract", ["packages/contract/src/index.ts", ...thirteenSubdirs])).toEqual([]);
});

it("保留的目录边界：没登记的目录照旧拦下；一层里有了子文件夹再散放非入口文件照旧拦下", () => {
  const unregisteredCases = [
    { block: "packages/contract", entry: "packages/contract/src/index.ts", badDir: "packages/contract/src/unlisted-dir" },
    { block: "apps/server", entry: "apps/server/src/index.ts", badDir: "apps/server/src/service/unlisted-dir" },
    { block: "apps/board", entry: "apps/board/src/index.ts", badDir: "apps/board/src/unlisted-dir" },
    { block: "tools", entry: "tools/run-with-ci-env.ts", badDir: "tools/unlisted-topic" },
  ] as const;
  for (const { block, entry, badDir } of unregisteredCases) {
    const violations = checkBlockStructureAndNaming(block, [entry, `${badDir}/item.ts`]);
    expect(violations.some((v) => v.path === badDir && v.message.includes("tools/layout/vocabulary.ts"))).toBe(true);
  }

  for (const subdirCount of [1, 3, 13]) {
    const subdirs = indices(subdirCount).map((idx) => `packages/contract/src/config/sub-${String(idx + 1)}/entry.ts`);
    const loosePath = "packages/contract/src/config/loose-item.ts";
    const violations = checkBlockStructureAndNaming("packages/contract", [
      "packages/contract/src/index.ts",
      ...subdirs,
      loosePath,
    ]);
    const looseViolation = violations.find((v) => v.path === loosePath);
    expect(looseViolation?.message).toContain("已有子文件夹");
  }
});

it("拦下任意嵌套层级的 acceptance/ 文件夹，并指明移到被测文件旁与改名规则", () => {
  const violations = checkBlockStructureAndNaming("packages/contract", [
    "packages/contract/src/index.ts",
    "packages/contract/src/env/subprocess-env.ts",
    "packages/contract/src/env/acceptance/env.e2e.test.ts",
    "packages/contract/src/paths/sub/acceptance/deep.e2e.test.ts",
  ]);
  const byPath = new Map(violations.map((v) => [v.path, v.message]));
  const envMsg = byPath.get("packages/contract/src/env/acceptance");
  expect(envMsg).toContain("移到被测文件旁");
  expect(envMsg).toContain(".acceptance.<种类>.test.ts");
  expect(envMsg).toContain("packages/contract/src/env/");

  const deepMsg = byPath.get("packages/contract/src/paths/sub/acceptance");
  expect(deepMsg).toContain("移到被测文件旁");
  expect(deepMsg).toContain(".acceptance.<种类>.test.ts");
});

it("登记用的小文件（*.part.ts / *.part.test.ts）与普通文件、普通测试超过旧上限并存时均合规放过", () => {
  const dir = "packages/contract/src/config";
  const names = new Array<string>(12).fill("item").map((base, i) => `${base}-${String(i + 1)}`);
  const full = [
    "packages/contract/src/index.ts",
    ...names.map((name) => `${dir}/${name}.ts`),
    ...names.map((name) => `${dir}/${name}.test.ts`),
  ];
  const withPartsAndExtras = [
    ...full,
    `${dir}/watchdog.part.ts`,
    `${dir}/watchdog.part.test.ts`,
    `${dir}/watchdog-part.ts`,
    `${dir}/watchdog-part.test.ts`,
    `${dir}/item-1.extra.test.ts`,
  ];
  expect(checkBlockStructureAndNaming("packages/contract", withPartsAndExtras)).toEqual([]);
});
