// 交办人原话、公开主干两组推送测试共用：在 git 推送夹具上摆好假对话，给两种推法。
//   - pushViaShim：经真替身 `git push`，看退出码、远端引用和全部输出；
//   - checkInProcess：照推送钩子的做法备好参数，在测试进程里直接调检查函数，看拦截文字。
// 对话、原话都是编的；HOME 和 XDG_* 都指到临时目录，不读本机真实对话、缓存和配置。
import { join } from "node:path";
import { formatPathToken, formatRefToken, type PrePushUpdate } from "@orca-board/leak-scan";
import { sanitizeGitEnv } from "@orca-board/outbound-args";
import { vi } from "vitest";
import { extractPrePushFiles } from "../../guard-shared.ts";
import { runRealGit, spawnCommand, writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
import {
  PUBLIC_FILE,
  commitFiles,
  plantConversations,
  publicFileText,
  type PlantedConversations,
} from "../owner-quote/owner-quote-public-main-test-fixture.ts";
import { quoteWindows } from "../owner-quote/owner-quote-test-fixture.ts";
import { runPrePushLeakAndQuoteChecks } from "./git-push-exec.ts";
import { createGitPushFixture, type GitPushFixture } from "./git-push-test-fixture.ts";

type Env = Readonly<Record<string, string | undefined>>;

const ZERO_SHA = "0".repeat(40);
const COMMITTER = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid"] as const;

export interface ShimPush {
  readonly exitedZero: boolean;
  /** 拦截原因应写在这一路；查「不回显」要用下面两路合起来的 output。 */
  readonly stderr: string;
  readonly output: string;
  /** 推完以后远端裸仓库的全部引用。 */
  readonly remoteRefs: Readonly<Record<string, string>>;
}

interface InProcessCheck {
  /** 拦截文字；放行时是 null。 */
  readonly failure: string | null;
  /** 拦截文字里逐条点名的位置。 */
  readonly findings: readonly string[];
  /** 拦截文字，加上检查途中写到标准输出、标准错误的全部内容。 */
  readonly printed: string;
}

interface CheckOptions {
  readonly env?: Env;
  readonly remoteName?: string;
  readonly remoteUrl?: string;
  /** 只看原话的测试用：密钥、私人词那两遍换成一个什么都扫不出来的假 gitleaks，不起真的。 */
  readonly fakeGitleaks?: true;
}

export interface QuotePushFixture<Home> extends GitPushFixture {
  readonly home: Home;
  /** 带身份跑 `git commit`、`git tag -a`、`git merge` 一类要署名的命令。 */
  readonly gitSigned: (args: readonly string[]) => Promise<string>;
  /** 把工作区全部改动提交，返回提交号。 */
  readonly commitAll: (message: string) => Promise<string>;
  readonly remoteRefs: () => Promise<Readonly<Record<string, string>>>;
  /** 绕过替身，用真 git 直接推到 origin。 */
  readonly pushDirectly: (refspecs: readonly string[]) => Promise<void>;
  readonly pushViaShim: (args: readonly string[], extraEnv?: Env) => Promise<ShimPush>;
  /** refspecs 写 `<本地引用>:<远端完整引用>`，本地留空是删除。 */
  readonly checkInProcess: (refspecs: readonly string[], options?: CheckOptions) => Promise<InProcessCheck>;
}

/** 拦截文字里逐条点名的行（密钥、私人词、原话都是 `- ` 开头）。 */
export function findingsIn(text: string): readonly string[] {
  return text.split("\n").filter((line) => line.startsWith("- "));
}

/** 原话出现在各处时，应点名的那一行。 */
export const located = {
  message: (sha: string) => `- 提交 ${sha.slice(0, 8)} 的提交说明`,
  line: (sha: string, file: string, line: number) => `- 提交 ${sha.slice(0, 8)}，文件 ${file} 第 ${String(line)} 行`,
  path: (sha: string, path: string) => `- 提交 ${sha.slice(0, 8)} 的新增或重命名文件路径（${formatPathToken(path)}）`,
  branch: (name: string) => `- 推送的目标分支名（${formatRefToken(`refs/heads/${name}`)}）`,
  tag: (name: string) => `- 推送的目标标签名（${formatRefToken(`refs/tags/${name}`)}）`,
} as const;

/** 输出里出现的原话片段（整句和任意连续 6 个字）；应为空。 */
export function echoedQuotes(text: string, quotes: readonly string[]): readonly string[] {
  return quotes.flatMap(quoteWindows).filter((window) => text.includes(window));
}

async function capturePrinted<T>(run: () => Promise<T>): Promise<{ readonly value: T; readonly printed: string }> {
  const chunks: string[] = [];
  const spies = [process.stdout, process.stderr].map((stream) =>
    vi.spyOn(stream, "write").mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    }),
  );
  try {
    return { value: await run(), printed: chunks.join("") };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

/** 照 git 交给推送钩子的格式，算出每条引用的新旧提交号。 */
function updatesFor(
  fx: GitPushFixture,
  refspecs: readonly string[],
  remote: Readonly<Record<string, string>>,
): Promise<readonly PrePushUpdate[]> {
  return Promise.all(
    refspecs.map(async (refspec) => {
      const [localRef = "", remoteRef = ""] = refspec.split(":");
      const deleting = localRef === "";
      return {
        localRef: deleting ? "(delete)" : localRef,
        localSha: deleting ? ZERO_SHA : await fx.gitLocal(["rev-parse", localRef]),
        remoteRef,
        remoteSha: remote[remoteRef] ?? ZERO_SHA,
      };
    }),
  );
}

async function checkUpdates(
  fx: GitPushFixture,
  env: Env,
  updates: readonly PrePushUpdate[],
  options: CheckOptions,
): Promise<InProcessCheck> {
  const guardEnv = { ...env, ...options.env };
  const gitEnv = sanitizeGitEnv(guardEnv, "guard");
  const target = {
    updates,
    remoteName: options.remoteName ?? "origin",
    remoteUrl: options.remoteUrl ?? fx.remoteRepo,
    cwd: fx.localRepo,
  };
  const extracted = await extractPrePushFiles({ ...target, gitBin: fx.realGitPath, env: gitEnv });
  if (!extracted.ok) throw new Error(`提取待推内容失败：${extracted.message}`);
  const fakeGitleaks = join(fx.tempDir, "gitleaks-finds-nothing");
  if (options.fakeGitleaks === true) await writeExecutableScript(fakeGitleaks, '#!/bin/sh\necho "[]"\n');
  const { value: failure, printed } = await capturePrinted(() =>
    runPrePushLeakAndQuoteChecks({
      ...target,
      files: extracted.files,
      realGitPath: fx.realGitPath,
      gitEnv,
      guardEnv,
      gitleaksBin: options.fakeGitleaks === true ? fakeGitleaks : join(fx.toolBinDir, "gitleaks"),
      privateConfigPath: join(fx.tempDir, "fake-gitleaks-private.toml"),
    }),
  );
  return { failure, findings: findingsIn(failure ?? ""), printed: `${failure ?? ""}\n${printed}` };
}

export async function createQuotePushFixture<Home extends { readonly env: Env }>(
  plant: (params: { readonly tempDir: string; readonly homeDir: string }) => Home,
): Promise<QuotePushFixture<Home>> {
  const fx = await createGitPushFixture();
  const { baseEnv, localRepo, remoteRepo, realGitPath, tempDir, gitLocal } = fx;
  const home = plant({ tempDir, homeDir: join(tempDir, "fake-home") });
  const env: Env = { ...baseEnv, ...home.env };
  const gitSigned = (args: readonly string[]): Promise<string> => gitLocal([...COMMITTER, ...args]);

  const remoteRefs = async (): Promise<Readonly<Record<string, string>>> => {
    const listed = await runRealGit(realGitPath, remoteRepo, ["for-each-ref", "--format=%(refname) %(objectname)"], baseEnv);
    return Object.fromEntries(
      listed.split("\n").map((line): readonly [string, string] => {
        const [ref = "", sha = ""] = line.split(" ");
        return [ref, sha];
      }),
    );
  };

  return {
    ...fx,
    home,
    gitSigned,
    commitAll: async (message) => {
      await gitLocal(["add", "-A"]);
      await gitSigned(["commit", "-q", "-m", message]);
      return gitLocal(["rev-parse", "HEAD"]);
    },
    remoteRefs,
    pushDirectly: async (refspecs) => {
      await gitLocal(["push", "-q", "origin", ...refspecs]);
    },
    pushViaShim: async (args, extraEnv = {}) => {
      const res = await spawnCommand({ bin: fx.shimGit, args: ["push", ...args], cwd: localRepo, env: { ...env, ...extraEnv } });
      return { exitedZero: res.code === 0, stderr: res.stderr, output: `${res.stderr}\n${res.stdout}`, remoteRefs: await remoteRefs() };
    },
    checkInProcess: async (refspecs, options = {}) => checkUpdates(fx, env, await updatesFor(fx, refspecs, await remoteRefs()), options),
  };
}

export interface PublicMainPushFixture extends QuotePushFixture<PlantedConversations> {
  readonly commit: (files: Readonly<Record<string, string>>, message: string) => Promise<string>;
  /** 把带 Q 的公开文件推到远端 main（本地记下的 origin/main 跟着更新），返回提交号。 */
  readonly publishQ: () => Promise<string>;
}

export async function createPublicMainPushFixture(): Promise<PublicMainPushFixture> {
  const fx = await createQuotePushFixture(plantConversations);
  await runRealGit(fx.realGitPath, fx.localRepo, ["config", "maintenance.auto", "false"], fx.baseEnv);
  await runRealGit(fx.realGitPath, fx.localRepo, ["config", "gc.auto", "0"], fx.baseEnv);
  await runRealGit(fx.realGitPath, fx.remoteRepo, ["config", "maintenance.auto", "false"], fx.baseEnv);
  await runRealGit(fx.realGitPath, fx.remoteRepo, ["config", "gc.auto", "0"], fx.baseEnv);
  await runRealGit(fx.realGitPath, fx.remoteRepo, ["config", "receive.autogc", "false"], fx.baseEnv);
  const commit: PublicMainPushFixture["commit"] = (files, message) =>
    commitFiles({ realGitPath: fx.realGitPath, env: fx.baseEnv }, fx.localRepo, files, message);
  return {
    ...fx,
    commit,
    publishQ: async () => {
      const sha = await commit({ [PUBLIC_FILE]: publicFileText() }, "公开笔记");
      await fx.pushDirectly(["main"]);
      return sha;
    },
  };
}
