import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
import { refusalProblems, runGitCommand } from "./git-push-shim-test-fixture.ts";
import { createGitPushFixture, type GitPushFixture } from "./git-push-test-fixture.ts";

let fx: GitPushFixture;

beforeEach(async () => {
  fx = await createGitPushFixture();
});

afterEach(async () => {
  await fx.cleanup();
});

it("仓库默认的 pre-push 钩子照跑：参数和标准输入原样，看不到临时注入的 hooksPath", async () => {
  const marker = join(fx.tempDir, "default-hook.log");
  await writeExecutableScript(
    join(fx.localRepo, ".git", "hooks", "pre-push"),
    [
      "#!/usr/bin/env bash",
      `printf 'ARGS:%s\\nPARAMS:%s\\n' "$*" "\${GIT_CONFIG_PARAMETERS:-}" > "${marker}"`,
      `cat >> "${marker}"`,
      // 只留着递归层数；替身自己用的几个变量不该漏给仓库钩子。
      "for v in $(compgen -e); do case $v in",
      "ORCA_BOARD_GIT_DEPTH|ORCA_BOARD_ORIG_PRE_PUSH_HOOK|ORCA_BOARD_INJECTED_HOOKS_DIR|ORCA_BOARD_PUSH_SKIP_REPO_HOOK)",
      `echo "$v=\${!v}" >> "${marker}" ;; esac; done`,
      "",
    ].join("\n"),
  );
  const oldSha = await fx.remoteRef();
  const sha = await fx.commitFile("hook-a.txt", "干净 A\n", "hook a");
  const res = await runGitCommand(fx, ["push", "origin", "main"]);
  expect(res.code, res.stderr).toBe(0);
  expect((await readFile(marker, "utf8")).split("\n")).toEqual([
    `ARGS:origin ${fx.remoteRepo}`,
    "PARAMS:",
    `refs/heads/main ${sha} refs/heads/main ${oldSha}`,
    "ORCA_BOARD_GIT_DEPTH=1",
    "",
  ]);
});

/** 把仓库的 core.hooksPath 指到自定义目录，返回里面的 pre-push 路径。 */
async function useCustomHooksPath(): Promise<string> {
  await mkdir(join(fx.localRepo, ".my-hooks"));
  await fx.gitLocal(["config", "core.hooksPath", ".my-hooks"]);
  return join(fx.localRepo, ".my-hooks", "pre-push");
}

it("自定义 core.hooksPath 从子目录推也照跑，钩子退出码非 0 推送就停", async () => {
  const marker = join(fx.tempDir, "custom-hook.log");
  const subDir = join(fx.localRepo, "nested");
  await mkdir(subDir);
  const hookPath = await useCustomHooksPath();
  await writeExecutableScript(
    hookPath,
    `#!/usr/bin/env bash\nprintf 'CUSTOM_RAN:%s' "$1" > "${marker}"\ncat >/dev/null\n`,
  );

  const shaB = await fx.commitFile("hook-b.txt", "干净 B\n", "hook b");
  const custom = await runGitCommand(fx, ["-C", subDir, "push", "origin", "main"], { cwd: fx.tempDir });
  expect(custom.code, custom.stderr).toBe(0);
  expect(await readFile(marker, "utf8")).toBe("CUSTOM_RAN:origin");
  expect(await fx.remoteRef()).toBe(shaB);

  await writeExecutableScript(hookPath, "#!/usr/bin/env bash\necho 'REPO_HOOK_REJECTED' >&2\nexit 3\n");
  const shaC = await fx.commitFile("hook-c.txt", "干净 C\n", "hook c");
  const rejected = await runGitCommand(fx, ["push", "origin", "main"]);
  expect(refusalProblems(rejected, ["REPO_HOOK_REJECTED"])).toEqual([]);
});

it("钩子被信号杀掉推送也停，--no-verify 只跳过仓库自己的钩子", async () => {
  const hookPath = await useCustomHooksPath();
  const sha = await fx.commitFile("hook-c.txt", "干净 C\n", "hook c");
  await writeExecutableScript(hookPath, "#!/usr/bin/env bash\nkill -KILL $$\n");
  const killed = await runGitCommand(fx, ["push", "origin", "main"]);
  expect(refusalProblems(killed, []), "钩子被信号杀掉也算没通过").toEqual([]);

  const skipped = await runGitCommand(fx, ["push", "--no-verify", "origin", "main"]);
  expect(skipped.code, skipped.stderr).toBe(0);
  expect(skipped.stderr).not.toContain("REPO_HOOK_REJECTED");
  expect(await fx.remoteRef()).toBe(sha);
});
