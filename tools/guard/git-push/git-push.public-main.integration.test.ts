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
  commitFiles,
  plantConversations,
  publicFileText,
  selfCheckPublicMainFixture,
  type PlantedConversations,
} from "../owner-quote/owner-quote-public-main-test-fixture.ts";
import { createQuotePushFixture, located, type QuotePushFixture } from "./git-push-quote-check-test-fixture.ts";

const MAIN = "refs/heads/main:refs/heads/main";

let fx: QuotePushFixture<PlantedConversations>;

beforeEach(async () => {
  fx = await createQuotePushFixture(plantConversations);
});

afterEach(async () => {
  await fx.cleanup();
});

function commit(files: Readonly<Record<string, string>>, message: string): Promise<string> {
  return commitFiles({ realGitPath: fx.realGitPath, env: fx.baseEnv }, fx.localRepo, files, message);
}

async function publishQ(): Promise<void> {
  await commit({ [PUBLIC_FILE]: publicFileText() }, "公开笔记");
  await fx.pushDirectly(["main"]);
}

it("夹具自检：对话里挑出 Q、N 两句，Q 的几种写法都查得到，N 去掉短词组后查不到", () => {
  expect(selfCheckPublicMainFixture(fx.home.conversationFile)).toEqual(EXPECTED_PUBLIC_MAIN_SELF_CHECK);
});

it("公开原话换列表符、反引号、标点和空白，写在新增行和提交说明里都放行", async () => {
  await publishQ();
  const variants = Q_VARIANTS.map((variant) => variant.text).join("\n");
  await commit({ "release-notes.md": `${CLEAN_LINES[0]}\n${variants}\n` }, `整理发版记录\n\n${variants}`);
  expect((await fx.checkInProcess([MAIN])).failure).toBeNull();
});

it("一行里只公开了一半、中间夹着不够线的公开短词组：都照拦，点名那一行", async () => {
  await publishQ();
  const sha = await commit({ "notes.md": `${CLEAN_LINES[0]}\n${Q_THEN_N}\n`, "oncall.md": `${CLEAN_LINES[1]}\n${N}\n` }, "补记录");
  expect((await fx.checkInProcess([MAIN])).findings).toEqual([located.line(sha, "notes.md", 2), located.line(sha, "oncall.md", 2)]);
});

it("只在远端别的分支上的不算公开，照拦；同一份文件进了远端 main 以后，同一个提交放行", async () => {
  await commit({ [PUBLIC_FILE]: publicFileText() }, "公开笔记草稿");
  await fx.pushDirectly(["main:docs-draft", "main:zz-draft"]);
  const sha = await commit({ "release-notes.md": `按要求：${Q}。\n` }, "发版记录");
  expect((await fx.checkInProcess([MAIN])).findings).toEqual([located.line(sha, "release-notes.md", 1)]);
  await fx.pushDirectly(["refs/remotes/origin/docs-draft:refs/heads/main"]);
  expect((await fx.checkInProcess([MAIN])).failure).toBeNull();
});
