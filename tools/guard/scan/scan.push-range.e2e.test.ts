// 提交前、推送前到底扫哪些提交、标签和文件：真 git 仓库，直接调提取函数再扫，不经钩子。
// 放在 e2e 层：每条都现建真的本地仓库和裸远端，起真 git 定范围、真 gitleaks 扫，验的是这条链整个接起来的结果。
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { buildFakeGitHubToken, commitTestFile } from "../../testing/fixtures/guard-runner.ts";
import { ZERO_SHA, createHooksTestFixture, type HooksTestFixture } from "./hooks-test-fixture.ts";
import {
  extractGitStagedFiles,
  extractPrePushFiles,
  scanVirtualFilesWithGitleaks,
  type ExtractFilesOutcome,
} from "./virtual-scan.ts";

const TOKEN = buildFakeGitHubToken();
const PRIVATE_HOST = "fake-host-alpha-88";
let fx: HooksTestFixture;
let mirrorRepo: string;

// 每条用新仓库：远端答过的话在一个进程里只问一次、一直沿用，共用仓库会拿到前一条的旧回答。
beforeEach(async () => {
  fx = await createHooksTestFixture();
  mirrorRepo = await fx.addRemote("mirror");
});

afterEach(async () => {
  await fx.cleanup();
});

async function findingsIn(extracted: ExtractFilesOutcome): Promise<readonly string[]> {
  if (!extracted.ok) throw new Error(extracted.message);
  const outcome = await scanVirtualFilesWithGitleaks({
    files: extracted.files,
    env: fx.baseEnv,
    gitleaksBin: "gitleaks",
    defaultConfigPath: join(fx.repoDir, ".gitleaks.toml"),
    privateConfigPath: fx.privateConfigPath,
  });
  if (outcome.kind === "clean") return [];
  if (outcome.kind !== "leaks") throw new Error(JSON.stringify(outcome));
  return outcome.findings;
}

async function findingsOfPush(params: {
  readonly remoteName: string;
  readonly newSha: string;
  readonly oldSha?: string;
  readonly ref?: string;
  readonly remoteRef?: string;
}): Promise<readonly string[]> {
  const ref = params.ref ?? "refs/heads/topic";
  const update = { localRef: ref, localSha: params.newSha, remoteRef: params.remoteRef ?? ref, remoteSha: params.oldSha ?? ZERO_SHA };
  return findingsIn(
    await extractPrePushFiles({
      updates: [update],
      remoteName: params.remoteName,
      remoteUrl: await fx.pushUrlOf(params.remoteName),
      gitBin: fx.realGitPath,
      cwd: fx.repoDir,
      env: fx.baseEnv,
    }),
  );
}

async function commitOnlyOnMirror(branch: string): Promise<string> {
  await fx.git(["checkout", "-q", "-B", branch, fx.baseSha]);
  const sha = await fx.commitFile("s.txt", `token=${TOKEN}\n`, `only on mirror: ${branch}`);
  await fx.git(["push", "-q", "mirror", branch]);
  return sha;
}

const SECRET_FOUND: unknown = expect.arrayContaining([expect.stringContaining("github-pat")]);

/** 远端上这个分支还没有时 git 交来的旧值全 0；已有旧提交时这里给基准提交。 */
const REMOTE_BRANCH_STATES = [
  { state: "远端上还没有这个分支", oldShaOf: () => ZERO_SHA },
  { state: "远端上这个分支已有旧提交", oldShaOf: () => fx.baseSha },
];

it.each(REMOTE_BRANCH_STATES)("提交已在另一个远端，按远端名推到这个远端照扫：$state", async ({ oldShaOf }) => {
  const newSha = await commitOnlyOnMirror("by-name");
  expect(await findingsOfPush({ remoteName: "origin", newSha, oldSha: oldShaOf() })).toEqual(SECRET_FOUND);
});

it("提交已在另一个远端，推回它已在的远端不重扫", async () => {
  const newSha = await commitOnlyOnMirror("by-name");
  expect(await findingsOfPush({ remoteName: "mirror", newSha })).toEqual([]);
});

it.each(REMOTE_BRANCH_STATES)("提交已在另一个远端，直接推那个远端的网址照扫：$state", async ({ oldShaOf }) => {
  const newSha = await commitOnlyOnMirror("by-url");
  expect(await findingsOfPush({ remoteName: mirrorRepo, newSha, oldSha: oldShaOf() })).toEqual(SECRET_FOUND);
});

it("变基后强推：远端 main 上已有的提交不重扫，新提交的作者名和提交者名带私人词照拦", async () => {
  await fx.git(["checkout", "-q", "-B", "rebased", fx.baseSha]);
  const oldSha = await fx.commitFile("r.txt", "分支原提交\n", "old");
  await fx.git(["push", "-q", "origin", "rebased"]);
  await fx.git(["checkout", "-q", "main"]);
  await fx.commitFile("upstream.txt", "上游已合入\n", "upstream", PRIVATE_HOST);
  await fx.git(["push", "-q", "origin", "main"]);
  await fx.git(["checkout", "-q", "rebased"]);
  await fx.git(["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "rebase", "-q", "main"]);
  const rebasedSha = await fx.git(["rev-parse", "HEAD"]);
  expect(await findingsOfPush({ remoteName: "origin", newSha: rebasedSha, oldSha })).toEqual([]);
  await fx.git(["push", "-q", "--force", "origin", "rebased"]);

  const newSha = await fx.commitFile("mine.txt", "干净\n", "clean", PRIVATE_HOST);
  const people = await findingsOfPush({ remoteName: "origin", newSha, oldSha: rebasedSha });
  expect(people).toContainEqual(expect.stringMatching(/fake-private-host.*, author（/u));
  expect(people).toContainEqual(expect.stringMatching(/fake-private-host.*, committer（/u));
});

it("提交说明里夹着旧的固定分隔串，后面的密钥照拦", async () => {
  await fx.git(["checkout", "-q", "-B", "forged", fx.baseSha]);
  const newSha = await fx.commitFile("f.txt", "干净内容\n", `标题\n\x1eORCA_MSG_END\n泄漏 ${TOKEN}\n`);
  expect(await findingsOfPush({ remoteName: "origin", newSha })).toContainEqual(
    expect.stringMatching(/github-pat.*message line 3/u),
  );
});

it("附注标签的说明、直接指向文件对象的标签带密钥都照拦", async () => {
  const messageTag = await fx.annotatedTag("v-message", fx.baseSha, `release note token=${TOKEN}`);
  expect(await findingsOfPush({ remoteName: "origin", newSha: messageTag, ref: "refs/tags/v-message" })).toContainEqual(
    expect.stringMatching(/github-pat.*位置：tag /u),
  );

  const blobPath = join(fx.tempDir, "blob.txt");
  await writeFile(blobPath, `token=${TOKEN}\n`, "utf8");
  const blobTag = await fx.annotatedTag("v-blob", await fx.git(["hash-object", "-w", blobPath]), "clean tag message");
  expect(await findingsOfPush({ remoteName: "origin", newSha: blobTag, ref: "refs/tags/v-blob" })).toContainEqual(
    expect.stringMatching(/github-pat.*位置：blob /u),
  );
});

async function findingsOfStaged(): Promise<readonly string[]> {
  return findingsIn(await extractGitStagedFiles({ gitBin: fx.realGitPath, cwd: fx.repoDir, env: fx.baseEnv }));
}

it("提交前只扫这次暂存的：暂存后工作目录里又改干净照拦", async () => {
  await fx.stage({ "a.txt": `token=${TOKEN}\n` });
  await writeFile(join(fx.repoDir, "a.txt"), "又改干净了\n", "utf8");
  expect(await findingsOfStaged()).toEqual(SECRET_FOUND);
});

it("提交前只扫这次暂存的：早先提交过的不重扫", async () => {
  await fx.commitFile("a.txt", `token=${TOKEN}\n`, "早先提交过");
  await fx.stage({ "b.txt": "干净\n" });
  expect(await findingsOfStaged()).toEqual([]);
});

it("只有作者、提交者邮箱或远端分支名带私人词，照拦", async () => {
  await fx.git(["checkout", "-q", "-B", "words", fx.baseSha]);
  const mailSha = await commitTestFile({
    realGitPath: fx.realGitPath,
    repoDir: fx.repoDir,
    env: fx.baseEnv,
    fileName: "mail.txt",
    content: "干净\n",
    message: "clean",
    authorEmail: `me@${PRIVATE_HOST}`,
  });
  const people = await findingsOfPush({ remoteName: "origin", newSha: mailSha, oldSha: fx.baseSha });
  expect(people).toContainEqual(expect.stringMatching(/fake-private-host.*, author（/u));
  expect(people).toContainEqual(expect.stringMatching(/fake-private-host.*, committer（/u));

  const remoteRef = `refs/heads/${PRIVATE_HOST}`;
  expect(await findingsOfPush({ remoteName: "origin", newSha: fx.baseSha, ref: "HEAD", remoteRef })).toContainEqual(
    expect.stringMatching(/fake-private-host.*位置：push #1 remoteRef /u),
  );
});
