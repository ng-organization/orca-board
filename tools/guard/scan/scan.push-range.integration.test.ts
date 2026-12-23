// 推送前到底扫哪些提交、标签和文件：真 git 仓库，直接调提取函数再扫，不经钩子。
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildFakeGitHubToken } from "../../testing/fixtures/guard-runner.ts";
import { ZERO_SHA, createHooksTestFixture, type HooksTestFixture } from "./hooks-test-fixture.ts";
import { extractPrePushFiles, scanVirtualFilesWithGitleaks } from "./virtual-scan.ts";

const TOKEN = buildFakeGitHubToken();
const PRIVATE_HOST = "fake-host-alpha-88";
let fx: HooksTestFixture;
let mirrorRepo: string;

beforeAll(async () => {
  fx = await createHooksTestFixture();
  mirrorRepo = join(fx.tempDir, "mirror.git");
  await mkdir(mirrorRepo);
  await fx.git(["init", "--bare", "-q", "-b", "main"], mirrorRepo);
  await fx.git(["remote", "add", "mirror", mirrorRepo]);
  await fx.git(["push", "-q", "mirror", "main"]);
});

afterAll(async () => {
  await fx.cleanup();
});

async function findingsOfPush(params: {
  readonly remoteName: string;
  readonly newSha: string;
  readonly oldSha?: string;
  readonly ref?: string;
}): Promise<readonly string[]> {
  const ref = params.ref ?? "refs/heads/topic";
  const extracted = await extractPrePushFiles({
    updates: [{ localRef: ref, localSha: params.newSha, remoteRef: ref, remoteSha: params.oldSha ?? ZERO_SHA }],
    remoteName: params.remoteName,
    gitBin: fx.realGitPath,
    cwd: fx.repoDir,
    env: fx.baseEnv,
  });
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

async function tagObject(name: string, target: string, message: string): Promise<string> {
  await fx.git(["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "tag", "-a", name, target, "-m", message]);
  return fx.git(["rev-parse", `refs/tags/${name}`]);
}

it("提交已在另一个远端，推到这个远端或直接推网址都照扫；推回它已在的远端不重扫", async () => {
  await fx.git(["checkout", "-q", "-B", "topic", fx.baseSha]);
  const newSha = await fx.commitFile("s.txt", `token=${TOKEN}\n`, "only on mirror");
  await fx.git(["push", "-q", "mirror", "topic"]);

  // oldSha：远端上这个分支还没有（全 0），或者已有旧提交。
  for (const oldSha of [ZERO_SHA, fx.baseSha]) {
    for (const remoteName of ["origin", mirrorRepo]) {
      expect(await findingsOfPush({ remoteName, newSha, oldSha }), `${remoteName} ${oldSha}`).toContainEqual(
        expect.stringContaining("github-pat"),
      );
    }
  }
  expect(await findingsOfPush({ remoteName: "mirror", newSha })).toEqual([]);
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
  const messageTag = await tagObject("v-message", fx.baseSha, `release note token=${TOKEN}`);
  expect(await findingsOfPush({ remoteName: "origin", newSha: messageTag, ref: "refs/tags/v-message" })).toContainEqual(
    expect.stringMatching(/github-pat.*位置：tag /u),
  );

  const blobPath = join(fx.tempDir, "blob.txt");
  await writeFile(blobPath, `token=${TOKEN}\n`, "utf8");
  const blobTag = await tagObject("v-blob", await fx.git(["hash-object", "-w", blobPath]), "clean tag message");
  expect(await findingsOfPush({ remoteName: "origin", newSha: blobTag, ref: "refs/tags/v-blob" })).toContainEqual(
    expect.stringMatching(/github-pat.*位置：blob /u),
  );
});
