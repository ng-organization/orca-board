// #1360 验收补：查密钥和原话那块搬进用到才装载的模块以后，直接从自带推送钩子进来的前提检查照旧要做。
//
// 正常推送时入口先查过一遍，钩子里漏掉一项，走入口的测试看不出来，所以这里直接跑钩子。
// 放行的对照在 push-check-loading.acceptance.e2e.test.ts 第 4 条。
import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { spawnCommand } from "../../testing/fixtures/guard-runner.ts";
import { writeExecutableScript } from "../../testing/fixtures/executable-script.ts";
import { QUOTE_LOOKUP_EDITS, createPushCheckFixture, type PushCheckFixture } from "./push-check-loading-test-fixture.ts";

let push: PushCheckFixture;

beforeAll(async () => {
  push = await createPushCheckFixture();
});

afterAll(async () => {
  await push.fx.cleanup();
});

it("快照里的文件跟启动文件记的摘要对不上时，直接从钩子进来也拦下", async () => {
  const edited = await push.editQuoteLookup("unsigned", QUOTE_LOOKUP_EDITS.harmless);
  const sha = await push.commitOnMain("clean tampered");
  const res = await push.runHook({ ...edited, digest: push.intact.digest }, sha, "tampered");
  expect(res.code).not.toBe(0);
  expect(res.stderr).toContain("完整性");
});

it("钉死的真 git 别人可写时，直接从钩子进来也拦下，不执行它", async () => {
  const loose = join(push.fx.tempDir, "loose-git");
  const called = join(push.fx.tempDir, "loose-git-called");
  await writeExecutableScript(loose, `#!${push.fx.bashPath}\n: > '${called}'\nexec '${push.fx.realGitPath}' "$@"\n`);
  await chmod(loose, 0o777);
  const sha = await push.commitOnMain("clean loose git");
  const res = await spawnCommand({
    bin: join(push.intact.releaseDir, "git-push-hooks", "pre-push"),
    args: ["origin", push.fx.remoteRepo],
    cwd: push.fx.localRepo,
    env: {
      PATH: push.fx.binDir,
      HOME: push.fx.tempDir,
      ORCA_BOARD_SHIM_DIGEST: push.intact.digest,
      ORCA_BOARD_GIT_SHIM: push.intact.gitShim,
      ORCA_BOARD_NODE_BIN: process.execPath,
      ORCA_BOARD_REAL_GIT: loose,
      ORCA_BOARD_GITLEAKS_BIN: push.fx.gitleaksPath,
      ORCA_BOARD_PRIVATE_GITLEAKS: push.fx.privateConfigPath,
    },
    stdin: `refs/heads/loose ${sha} refs/heads/loose ${"0".repeat(40)}\n`,
  });
  expect(res.code).not.toBe(0);
  expect(res.stderr).toContain("权限不可信");
  await expect(writeFile(called, "", { flag: "wx" })).resolves.toBeUndefined();
});
