import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { staticViolations } from "./test-runner-isolation.owner-tools.acceptance.integration-helper.ts";

const HOME = userInfo().homedir;
const createdDirs: string[] = [];

afterEach(() => {
  for (const dir of createdDirs.splice(0)) {
    if (dir.startsWith(`${tmpdir()}/orca-279-boundary-`)) rmSync(dir, { recursive: true, force: true });
  }
});

function pathWithGitLauncher(lines: readonly string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "orca-279-boundary-"));
  createdDirs.push(dir);
  const file = join(dir, "git");
  writeFileSync(file, ["#!/bin/bash", "# 测试造的 git 启动文件", ...lines, ""].join("\n"), "utf8");
  chmodSync(file, 0o755);
  return dir;
}

it("#279 6 启动文件写着 <HOME>/.local/share/orca-board-shims/...：不报违规", () => {
  const shimsRoot = `${HOME}/.local/share/orca-board-shims`;
  const pathValue = pathWithGitLauncher([
    `ORCA_BOARD_SHIM_DIGEST='${"a".repeat(64)}' \\`,
    `exec '/usr/bin/node' '${shimsRoot}/releases/0123abcd-89abcdef/check-git-push.mjs' "$@"`,
  ]);
  expect(staticViolations(pathValue)).toEqual([]);
});

it("#279 6 启动文件只写着兄弟目录 <HOME>/.local/share/orca-board-shims 本身（后跟引号、空格、行尾）：不报违规", () => {
  const shimsRoot = `${HOME}/.local/share/orca-board-shims`;
  const pathValue = pathWithGitLauncher([
    `shims_root='${shimsRoot}'`,
    `shims_root_dq="${shimsRoot}"`,
    `ls ${shimsRoot} >/dev/null`,
    `echo ${shimsRoot}`,
  ]);
  expect(staticViolations(pathValue)).toEqual([]);
});

const STILL_REPORTED: readonly { readonly name: string; readonly line: string }[] = [
  {
    name: "<HOME>/.local/share/orca-board/<别的文件>（不在 shims/ 下）",
    line: `cat '${HOME}/.local/share/orca-board/orca-board.sqlite' >/dev/null`,
  },
  { name: "裸的 <HOME>/.local/share/orca-board 后跟单引号", line: `data_dir='${HOME}/.local/share/orca-board'` },
  { name: "裸的 <HOME>/.local/share/orca-board 后跟双引号", line: `data_dir="${HOME}/.local/share/orca-board"` },
  { name: "裸的 <HOME>/.local/share/orca-board 后跟空格", line: `ls ${HOME}/.local/share/orca-board >/dev/null` },
  { name: "裸的 <HOME>/.local/share/orca-board 在行尾", line: `ls ${HOME}/.local/share/orca-board` },
  { name: "<HOME>/.local/state/orca-board", line: `state_dir='${HOME}/.local/state/orca-board'` },
  { name: "<HOME>/.config/orca-board/config.toml", line: `cat '${HOME}/.config/orca-board/config.toml' >/dev/null` },
  {
    name: "单元文件 <HOME>/.config/systemd/user/orca-board.service",
    line: `cat '${HOME}/.config/systemd/user/orca-board.service' >/dev/null`,
  },
];

for (const item of STILL_REPORTED) {
  it(`#279 6 启动文件写着 ${item.name}：照样报违规`, () => {
    expect(staticViolations(pathWithGitLauncher([item.line]))).not.toEqual([]);
  });
}

it("#279 6 同一个启动文件里既写着 orca-board-shims/ 又写着数据目录里别的文件：只报后者", () => {
  const pathValue = pathWithGitLauncher([
    `exec '/usr/bin/node' '${HOME}/.local/share/orca-board-shims/releases/v1/check-git-push.mjs' "$@"`,
    `cat '${HOME}/.local/share/orca-board/orca-board.sqlite' >/dev/null`,
  ]);
  const found = staticViolations(pathValue);
  expect(found).not.toEqual([]);
  expect(found.filter((item) => !item.includes("orca-board.sqlite"))).toEqual([]);
});
