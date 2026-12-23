// 推送检查以远端为准：问不到远端时查全部历史、不少查；问得到时平常推送不多拦、不重扫（git 替身入口）。
//
// 连不上、要登录被拒时，git 自己走不到钩子就失败了，所以这两种直接跑替身注入的 pre-push 钩子，
// 参数和标准输入照 git 的格式给。其余都经替身真推到本地裸仓库。密钥、私人词、原话都是夹具里编的。
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { spawnCommand, writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
import { git, plantConversations, type GitTool } from "../owner-quote/owner-quote-public-main-test-fixture.ts";
import { createGitPushFixture, type GitPushFixture } from "../git-push/git-push-test-fixture.ts";
import {
  PRIVATE_WORD,
  QUOTE_IN_MESSAGE,
  SECRET,
  UNASKABLE_REMOTES,
  ZERO_SHA,
  commitClean,
  commitLeaks,
  hasCommit,
  hookOutcome,
  plantInputBox,
  saysFullScan,
  unnamedCommits,
  type UnaskableRemote,
} from "./remote-history-test-fixture.ts";

const PRE_PUSH_HOOK = resolve(import.meta.dirname, "..", "..", "git-push-hooks", "pre-push");
const OLD_LEAKS = [SECRET, PRIVATE_WORD, QUOTE_IN_MESSAGE];

let fx: GitPushFixture;
let tool: GitTool;
let env: Record<string, string | undefined>;
let unaskable: UnaskableRemote | undefined;

beforeEach(async () => {
  fx = await createGitPushFixture();
  tool = { realGitPath: fx.realGitPath, env: fx.baseEnv };
  env = { ...fx.baseEnv, ...plantConversations({ tempDir: fx.tempDir, homeDir: join(fx.tempDir, "fake-home") }).env };
});

afterEach(async () => {
  await unaskable?.close();
  unaskable = undefined;
  await fx.cleanup();
});

type RunResult = Awaited<ReturnType<typeof spawnCommand>>;

/** 本地 main 先进原仓（跟踪引用也就有了），再把 origin 换成问不到的网址，直接跑钩子推 main。 */
async function runHookAgainst(remote: UnaskableRemote): Promise<RunResult> {
  await fx.gitLocal(["push", "-q", "origin", "main"]);
  await fx.gitLocal(["remote", "set-url", "origin", remote.url]);
  const head = await fx.gitLocal(["rev-parse", "HEAD"]);
  return spawnCommand({
    bin: PRE_PUSH_HOOK,
    args: ["origin", remote.url],
    cwd: fx.localRepo,
    env,
    stdin: `refs/heads/main ${head} refs/heads/main ${ZERO_SHA}\n`,
  });
}

it.each(UNASKABLE_REMOTES)("第 5 条：远端$label，旧历史里有密钥、私人词、原话——拦下，不弹输入框、不打印网址", async ({ open }) => {
  unaskable = await open();
  const inputBox = await plantInputBox(tool, fx.localRepo, fx.tempDir);
  const shas = await commitLeaks(tool, fx.localRepo, OLD_LEAKS);
  const res = await runHookAgainst(unaskable);
  expect({ ...hookOutcome(res, unaskable, inputBox), unnamed: unnamedCommits(res, shas) }, res.stderr).toEqual({
    allowed: false,
    printedUrlParts: [],
    inputBoxShown: false,
    unnamed: [],
  });
});

it.each(UNASKABLE_REMOTES)("第 5 条：远端$label，历史干净——放行，并说明问不到远端、查了全部历史", async ({ open }) => {
  unaskable = await open();
  const inputBox = await plantInputBox(tool, fx.localRepo, fx.tempDir);
  await commitClean(tool, fx.localRepo);
  const res = await runHookAgainst(unaskable);
  expect({ ...hookOutcome(res, unaskable, inputBox), saysFullScan: saysFullScan(res) }, res.stderr).toEqual({
    allowed: true,
    printedUrlParts: [],
    inputBoxShown: false,
    saysFullScan: true,
  });
});

it("第 5 条（夹具自检，现在就过）：真 git 自己去问那个 401 远端，会弹输入框、最后失败", async () => {
  unaskable = await UNASKABLE_REMOTES[1].open();
  const inputBox = await plantInputBox(tool, fx.localRepo, fx.tempDir);
  const res = await spawnCommand({ bin: fx.realGitPath, args: ["ls-remote", unaskable.url], cwd: fx.localRepo, env: fx.baseEnv });
  expect({ allowed: res.code === 0, shown: inputBox.wasShown() }, res.stderr).toEqual({ allowed: false, shown: true });
});

/** 旧历史（带密钥、私人词、原话）早就在原仓 main 上。 */
async function publishOldLeaks(): Promise<void> {
  const shas = await commitLeaks(tool, fx.localRepo, OLD_LEAKS);
  await fx.gitLocal(["push", "-q", "origin", "main"]);
  const arrived = await Promise.all(shas.map((sha) => hasCommit(tool, fx.remoteRepo, sha)));
  if (arrived.includes(false)) throw new Error("夹具没把旧历史推进原仓");
}

/** 在当前分支上加一个干净提交，经替身推上去。 */
async function pushCleanCommit(branch: string): Promise<{ readonly outcome: unknown; readonly stderr: string }> {
  const sha = await commitClean(tool, fx.localRepo);
  const res = await spawnCommand({ bin: fx.shimGit, args: ["push", "origin", branch], cwd: fx.localRepo, env });
  return { outcome: { allowed: res.code === 0, arrived: await hasCommit(tool, fx.remoteRepo, sha) }, stderr: res.stderr };
}

const PUSHED = { allowed: true, arrived: true };

it("第 6 条（现在就过）：旧历史里的密钥确实早在远端，往老分支推一个干净提交——放行", async () => {
  await publishOldLeaks();
  const { outcome, stderr } = await pushCleanCommit("main");
  expect(outcome, stderr).toEqual(PUSHED);
});

it("第 6 条（现在就过）：旧历史里的密钥确实早在远端，带一个干净提交推新分支——放行", async () => {
  await publishOldLeaks();
  await fx.gitLocal(["checkout", "-q", "-b", "topic"]);
  const { outcome, stderr } = await pushCleanCommit("topic");
  expect(outcome, stderr).toEqual(PUSHED);
});

it("第 6 条（现在就过）：远端 main 已被别人推前、本地没拉，从旧的 origin/main 开新分支推一个干净提交——放行", async () => {
  await publishOldLeaks();
  const colleague = join(fx.tempDir, "colleague");
  await git(tool, fx.tempDir, ["clone", "-q", fx.remoteRepo, colleague]);
  const ahead = await commitClean(tool, colleague, "colleague.md");
  await git(tool, colleague, ["push", "-q", "origin", "main"]);
  expect({ remoteMain: await fx.remoteRef(), knownLocally: await hasCommit(tool, fx.localRepo, ahead) }).toEqual({
    remoteMain: ahead,
    knownLocally: false,
  });

  await fx.gitLocal(["checkout", "-q", "--no-track", "-b", "topic", "refs/remotes/origin/main"]);
  const { outcome, stderr } = await pushCleanCommit("topic");
  expect(outcome, stderr).toEqual(PUSHED);
});

it("第 7 条（现在就过）：远端要靠仓库配置的 core.sshCommand 才连得上，旧历史早在远端，带一个干净提交推新分支——放行", async () => {
  await publishOldLeaks();
  // 只认最后一个参数（传来的 git-upload-pack、git-receive-pack 命令），丢掉选项和主机名，在本机用真 git 跑。
  // ssh.variant 写成 ssh：git 才会像用真 ssh 那样把协议版本带过去。
  const fakeSsh = join(fx.tempDir, "fake-ssh");
  await writeExecutableScript(fakeSsh, `#!/usr/bin/env bash\ncommand="\${!#}"\neval "exec '${fx.realGitPath}' \${command#git-}"\n`);
  await fx.gitLocal(["config", "core.sshCommand", fakeSsh]);
  await fx.gitLocal(["config", "ssh.variant", "ssh"]);
  await fx.gitLocal(["remote", "set-url", "origin", `ssh://git.example.invalid${fx.remoteRepo}`]);
  await fx.gitLocal(["checkout", "-q", "-b", "topic"]);
  const { outcome, stderr } = await pushCleanCommit("topic");
  expect(outcome, stderr).toEqual(PUSHED);
});
