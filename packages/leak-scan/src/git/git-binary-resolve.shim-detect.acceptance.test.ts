// #291 验收预写：resolveNonShimGitBinary 的第 1 条（像替身的 git 启动文件把标记放在第 4096 字节以后、文件 8 KB 以上，
// 放 PATH 最前时跳过它、返回真 git）、第 3 条（不误认：真 git 二进制和不带任何标记的普通 #! 脚本照常认成真的）。
// findRealGitBinary / findRealGhBinary 的同两条见 tools/guard/scan/fs-binary.test.ts。
// 安全：只在 mkdtemp 建的临时目录里造文件；传进去的 PATH 只有临时目录和真 git 所在的系统目录
// （只从固定的系统目录里找，解开软链后落在系统账号家目录下的不要），不会混进本机装的替身。
import { constants as fsConstants, realpathSync } from "node:fs";
import { access, chmod, mkdir, mkdtemp, open, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { resolveNonShimGitBinary } from "./git-binary-resolve.ts";

const SYSTEM_BIN_DIRS: readonly string[] = ["/usr/bin", "/bin", "/usr/local/bin", "/opt/homebrew/bin"];
const HEAD_LIMIT_BYTES = 4096;
const MIN_LAUNCHER_BYTES = 8 * 1024;
/** 替身启动文件里能认出「这是替身」的字样（入口文件名和写死的快照摘要变量名）。 */
const SHIM_MARKER_WORDS: readonly string[] = ["check-git-push", "git-push-shim", "ORCA_BOARD_SHIM_DIGEST"];
const COMMENT_LINE = "# long comment line that makes this script longer than the first 4096 bytes on its own\n";
const TEMP_PREFIX = "orca-shim-detect-leak-scan-";

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), TEMP_PREFIX));
});

afterEach(async () => {
  if (!tempDir.startsWith(join(tmpdir(), TEMP_PREFIX))) {
    throw new Error(`拒删不是本测试 mkdtemp 建的目录：${tempDir}`);
  }
  await rm(tempDir, { recursive: true, force: true });
});

function isSameOrInside(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

/** 可执行的普通文件、开头不是 `#!`（二进制），解开软链后不在系统账号家目录下。 */
async function isSystemGitBinary(candidate: string): Promise<boolean> {
  try {
    const real = await realpath(candidate);
    if (isSameOrInside(real, realpathSync(userInfo().homedir))) return false;
    if (!(await stat(real)).isFile()) return false;
    await access(real, fsConstants.X_OK);
    const fh = await open(real, "r");
    try {
      const head = Buffer.alloc(2);
      const { bytesRead } = await fh.read(head, 0, 2, 0);
      return !(bytesRead === 2 && head[0] === 0x23 && head[1] === 0x21);
    } finally {
      await fh.close();
    }
  } catch (err: unknown) {
    if (err !== null && typeof err === "object" && "code" in err) return false;
    throw err;
  }
}

async function findSystemGitDir(): Promise<string> {
  for (const dir of SYSTEM_BIN_DIRS) {
    if (await isSystemGitBinary(join(dir, "git"))) return dir;
  }
  throw new Error(`测试环境的系统目录（${SYSTEM_BIN_DIRS.join("、")}）里找不到真 git（二进制）`);
}

function longComment(bytes: number): string {
  return COMMENT_LINE.repeat(Math.ceil(bytes / COMMENT_LINE.length));
}

async function writeScript(filePath: string, content: string): Promise<void> {
  await writeFile(filePath, content, "utf8");
  await chmod(filePath, 0o755);
}

type Layout = "marker-at-end" | "marker-in-middle";

/** 照替身 git 启动文件的样子：前面是 bash 检查，末尾写死环境变量后 exec node 跑 check-git-push.mjs。 */
function fakeGitLauncher(launcherPath: string, realGit: string, layout: Layout): string {
  const releaseDir = join(tempDir, "shims-home", "releases", "shim-detect-test");
  const head = [
    "#!/bin/bash",
    "# generated launcher used by this test",
    "set -euo pipefail",
    `real_git='${realGit}'`,
    `shim_self='${launcherPath}'`,
    "",
  ].join("\n");
  const tail = [
    "ORCA_BOARD_SHIM_VERSION='shim-detect-test' \\",
    `ORCA_BOARD_SHIM_DIGEST='${"a".repeat(64)}' \\`,
    `ORCA_BOARD_GIT_SHIM='${launcherPath}' \\`,
    `ORCA_BOARD_REAL_GIT='${realGit}' \\`,
    `exec '${join(tempDir, "node-home", "bin", "node")}' '${releaseDir}/check-git-push.mjs' "$@"`,
    "",
  ].join("\n");
  if (layout === "marker-at-end") return `${head}${longComment(MIN_LAUNCHER_BYTES)}${tail}`;
  return `${head}${longComment(HEAD_LIMIT_BYTES + 256)}${tail}${longComment(MIN_LAUNCHER_BYTES)}`;
}

for (const layout of ["marker-at-end", "marker-in-middle"] as const) {
  it(`#291 1 标记在第 4096 字节以后（${layout}）的 git 启动文件放 PATH 最前：resolveNonShimGitBinary("git", env) 跳过它、返回真 git`, async () => {
    const realGitDir = await findSystemGitDir();
    const launcherDir = join(tempDir, `fake-launchers-${layout}`);
    await mkdir(launcherDir);
    const launcher = join(launcherDir, "git");
    await writeScript(launcher, fakeGitLauncher(launcher, join(realGitDir, "git"), layout));

    const bytes = await readFile(launcher);
    const head = bytes.subarray(0, HEAD_LIMIT_BYTES).toString("utf8");
    expect(bytes.length).toBeGreaterThanOrEqual(MIN_LAUNCHER_BYTES);
    expect(SHIM_MARKER_WORDS.filter((w) => head.includes(w)), "开头 4096 字节里不能有标记").toEqual([]);
    expect(SHIM_MARKER_WORDS.some((w) => bytes.toString("utf8").includes(w)), "第 4096 字节以后要有标记").toBe(true);

    const env = { PATH: [launcherDir, realGitDir].join(delimiter) };
    expect(resolveNonShimGitBinary("git", env)).toBe(join(realGitDir, "git"));
  });
}

it("#291 3 只有真 git 所在的系统目录时，resolveNonShimGitBinary 照常返回这个二进制", async () => {
  const realGitDir = await findSystemGitDir();
  expect(resolveNonShimGitBinary("git", { PATH: realGitDir })).toBe(join(realGitDir, "git"));
});

for (const size of ["short", "long"] as const) {
  it(`#291 3 #! 开头、不带任何标记的普通脚本（${size === "short" ? "短" : "8 KB 以上"}）照常认成真 git`, async () => {
    const realGitDir = await findSystemGitDir();
    const scriptDir = join(tempDir, `plain-scripts-${size}`);
    await mkdir(scriptDir);
    const comment = size === "long" ? longComment(MIN_LAUNCHER_BYTES) : "";
    await writeScript(join(scriptDir, "git"), `#!/bin/sh\n${comment}exec '${join(realGitDir, "git")}' "$@"\n`);

    const env = { PATH: [scriptDir, realGitDir].join(delimiter) };
    expect(resolveNonShimGitBinary("git", env)).toBe(join(scriptDir, "git"));
  });
}
