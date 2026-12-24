// #1360：装好的快照里，放行的命令不许往 stderr 多打东西。
//
// 打包后几个入口会共用或吞并模块：带「直接运行才执行」判断的模块一旦并进某个入口文件，
// 就会把那个入口当成自己跑一遍。从源码跑测不出来，只能按安装流程打出快照再跑。
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { spawnCommand } from "../../testing/fixtures/guard-runner.ts";
import { REPO_ROOT, createInstallerFixture, type InstallerFixture } from "../install-shims/install-shims-test-fixture.ts";
import { installShims } from "../install-shims/shim-installer.ts";

let fx: InstallerFixture;

beforeAll(async () => {
  fx = await createInstallerFixture();
  await installShims({
    sourceRoot: REPO_ROOT,
    binDir: fx.binDir,
    installDir: fx.installDir,
    realGit: fx.realGitPath,
    realGh: fx.realGhPath,
    nodeBin: process.execPath,
    gitleaksBin: fx.gitleaksPath,
    privateConfig: fx.privateConfigPath,
    bashBin: fx.bashPath,
  });
});

afterAll(async () => {
  await fx.cleanup();
});

it.each([
  { bin: "git", args: ["status", "--short"] },
  { bin: "gh", args: ["pr", "list"] },
])("装好的 $bin 跑放行的命令，stderr 为空", async ({ bin, args }) => {
  const res = await spawnCommand({
    bin: join(fx.binDir, bin),
    args,
    cwd: fx.localRepo,
    env: { PATH: fx.binDir, HOME: fx.tempDir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
  expect(res.stderr).toBe("");
  expect(res.code).toBe(0);
});
