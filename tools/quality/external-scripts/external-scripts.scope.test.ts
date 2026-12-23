// 章程的测试文件不会发给 AI，里面的假路径不算；只放过这一类，别的照扫。
import { expect, it } from "vitest";
import { createMemorySource, runCheck } from "./external-scripts.acceptance-test-fixture.ts";

const LINE = "  [\"别的工作目录\", `${HOME}/project/repo-wt/src/a.ts`],";

async function flaggedFiles(...files: readonly string[]): Promise<readonly string[]> {
  const { source } = createMemorySource({ files: Object.fromEntries(files.map((file) => [file, LINE])) });
  return (await runCheck(source)).violations.map((violation) => violation.file);
}

it("章程源码和测试夹具里写了照样拦", async () => {
  const files = ["packages/charters/src/policies.ts", "packages/charters/src/policies-test-fixture.ts"];
  expect(await flaggedFiles(...files)).toEqual(files);
});

it("章程的 *.test.ts 里写了不拦", async () => {
  expect(await flaggedFiles("packages/charters/src/policies.test.ts", "packages/charters/src/policies.secret-locations.test.ts")).toEqual([]);
});

it("放过的只有章程的测试文件：docs/ 下叫 *.test.ts 的照拦", async () => {
  expect(await flaggedFiles("docs/example.test.ts")).toEqual(["docs/example.test.ts"]);
});
