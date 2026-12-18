/**
 * 回归测试：gh 替身必须用 `git remote -v`（套用 `url.*.insteadOf` / `pushInsteadOf` 改写）
 * 核对当前目录远端是不是绑定仓库，并与 `gh-resolved` 合并判定。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  buildFakePrivateConfigToml,
  createIsolatedToolBin,
  runRealGit,
  spawnCommand,
  writeExecutableScript,
} from "../../testing/fixtures/guard-runner.ts";
import { OUTBOUND_GH_SCRIPT } from "./outbound-gh-test-fixture.ts";

const BOUND = "fake-owner/fake-repo";
const OTHER = "other-org/other-repo";
const BOUND_URL = `https://github.com/${BOUND}.git`;
const OTHER_URL = `https://github.com/${OTHER}.git`;
const GIT_ISOLATION_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } as const;

interface Fixture {
  readonly root: string;
  readonly homeDir: string;
  readonly toolBinDir: string;
  readonly realGitPath: string;
  readonly gitleaksPath: string;
  readonly privateConfigPath: string;
  readonly shimBin: string;
  readonly realGhPath: string;
  readonly recordFile: string;
  readonly repos: ReadonlyMap<string, string>;
}

let fx: Fixture | undefined;

async function initRepoWithConfig(
  git: (cwd: string, args: readonly string[]) => Promise<string>,
  dir: string,
  originUrl: string,
  configs: ReadonlyArray<readonly [string, string]>,
): Promise<void> {
  await mkdir(dir, { recursive: true });
  await git(dir, ["init", "-q", "-b", "main"]);
  await git(dir, ["remote", "add", "origin", originUrl]);
  for (const [key, value] of configs) {
    await git(dir, ["config", key, value]);
  }
}

async function writeGhScripts(root: string, recordFile: string): Promise<{
  readonly shimBin: string;
  readonly realGhPath: string;
}> {
  const shimBin = join(root, "shim-bin", "gh");
  const realGhPath = join(root, "real-bin", "gh");
  await mkdir(dirname(shimBin));
  await mkdir(dirname(realGhPath));
  await writeExecutableScript(
    shimBin,
    `#!/usr/bin/env bash\nexec env ORCA_BOARD_GH_SHIM="$0" "${process.execPath}" "${OUTBOUND_GH_SCRIPT}" "$@"\n`,
  );
  await writeExecutableScript(
    realGhPath,
    `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${recordFile}"\nexit 0\n`,
  );
  return { shimBin, realGhPath };
}

const REPO_SPECS: ReadonlyArray<readonly [string, string, ReadonlyArray<readonly [string, string]>]> = [
  ["instead-of-other", BOUND_URL, [[`url.https://github.com/${OTHER}.insteadOf`, `https://github.com/${BOUND}`]]],
  ["push-instead-of-other", BOUND_URL, [[`url.https://github.com/${OTHER}.pushInsteadOf`, `https://github.com/${BOUND}`]]],
  ["instead-of-bound", OTHER_URL, [[`url.https://github.com/${BOUND}.insteadOf`, `https://github.com/${OTHER}`]]],
  [
    "base-instead-of-other",
    BOUND_URL,
    [
      ["remote.origin.gh-resolved", "base"],
      [`url.https://github.com/${OTHER}.insteadOf`, `https://github.com/${BOUND}`],
    ],
  ],
  [
    "partial-clone-fetch-other",
    OTHER_URL,
    [
      ["remote.origin.pushurl", BOUND_URL],
      ["remote.origin.partialclonefilter", "blob:none"],
    ],
  ],
  [
    "partial-clone-bound",
    BOUND_URL,
    [["remote.origin.partialclonefilter", "blob:none"]],
  ],
];

beforeAll(async () => {
  const root = await mkdtemp(join(tmpdir(), "orca-gh-insteadof-"));
  const tools = await createIsolatedToolBin({
    dir: join(root, "tool-bin"),
    hostEnv: process.env,
    includeGit: true,
    includeGitleaks: true,
  });
  if (tools.realGitPath === null || tools.gitleaksPath === null) {
    throw new Error("测试环境缺少真 git 或 gitleaks");
  }
  const homeDir = join(root, "fake-home");
  await mkdir(homeDir);
  const privateConfigPath = join(root, "fake-gitleaks-private.toml");
  await writeFile(privateConfigPath, buildFakePrivateConfigToml(), "utf8");
  const gitEnv = { PATH: tools.binDir, HOME: homeDir, ...GIT_ISOLATION_ENV };
  const git = (cwd: string, args: readonly string[]): Promise<string> =>
    runRealGit(tools.realGitPath ?? "", cwd, args, gitEnv);

  const repos = new Map<string, string>();
  for (const [name, originUrl, configs] of REPO_SPECS) {
    const dir = join(root, "repos", name);
    await initRepoWithConfig(git, dir, originUrl, configs);
    repos.set(name, dir);
  }

  const recordFile = join(root, "real-gh-calls.log");
  const { shimBin, realGhPath } = await writeGhScripts(root, recordFile);
  fx = {
    root,
    homeDir,
    toolBinDir: tools.binDir,
    realGitPath: tools.realGitPath,
    gitleaksPath: tools.gitleaksPath,
    privateConfigPath,
    shimBin,
    realGhPath,
    recordFile,
    repos,
  };
});

afterAll(async () => {
  if (fx !== undefined) await rm(fx.root, { recursive: true, force: true });
});

async function runGh(repoKey: string, args: readonly string[]) {
  if (fx === undefined) throw new Error("夹具未初始化");
  const cwd = fx.repos.get(repoKey);
  if (cwd === undefined) throw new Error(`未知夹具：${repoKey}`);
  await writeFile(fx.recordFile, "", "utf8");
  const res = await spawnCommand({
    bin: fx.shimBin,
    args,
    cwd,
    env: {
      PATH: [dirname(fx.shimBin), dirname(fx.realGhPath), fx.toolBinDir].join(delimiter),
      HOME: fx.homeDir,
      ...GIT_ISOLATION_ENV,
      GIT_CEILING_DIRECTORIES: dirname(fx.root),
      ORCA_BOARD_REAL_GH: fx.realGhPath,
      ORCA_BOARD_REAL_GIT: fx.realGitPath,
      ORCA_BOARD_GITLEAKS_BIN: fx.gitleaksPath,
      ORCA_BOARD_PRIVATE_GITLEAKS: fx.privateConfigPath,
      ORCA_BOARD_BOUND_REPO: BOUND,
    },
  });
  const calls = (await readFile(fx.recordFile, "utf8"))
    .split("\n")
    .filter((line) => line.length > 0);
  return { code: res.code, stderr: res.stderr, calls };
}

for (const key of [
  "instead-of-other",
  "push-instead-of-other",
  "base-instead-of-other",
  "partial-clone-fetch-other",
] as const) {
  it(`url.* 改写或部分克隆（${key}）把绑定远端改指向别的仓库时必须拦下`, async () => {
    const out = await runGh(key, ["run", "rerun", "1"]);
    expect(out.code, out.stderr).toBe(1);
    expect(out.stderr).toContain("已拦下");
    expect(out.stderr).toContain("绑定");
    expect(out.stderr).toContain("不一致");
    expect(out.calls).toEqual([]);
  });
}

it("url.*.insteadOf 把别的远端改写为绑定仓库时放行", async () => {
  const out = await runGh("instead-of-bound", ["run", "rerun", "1"]);
  expect(out.code, out.stderr).toBe(0);
  expect(out.calls).toEqual(["run rerun 1"]);
});

it("部分克隆（partialclonefilter=blob:none）且 fetch/push 均指向绑定仓库时放行", async () => {
  const out = await runGh("partial-clone-bound", ["run", "rerun", "1"]);
  expect(out.code, out.stderr).toBe(0);
  expect(out.calls).toEqual(["run rerun 1"]);
});
