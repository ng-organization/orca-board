// #1969：假主目录的 .gitconfig 必须用空值清空 credential.helper，且经产品自己的环境清理后仍生效。
// 只读 git config，绝不触发任何凭据请求或钥匙串助手。
import { expect, it, onTestFinished } from "vitest";
import { resolveNonShimGitBinary } from "@orca-board/leak-scan";
import { sanitizeGitEnv } from "@orca-board/outbound-args";
import { spawnCommand } from "../../testing/fixtures/guard-runner.ts";
import { AskAgainRepos } from "../remote-history/remote-history-ask-again-test-fixture.ts";
import { createRolePushLab } from "../role-push/role-push-test-fixture.ts";
import { createHooksTestFixture } from "../scan/hooks-test-fixture.ts";
import { createInstalledShimFixture } from "./git-push-shim-test-fixture.ts";
import { createGitPushFixture } from "./git-push-test-fixture.ts";

async function readCredentialHelpers(
  realGitPath: string,
  cwd: string,
  rawEnv: Readonly<Record<string, string | undefined>>,
): Promise<readonly string[]> {
  const cleanedEnv = sanitizeGitEnv(rawEnv, "guard");
  const res = await spawnCommand({
    bin: realGitPath,
    args: ["config", "--get-all", "credential.helper"],
    cwd,
    env: cleanedEnv,
  });
  // 没有配置任何 credential.helper 时 git 退出码为 1 且 stdout 为空。
  if (res.code === 1 && res.stdout === "") return [];
  if (res.code !== 0) {
    throw new Error(`git config --get-all credential.helper 失败（exit=${String(res.code)}）：${res.stderr}`);
  }
  return res.stdout.replace(/\n$/u, "").split("\n");
}

it("推送夹具：清理环境变量后，credential.helper 含空值且最后一个为空值", async () => {
  const fx = await createGitPushFixture();
  onTestFinished(fx.cleanup);
  const values = await readCredentialHelpers(fx.realGitPath, fx.localRepo, fx.baseEnv);
  expect(values).toContain("");
  expect(values.at(-1)).toBe("");
});

it("安装替身夹具：清理环境变量后，credential.helper 含空值且最后一个为空值", async () => {
  const installed = await createInstalledShimFixture();
  onTestFinished(installed.installer.cleanup);
  const values = await readCredentialHelpers(installed.realGitPath, installed.localRepo, installed.baseEnv);
  expect(values).toContain("");
  expect(values.at(-1)).toBe("");
});

it("扫描钩子夹具：清理环境变量后，credential.helper 含空值且最后一个为空值", async () => {
  const fx = await createHooksTestFixture();
  onTestFinished(fx.cleanup);
  const values = await readCredentialHelpers(fx.realGitPath, fx.repoDir, fx.baseEnv);
  expect(values).toContain("");
  expect(values.at(-1)).toBe("");
});

it("AskAgainRepos 夹具：清理环境变量后，credential.helper 含空值且最后一个为空值", async () => {
  const repos = new AskAgainRepos();
  onTestFinished(() => {
    repos.cleanup();
  });
  repos.setUp("main");
  const gitBin = resolveNonShimGitBinary("git", process.env);
  const values = await readCredentialHelpers(gitBin, repos.local, {
    PATH: process.env["PATH"],
    HOME: repos.tempDir,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  });
  expect(values).toContain("");
  expect(values.at(-1)).toBe("");
});

it("RolePushLab 夹具：清理环境变量后，credential.helper 含空值且最后一个为空值", async () => {
  const lab = await createRolePushLab();
  onTestFinished(lab.cleanup);
  const box = await lab.open();
  const gitBin = resolveNonShimGitBinary("git", process.env);
  const values = await readCredentialHelpers(gitBin, box.localRepo, {
    PATH: process.env["PATH"],
    HOME: box.homeDir,
  });
  expect(values).toContain("");
  expect(values.at(-1)).toBe("");
});
