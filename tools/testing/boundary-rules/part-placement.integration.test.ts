import { resolve } from "node:path";
import { expect, it } from "vitest";
import { listGitTrackedFiles } from "../../quality/check-shared.ts";
import { isExcludedFromReleaseCopy } from "../../release/packaging/staging.ts";
import { checkPartPlacement } from "./part-placement.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

it("全仓库的 *.part.ts 都放在程序会去找的地方", async () => {
  const files = await listGitTrackedFiles(REPO_ROOT);
  expect(files).toContain("tools/testing/boundary-rules/part-placement.ts");
  expect(checkPartPlacement(files)).toEqual([]);
});

it("发版包不带的小文件一律算放错，跟发版打包的筛选一致", () => {
  const files = [
    "watchdog.part.ts",
    "work-groups/watchdog.part.ts",
    "testing/watchdog.part.ts",
    "dist/watchdog.part.ts",
    "coverage/watchdog.part.ts",
    "node_modules/watchdog.part.ts",
    "watchdog-test-fixture.part.ts",
    "watchdog.integration-helper.part.ts",
    "watchdog.e2e-helper.part.ts",
    "watchdog.test.part.ts",
    "watchdog.integration.test.part.ts",
  ].map((name) => `apps/server/src/service/${name}`);
  const leftOut = files.filter((file) => isExcludedFromReleaseCopy(file));
  expect(leftOut).toHaveLength(9);
  expect(checkPartPlacement(files).map(({ path }) => path)).toEqual(leftOut);
});
