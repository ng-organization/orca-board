// 经真替身发 gh，只看进程边界：退出码、真 gh 收到的调用、输出、放行码从输出取再从环境变量带回。
// 参数写法、编码、放行码每一项绑定、对话读不了等枚举在 outbound-github.owner-quote.integration.test.ts 里，
// 公开主干怎么挑远端在 outbound-github.public-main.integration.test.ts 里。
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { buildFakeGitHubToken } from "../../testing/fixtures/guard-runner.ts";
import { cleanupGuardTempDirs } from "../../testing/real-program-guard/guard-workspace.ts";
import { GH_REPOS, GIT_ISOLATION_ENV, N, Q, commitFiles, ghSlug, git, httpsUrl, makeGhRepo } from "../owner-quote/owner-quote-public-main-test-fixture.ts";
import { writeExcludeList } from "../owner-quote/owner-quote-role-test-fixture.ts";
import { CLEAN_TEXTS, PASS_ENV, QUOTE, readPassCode } from "../owner-quote/owner-quote-shim-test-fixture.ts";
import { listCacheFiles } from "../owner-quote/owner-quote-test-fixture.ts";
import {
  NO_GIT_ENV,
  PRIVATE_WORD,
  blocked,
  openPublicMainGuard,
  openQuoteGuard,
  passed,
  utf16be,
  utf16le,
} from "./outbound-quote-test-fixture.ts";

afterEach(cleanupGuardTempDirs);

it("正文带原话被拦并给出放行码；同一条命令带码放行、参数原样；换了 GH_REPO 再用这个码照拦", async () => {
  const guard = await openQuoteGuard();
  const args = ["pr", "create", "--title", "调整评论排序", "--body", ` 按要求：${QUOTE.ghBody}。\n\n第二段 `];
  const env = { GH_REPO: "org-a/repo-1" };
  const first = await guard.run(args, { env });
  expect(first.outcome, first.stderr).toEqual(blocked("原话"));
  const pass = { [PASS_ENV]: readPassCode(first.stderr) };
  const again = await guard.run(args, { env: { ...env, ...pass } });
  expect(again.outcome, again.stderr).toEqual(passed(args));
  const otherRepo = await guard.run(args, { env: { GH_REPO: "org-b/repo-2", ...pass } });
  expect(otherRepo.outcome, otherRepo.stderr).toEqual(blocked("原话"));
});

it("没有真 git 的机器上，--body-file 带原话被拦；文件内容改了、发到另一个 PR，旧放行码都不认；内容改回去才认", async () => {
  const guard = await openQuoteGuard({ ...NO_GIT_ENV, XDG_CONFIG_HOME: undefined });
  const original = `进展说明\n\n> ${QUOTE.ghFile}\n`;
  const file = await guard.writeText("comment.md", original);
  const args = ["pr", "comment", "5", "--body-file", file];
  const first = await guard.run(args);
  expect(first.outcome, first.stderr).toEqual(blocked("原话"));
  const env = { [PASS_ENV]: readPassCode(first.stderr) };
  const otherPr = await guard.run(["pr", "comment", "6", "--body-file", file], { env });
  expect(otherPr.outcome, otherPr.stderr).toEqual(blocked("原话"));
  await guard.writeText("comment.md", `${original}补一句\n`);
  const changed = await guard.run(args, { env });
  expect(changed.outcome, changed.stderr).toEqual(blocked("原话"));
  await guard.writeText("comment.md", original);
  const restored = await guard.run(args, { env });
  expect(restored.outcome, restored.stderr).toEqual(passed(args));
});

it.each([
  { rule: "密钥", text: `token=${buildFakeGitHubToken()}` },
  { rule: "私人词", text: `部署在 ${PRIVATE_WORD} 上` },
] as const)("放行码不放行 $rule ：同时带着原话时照样给码，带码再发仍因 $rule 被拦", async ({ rule, text }) => {
  const guard = await openQuoteGuard(NO_GIT_ENV);
  const args = ["issue", "comment", "7", "--body", `${QUOTE.ghBody} ${text}`];
  const first = await guard.run(args);
  expect(first.outcome, first.stderr).toEqual(blocked("原话", rule));
  const again = await guard.run(args, { env: { [PASS_ENV]: readPassCode(first.stderr) } });
  expect(again.outcome, again.stderr).toEqual(blocked(rule));
});

it("标准输入里的原话被拦，UTF-8、UTF-16 都认；干净的放行，参数原样、退出码跟真 gh 一样", async () => {
  const guard = await openQuoteGuard();
  const args = ["pr", "comment", "9", "--body-file", "-"];
  for (const stdin of [Buffer.from(`标准输入正文：${QUOTE.ghFile}\n`), utf16be(`Note: ${QUOTE.ghFile}\n`)]) {
    const dirty = await guard.run(args, { stdin });
    expect(dirty.outcome, dirty.stderr).toEqual(blocked("原话"));
  }
  const clean = await guard.run(args, { stdin: Buffer.from(`${CLEAN_TEXTS[0]}\n`) });
  expect(clean.outcome, clean.stderr).toEqual(passed(args));
});

it("没有真 git 的机器上，恢复文件里的 UTF-16 原话被拦，恢复文件读不了也拦；干净的 UTF-16 恢复文件放行", async () => {
  const guard = await openQuoteGuard(NO_GIT_ENV);
  const recoverJson = (body: string): Buffer => utf16le(JSON.stringify({ Title: "Weekly sync notes", Body: body }));
  const recover = ["pr", "create", "--recover", await guard.writeText("recover.json", recoverJson(QUOTE.ghFile))];
  const dirty = await guard.run(recover);
  expect(dirty.outcome, dirty.stderr).toEqual(blocked("原话"));
  const missing = await guard.run(["pr", "create", "--recover", join(guard.tempDir, "no-such.json")]);
  expect(missing.outcome, missing.stderr).toEqual(blocked("查不了"));
  await guard.writeText("recover.json", recoverJson(CLEAN_TEXTS[0]));
  const clean = await guard.run(recover);
  expect(clean.outcome, clean.stderr).toEqual(passed(recover));
});

it("--fill 从提交说明正文（不在首行）带出原话被拦，有没有隔离 git 配置都一样；只有干净提交时放行", async () => {
  const guard = await openQuoteGuard();
  const cwd = join(guard.tempDir, "fill-repo");
  await mkdir(cwd);
  await git(guard.git, cwd, ["init", "-q", "-b", "main"]);
  await commitFiles(guard.git, cwd, { "base.txt": "base\n" }, "base");
  await git(guard.git, cwd, ["checkout", "-q", "-b", "feat"]);
  const args = ["pr", "create", "--fill"];
  await commitFiles(guard.git, cwd, { "clean.txt": "clean\n" }, `功能改动\n\n${CLEAN_TEXTS[0]}`);
  const clean = await guard.run(args, { cwd });
  expect(clean.outcome, clean.stderr).toEqual(passed(args));
  await commitFiles(guard.git, cwd, { "feat.txt": "feat\n" }, `功能改动\n\n${QUOTE.commitMsg}`);
  for (const env of [{}, GIT_ISOLATION_ENV]) {
    const dirty = await guard.run(args, { cwd, env });
    expect(dirty.outcome, dirty.stderr).toEqual(blocked("原话"));
  }
});

it("公开主干上已有的原话放行；没有的照拦；发到主干没有这句的另一个仓库照拦", async () => {
  const guard = await openPublicMainGuard();
  const cwd = join(guard.tempDir, "repo");
  await makeGhRepo(guard.git, cwd, { remotes: [{ name: "origin", url: httpsUrl(GH_REPOS.httpsQ), mainHasQ: true }] });
  const args = ["issue", "create", "--title", "发版记录", "--body", `按要求：${Q}。`];
  const published = await guard.run(args, { cwd });
  expect(published.outcome, published.stderr).toEqual(passed(args));
  const unpublished = await guard.run(["issue", "comment", "7", "--body", `${Q}；${N}`], { cwd });
  expect(unpublished.outcome, unpublished.stderr).toEqual(blocked("原话"));
  await git(guard.git, cwd, ["remote", "add", "upstream", httpsUrl(GH_REPOS.otherClean)]);
  await git(guard.git, cwd, ["update-ref", "refs/remotes/upstream/main", "main"]);
  const elsewhere = await guard.run([...args, "-R", ghSlug(GH_REPOS.otherClean)], { cwd });
  expect(elsewhere.outcome, elsewhere.stderr).toEqual(blocked("原话"));
});

it("替身读默认位置的排除清单：清单里的对话跳过、别的照查，清单写错时干净文字也拦；缓存建在 XDG_CACHE_HOME 下", async () => {
  const guard = await openQuoteGuard(NO_GIT_ENV);
  const [claudeSession = ""] = guard.home.sessionIds;
  writeExcludeList(guard.excludeFile, [`session ${claudeSession}`]);
  const args = ["issue", "comment", "7", "--body", `复述一下：${QUOTE.commitMsg}`];
  const skipped = await guard.run(args);
  expect(skipped.outcome, skipped.stderr).toEqual(passed(args));
  const kept = await guard.run(["issue", "comment", "7", "--body", `复述一下：${QUOTE.fileLine}`]);
  expect(kept.outcome, kept.stderr).toEqual(blocked("原话"));
  writeExcludeList(guard.excludeFile, ["workdir /tmp/old-role-worktrees"]);
  const broken = await guard.run(["issue", "comment", "8", "--body", CLEAN_TEXTS[0]]);
  expect(broken.outcome, broken.stderr).toEqual(blocked("查不了"));
  expect(broken.stderr).not.toContain("old-role-worktrees");
  expect(listCacheFiles(guard.home.xdgCacheHome)).not.toEqual([]);
  expect(existsSync(join(guard.home.homeDir, ".cache", "orca-board"))).toBe(false);
});
