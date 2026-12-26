import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createHooksTestFixture, type HooksTestFixture } from "../../guard/scan/hooks-test-fixture.ts";
import { snapshot } from "./script-audit.acceptance-test-fixture.ts";

let fx: HooksTestFixture;

beforeEach(async () => {
  fx = await createHooksTestFixture({ scriptsJustAudited: false });
});

afterEach(async () => {
  await fx.cleanup();
});

it("#1208 留言二.5、三：没配目录时干净推送，标准错误里只说一句没配、没查，推送退出码 0", async () => {
  const stateDir = join(fx.tempDir, "fake-home/.local/state/orca-board");
  expect(await snapshot(stateDir)).toEqual([]);
  const newSha = await fx.commitFile("change.txt", "干净内容\n", "change");
  const result = await fx.runPrePush({ url: await fx.pushUrlOf("origin"), newSha, oldSha: fx.baseSha });
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toMatch(/^[^\n]*没配[^\n]*没查[^\n]*\n$/u);
  expect(await snapshot(stateDir), "提过一次的记录写在夹具的假主目录里").toHaveLength(1);
});
