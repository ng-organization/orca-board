// 推往的远端 main 上已有的句子怎么扣：在测试进程里起真 git，直接调推送前的检查函数。
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  CLEAN_LINES,
  EXPECTED_PUBLIC_MAIN_SELF_CHECK,
  N,
  PUBLIC_FILE,
  Q,
  Q_THEN_N,
  Q_VARIANTS,
  publicFileText,
  selfCheckPublicMainFixture,
} from "../owner-quote/owner-quote-public-main-test-fixture.ts";
import { createPublicMainPushFixture, located, type PublicMainPushFixture } from "./git-push-quote-check-test-fixture.ts";

const MAIN = "refs/heads/main:refs/heads/main";

let fx: PublicMainPushFixture;

beforeEach(async () => {
  fx = await createPublicMainPushFixture();
});

afterEach(async () => {
  await fx.cleanup();
});

it("夹具自检：对话里挑出 Q、N 两句，Q 的几种写法都查得到，N 去掉短词组后查不到", () => {
  expect(selfCheckPublicMainFixture(fx.home.conversationFile)).toEqual(EXPECTED_PUBLIC_MAIN_SELF_CHECK);
});

it("公开原话换列表符、反引号、标点和空白，写在新增行和提交说明里都放行", async () => {
  await fx.publishQ();
  const variants = Q_VARIANTS.map((variant) => variant.text).join("\n");
  await fx.commit({ "release-notes.md": `${CLEAN_LINES[0]}\n${variants}\n` }, `整理发版记录\n\n${variants}`);
  expect((await fx.checkInProcess([MAIN])).failure).toBeNull();
});

it("一行里只公开了一半、中间夹着不够线的公开短词组：都照拦，点名那一行", async () => {
  await fx.publishQ();
  const sha = await fx.commit({ "notes.md": `${CLEAN_LINES[0]}\n${Q_THEN_N}\n`, "oncall.md": `${CLEAN_LINES[1]}\n${N}\n` }, "补记录");
  expect((await fx.checkInProcess([MAIN])).findings).toEqual([located.line(sha, "notes.md", 2), located.line(sha, "oncall.md", 2)]);
});

it("只在远端别的分支上的不算公开，照拦；同一份文件进了远端 main 以后，同一个提交放行", async () => {
  await fx.commit({ [PUBLIC_FILE]: publicFileText() }, "公开笔记草稿");
  await fx.pushDirectly(["main:docs-draft", "main:zz-draft"]);
  const sha = await fx.commit({ "release-notes.md": `按要求：${Q}。\n` }, "发版记录");
  expect((await fx.checkInProcess([MAIN])).findings).toEqual([located.line(sha, "release-notes.md", 1)]);
  await fx.pushDirectly(["refs/remotes/origin/docs-draft:refs/heads/main"]);
  expect((await fx.checkInProcess([MAIN])).failure).toBeNull();
});

it("本地 main 只推到了远端别的分支上，也不算公开：从 origin/main 另开的分支带同一句，照拦", async () => {
  await fx.commit({ [PUBLIC_FILE]: publicFileText() }, "公开笔记草稿");
  await fx.pushDirectly(["main:refs/heads/docs-draft"]);
  await fx.gitLocal(["checkout", "-q", "--no-track", "-b", "topic", "refs/remotes/origin/main"]);
  const sha = await fx.commit({ "release-notes.md": `按要求：${Q}。\n` }, "发版记录");
  const { findings } = await fx.checkInProcess(["refs/heads/topic:refs/heads/topic"]);
  expect(findings).toEqual([located.line(sha, "release-notes.md", 1)]);
});
