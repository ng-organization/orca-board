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

it("拦下超过平铺上限的目录（13 非测试文件、25 总文件、13 子目录）", () => {
  const manyNonTest: string[] = [];
  for (let i = 1; i <= 13; i += 1) {
    manyNonTest.push(`packages/contract/src/config/item-${String(i)}.ts`);
  }
  const nonTestViolations = checkBlockStructureAndNaming("packages/contract", [
    "packages/contract/src/index.ts",
    ...manyNonTest,
  ]);
  expect(nonTestViolations.some((v) => v.path === "packages/contract/src/config" && v.message.includes("12"))).toBe(
    true,
  );

  const manyWithTests: string[] = ["packages/contract/src/index.ts"];
  for (let i = 1; i <= 12; i += 1) {
    manyWithTests.push(
      `packages/contract/src/config/item-${String(i)}.ts`,
      `packages/contract/src/config/item-${String(i)}.test.ts`,
    );
  }
  manyWithTests.push("packages/contract/src/config/item-1.extra.test.ts");
  const totalViolations = checkBlockStructureAndNaming("packages/contract", manyWithTests);
  expect(totalViolations.some((v) => v.path === "packages/contract/src/config" && v.message.includes("24"))).toBe(
    true,
  );

  const manySubdirs: string[] = [];
  for (let i = 1; i <= 13; i += 1) {
    manySubdirs.push(`packages/contract/src/config/sub-${String(i)}/entry.ts`);
  }
  const subdirViolations = checkBlockStructureAndNaming("packages/contract", [
    "packages/contract/src/index.ts",
    ...manySubdirs,
  ]);
  expect(subdirViolations.some((v) => v.path === "packages/contract/src/config" && v.message.includes("12"))).toBe(
    true,
  );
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

it("第 1 条：登记用的小文件和它旁边的测试不计入两个文件数上限，普通文件和普通测试多一份照旧拦下", () => {
  const dir = "packages/contract/src/config";
  const names = new Array<string>(12).fill("item").map((base, i) => `${base}-${String(i + 1)}`);
  // 12 个非测试文件加 12 个测试：两个上限都正好到顶。
  const full = [
    "packages/contract/src/index.ts",
    ...names.map((name) => `${dir}/${name}.ts`),
    ...names.map((name) => `${dir}/${name}.test.ts`),
  ];
  const withParts = [...full, `${dir}/watchdog.part.ts`, `${dir}/watchdog.part.test.ts`];
  expect(checkBlockStructureAndNaming("packages/contract", withParts)).toEqual([]);

  const limitMessages = (extraFile: string): readonly string[] =>
    checkBlockStructureAndNaming("packages/contract", [...withParts, extraFile])
      .filter((v) => v.path === dir)
      .map((v) => v.message);
  // 只认 .part.ts 和 .part.test.ts；名字里带 part 的普通文件照样计数。
  expect(limitMessages(`${dir}/watchdog-part.ts`)).toEqual([
    expect.stringContaining("13 个非测试文件"),
    expect.stringContaining("25 个文件"),
  ]);
  expect(limitMessages(`${dir}/item-1.extra.test.ts`)).toEqual([expect.stringContaining("25 个文件")]);
});
