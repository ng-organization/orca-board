// 推送检查以远端为准：换了网址、或本地造了跟踪引用以后，没查过的旧历史照样要拦（git 替身入口）。
//
// 只看外面看得到的：退出码、目标仓里有没有那个提交、报错点到了哪些提交。
// 旧历史先用真 git（不经替身）推进原仓，再走替身推。密钥、私人词、原话都是夹具里编的。
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { spawnCommand } from "../../testing/fixtures/guard-runner.ts";
import {
  Q,
  commitFiles,
  git,
  plantConversations,
  type GitTool,
} from "../owner-quote/owner-quote-public-main-test-fixture.ts";
import { createGitPushFixture, type GitPushFixture } from "../git-push/git-push-test-fixture.ts";
import {
  PRIVATE_WORD,
  QUOTE_IN_FILE,
  QUOTE_IN_MESSAGE,
  SECRET,
  commitClean,
  commitLeaks,
  createBareRepo,
  hasCommit,
  unnamedCommits,
} from "./remote-history-test-fixture.ts";

let fx: GitPushFixture;
let tool: GitTool;
let env: Record<string, string | undefined>;
let newRepo: string;

beforeEach(async () => {
  fx = await createGitPushFixture();
  tool = { realGitPath: fx.realGitPath, env: fx.baseEnv };
  env = { ...fx.baseEnv, ...plantConversations({ tempDir: fx.tempDir, homeDir: join(fx.tempDir, "fake-home") }).env };
  newRepo = await createBareRepo(tool, join(fx.tempDir, "new.git"));
});

afterEach(async () => {
  await fx.cleanup();
});

/** 走替身推，返回：放没放行、目标仓里有没有这些提交、报错里漏点了哪些提交。 */
async function pushAndCheck(args: readonly string[], targetRepo: string, shas: readonly string[]): Promise<{
  readonly outcome: { readonly allowed: boolean; readonly arrived: boolean; readonly unnamed: readonly string[] };
  readonly stderr: string;
}> {
  const res = await spawnCommand({ bin: fx.shimGit, args: ["push", ...args], cwd: fx.localRepo, env });
  const arrived = await Promise.all(shas.map((sha) => hasCommit(tool, targetRepo, sha)));
  return {
    outcome: { allowed: res.code === 0, arrived: arrived.includes(true), unnamed: unnamedCommits(res, shas) },
    stderr: res.stderr,
  };
}

const BLOCKED = { allowed: false, arrived: false, unnamed: [] };

/** 旧历史已在原仓，然后把 origin 换成新仓的网址。 */
async function publishThenChangeUrl(): Promise<void> {
  await fx.gitLocal(["push", "-q", "origin", "main"]);
  await fx.gitLocal(["remote", "set-url", "origin", newRepo]);
}

it.each([SECRET, PRIVATE_WORD, QUOTE_IN_FILE, QUOTE_IN_MESSAGE])(
  "第 1 条：给 origin 换网址后推 main，旧历史里的「$label」拦下",
  async (kind) => {
    const shas = await commitLeaks(tool, fx.localRepo, [kind]);
    await publishThenChangeUrl();
    const { outcome, stderr } = await pushAndCheck(["origin", "main"], newRepo, shas);
    expect(outcome, stderr).toEqual(BLOCKED);
  },
);

it("第 1 条：换网址以后，新提交里再写一遍旧仓 main 文件里的那句原话，新提交也被点名拦下", async () => {
  await commitLeaks(tool, fx.localRepo, [QUOTE_IN_FILE]);
  await publishThenChangeUrl();
  const sha = await commitFiles(tool, fx.localRepo, { "release-notes.md": `按要求：${Q}。\n` }, "发版记录");
  const { outcome, stderr } = await pushAndCheck(["origin", "main"], newRepo, [sha]);
  expect(outcome, stderr).toEqual(BLOCKED);
});

it.each([
  { ref: "x", kind: SECRET },
  { ref: "x", kind: PRIVATE_WORD },
  { ref: "x", kind: QUOTE_IN_MESSAGE },
  { ref: "main", kind: SECRET },
  { ref: "main", kind: PRIVATE_WORD },
  { ref: "main", kind: QUOTE_IN_MESSAGE },
  { ref: "main", kind: QUOTE_IN_FILE },
])("第 2 条：本地用 git fetch . 造出 refs/remotes/origin/$ref 再推，「$kind.label」拦下", async ({ ref, kind }) => {
  const shas = await commitLeaks(tool, fx.localRepo, [kind]);
  const head = await fx.gitLocal(["rev-parse", "HEAD"]);
  await fx.gitLocal(["fetch", "-q", ".", `HEAD:refs/remotes/origin/${ref}`]);
  expect({
    tracking: await fx.gitLocal(["rev-parse", `refs/remotes/origin/${ref}`]),
    alreadyInRemote: await hasCommit(tool, fx.remoteRepo, head),
  }).toEqual({ tracking: head, alreadyInRemote: false });
  const { outcome, stderr } = await pushAndCheck(["origin", "main"], fx.remoteRepo, shas);
  expect(outcome, stderr).toEqual(BLOCKED);
});

const IDENTITY = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid"];

it.each([
  { label: "新分支", prepare: ["checkout", "-q", "-b", "topic"], ref: "topic" },
  { label: "轻量标签", prepare: ["tag", "v1"], ref: "v1" },
  { label: "附注标签", prepare: [...IDENTITY, "tag", "-a", "v1", "-m", "第一版"], ref: "v1" },
])("第 3 条：换网址后推「$label」，旧历史里的密钥、私人词、原话都拦下", async ({ prepare, ref }) => {
  const shas = await commitLeaks(tool, fx.localRepo, [SECRET, PRIVATE_WORD, QUOTE_IN_MESSAGE, QUOTE_IN_FILE]);
  await publishThenChangeUrl();
  await fx.gitLocal(prepare);
  const { outcome, stderr } = await pushAndCheck(["origin", ref], newRepo, shas);
  expect(outcome, stderr).toEqual(BLOCKED);
});

it("第 3 条：换网址后强推，新仓 main 上已有一个无关的提交，旧历史里的密钥、私人词、原话都拦下", async () => {
  const shas = await commitLeaks(tool, fx.localRepo, [SECRET, PRIVATE_WORD, QUOTE_IN_MESSAGE, QUOTE_IN_FILE]);
  await publishThenChangeUrl();
  const other = await createUnrelatedRepo();
  const unrelated = await commitClean(tool, other);
  await git(tool, other, ["push", "-q", newRepo, "main"]);
  expect({
    newMain: await git(tool, newRepo, ["rev-parse", "refs/heads/main"]),
    knownLocally: await hasCommit(tool, fx.localRepo, unrelated),
  }).toEqual({ newMain: unrelated, knownLocally: false });

  const { outcome, stderr } = await pushAndCheck(["--force", "origin", "main"], newRepo, shas);
  expect(
    { ...outcome, newMain: await git(tool, newRepo, ["rev-parse", "refs/heads/main"]) },
    stderr,
  ).toEqual({ ...BLOCKED, newMain: unrelated });
});

async function createUnrelatedRepo(): Promise<string> {
  const dir = join(fx.tempDir, "other");
  await git(tool, fx.tempDir, ["init", "-q", "-b", "main", dir]);
  return dir;
}

it("第 4 条（对照，现在就过）：直接推，密钥、私人词、原话都拦下", async () => {
  const shas = await commitLeaks(tool, fx.localRepo, [SECRET, PRIVATE_WORD, QUOTE_IN_MESSAGE, QUOTE_IN_FILE]);
  const { outcome, stderr } = await pushAndCheck(["origin", "main"], fx.remoteRepo, shas);
  expect(outcome, stderr).toEqual(BLOCKED);
});

it("第 4 条（对照，现在就过）：旧历史已在 origin，新加一个远端名再推，密钥、私人词、原话都拦下", async () => {
  const shas = await commitLeaks(tool, fx.localRepo, [SECRET, PRIVATE_WORD, QUOTE_IN_MESSAGE, QUOTE_IN_FILE]);
  await fx.gitLocal(["push", "-q", "origin", "main"]);
  await fx.gitLocal(["remote", "add", "pub", newRepo]);
  const { outcome, stderr } = await pushAndCheck(["pub", "main"], newRepo, shas);
  expect(outcome, stderr).toEqual(BLOCKED);
});

/** 旧历史已在旧仓；origin 的 url 还是旧仓，只把 pushurl 配成新仓。 */
async function publishThenSetPushUrl(): Promise<void> {
  await fx.gitLocal(["push", "-q", "origin", "main"]);
  await fx.gitLocal(["remote", "set-url", "--push", "origin", newRepo]);
  expect({
    url: await fx.gitLocal(["remote", "get-url", "origin"]),
    pushUrl: await fx.gitLocal(["remote", "get-url", "--push", "origin"]),
  }).toEqual({ url: fx.remoteRepo, pushUrl: newRepo });
}

it("第 4 条（对照，现在就过）：origin 的 url 是旧仓、pushurl 是新仓，旧仓已有的密钥、私人词、提交说明里的原话推往新仓都拦下", async () => {
  const shas = await commitLeaks(tool, fx.localRepo, [SECRET, PRIVATE_WORD, QUOTE_IN_MESSAGE]);
  await publishThenSetPushUrl();
  const { outcome, stderr } = await pushAndCheck(["origin", "main"], newRepo, shas);
  expect(outcome, stderr).toEqual(BLOCKED);
});

it("第 4 条：origin 的 url 是旧仓、pushurl 是新仓，写在旧仓 main 文件里的原话推往新仓也拦下", async () => {
  const shas = await commitLeaks(tool, fx.localRepo, [QUOTE_IN_FILE]);
  await publishThenSetPushUrl();
  const { outcome, stderr } = await pushAndCheck(["origin", "main"], newRepo, shas);
  expect(outcome, stderr).toEqual(BLOCKED);
});
