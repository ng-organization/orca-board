// #1030 验收夹具（标准 4）：全在临时目录里的一套 git 仓库，不联网、不碰真实仓库。
// - remote.git：本地 bare 远端（主干 main）；
// - author：产出新提交的「别人的工作副本」（远端从它 fetch 新提交——不用 git push，测试环境的 push 要过防泄露扫描，太慢）；
// - repo（repoDir）：后台 fetch / diff 用的仓库目录，origin 指向 remote.git；
// - deployed（deployedDir）：当前在用的部署目录，HEAD 停在初始提交。
// git 一律带隔离环境：不读本机全局 / 系统配置，作者信息是假名、不留邮箱，禁止弹凭据提示。
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";

export interface MainAheadRepo {
  readonly repoDir: string;
  readonly deployedDir: string;
  /** 在 author 里改 `file`、提交 `message`，再让远端 main 跟上；返回新提交的完整 sha。 */
  readonly pushCommit: (file: string, content: string, message: string) => string;
  /** repoDir 最近一次 git fetch 拿到的提交（FETCH_HEAD 第一列）；还没 fetch 过时为 null。 */
  readonly fetchedHead: () => string | null;
  /** repoDir 的 FETCH_HEAD 修改时间（毫秒）；后台每 fetch 一次它就往前走，用来确认「又扫过一轮」。 */
  readonly fetchStampMs: () => number;
  readonly dispose: () => void;
}

/** 隔离的 git 环境：不读本机全局 / 系统配置，假名作者、不留邮箱，禁止弹凭据提示（#1139 夹具共用）。 */
export function isolatedGitEnv(): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  return {
    ...inherited,
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "orca-fixture",
    GIT_AUTHOR_EMAIL: "",
    GIT_COMMITTER_NAME: "orca-fixture",
    GIT_COMMITTER_EMAIL: "",
  };
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, { cwd, env: isolatedGitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function writeRepoFile(repo: string, file: string, content: string): void {
  const target = join(repo, file);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content, "utf8");
}

/** 建好 remote / author / repo / deployed 四个目录，初始提交含 src/app.ts 与 docs/note.md。 */
export function createMainAheadRepo(): MainAheadRepo {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-1030-git-")));
  const remote = join(root, "remote.git");
  const author = join(root, "author");
  git(root, ["init", "-q", "-b", "main", author]);
  git(author, ["config", "maintenance.auto", "false"]);
  git(author, ["config", "gc.auto", "0"]);
  writeRepoFile(author, "src/app.ts", "export const app = 1;\n");
  writeRepoFile(author, "docs/note.md", "# note\n");
  git(author, ["add", "-A"]);
  git(author, ["commit", "-q", "-m", "chore: initial layout"]);
  git(root, ["clone", "-q", "--bare", "-b", "main", author, remote]);
  git(remote, ["config", "maintenance.auto", "false"]);
  git(remote, ["config", "gc.auto", "0"]);
  git(remote, ["config", "receive.autogc", "false"]);
  const repoDir = join(root, "repo");
  const deployedDir = join(root, "deployed");
  git(root, ["clone", "-q", "-b", "main", remote, repoDir]);
  git(repoDir, ["config", "maintenance.auto", "false"]);
  git(repoDir, ["config", "gc.auto", "0"]);
  git(root, ["clone", "-q", "-b", "main", remote, deployedDir]);
  return {
    repoDir,
    deployedDir,
    pushCommit: (file, content, message) => {
      writeRepoFile(author, file, content);
      git(author, ["add", "-A"]);
      git(author, ["commit", "-q", "-m", message]);
      git(remote, ["fetch", "-q", author, "+main:main"]);
      return git(author, ["rev-parse", "HEAD"]);
    },
    fetchedHead: () => {
      const file = join(repoDir, ".git", "FETCH_HEAD");
      return existsSync(file) ? (readFileSync(file, "utf8").split(/\s/u)[0] ?? null) : null;
    },
    fetchStampMs: () => {
      const file = join(repoDir, ".git", "FETCH_HEAD");
      return existsSync(file) ? statSync(file).mtimeMs : 0;
    },
    dispose: () => {
      rmSync(root, { recursive: true, force: true });
    },
  };
}
