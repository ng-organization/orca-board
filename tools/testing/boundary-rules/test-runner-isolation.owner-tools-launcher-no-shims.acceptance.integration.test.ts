// #280 验收预写：第 1 条静态那一半里「启动文件写到的路径」。#216 第 7 条测试帮手 staticViolations 收回
// 数据目录下 shims/ 的只读例外：经 PATH 找到的 git、gh 启动文件（文本脚本）里写着 <HOME>/.local/share/orca-board/shims/...
// 要报违规；配置目录里的私人词 gitleaks-private.toml、release-keys/，和兄弟目录 orca-board-shims/ 照旧不报。
// <HOME> 是帮手自己用的系统账号家目录，这里运行时算（userInfo().homedir），只当字符串写进临时目录里造的
// 启动文件，不去读那些路径。PATH 只给这个临时目录，帮手只会找到这里造的 git、gh。
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { staticViolations } from "./test-runner-isolation.owner-tools.acceptance.integration-helper.ts";

const HOME = userInfo().homedir;
const DATA_ROOT = `${HOME}/.local/share/orca-board`;
const OLD_SHIMS = `${DATA_ROOT}/shims`;
const NEW_SHIMS = `${HOME}/.local/share/orca-board-shims`;
const CONFIG_ROOT = `${HOME}/.config/orca-board`;
const RELEASE = "0123abcd-89abcdef";
const DIR_PREFIX = "orca-280-launcher-";
const ENTRY = { git: "check-git-push.mjs", gh: "check-outbound-github.mjs" } as const;

type Tool = keyof typeof ENTRY;

const createdDirs: string[] = [];

afterEach(() => {
  for (const dir of createdDirs.splice(0)) {
    if (dir.startsWith(`${tmpdir()}/${DIR_PREFIX}`)) rmSync(dir, { recursive: true, force: true });
  }
});

/** 临时目录里按 launchers 造 git、gh 文本脚本（只写给出的那几个），返回只含这个目录的 PATH。 */
function pathWithLaunchers(launchers: Partial<Record<Tool, readonly string[]>>): string {
  const dir = mkdtempSync(join(tmpdir(), DIR_PREFIX));
  createdDirs.push(dir);
  for (const [tool, lines] of Object.entries(launchers)) {
    const file = join(dir, tool);
    writeFileSync(file, ["#!/bin/bash", `# 测试造的 ${tool} 启动文件`, ...lines, ""].join("\n"), "utf8");
    chmodSync(file, 0o755);
  }
  return dir;
}

/** 照安装程序启动文件的样子：私人词、release-keys/ 写死在配置目录，入口脚本在 shimsRoot 下的版本快照里。 */
function launcherLines(tool: Tool, shimsRoot: string): readonly string[] {
  return [
    `ORCA_BOARD_PRIVATE_GITLEAKS='${CONFIG_ROOT}/gitleaks-private.toml' \\`,
    `ORCA_BOARD_RELEASE_KEYS='${CONFIG_ROOT}/release-keys' \\`,
    `ORCA_BOARD_SHIM_DIGEST='${"a".repeat(64)}' \\`,
    `exec '/usr/bin/node' '${shimsRoot}/releases/${RELEASE}/${ENTRY[tool]}' "$@"`,
  ];
}

for (const tool of ["git", "gh"] as const) {
  it(`#280 1 ${tool} 启动文件写着 <HOME>/.local/share/orca-board/shims/releases/<版本>/...：报违规`, () => {
    expect(staticViolations(pathWithLaunchers({ [tool]: launcherLines(tool, OLD_SHIMS) }))).not.toEqual([]);
  });
}

const OLD_SHIMS_SPELLINGS: readonly { readonly name: string; readonly line: string }[] = [
  {
    name: "经 current 软链 <HOME>/.local/share/orca-board/shims/current/...",
    line: `exec '/usr/bin/node' '${OLD_SHIMS}/current/${ENTRY.git}' "$@"`,
  },
  { name: "只写着 <HOME>/.local/share/orca-board/shims 本身（后跟引号）", line: `shims_root='${OLD_SHIMS}'` },
  { name: "只写着 <HOME>/.local/share/orca-board/shims 本身（在行尾）", line: `ls ${OLD_SHIMS}` },
  {
    name: "写在 ${VAR:-<HOME>/.local/share/orca-board/shims}/... 里",
    line: `exec '/usr/bin/node' "\${SHIMS_ROOT:-${OLD_SHIMS}}/releases/${RELEASE}/${ENTRY.git}" "$@"`,
  },
];

for (const item of OLD_SHIMS_SPELLINGS) {
  it(`#280 1 git 启动文件${item.name}：报违规`, () => {
    expect(staticViolations(pathWithLaunchers({ git: [item.line] }))).not.toEqual([]);
  });
}

it("#280 1 git、gh 启动文件都按新位置写（<HOME>/.local/share/orca-board-shims/...），私人词、release-keys/ 在配置目录：照旧不报", () => {
  const pathValue = pathWithLaunchers({ git: launcherLines("git", NEW_SHIMS), gh: launcherLines("gh", NEW_SHIMS) });
  expect(staticViolations(pathValue)).toEqual([]);
});

it("#280 1 启动文件写着 release-keys/ 里面的文件：照旧不报", () => {
  const pathValue = pathWithLaunchers({ git: [`cat '${CONFIG_ROOT}/release-keys/orca-release-1.pub' >/dev/null`] });
  expect(staticViolations(pathValue)).toEqual([]);
});

it("#280 1 git 按新位置写、gh 还写着旧的 shims/：报违规", () => {
  const pathValue = pathWithLaunchers({ git: launcherLines("git", NEW_SHIMS), gh: launcherLines("gh", OLD_SHIMS) });
  expect(staticViolations(pathValue)).not.toEqual([]);
});
