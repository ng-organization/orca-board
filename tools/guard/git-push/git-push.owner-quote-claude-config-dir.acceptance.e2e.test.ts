// #368 验收预写（标准 1 的 git 替身部分）：设了 CLAUDE_CONFIG_DIR 时，git 替身推送前的原话检查
// 既认得 CLAUDE_CONFIG_DIR 里的原话，也照样认得默认 <HOME>/.claude 里的原话。
//
// 做法照 git-push.owner-quote.acceptance.e2e.test.ts：经替身 `git push` 推到临时裸仓库，只测退出码和远端 main 指到哪。
// <HOME>/.claude 的夹具对话照 owner-quote-shim-test-fixture.ts 摆；CLAUDE_CONFIG_DIR 指到临时目录里另一棵同样摆法的目录。
// 对话、原话都是编的，不读本机真实对话。库接口那一半见
// packages/leak-scan/src/conversation/conversation-discovery.claude-config-dir.acceptance.integration.test.ts。
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { spawnCommand } from "../../testing/fixtures/guard-runner.ts";
import { CLEAN_TEXTS, QUOTE, plantOwnerQuoteHome } from "../owner-quote/owner-quote-shim-test-fixture.ts";
import { claudeOwnerLine } from "../owner-quote/owner-quote-test-fixture.ts";
import { createGitPushFixture, type GitPushFixture } from "./git-push-test-fixture.ts";

/** 只在 CLAUDE_CONFIG_DIR 那份对话里出现的交办人原话（编的）。 */
const ALT_QUOTE = "导出的对账单文件名里要带上月份和账户尾号，同一个月重复导出时在后面追加序号而不是直接覆盖";

let fx: GitPushFixture;
let env: Record<string, string | undefined>;

beforeEach(async () => {
  fx = await createGitPushFixture();
  const homeDir = fx.baseEnv["HOME"];
  if (homeDir === undefined) throw new Error("git 推送夹具没给 HOME");
  const home = plantOwnerQuoteHome({ tempDir: fx.tempDir, homeDir });
  const altDir = join(fx.tempDir, "claude-alt");
  const altTranscript = join(altDir, "projects", "-tmp-sample-repo", "3f9a1c7e-5b2d-4e80-9c61-0d4b7a2e8f15.jsonl");
  await mkdir(dirname(altTranscript), { recursive: true });
  await writeFile(altTranscript, claudeOwnerLine(ALT_QUOTE), "utf8");
  env = { ...fx.baseEnv, ...home.env, CLAUDE_CONFIG_DIR: altDir };
});

afterEach(async () => {
  await fx.cleanup();
});

type PushResult = Awaited<ReturnType<typeof spawnCommand>>;

function push(): Promise<PushResult> {
  return spawnCommand({ bin: fx.shimGit, args: ["push", "origin", "main"], cwd: fx.localRepo, env });
}

function output(res: PushResult): string {
  return `${res.stderr}\n${res.stdout}`;
}

async function outcome(res: PushResult): Promise<{ readonly exitedZero: boolean; readonly remoteMain: string }> {
  return { exitedZero: res.code === 0, remoteMain: await fx.remoteRef() };
}

it("标准 1（git 替身）：设了 CLAUDE_CONFIG_DIR 时，提交说明夹带只在 <HOME>/.claude 里的原话，拦下、远端不变", async () => {
  const remoteBefore = await fx.remoteRef();
  await fx.commitFile("release.md", `${CLEAN_TEXTS[0]}\n`, `整理发布脚本\n\n按要求：${QUOTE.commitMsg}。`);
  const res = await push();
  expect(await outcome(res), output(res)).toEqual({ exitedZero: false, remoteMain: remoteBefore });
});

it("标准 1（git 替身）：设了 CLAUDE_CONFIG_DIR 时，新增内容夹带只在 CLAUDE_CONFIG_DIR 里的原话，拦下、远端不变", async () => {
  const remoteBefore = await fx.remoteRef();
  await fx.commitFile("export.md", `# 导出\n\n- 文件名：${ALT_QUOTE}。\n`, "补导出说明");
  const res = await push();
  expect(await outcome(res), output(res)).toEqual({ exitedZero: false, remoteMain: remoteBefore });
});

it("标准 1（git 替身）：设了 CLAUDE_CONFIG_DIR 时，干净提交照常推上去", async () => {
  const sha = await fx.commitFile("clean.md", `${CLEAN_TEXTS[2]}\n`, CLEAN_TEXTS[1]);
  const res = await push();
  expect(await outcome(res), output(res)).toEqual({ exitedZero: true, remoteMain: sha });
});
