import { appendFile, mkdir } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { createIsolatedToolBin, runRealGit } from "../../testing/fixtures/guard-runner.ts";
import { buildOrCleanup, createOutboundGhFixture, type OutboundGhFixture } from "./outbound-gh-test-fixture.ts";

export type EnvOverrides = Readonly<Record<string, string | undefined>>;

export const BOUND_REPO = "fake-owner/fake-repo";
export const OTHER_REPO = "other-org/other-repo";

export const httpsUrl = (repo: string): string => `https://github.com/${repo}.git`;

/** 一段 git 配置：远端 name 指向 url，extra 是这个远端的其他设置。 */
export const remoteConfig = (name: string, url: string, ...extra: readonly string[]): string =>
  [`[remote "${name}"]`, `url = ${url}`, ...extra, ""].join("\n");

/** 一段 git 配置：把写成 from 的网址改写成 to。 */
export const rewriteConfig = (kind: "insteadOf" | "pushInsteadOf", from: string, to: string): string =>
  `[url "https://github.com/${to}"]\n${kind} = https://github.com/${from}\n`;

/** 平常机器的样子：不设这几个 git 隔离变量，HOME 仍是假主目录。跟 fx.env 合并用。 */
export const WITHOUT_GIT_ISOLATION: EnvOverrides = {
  GIT_CONFIG_GLOBAL: undefined,
  GIT_CONFIG_NOSYSTEM: undefined,
  GIT_CEILING_DIRECTORIES: undefined,
};

export interface OutboundGhTargetFixture extends OutboundGhFixture {
  readonly realGitPath: string;
  /** 绑定 BOUND_REPO、真 git 和 gitleaks 都可用的环境；不读本机的全局 git 配置。 */
  readonly env: EnvOverrides;
  /** 建一个目录；gitConfig 为 null 时是普通目录，否则是带这段配置的 git 仓库。 */
  readonly makeDir: (gitConfig: string | null) => Promise<string>;
}

export async function createOutboundGhTargetFixture(): Promise<OutboundGhTargetFixture> {
  const fx = await createOutboundGhFixture();
  return buildOrCleanup(fx.cleanup, () => addRealGit(fx));
}

async function addRealGit(fx: OutboundGhFixture): Promise<OutboundGhTargetFixture> {
  const tools = await createIsolatedToolBin({
    dir: join(fx.tempDir, "git-tool-bin"),
    hostEnv: process.env,
    includeGit: true,
  });
  const { realGitPath } = tools;
  if (realGitPath === null) {
    throw new Error("测试环境未找到真 git");
  }
  const env: EnvOverrides = {
    PATH: [tools.binDir, fx.toolBinDir].join(delimiter),
    HOME: fx.fakeHomeDir,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CEILING_DIRECTORIES: dirname(fx.tempDir),
    ORCA_BOARD_REAL_GIT: realGitPath,
    ORCA_BOARD_GITLEAKS_BIN: fx.gitleaksPath,
    ORCA_BOARD_PRIVATE_GITLEAKS: fx.fakePrivateConfigPath,
    ORCA_BOARD_BOUND_REPO: BOUND_REPO,
  };
  let nextDir = 0;
  const makeDir = async (gitConfig: string | null): Promise<string> => {
    nextDir += 1;
    const dir = join(fx.tempDir, `work-${String(nextDir)}`);
    await mkdir(dir);
    if (gitConfig !== null) {
      await runRealGit(realGitPath, dir, ["init", "-q", "-b", "main"], env);
      await appendFile(join(dir, ".git", "config"), gitConfig, "utf8");
    }
    return dir;
  };
  return { ...fx, realGitPath, env, makeDir };
}
