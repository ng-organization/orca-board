// #279 验收打回：第 6 条 / 「做什么」第 4 条，#216 第 7 条测试帮手 staticViolations 改成按目录边界判断后不能改松。
// 改前（53de94e）的帮手按前缀认，下面这些 shell 默认值写法 `${VAR:-<路径>}` 都会报；改后右花括号 `}` 不算边界，
// 裸的数据、状态、配置目录写在 `${...}` 里就漏掉了。`}` 在 shell 里结束参数展开，是目录边界，照样得报。
// <HOME> 是帮手自己用的系统账号家目录，这里运行时算（userInfo().homedir），只当字符串写进临时目录里造的
// git 启动文件（文本脚本），不去读那些路径。PATH 只给这个临时目录，帮手只会找到这个假的 git。
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { staticViolations } from "./test-runner-isolation.owner-tools.acceptance.integration-helper.ts";

const HOME = userInfo().homedir;
const createdDirs: string[] = [];

afterEach(() => {
  for (const dir of createdDirs.splice(0)) {
    if (dir.startsWith(`${tmpdir()}/orca-279-boundary-reject-`)) rmSync(dir, { recursive: true, force: true });
  }
});

/** 临时目录里造一个写着 lines 的 git 文本脚本，返回只含这个目录的 PATH。 */
function pathWithGitLauncher(lines: readonly string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "orca-279-boundary-reject-"));
  createdDirs.push(dir);
  const file = join(dir, "git");
  writeFileSync(file, ["#!/bin/bash", "# 测试造的 git 启动文件", ...lines, ""].join("\n"), "utf8");
  chmodSync(file, 0o755);
  return dir;
}

const STILL_REPORTED_IN_PARAM_EXPANSION: readonly { readonly name: string; readonly line: string }[] = [
  {
    name: "裸的 <HOME>/.local/share/orca-board 写在 ${VAR:-...} 里（后跟右花括号）",
    line: `data_dir="\${ORCA_DATA:-${HOME}/.local/share/orca-board}"`,
  },
  {
    name: "${VAR:-<HOME>/.local/share/orca-board}/orca-board.sqlite（经参数展开读数据库）",
    line: `cat "\${ORCA_DATA:-${HOME}/.local/share/orca-board}/orca-board.sqlite" >/dev/null`,
  },
  {
    name: "<HOME>/.local/state/orca-board 写在 ${VAR:-...} 里",
    line: `state_dir="\${ORCA_STATE:-${HOME}/.local/state/orca-board}"`,
  },
  {
    name: "${VAR:-<HOME>/.config/orca-board}/config.toml",
    line: `cat "\${ORCA_CONFIG:-${HOME}/.config/orca-board}/config.toml" >/dev/null`,
  },
];

for (const item of STILL_REPORTED_IN_PARAM_EXPANSION) {
  it(`#279 验收打回 6 启动文件写着 ${item.name}：照样报违规`, () => {
    expect(staticViolations(pathWithGitLauncher([item.line]))).not.toEqual([]);
  });
}

it("#279 验收打回 6 兄弟目录 <HOME>/.local/share/orca-board-shims 写在 ${VAR:-...} 里：不报违规", () => {
  const pathValue = pathWithGitLauncher([
    `shims_root="\${SHIMS_ROOT:-${HOME}/.local/share/orca-board-shims}"`,
    `exec '/usr/bin/node' "\${SHIMS_ROOT:-${HOME}/.local/share/orca-board-shims}/releases/v1/check-git-push.mjs" "$@"`,
  ]);
  expect(staticViolations(pathValue)).toEqual([]);
});
