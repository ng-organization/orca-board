import { chmod, mkdir, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { MAX_SHIM_SCRIPT_BYTES } from "@orca-board/leak-scan";
import { findRealGitBinary } from "../../check-git-push.ts";
import { findRealGhBinary } from "../../check-outbound-github.ts";
import { createGuardTempDir, removeGuardTempDir } from "../../testing/real-program-guard/guard-workspace.ts";
import { renderGhLauncherScript, renderGitLauncherScript } from "../install-shims/shim-installer-render.ts";
import { verifyExplicitRealBinary } from "./fs-binary.ts";

const HEAD_LIMIT_BYTES = 4096;
const LONG_COMMENT = "# long comment line without any marker\n".repeat(300);
const MARKER_RE = /check-git-push|check-outbound-github|git-push-shim|ORCA_BOARD_SHIM_DIGEST/u;
const TOOLS = [
  { name: "git", find: findRealGitBinary, render: renderGitLauncherScript, marker: "check-git-push.mjs" },
  { name: "gh", find: findRealGhBinary, render: renderGhLauncherScript, marker: "check-outbound-github.mjs" },
] as const;

let tempDir: string;
let realDir: string;

beforeEach(async () => {
  tempDir = await createGuardTempDir("orca-fs-binary-unit-");
  realDir = join(tempDir, "real");
  await mkdir(realDir);
  for (const { name } of TOOLS) await writeTool(realDir, name, fakeElf(32));
});

afterEach(async () => {
  await removeGuardTempDir(tempDir);
});

async function writeTool(dir: string, name: string, content: string | Buffer): Promise<string> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, name);
  await writeFile(path, content);
  await chmod(path, 0o755);
  return path;
}

function fakeElf(size: number): Buffer {
  const buf = Buffer.alloc(size);
  buf.write("\x7fELF", "latin1");
  return buf;
}

/** 照安装程序生成的启动文件，在 `#!` 那行后面塞长注释，把标记推到第 4096 字节以后。 */
function paddedLauncher(render: (typeof TOOLS)[number]["render"], tail: string): string {
  const script = render({
    version: "shim-detect-test",
    digest: "a".repeat(64),
    bashBin: "/bin/bash",
    nodeBin: join(tempDir, "node"),
    realGit: join(realDir, "git"),
    realGh: join(realDir, "gh"),
    gitleaksBin: join(tempDir, "gitleaks"),
    privateConfig: join(tempDir, "gitleaks-private.toml"),
    gitShimPath: join(tempDir, "shim", "git"),
    ghShimPath: join(tempDir, "shim", "gh"),
    releaseDir: join(tempDir, "releases", "shim-detect-test"),
  });
  const bodyStart = script.indexOf("\n") + 1;
  return `${script.slice(0, bodyStart)}${LONG_COMMENT}${script.slice(bodyStart)}${tail}`;
}

function isTrustedWhenExplicit(candidatePath: string, marker: string): Promise<boolean> {
  return verifyExplicitRealBinary({
    candidatePath,
    env: {},
    shimEnvVar: "ORCA_BOARD_TEST_SHIM",
    selfPaths: [],
    wrapperMarkers: [marker],
  });
}

for (const { name, find, render, marker } of TOOLS) {
  it.each([
    { where: "末尾", tail: "" },
    { where: "中间", tail: LONG_COMMENT },
  ])(`${name} 替身的标记在第 4096 字节以后也认得出，跳过它用真的（标记在$where）`, async ({ tail }) => {
    const launcher = paddedLauncher(render, tail);
    expect(launcher.slice(0, HEAD_LIMIT_BYTES)).not.toMatch(MARKER_RE);
    const shimPath = await writeTool(join(tempDir, "shim"), name, launcher);

    expect(await find({ env: { PATH: [join(tempDir, "shim"), realDir].join(delimiter) } })).toBe(join(realDir, name));
    expect(await isTrustedWhenExplicit(shimPath, marker)).toBe(false);
  });

  it(`没有标记的普通脚本照常当真 ${name}，长短都一样`, async () => {
    for (const comment of ["", LONG_COMMENT]) {
      const plain = await writeTool(join(tempDir, "plain"), name, `#!/bin/sh\n${comment}exec true\n`);
      expect(await find({ env: { PATH: [join(tempDir, "plain"), realDir].join(delimiter) } })).toBe(plain);
    }
  });

  it(`超过上限的 ${name} 脚本当替身跳过，超过上限的二进制照常放行`, async () => {
    const hugeScript = await writeTool(
      join(tempDir, "huge"),
      name,
      `#!/bin/sh\n${"#".repeat(MAX_SHIM_SCRIPT_BYTES)}`,
    );
    expect(await find({ env: { PATH: [join(tempDir, "huge"), realDir].join(delimiter) } })).toBe(join(realDir, name));
    expect(await isTrustedWhenExplicit(hugeScript, marker)).toBe(false);

    const largeBinary = await writeTool(join(tempDir, "large"), name, fakeElf(MAX_SHIM_SCRIPT_BYTES + 1024));
    expect(await find({ env: { PATH: [join(tempDir, "large"), realDir].join(delimiter) } })).toBe(largeBinary);
    expect(await isTrustedWhenExplicit(largeBinary, marker)).toBe(true);
  });
}
