// #1360：「查原话」那块改成用到才装载以后，每条命令原来都做的三项检查仍要对不推送的命令做。
//
// 直接进 runGitWrapper：启动脚本自己也查递归深度和真 git 在不在，走它的话，这里的检查去掉了也看不出来。
// 断言只看退出码和报错：检查漏掉时命令会真的交给真 git，`git version` 在哪儿跑都无害。
import { describe, expect, it } from "vitest";
import { findRealGitBinary, runGitWrapper } from "../../check-git-push.ts";

async function runNonPush(env: Readonly<Record<string, string>>): Promise<{ readonly code: number; readonly stderr: string }> {
  const realGit = await findRealGitBinary({ env: process.env });
  if (realGit === null) throw new Error("本机找不到真 git");
  let stderr = "";
  const code = await runGitWrapper(["version"], {
    env: { PATH: process.env["PATH"], ORCA_BOARD_REAL_GIT: realGit, ...env },
    writeStderr: (text) => { stderr += text; },
  });
  return { code, stderr };
}

describe("不推送的 git 命令照旧先过三项检查", () => {
  it.each([
    { name: "递归层数到顶", env: { ORCA_BOARD_GIT_DEPTH: "4" }, code: 1, says: "递归调用" },
    { name: "没钉真 git", env: { ORCA_BOARD_REAL_GIT: "" }, code: 127, says: "ORCA_BOARD_REAL_GIT" },
    { name: "钉的 gh 路径不是绝对路径", env: { ORCA_BOARD_REAL_GH: "gh" }, code: 127, says: "ORCA_BOARD_REAL_GH" },
  ])("$name：拦下并说原因", async ({ env, code, says }) => {
    const res = await runNonPush(env);
    expect(res.code).toBe(code);
    expect(res.stderr).toContain(says);
  });
});
