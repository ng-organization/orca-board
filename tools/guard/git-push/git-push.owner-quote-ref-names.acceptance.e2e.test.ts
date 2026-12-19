// #368 验收预写（标准 5）：git 替身推送前的原话检查也看文件路径（新增或重命名的文件名、目录名）、分支名、标签名。
//
// 做法照 git-push.owner-quote.acceptance.e2e.test.ts：经替身 `git push` 推到临时裸仓库，只测外面看得到的：
// 退出码、远端裸仓库有没有多出这次推的东西、输出里的放行码、报错有没有点出位置、有没有把原话正文回显出来。
// 每个用例里原话只出现在一处名字里，提交说明和文件正文都是干净的。
// 「点出位置」：文件路径要在点出那个提交（短号）的那一行里说是文件 / 路径 / 目录；分支名要提到「分支」；标签名要提到「标签」。
// 「不回显原话」：输出里不出现原话里任意连续 10 个字。
// 对话、原话都是编的；HOME、XDG_DATA_HOME、XDG_CACHE_HOME 都在临时目录下，不读本机真实对话。
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runRealGit, spawnCommand } from "../../testing/fixtures/guard-runner.ts";
import { CLEAN_TEXTS, PASS_ENV, QUOTE, plantOwnerQuoteHome, readPassCode } from "../owner-quote/owner-quote-shim-test-fixture.ts";
import { createGitPushFixture, type GitPushFixture } from "./git-push-test-fixture.ts";

const ECHO_WINDOW = 10;
const COMMITTER = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid"] as const;

let fx: GitPushFixture;
let env: Record<string, string | undefined>;

beforeEach(async () => {
  fx = await createGitPushFixture();
  const homeDir = fx.baseEnv["HOME"];
  if (homeDir === undefined) throw new Error("git 推送夹具没给 HOME");
  const home = plantOwnerQuoteHome({ tempDir: fx.tempDir, homeDir });
  env = { ...fx.baseEnv, ...home.env };
});

afterEach(async () => {
  await fx.cleanup();
});

type PushResult = Awaited<ReturnType<typeof spawnCommand>>;

function push(args: readonly string[], passCode?: string): Promise<PushResult> {
  return spawnCommand({
    bin: fx.shimGit,
    args,
    cwd: fx.localRepo,
    env: passCode === undefined ? env : { ...env, [PASS_ENV]: passCode },
  });
}

function output(res: PushResult): string {
  return `${res.stderr}\n${res.stdout}`;
}

async function remoteHas(ref: string): Promise<boolean> {
  const res = await spawnCommand({ bin: fx.realGitPath, args: ["rev-parse", "--verify", "-q", ref], cwd: fx.remoteRepo, env: fx.baseEnv });
  return res.code === 0;
}

async function commitAll(message: string): Promise<string> {
  await fx.gitLocal(["add", "-A"]);
  await fx.gitLocal([...COMMITTER, "commit", "-q", "-m", message]);
  return fx.gitLocal(["rev-parse", "HEAD"]);
}

function hasPassCode(text: string): boolean {
  return new RegExp(`${PASS_ENV}=['"]?[A-Za-z0-9_-]+`, "u").test(text);
}

/** 输出里出现的原话片段（任意连续 ECHO_WINDOW 个字，最多列前 3 段）；应为空。 */
function echoedQuoteParts(text: string, quote: string): readonly string[] {
  const parts: string[] = [];
  for (let i = 0; i + ECHO_WINDOW <= quote.length; i += 1) {
    const window = quote.slice(i, i + ECHO_WINDOW);
    if (text.includes(window)) parts.push(window);
  }
  return parts.slice(0, 3);
}

function namesCommitPath(sha: string): (text: string) => boolean {
  return (text) => text.split("\n").some((line) => line.includes(sha.slice(0, 7)) && /文件|路径|目录/u.test(line));
}

interface Prepared {
  readonly args: readonly string[];
  /** 这次要推的东西到远端了没有。 */
  readonly landed: () => Promise<boolean>;
  /** 报错有没有点出原话所在的位置。 */
  readonly locates: (text: string) => boolean;
}

interface Scenario {
  readonly label: string;
  readonly quote: string;
  readonly prepare: (quote: string) => Promise<Prepared>;
}

const SCENARIOS: readonly Scenario[] = [
  {
    label: "新增文件的文件名",
    quote: QUOTE.fileLine,
    prepare: async (quote) => {
      await fx.commitFile(`${quote}.md`, `${CLEAN_TEXTS[0]}\n`, "补一份说明");
      const sha = await fx.gitLocal(["rev-parse", "HEAD"]);
      return { args: ["push", "origin", "main"], landed: async () => (await fx.remoteRef()) === sha, locates: namesCommitPath(sha) };
    },
  },
  {
    label: "重命名后所在的目录名",
    quote: QUOTE.commitMsg,
    prepare: async (quote) => {
      await mkdir(join(fx.localRepo, quote));
      await fx.gitLocal(["mv", "README.md", `${quote}/README.md`]);
      const sha = await commitAll("整理目录结构");
      return { args: ["push", "origin", "main"], landed: async () => (await fx.remoteRef()) === sha, locates: namesCommitPath(sha) };
    },
  },
  {
    label: "新分支名（带一个新的干净提交）",
    quote: QUOTE.ghFile,
    prepare: async (quote) => {
      await fx.gitLocal(["checkout", "-q", "-b", quote]);
      await fx.commitFile("feature.md", `${CLEAN_TEXTS[2]}\n`, "补功能说明");
      return { args: ["push", "origin", quote], landed: () => remoteHas(`refs/heads/${quote}`), locates: (t) => /分支/u.test(t) };
    },
  },
  {
    label: "新分支名（指向远端已有的提交，没有新内容）",
    quote: QUOTE.ghBody,
    prepare: async (quote) => {
      await fx.gitLocal(["branch", quote]);
      return { args: ["push", "origin", quote], landed: () => remoteHas(`refs/heads/${quote}`), locates: (t) => /分支/u.test(t) };
    },
  },
  {
    label: "轻量标签名",
    quote: QUOTE.fileLine,
    prepare: async (quote) => {
      await fx.gitLocal(["tag", quote]);
      const ref = `refs/tags/${quote}`;
      return { args: ["push", "origin", ref], landed: () => remoteHas(ref), locates: (t) => /标签/u.test(t) };
    },
  },
  {
    label: "附注标签名（标签说明干净）",
    quote: QUOTE.ghFile,
    prepare: async (quote) => {
      await fx.gitLocal([...COMMITTER, "tag", "-a", quote, "-m", "发布说明：调整了发布脚本的参数顺序"]);
      const ref = `refs/tags/${quote}`;
      return { args: ["push", "origin", ref], landed: () => remoteHas(ref), locates: (t) => /标签/u.test(t) };
    },
  },
];

it.each(SCENARIOS)(
  "标准 5：原话只出现在 $label 里，推送被拦——远端不变、打印放行码、点出位置、不回显原话",
  async ({ quote, prepare }) => {
    const p = await prepare(quote);
    const res = await push(p.args);
    const text = output(res);
    expect(
      {
        exitedZero: res.code === 0,
        landed: await p.landed(),
        passCodePrinted: hasPassCode(text),
        locatesIt: p.locates(text),
        echoed: echoedQuoteParts(text, quote),
      },
      text,
    ).toEqual({ exitedZero: false, landed: false, passCodePrinted: true, locatesIt: true, echoed: [] });
  },
);

it.each(SCENARIOS)("标准 5：原话只出现在 $label 里被拦后，带放行码重推同一范围放行", async ({ quote, prepare }) => {
  const p = await prepare(quote);
  const first = await push(p.args);
  expect({ exitedZero: first.code === 0, landed: await p.landed() }, output(first)).toEqual({ exitedZero: false, landed: false });
  const again = await push(p.args, readPassCode(output(first)));
  expect({ exitedZero: again.code === 0, landed: await p.landed() }, output(again)).toEqual({ exitedZero: true, landed: true });
});

it("标准 5：干净的文件名（含重命名）、分支名、轻量和附注标签名照常推上去", async () => {
  await mkdir(join(fx.localRepo, "docs"));
  await fx.gitLocal(["mv", "README.md", "docs/README.md"]);
  await fx.commitFile("release-notes.md", `${CLEAN_TEXTS[0]}\n`, "整理文档目录");
  const mainSha = await fx.gitLocal(["rev-parse", "HEAD"]);
  const main = await push(["push", "origin", "main"]);
  expect({ code: main.code, remoteMain: await fx.remoteRef() }, output(main)).toEqual({ code: 0, remoteMain: mainSha });

  await fx.gitLocal(["checkout", "-q", "-b", "feat-clean-names"]);
  await fx.commitFile("feature.md", `${CLEAN_TEXTS[2]}\n`, "补功能说明");
  const branch = await push(["push", "origin", "feat-clean-names"]);
  expect({ code: branch.code, landed: await remoteHas("refs/heads/feat-clean-names") }, output(branch)).toEqual({ code: 0, landed: true });

  await fx.gitLocal(["tag", "v1.2.0"]);
  await fx.gitLocal([...COMMITTER, "tag", "-a", "v1.2.1", "-m", "发布说明：调整了发布脚本的参数顺序"]);
  const tags = await push(["push", "origin", "refs/tags/v1.2.0", "refs/tags/v1.2.1"]);
  expect(
    { code: tags.code, light: await remoteHas("refs/tags/v1.2.0"), annotated: await remoteHas("refs/tags/v1.2.1") },
    output(tags),
  ).toEqual({ code: 0, light: true, annotated: true });
});

it("标准 5：删除远端分支、标签（零 SHA）照常放行，名字是原话也一样", async () => {
  const quoteBranch = QUOTE.ghFile;
  const quoteTag = QUOTE.ghBody;
  await fx.gitLocal(["tag", quoteTag]);
  // 先绕过替身直接用真 git 把这几个引用放到远端，再经替身删。
  await runRealGit(
    fx.realGitPath,
    fx.localRepo,
    ["push", "-q", "origin", `main:refs/heads/${quoteBranch}`, "main:refs/heads/old-clean-branch", `refs/tags/${quoteTag}`],
    fx.baseEnv,
  );
  const delBranches = await push(["push", "origin", "--delete", quoteBranch, "old-clean-branch"]);
  expect(
    {
      code: delBranches.code,
      quoteBranch: await remoteHas(`refs/heads/${quoteBranch}`),
      cleanBranch: await remoteHas("refs/heads/old-clean-branch"),
    },
    output(delBranches),
  ).toEqual({ code: 0, quoteBranch: false, cleanBranch: false });
  const delTag = await push(["push", "origin", `:refs/tags/${quoteTag}`]);
  expect({ code: delTag.code, tag: await remoteHas(`refs/tags/${quoteTag}`) }, output(delTag)).toEqual({ code: 0, tag: false });
});
