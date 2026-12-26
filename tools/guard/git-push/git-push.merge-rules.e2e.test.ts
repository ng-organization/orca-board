import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runRealGit, spawnCommand, writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
import { createGitPushFixture, type GitPushFixture } from "./git-push-test-fixture.ts";

let fx: GitPushFixture;
let marker: string;

beforeEach(async () => {
  fx = await createGitPushFixture();
  marker = join(fx.tempDir, "marker.txt");
});

afterEach(async () => {
  await fx.cleanup();
});

function env(): Record<string, string | undefined> {
  return {
    ...fx.baseEnv,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
    PATH: [fx.baseEnv["PATH"], "/usr/bin", "/bin"].join(delimiter),
  };
}

function shim(args: readonly string[]) {
  return spawnCommand({ bin: fx.shimGit, args, cwd: fx.localRepo, env: env() });
}

function real(args: readonly string[]) {
  return runRealGit(fx.realGitPath, fx.localRepo, args, env());
}

/** main 和 side 各提交一个文件；两边同名时合并会停在冲突上。 */
async function diverge(sideFile: string, mainFile: string): Promise<void> {
  await real(["checkout", "-q", "-b", "side"]);
  await fx.commitFile(sideFile, "side\n", "side");
  await real(["checkout", "-q", "main"]);
  await fx.commitFile(mainFile, "main\n", "main");
}

it.each([
  [["merge-index", "./prog", "-a"]],
  [["merge-index", "-o", "-q", "./prog", "-a"]],
  [["mi", "./prog", "-a"]],
])("merge-index 整条拦下：git %j", async (args) => {
  await writeExecutableScript(join(fx.localRepo, "prog"), `#!/bin/sh\necho RAN > "${marker}"\n`);
  await real(["config", "--local", "alias.mi", "merge-index"]);
  await diverge("same.txt", "same.txt");
  await spawnCommand({ bin: fx.realGitPath, args: ["merge", "side"], cwd: fx.localRepo, env: env() });
  const res = await shim(args);
  expect(existsSync(marker), "跑起了给它的程序").toBe(false);
  expect(res.code).not.toBe(0);
  expect(res.stderr).toContain("merge-index");
});

it("连写的带值开关吃掉的下一个参数，不当合并策略名", async () => {
  await diverge("side.txt", "main.txt");
  const res = await shim(["merge", "-qm", "-szzz", "side"]);
  expect(res.code, res.stderr).toBe(0);
  expect((await real(["log", "-1", "--format=%s"])).trim()).toBe("-szzz");
});

it("连写的策略名按连在后面的那个算：自带的放行，别的拦下，不看下一个参数", async () => {
  await diverge("side.txt", "main.txt");
  const denied = await shim(["merge", "-szzz", "ort", "side"]);
  expect(denied.code).not.toBe(0);
  expect(denied.stderr).toContain("合并策略");
  const res = await shim(["merge", "--no-edit", "-qsresolve", "side"]);
  expect(res.code, res.stderr).toBe(0);
});
