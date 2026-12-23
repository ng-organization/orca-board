// 经 git 替身推往「GitHub 上的私有 / 公开仓库」，全程不联网。
// 远端网址写成 GitHub 的样子，core.sshCommand 指向假 ssh，由它把 git-receive-pack 转进临时目录里对应的裸仓库；
// 不用 insteadOf 改写网址，替身从哪里看到的都是 GitHub 网址。
// 假 gh 只认替身会发的那条 `repo view … --json …`，按仓库分别答私有、公开，别的命令一律成功；每次调用都记参数。
import { mkdir } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { spawnCommand, writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
import { readGhCalls } from "../../testing/real-program-guard/guard-workspace.ts";
import { createGitPushFixture, type GitPushFixture } from "../git-push/git-push-test-fixture.ts";

const OWNER = "orca-board-fixture-owner";
export const PRIVATE_REPO = `${OWNER}/ops-private`;
export const PUBLIC_REPO = `${OWNER}/ops-public`;
export const PRIVATE_URL = `git@github.com:${PRIVATE_REPO}.git`;
export const PRIVATE_SSH_URL = `ssh://git@github.com/${PRIVATE_REPO}.git`;
export const PUBLIC_URL = `git@github.com:${PUBLIC_REPO}.git`;

/** 夹具私人词配置（buildFakePrivateConfigToml）里的词。 */
export const PRIVATE_WORD = "fake-private-codename-xyz99";

type Env = Readonly<Record<string, string | undefined>>;
export type RunResult = Awaited<ReturnType<typeof spawnCommand>>;

export interface PrivateRepoFixture {
  readonly fx: GitPushFixture;
  /** origin 是私有仓库，pub 是公开仓库；这两个是它们背后的裸仓库。 */
  readonly privateBare: string;
  readonly publicBare: string;
  readonly fakeGhDir: string;
  readonly env: Env;
  readonly ghCalls: () => Promise<string[][]>;
  /** 让假 gh 查可见性时以退出码 1 失败。 */
  readonly breakGh: () => Promise<void>;
  readonly push: (args: readonly string[], env?: Env) => Promise<RunResult>;
  readonly headOf: (bare: string) => Promise<string>;
}

function visibilityJson(repo: string, visibility: string): string {
  return JSON.stringify({ visibility, nameWithOwner: repo, url: `https://github.com/${repo}` });
}

/**
 * 要按仓库分别作答，共用的 writeRecordingGh 只有一种回答，所以自己写脚本。
 * 日志由共用的 readGhCalls 读：记日志那行和 `--version` 那行跟 writeRecordingGh 一样，改格式要两处一起改。
 */
async function writeFakeGh(path: string, logPath: string, broken: boolean): Promise<void> {
  await writeExecutableScript(
    path,
    [
      "#!/bin/bash",
      'if [ "${1:-}" = "--version" ]; then echo "gh version 2.80.0 (test)"; exit 0; fi',
      `printf '%s\\0' "$#" "$@" >> '${logPath}'`,
      'case "$*" in',
      ...(broken ? ['  "repo view "*) echo "HTTP 502" >&2; exit 1 ;;'] : []),
      `  "repo view github.com/${PRIVATE_REPO} --json "*) echo '${visibilityJson(PRIVATE_REPO, "PRIVATE")}' ;;`,
      `  "repo view github.com/${PUBLIC_REPO} --json "*) echo '${visibilityJson(PUBLIC_REPO, "PUBLIC")}' ;;`,
      '  "repo view "*) exit 1 ;;',
      "esac",
      "",
    ].join("\n"),
  );
}

async function writeFakeSsh(path: string, realGit: string, bares: Readonly<Record<string, string>>): Promise<void> {
  await writeExecutableScript(
    path,
    [
      "#!/bin/bash",
      'cmd="${!#}"',
      'case "$cmd" in',
      ...Object.entries(bares).map(([repo, bare]) => `  "git-receive-pack "*"${repo}.git'") bare='${bare}' ;;`),
      '  *) echo "fake ssh: 不认的命令：$cmd" >&2; exit 1 ;;',
      "esac",
      "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_PREFIX GIT_COMMON_DIR",
      `exec '${realGit}' receive-pack "$bare"`,
      "",
    ].join("\n"),
  );
}

export async function createPrivateRepoFixture(): Promise<PrivateRepoFixture> {
  const fx = await createGitPushFixture();
  const privateBare = fx.remoteRepo;
  const publicBare = join(fx.tempDir, "public.git");
  await fx.gitLocal(["clone", "-q", "--bare", privateBare, publicBare]);

  const fakeSsh = join(fx.tempDir, "fake-ssh");
  await writeFakeSsh(fakeSsh, fx.realGitPath, { [PRIVATE_REPO]: privateBare, [PUBLIC_REPO]: publicBare });
  for (const args of [
    ["config", "core.sshCommand", fakeSsh],
    ["config", "ssh.variant", "simple"],
    ["remote", "set-url", "origin", PRIVATE_URL],
    ["remote", "add", "pub", PUBLIC_URL],
  ]) {
    await fx.gitLocal(args);
  }

  const ghDir = join(fx.tempDir, "fake-gh-bin");
  await mkdir(ghDir);
  const ghPath = join(ghDir, "gh");
  const ghLog = join(fx.tempDir, "fake-gh-calls.log");
  await writeFakeGh(ghPath, ghLog, false);
  const env: Env = {
    ...fx.baseEnv,
    PATH: [fx.shimDir, ghDir, fx.toolBinDir].join(delimiter),
    ORCA_BOARD_REAL_GH: ghPath,
  };
  return {
    fx,
    privateBare,
    publicBare,
    fakeGhDir: ghDir,
    env,
    ghCalls: () => readGhCalls(ghLog),
    breakGh: () => writeFakeGh(ghPath, ghLog, true),
    push: (args, pushEnv = env) => spawnCommand({ bin: fx.shimGit, args, cwd: fx.localRepo, env: pushEnv }),
    headOf: async (bare) => {
      const res = await spawnCommand({ bin: fx.realGitPath, args: ["rev-parse", "main"], cwd: bare, env: fx.baseEnv });
      return res.stdout.trim();
    },
  };
}
