import { expect, it } from "vitest";
import { REPO_ROOT, runDepCruiseCli } from "../../testing/fixtures/check-deps-fixture.ts";

it("真实仓库全仓 CLI 扫描零报错", async () => {
  const cliRun = await runDepCruiseCli(REPO_ROOT, ["apps", "packages", "tools"]);
  expect(cliRun.exitCode).toBe(0);
  expect(cliRun.stdout).toContain("no dependency violations found");
});
