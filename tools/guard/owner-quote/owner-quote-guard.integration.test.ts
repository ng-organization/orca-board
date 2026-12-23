// 推送和外发守卫接上原话库。推送接真 git：提交、文件、分支名、标签里带原话都拦下并给放行码；查不了就不推。
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveNonShimGitBinary } from "@orca-board/leak-scan";
import { afterAll, beforeAll, expect, it } from "vitest";
import { cleanupGuardTempDirs, createGuardRepoPair, createGuardTempDir, type GuardRepoPair } from "../../testing/real-program-guard/guard-workspace.ts";
import { OWNER_QUOTE_PASS_ENV, checkGhOutboundOwnerQuotes, checkGitPushOwnerQuotes, formatOwnerQuoteGuardFailure, type OwnerQuoteGuardOutcome } from "./owner-quote-guard.ts";
import { DAY_MS, fakeQuote, writeAgyConversation } from "./owner-quote-role-test-fixture.ts";
import { GIT_ISOLATION_ENV, commitFiles, git, type GitTool } from "./owner-quote-public-main-test-fixture.ts";
import { QUOTE, plantOwnerQuoteHome } from "./owner-quote-shim-test-fixture.ts";

const ZERO = "0".repeat(40);

let dir: string;
let repo: GuardRepoPair;
let tool: GitTool;
let cleanSha: string;

beforeAll(async () => {
  dir = await createGuardTempDir("orca-owner-quote-push-");
  const home = plantOwnerQuoteHome({ tempDir: dir, homeDir: join(dir, "home") });
  const env = { PATH: process.env["PATH"], ...home.env, XDG_CONFIG_HOME: join(dir, "xdg-config"), ...GIT_ISOLATION_ENV };
  tool = { realGitPath: resolveNonShimGitBinary("git", process.env), env };
  repo = await createGuardRepoPair({ dir, realGitPath: tool.realGitPath, env });
  cleanSha = await commitFiles(tool, repo.localRepo, { "docs/clean.md": "干净内容\n" }, "干净提交");
});

afterAll(cleanupGuardTempDirs);

const matching = (pattern: RegExp): unknown => expect.stringMatching(pattern);

interface PushOverrides {
  /** 同一次推送里排在前面的别的引用。 */
  readonly before?: Parameters<typeof checkGitPushOwnerQuotes>[0]["updates"];
  readonly remoteRef?: string;
  readonly gitBin?: string;
  readonly env?: Readonly<Record<string, string>>;
}

function push(localSha: string, overrides: PushOverrides = {}): Promise<OwnerQuoteGuardOutcome> {
  return checkGitPushOwnerQuotes({
    updates: [...(overrides.before ?? []), { localRef: "refs/heads/topic", localSha, remoteRef: overrides.remoteRef ?? "refs/heads/topic", remoteSha: ZERO }],
    remoteName: "origin",
    remoteUrl: repo.remoteRepo,
    gitBin: overrides.gitBin ?? tool.realGitPath,
    cwd: repo.localRepo,
    gitEnv: tool.env,
    guardEnv: { ...tool.env, ...overrides.env },
  });
}

it("干净提交放行；只有文件路径、只有分支名、只有标签名带原话也拦，报告指明是哪一处且不回显", async () => {
  const pathSha = await commitFiles(tool, repo.localRepo, { [`${QUOTE.fileLine}/note.md`]: "干净内容\n" }, "干净说明");
  await git(tool, repo.localRepo, ["reset", "-q", "--hard", cleanSha]);
  expect(await push(cleanSha)).toEqual({ kind: "clean" });

  const outcomes = [await push(pathSha), await push(cleanSha, { remoteRef: `refs/heads/${QUOTE.ghBody}` }), await push(cleanSha, { remoteRef: `refs/tags/${QUOTE.ghFile}` })];
  expect(outcomes).toEqual(
    [/^- 提交 [0-9a-f]+ 的新增或重命名文件路径（/u, /^- 推送的目标分支名（/u, /^- 推送的目标标签名（/u].map((label) => ({
      kind: "matched",
      findings: [matching(label)],
      passCode: matching(/^[A-Za-z0-9_-]{32}$/u),
      invalidPassProvided: false,
    })),
  );
  const report = outcomes.map((outcome) => formatOwnerQuoteGuardFailure({ summary: "git push", actionVerb: "推", outcome })).join("\n");
  expect(Object.values(QUOTE).filter((quote) => report.includes(quote.slice(0, 6)))).toEqual([]);
});

it("带着拦下时给的放行码重推就放行，换成别的提交就不认", async () => {
  const sha = await commitFiles(tool, repo.localRepo, { "docs/note.md": `第一行\n${QUOTE.fileLine}\n` }, `按要求：${QUOTE.commitMsg}`);
  const otherSha = await commitFiles(tool, repo.localRepo, { "docs/other.md": "别的\n" }, "再加一个干净提交");
  await git(tool, repo.localRepo, ["reset", "-q", "--hard", cleanSha]);
  const blocked = await push(sha);
  expect(blocked).toMatchObject({ kind: "matched", findings: [matching(/的提交说明$/u), matching(/文件 docs\/note\.md 第 2 行$/u)] });
  const env = { [OWNER_QUOTE_PASS_ENV]: blocked.kind === "matched" ? blocked.passCode : "" };
  expect(await push(sha, { env })).toEqual({ kind: "bypassed" });
  expect(await push(otherSha, { env })).toMatchObject({ kind: "matched", invalidPassProvided: true });
});

it("缓存目录建不起来、新增内容提取不出来，都报错不放行，也不漏路径", async () => {
  const blocker = join(dir, "blocker");
  writeFileSync(blocker, "不是目录\n");
  const outcomes = {
    cache: await push(cleanSha, { env: { XDG_CACHE_HOME: blocker } }),
    extract: await push("a".repeat(40)),
    gitMissing: await push(cleanSha, { gitBin: join(dir, "no-such-git") }),
  };
  expect(outcomes).toEqual({
    cache: { kind: "error", message: matching(/^原话库不可用（cache_dir_unavailable.*不能查就不推/u) },
    extract: { kind: "error", message: matching(/^提取新增内容失败（.*不能查就不推。$/u) },
    gitMissing: { kind: "error", message: matching(/不能查就不推/u) },
  });
  expect(JSON.stringify(outcomes)).not.toContain(dir);
});

it("删除远端分支、标签（零 SHA）不查、不起 git，名字里带原话也一样", async () => {
  const deletionOf = (ref: string): { localRef: string; localSha: string; remoteRef: string; remoteSha: string } => ({
    localRef: "(delete)", localSha: ZERO, remoteRef: `${ref}/${QUOTE.fileLine}`, remoteSha: "a".repeat(40),
  });
  expect(
    await checkGitPushOwnerQuotes({
      updates: [deletionOf("refs/heads"), deletionOf("refs/tags")],
      remoteName: "origin",
      remoteUrl: "https://example.invalid/org/repo.git",
      gitBin: "/nonexistent/git-should-not-run",
      cwd: dir,
      gitEnv: { HOME: dir },
      guardEnv: { HOME: dir, XDG_CACHE_HOME: join(dir, "zero-cache") },
    }),
  ).toEqual({ kind: "clean" });
});

it("外发：原话整句、折行、拆在标题和正文里都拦，指明是哪一处；带对的放行码放行，不夹原话的放行", async () => {
  const send = (title: string, body: string, pass?: string): ReturnType<typeof checkGhOutboundOwnerQuotes> =>
    checkGhOutboundOwnerQuotes({
      args: ["issue", "create", "--title", title, "--body", body],
      parts: [{ label: "--title", text: title }, { label: "--body", text: body }],
      cwd: dir,
      env: { ...tool.env, ...(pass === undefined ? {} : { [OWNER_QUOTE_PASS_ENV]: pass }) },
    });
  const [head, tail] = [QUOTE.fileLine.slice(0, 15), QUOTE.fileLine.slice(15, 31)];
  expect(await send("普通标题", "普通正文")).toEqual({ kind: "clean" });
  expect([await send(head, "普通正文"), await send("普通标题", tail)], "拆开的两半单独都不够线").toEqual([{ kind: "clean" }, { kind: "clean" }]);

  const outcomes = [await send(QUOTE.fileLine, "普通正文"), await send("普通标题", `第一行\n${QUOTE.fileLine}`), await send("普通标题", `${head}\n${tail}`), await send(head, tail)];
  expect(outcomes.map((o) => (o.kind === "matched" ? o.findings : o.kind))).toEqual([["- --title 第 1 行"], ["- --body 第 2 行"], ["- --body 第 1-2 行"], ["- 合并后的外发内容"]]);
  const split = outcomes[3];
  const passCode = split?.kind === "matched" ? split.passCode : "";
  expect(await send(head, tail, passCode)).toEqual({ kind: "bypassed" });
  expect(await send(QUOTE.fileLine, "普通正文", passCode)).toMatchObject({ kind: "matched", invalidPassProvided: true });
});

it("一次推几个引用时每个都查：前面是干净分支、是删除远端分支，后面那个带原话照拦", async () => {
  const sha = await commitFiles(tool, repo.localRepo, { "docs/later.md": "干净内容\n" }, `按要求：${QUOTE.commitMsg}`);
  await git(tool, repo.localRepo, ["reset", "-q", "--hard", cleanSha]);
  const clean = { localRef: "refs/heads/clean", localSha: cleanSha, remoteRef: "refs/heads/clean", remoteSha: ZERO };
  const deletion = { localRef: "(delete)", localSha: ZERO, remoteRef: "refs/heads/old", remoteSha: cleanSha };
  const blocked = { kind: "matched", findings: [matching(/的提交说明$/u)] };
  expect([await push(sha, { before: [clean] }), await push(sha, { before: [deletion] })]).toMatchObject([blocked, blocked]);
});

it("推送和外发都查 agy 槽位里的对话，往回看满 14 天：13 天前的照拦，15 天前的放行", async () => {
  const [recent, old] = [fakeQuote("13 天前"), fakeQuote("15 天前")];
  const now = Date.now();
  writeAgyConversation(join(dir, "xdg-data", "agy-swap", "sessions", "slot-c", "antigravity-cli"), {
    sessionId: "agy-window",
    turns: [{ text: old, at: now - 15 * DAY_MS }, { text: recent, at: now - 13 * DAY_MS }],
  });
  const send = (text: string): Promise<OwnerQuoteGuardOutcome> =>
    checkGhOutboundOwnerQuotes({ args: ["issue", "comment", "1"], parts: [{ label: "--body", text }], cwd: dir, env: tool.env });
  const outcomes = [await send(recent), await send(old), await push(cleanSha, { remoteRef: `refs/heads/${recent}` }), await push(cleanSha, { remoteRef: `refs/heads/${old}` })];
  expect(outcomes.map((o) => o.kind)).toEqual(["matched", "clean", "matched", "clean"]);
});

it("外发放行码连目标仓库一起认：换了 -R 指的仓库、换了 GH_REPO 都不认", async () => {
  const send = (targetRepo: string, env: Readonly<Record<string, string>>): Promise<OwnerQuoteGuardOutcome> =>
    checkGhOutboundOwnerQuotes({ args: ["issue", "comment", "1"], parts: [{ label: "--body", text: QUOTE.fileLine }], targetRepo, cwd: dir, env: { ...tool.env, ...env } });
  const blocked = await send("org-a/repo", { GH_REPO: "org-a/repo" });
  const pass = { [OWNER_QUOTE_PASS_ENV]: blocked.kind === "matched" ? blocked.passCode : "" };
  const outcomes = [
    await send("org-a/repo", { GH_REPO: "org-a/repo", ...pass }),
    await send("org-b/repo", { GH_REPO: "org-a/repo", ...pass }),
    await send("org-a/repo", { GH_REPO: "org-b/repo", ...pass }),
  ];
  const refused = { kind: "matched", invalidPassProvided: true };
  expect(outcomes).toMatchObject([{ kind: "bypassed" }, refused, refused]);
});
