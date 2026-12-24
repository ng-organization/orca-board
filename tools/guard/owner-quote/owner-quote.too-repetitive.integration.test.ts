// 内容重复太多查不了时按拦下：提示写清是哪一份、叫人拆小再推，不带原文。内容都是现造的。
import { join } from "node:path";
import { resolveNonShimGitBinary } from "@orca-board/leak-scan";
import { afterAll, beforeAll, expect, it } from "vitest";
import { cleanupGuardTempDirs, createGuardRepoPair, createGuardTempDir, type GuardRepoPair } from "../../testing/real-program-guard/guard-workspace.ts";
import { checkGhOutboundOwnerQuotes, checkGitPushOwnerQuotes, type OwnerQuoteGuardOutcome } from "./owner-quote-guard.ts";
import { writeAgyConversation } from "./owner-quote-role-test-fixture.ts";
import { GIT_ISOLATION_ENV, commitFiles, git, type GitTool } from "./owner-quote-public-main-test-fixture.ts";
import { plantOwnerQuoteHome } from "./owner-quote-shim-test-fixture.ts";

const REPEATED = "甲".repeat(2100);

let dir: string;
let repo: GuardRepoPair;
let tool: GitTool;
let cleanSha: string;

beforeAll(async () => {
  dir = await createGuardTempDir("orca-owner-quote-repeat-");
  const home = plantOwnerQuoteHome({ tempDir: dir, homeDir: join(dir, "home") });
  const env = { PATH: process.env["PATH"], ...home.env, XDG_CONFIG_HOME: join(dir, "xdg-config"), ...GIT_ISOLATION_ENV };
  tool = { realGitPath: resolveNonShimGitBinary("git", process.env), env };
  repo = await createGuardRepoPair({ dir, realGitPath: tool.realGitPath, env });
  cleanSha = await commitFiles(tool, repo.localRepo, { "docs/clean.md": "干净内容\n" }, "干净提交");
  writeAgyConversation(join(dir, "xdg-data", "agy-swap", "sessions", "slot-c", "antigravity-cli"), {
    sessionId: "agy-repeat",
    turns: [{ text: REPEATED, at: Date.now() }],
  });
});

afterAll(cleanupGuardTempDirs);

function push(localSha: string): Promise<OwnerQuoteGuardOutcome> {
  return checkGitPushOwnerQuotes({
    updates: [{ localRef: "refs/heads/topic", localSha, remoteRef: "refs/heads/topic", remoteSha: "0".repeat(40) }],
    remoteName: "origin",
    remoteUrl: repo.remoteRepo,
    gitBin: tool.realGitPath,
    cwd: repo.localRepo,
    gitEnv: tool.env,
    guardEnv: tool.env,
  });
}

it.each([
  ["文件内容", { "docs/big.txt": `${REPEATED}\n` }, "普通说明", /^提交 [0-9a-f]+，文件 docs\/big\.txt：内容重复太多查不了/u],
  ["提交说明", { "docs/small.txt": "干净内容\n" }, REPEATED, /^提交 [0-9a-f]+ 的说明：内容重复太多查不了/u],
])("推送里的%s重复太多：拦下，指明是哪一份，不带原文", async (label, files, message, where) => {
  const sha = await commitFiles(tool, repo.localRepo, files, message);
  await git(tool, repo.localRepo, ["reset", "-q", "--hard", cleanSha]);

  const outcome = await push(sha);

  expect(outcome, label).toEqual({ kind: "error", message: expect.stringMatching(where) });
  expect(outcome.kind === "error" ? outcome.message : "", label).toMatch(/请拆小再推。$/u);
  expect(JSON.stringify(outcome), label).not.toContain("甲甲");
});

it.each([
  ["标题", [{ label: "标题", text: REPEATED }, { label: "正文", text: "干净内容" }]],
  ["正文", [{ label: "标题", text: "干净内容" }, { label: "正文", text: REPEATED }]],
])("gh 外发的%s重复太多：拦下，指明是哪一段，不带原文", async (label, parts) => {
  const outcome = await checkGhOutboundOwnerQuotes({ args: ["issue", "create"], parts, cwd: repo.localRepo, env: tool.env });

  expect(outcome, label).toEqual({ kind: "error", message: `${label}：内容重复太多查不了，不能查就不发；请拆小再发。` });
});
