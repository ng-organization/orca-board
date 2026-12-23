import { mkdir, symlink } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { findRealGitBinary } from "../../check-git-push.ts";
import { createDefaultDeps, runGhWrapper } from "../../check-outbound-github.ts";
import { readGhCalls, writeRecordingGh } from "../../testing/real-program-guard/guard-workspace.ts";
import { createOutboundGhFixture, type OutboundGhFixture } from "../outbound-github/outbound-gh-test-fixture.ts";
import { writePrivateConfig } from "./installed-shims-test-fixture.ts";

const COMMENT = ["issue", "comment", "1", "--body", "干净正文"];

let fx: OutboundGhFixture;

beforeEach(async () => {
  fx = await createOutboundGhFixture();
});

afterEach(async () => {
  await fx.cleanup();
});

it.each([
  { envVar: "ORCA_BOARD_PRIVATE_GITLEAKS", value: undefined, args: COMMENT, code: 1 },
  { envVar: "ORCA_BOARD_PRIVATE_GITLEAKS", value: "fake-gitleaks-private.toml", args: COMMENT, code: 1 },
  { envVar: "ORCA_BOARD_GITLEAKS_BIN", value: undefined, args: COMMENT, code: 1 },
  { envVar: "ORCA_BOARD_GITLEAKS_BIN", value: "tool-bin/gitleaks", args: COMMENT, code: 1 },
  { envVar: "ORCA_BOARD_REAL_GH", value: undefined, args: ["issue", "view", "1"], code: 127 },
  { envVar: "ORCA_BOARD_REAL_GH", value: "gh-bin/gh", args: ["issue", "view", "1"], code: 127 },
])("gh 替身的 $envVar 是 $value 时不放行，HOME 和 PATH 里有现成的也不拿来用，真 gh 零调用", async ({ envVar, value, args, code }) => {
  const ghDir = join(fx.tempDir, "gh-bin");
  await mkdir(ghDir);
  const logPath = join(fx.tempDir, "gh-calls");
  await writeRecordingGh({ path: join(ghDir, "gh"), logPath });
  await writePrivateConfig(join(fx.fakeHomeDir, ".config", "orca-board", "gitleaks-private.toml"));
  const realGit = await findRealGitBinary({ env: process.env });
  if (realGit === null) throw new Error("测试环境缺少真 git");
  await symlink(realGit, join(ghDir, "git"));
  const env = {
    ORCA_BOARD_REAL_GIT: realGit,
    PATH: [ghDir, fx.toolBinDir].join(delimiter),
    HOME: fx.fakeHomeDir,
    ORCA_BOARD_REAL_GH: join(ghDir, "gh"),
    ORCA_BOARD_GITLEAKS_BIN: fx.gitleaksPath,
    ORCA_BOARD_PRIVATE_GITLEAKS: fx.fakePrivateConfigPath,
    [envVar]: value,
  };
  let stderr = "";
  const exitCode = await runGhWrapper(args, createDefaultDeps({ env, cwd: fx.tempDir, stdinIsTTY: true }), (text) => {
    stderr += text;
  });
  expect(exitCode).toBe(code);
  expect(stderr).toContain(envVar);
  expect(stderr).toContain("install-shims");
  expect(await readGhCalls(logPath)).toEqual([]);
});
