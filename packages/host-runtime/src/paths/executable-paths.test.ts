// 常见安装目录逐个认得：PATH 里没有时，nvm、fnm、Volta、pnpm、Linuxbrew、Nix 里的程序也找得到。
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { resolveExecutablePath, resolveHcExecutablePath, resolveWellKnownBinDirs } from "./executable-paths.ts";

const PROGRAM = "orca-probe-program";
let homeDir = "";

beforeEach(() => {
  homeDir = mkdtempSync(join(tmpdir(), "executable-paths-"));
});
afterEach(() => {
  rmSync(homeDir, { recursive: true, force: true });
});

function install(...segments: readonly string[]): string {
  const filePath = join(homeDir, ...segments, PROGRAM);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, "#!/bin/sh\n");
  chmodSync(filePath, 0o755);
  return filePath;
}

const find = (env: Readonly<Record<string, string>> = {}): string | null =>
  resolveExecutablePath(PROGRAM, { pathText: "/usr/bin:/bin", env, homeDir, includeWellKnownDirs: true });

it.each([
  ["nvm", [".nvm", "versions", "node", "v22.1.0", "bin"]],
  ["fnm（Linux）", [".local", "share", "fnm", "node-versions", "v22.1.0", "installation", "bin"]],
  ["fnm（macOS）", ["Library", "Application Support", "fnm", "node-versions", "v22.1.0", "installation", "bin"]],
  ["fnm（旧位置）", [".fnm", "node-versions", "v22.1.0", "installation", "bin"]],
  ["Volta", [".volta", "bin"]],
  ["pnpm（Linux）", [".local", "share", "pnpm"]],
  ["pnpm（macOS）", ["Library", "pnpm"]],
  ["Linuxbrew", [".linuxbrew", "bin"]],
  ["Nix", [".nix-profile", "bin"]],
] as const)("装在 %s 目录里，PATH 里没有也找得到", (...[, segments]) => {
  const installed = install(...segments);
  expect(find()).toBe(installed);
});

it.each([
  ["NVM_DIR", ["versions", "node", "v22.1.0", "bin"]],
  ["FNM_DIR", ["node-versions", "v22.1.0", "installation", "bin"]],
  ["XDG_DATA_HOME", ["fnm", "node-versions", "v22.1.0", "installation", "bin"]],
  ["VOLTA_HOME", ["bin"]],
  ["PNPM_HOME", []],
] as const)("用 %s 挪过地方的也找得到", (variable, segments) => {
  const installed = install("moved", ...segments);
  expect(find({ [variable]: join(homeDir, "moved") })).toBe(installed);
});

it("同一个程序装在几个 Node 版本下，取版本号最大的", () => {
  install(".nvm", "versions", "node", "v9.11.2", "bin");
  const newest = install(".nvm", "versions", "node", "v22.1.0", "bin");
  expect(find()).toBe(newest);
});

it("系统级的 Linuxbrew、Nix 目录在名单里", () => {
  expect(resolveWellKnownBinDirs({ env: { USER: "someone" }, homeDir })).toEqual(
    expect.arrayContaining([
      "/home/linuxbrew/.linuxbrew/bin",
      "/nix/var/nix/profiles/default/bin",
      "/run/current-system/sw/bin",
      "/etc/profiles/per-user/someone/bin",
    ]),
  );
});

it("隔离运行时名单只含主目录里的，不去翻这台机器的公共目录", () => {
  const dirs = resolveWellKnownBinDirs({ env: { ORCA_ISOLATED_RUN: "1", USER: "someone" }, homeDir });
  expect(dirs).toContain(join(homeDir, ".volta", "bin"));
  expect(dirs.filter((dir) => !dir.startsWith(`${homeDir}/`))).toEqual([]);
});

it("fnm_multishells 目录会规范化为真实路径，但可执行文件自身的符号链接不解引用", () => {
  const realDir = join(homeDir, "real-node-bin");
  mkdirSync(realDir, { recursive: true });
  const targetBin = join(realDir, `${PROGRAM}-target`);
  writeFileSync(targetBin, "#!/bin/sh\n");
  chmodSync(targetBin, 0o755);
  const linkedBin = join(realDir, PROGRAM);
  symlinkSync(targetBin, linkedBin);

  const multishellRoot = join(homeDir, "fnm_multishells", "12345_session");
  mkdirSync(dirname(multishellRoot), { recursive: true });
  symlinkSync(realDir, multishellRoot);

  const found = resolveExecutablePath(PROGRAM, { pathText: multishellRoot, env: {}, homeDir });
  expect(found).toBe(join(realpathSync(realDir), PROGRAM));
});

it("resolveHcExecutablePath 对自定义的 herdr.bin 严格校验，不回退到 PATH 上的 hc", () => {
  const binDir = join(homeDir, "bin");
  mkdirSync(binDir, { recursive: true });
  const pathHc = join(binDir, "hc");
  writeFileSync(pathHc, "#!/bin/sh\n");
  chmodSync(pathHc, 0o755);

  const missingCustom = join(homeDir, "custom", "hc");
  expect(resolveHcExecutablePath({ configuredPath: missingCustom, pathText: binDir, env: {}, homeDir })).toBeNull();
  expect(resolveHcExecutablePath({ configuredPath: "hc", pathText: binDir, env: {}, homeDir })).toBe(pathHc);
});
