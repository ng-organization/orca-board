import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  resolveActionlintBinary,
  runActionlintOnFiles,
} from "./actionlint-runner.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function writeFakeActionlint(
  filePath: string,
  version: string,
  logPath?: string,
): Promise<void> {
  const lines = [
    "#!/bin/sh",
    `if [ "$1" = "-version" ]; then echo ${version}; exit 0; fi`,
  ];
  if (logPath !== undefined) {
    lines.push(`printf '%s\\n' "$@" > ${JSON.stringify(logPath)}`);
  }
  lines.push("echo '[]'");
  lines.push("");
  await writeFile(filePath, lines.join("\n"), "utf8");
  await chmod(filePath, 0o755);
}

it("按 显式参数/环境变量 > 仓内缓存 > PATH 顺序查找并校验固定版本", async () => {
  const root = await mkdtemp(join(tmpdir(), "orca-actionlint-order-"));
  tempDirs.push(root);

  const pathDir = join(root, "bin-path");
  const cacheDir = join(root, "node_modules", ".cache", "orca-board", "bin");
  await mkdir(pathDir, { recursive: true });
  await mkdir(cacheDir, { recursive: true });

  const pathBin = join(pathDir, "actionlint");
  const cacheBin = join(cacheDir, "actionlint");
  const envBin = join(root, "env-actionlint");
  const explicitBin = join(root, "explicit-actionlint");
  await writeFakeActionlint(pathBin, "1.7.12");
  await writeFakeActionlint(cacheBin, "1.7.12");
  await writeFakeActionlint(envBin, "1.7.12");
  await writeFakeActionlint(explicitBin, "1.7.12");

  expect(
    await resolveActionlintBinary({
      cwd: root,
      explicitBin,
      env: { ORCA_BOARD_ACTIONLINT_BIN: envBin, PATH: pathDir },
    }),
  ).toBe(explicitBin);

  expect(
    await resolveActionlintBinary({
      cwd: root,
      env: { ORCA_BOARD_ACTIONLINT_BIN: envBin, PATH: pathDir },
    }),
  ).toBe(envBin);

  expect(
    await resolveActionlintBinary({ cwd: root, env: { PATH: pathDir } }),
  ).toBe(cacheBin);

  await rm(cacheBin);
  expect(
    await resolveActionlintBinary({ cwd: root, env: { PATH: pathDir } }),
  ).toBe(pathBin);

  await writeFakeActionlint(pathBin, "1.6.0");
  await expect(
    resolveActionlintBinary({ cwd: root, env: { PATH: pathDir } }),
  ).rejects.toThrow(/版本不匹配|1\.7\.12/u);

  await expect(
    resolveActionlintBinary({
      cwd: root,
      env: { ORCA_BOARD_ACTIONLINT_BIN: join(root, "missing"), PATH: pathDir },
    }),
  ).rejects.toThrow(/不可执行/u);
});

it("调用 actionlint 时显式传入 -shellcheck= 与 -pyflakes= 禁用外部工具", async () => {
  const root = await mkdtemp(join(tmpdir(), "orca-actionlint-flags-"));
  tempDirs.push(root);

  const bin = join(root, "fake-actionlint");
  const logPath = join(root, "args.log");
  await writeFakeActionlint(bin, "1.7.12", logPath);

  const violations = await runActionlintOnFiles({
    cwd: root,
    workflowPaths: [".github/workflows/ci.yml"],
    actionlintBin: bin,
  });
  expect(violations).toEqual([]);

  const args = (await readFile(logPath, "utf8")).trim().split("\n");
  expect(args).toContain("-shellcheck=");
  expect(args).toContain("-pyflakes=");
});
