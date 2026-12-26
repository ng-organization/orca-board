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
