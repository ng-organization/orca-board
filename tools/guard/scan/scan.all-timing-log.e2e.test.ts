import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { spawnCommand, writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
import { createHooksTestFixture, type HooksTestFixture } from "./hooks-test-fixture.ts";

const GUARD_SHARED = join(resolve(import.meta.dirname, "../../.."), "tools/guard-shared.ts");

let fx: HooksTestFixture;

beforeEach(async () => {
  fx = await createHooksTestFixture();
});

afterEach(async () => {
  await fx.cleanup();
});

function loggedMs(log: string, label: string): number {
  return Number(new RegExp(`${label} (\\d+(?:\\.\\d+)?)ms`, "u").exec(log)?.[1]);
}

it("scan-git --all 日志里的各段用时是真量出来的，默认规则和私人词规则不记反", async () => {
  const slowGitleaks = join(fx.tempDir, "slow-gitleaks");
  await writeExecutableScript(
    slowGitleaks,
    `#!/bin/sh\ncase "$*" in\n  *"${fx.privateConfigPath}"*) /bin/sleep 0.9 ;;\n  *) /bin/sleep 0.2 ;;\nesac\necho '[]'\n`,
  );

  const res = await spawnCommand({
    bin: process.execPath,
    args: [GUARD_SHARED, "scan-git", "--all", "--config", ".gitleaks.toml", "--private"],
    cwd: fx.repoDir,
    env: { ...fx.baseEnv, ORCA_BOARD_GITLEAKS_BIN: slowGitleaks },
  });

  expect(res.code, res.stderr).toBe(0);
  expect(loggedMs(res.stdout, "取内容")).toBeGreaterThan(0);
  expect(loggedMs(res.stdout, "默认规则")).toBeGreaterThanOrEqual(190);
  expect(loggedMs(res.stdout, "私人词规则")).toBeGreaterThanOrEqual(890);
});
