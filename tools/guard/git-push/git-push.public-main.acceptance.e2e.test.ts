// 经真替身 `git push`：推往的远端 main 上已有的原话放行，没有的照拦；输出和新写下的文件里都不带原话、公开文字和路径。
// 换写法、只公开一半、只在别的分支上这类判法，在 git-push.public-main.integration.test.ts 里直接调检查函数测。
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  CLEAN_LINES,
  N,
  PUBLIC_FILE,
  Q,
  Q_THEN_N,
  leaksIn,
  leaksInFiles,
  publicFileText,
  snapshotFiles,
  writtenFilesSince,
} from "../owner-quote/owner-quote-public-main-test-fixture.ts";
import { createPublicMainPushFixture, findingsIn, located, type PublicMainPushFixture, type ShimPush } from "./git-push-quote-check-test-fixture.ts";

let fx: PublicMainPushFixture;

beforeEach(async () => {
  fx = await createPublicMainPushFixture();
});

afterEach(async () => {
  await fx.cleanup();
});

/** 推一次，另把输出和这次新写下的文件（git 自己的除外）里漏出来的原话、公开文字、路径找出来。 */
async function pushAndFindLeaks(): Promise<{ readonly res: ShimPush; readonly written: number; readonly leaks: readonly string[] }> {
  const before = snapshotFiles(fx.tempDir);
  const res = await fx.pushViaShim(["origin", "main"]);
  const written = writtenFilesSince(fx.tempDir, before, ["remote.git"]);
  const { conversationFile, sessionId } = fx.home;
  const repoPaths = [fx.localRepo, fx.remoteRepo, conversationFile, join(fx.tempDir, "fake-home")];
  return {
    res,
    written: written.length,
    leaks: [...leaksIn(res.output, [conversationFile, sessionId]), ...leaksInFiles(written, repoPaths)],
  };
}

it("新增行和提交说明里的原话，远端 main 上已经有：推上去，输出和新写下的文件里什么都不漏", async () => {
  await fx.publishQ();
  const sha = await fx.commit({ "release-notes.md": `${CLEAN_LINES[0]}\n按要求：${Q}。\n` }, `整理发版记录\n\n- ${Q}`);
  const { res, written, leaks } = await pushAndFindLeaks();
  expect({ exitedZero: res.exitedZero, remoteRefs: res.remoteRefs }, res.output).toEqual({
    exitedZero: true,
    remoteRefs: { "refs/heads/main": sha },
  });
  expect(written, "应该写下了原话库一类的缓存").toBeGreaterThan(0);
  expect(leaks).toEqual([]);
});

it("远端 main 上没有的原话：照拦、远端不变，点名提交和那一行，输出和新写下的文件里什么都不漏", async () => {
  const published = await fx.publishQ();
  const sha = await fx.commit({ "notes.md": `${CLEAN_LINES[0]}\n${Q_THEN_N}\n` }, `记一笔\n\n${N}`);
  const { res, written, leaks } = await pushAndFindLeaks();
  expect({ exitedZero: res.exitedZero, remoteRefs: res.remoteRefs }, res.output).toEqual({
    exitedZero: false,
    remoteRefs: { "refs/heads/main": published },
  });
  expect(findingsIn(res.stderr)).toEqual([located.message(sha), located.line(sha, "notes.md", 2)]);
  expect(written, "应该写下了原话库一类的缓存").toBeGreaterThan(0);
  expect(leaks).toEqual([]);
});

it("只在本地 main、还没推的不算公开：推别的分支带同一句，照拦；main 推上去以后，同一个新分支能推", async () => {
  const before = await fx.remoteRefs();
  await fx.commit({ [PUBLIC_FILE]: publicFileText() }, "公开笔记（还没推）");
  await fx.gitLocal(["checkout", "-q", "-b", "topic", "refs/remotes/origin/main"]);
  const sha = await fx.commit({ "release-notes.md": `按要求：${Q}。\n` }, "发版记录");
  const res = await fx.pushViaShim(["origin", "topic"]);
  expect({ exitedZero: res.exitedZero, remoteRefs: res.remoteRefs }, res.output).toEqual({ exitedZero: false, remoteRefs: before });
  expect(findingsIn(res.stderr)).toEqual([located.line(sha, "release-notes.md", 1)]);
  await fx.pushDirectly(["main"]);
  const published = await fx.remoteRefs();
  const again = await fx.pushViaShim(["origin", "topic"]);
  expect({ exitedZero: again.exitedZero, remoteRefs: again.remoteRefs }, again.output).toEqual({
    exitedZero: true,
    remoteRefs: { ...published, "refs/heads/topic": sha },
  });
});

it("直接推网址、没有远端名：同一个仓库的 main 上有也不扣，照拦", async () => {
  const published = await fx.publishQ();
  const sha = await fx.commit({ "release-notes.md": `按要求：${Q}。\n` }, "发版记录");
  const res = await fx.pushViaShim([fx.remoteRepo, "main"]);
  expect({ exitedZero: res.exitedZero, remoteRefs: res.remoteRefs }, res.output).toEqual({
    exitedZero: false,
    remoteRefs: { "refs/heads/main": published },
  });
  expect(findingsIn(res.stderr)).toEqual([located.line(sha, "release-notes.md", 1)]);
});
