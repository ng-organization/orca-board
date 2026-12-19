import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  extractPrePushAddedTexts,
  resolveNonShimGitBinary,
} from "../index.ts";

const ZERO_SHA = "0".repeat(40);
const QUOTE_EMPTY_PATH = "设置页里的通知开关默认要关掉，用户自己打开以后才发邮件，不要一上来就给人发一堆提醒";
const QUOTE_RENAMED_DIR = "发布之前先把测试环境里的旧数据全部清掉，再用新的种子数据从头跑一遍完整的回归测试";
const QUOTE_BRANCH = "导入联系人的时候遇到重复的手机号不要直接覆盖，先列出来让人逐条确认保留哪一份再合并";
const QUOTE_LIGHT_TAG = "评论区的回复改成按时间倒序排列，最新的放在最上面，被折叠的旧回复点开以后才加载全文";
const QUOTE_ANN_TAG = "导出的对账单文件名里要带上月份和账户尾号，同一个月重复导出时在后面追加序号而不是直接覆盖";

let tempDir: string;
let remoteRepo: string;
let localRepo: string;
let realGit: string;
let gitEnv: Readonly<Record<string, string | undefined>>;

function gitIn(cwd: string, args: readonly string[]): string {
  return execFileSync(realGit, args, { cwd, env: gitEnv, encoding: "utf8" }).trim();
}

function gitLocal(args: readonly string[]): string {
  return gitIn(localRepo, args);
}

beforeEach(() => {
  realGit = resolveNonShimGitBinary("git", process.env);
  tempDir = mkdtempSync(join(tmpdir(), "orca-pre-push-names-e2e-"));
  const homeDir = join(tempDir, "home");
  mkdirSync(homeDir, { recursive: true });
  gitEnv = {
    HOME: homeDir,
    PATH: process.env["PATH"],
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  remoteRepo = join(tempDir, "remote.git");
  localRepo = join(tempDir, "local");
  mkdirSync(remoteRepo);
  mkdirSync(localRepo);
  gitIn(remoteRepo, ["init", "--bare", "-q", "-b", "main"]);
  gitLocal(["init", "-q", "-b", "main"]);
  gitLocal(["remote", "add", "origin", remoteRepo]);
  writeFileSync(join(localRepo, "README.md"), "clean baseline\n", "utf8");
  writeFileSync(join(localRepo, "existing.md"), "line one\n", "utf8");
  gitLocal(["add", "README.md", "existing.md"]);
  gitLocal(["commit", "-q", "-m", "init"]);
  gitLocal(["push", "-q", "-u", "origin", "main"]);
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

it("extracts empty-file paths, renamed directory paths, branch names, and tag names while skipping deletions", async () => {
  const baseSha = gitLocal(["rev-parse", "HEAD"]);

  // 1. Empty added file + modified existing file (only newly added path should be in addedPaths)
  writeFileSync(join(localRepo, `${QUOTE_EMPTY_PATH}.txt`), "", "utf8");
  writeFileSync(join(localRepo, "existing.md"), "line one\nline two\n", "utf8");
  gitLocal(["add", "-A"]);
  gitLocal(["commit", "-q", "-m", "add empty file and modify existing"]);

  // 2. Rename README.md into a new directory named with QUOTE_RENAMED_DIR
  mkdirSync(join(localRepo, QUOTE_RENAMED_DIR));
  gitLocal(["mv", "README.md", `${QUOTE_RENAMED_DIR}/README.md`]);
  gitLocal(["commit", "-q", "-m", "move readme"]);
  const headSha = gitLocal(["rev-parse", "HEAD"]);

  // 3. Branch pointing to baseSha (zero new commits), lightweight tag, annotated tag, and zero-SHA deletion
  gitLocal(["branch", QUOTE_BRANCH, baseSha]);
  gitLocal(["tag", QUOTE_LIGHT_TAG, baseSha]);
  gitLocal(["tag", "-a", QUOTE_ANN_TAG, "-m", "clean tag note", baseSha]);
  const annTagSha = gitLocal(["rev-parse", `refs/tags/${QUOTE_ANN_TAG}`]);

  const res = await extractPrePushAddedTexts({
    updates: [
      { localRef: "refs/heads/main", localSha: headSha, remoteRef: "refs/heads/main", remoteSha: baseSha },
      { localRef: `refs/heads/${QUOTE_BRANCH}`, localSha: baseSha, remoteRef: `refs/heads/${QUOTE_BRANCH}`, remoteSha: ZERO_SHA },
      { localRef: `refs/tags/${QUOTE_LIGHT_TAG}`, localSha: baseSha, remoteRef: `refs/tags/${QUOTE_LIGHT_TAG}`, remoteSha: ZERO_SHA },
      { localRef: `refs/tags/${QUOTE_ANN_TAG}`, localSha: annTagSha, remoteRef: `refs/tags/${QUOTE_ANN_TAG}`, remoteSha: ZERO_SHA },
      { localRef: "(delete)", localSha: ZERO_SHA, remoteRef: "refs/heads/deleted-branch", remoteSha: baseSha },
    ],
    remoteName: "origin",
    remoteUrl: remoteRepo,
    gitBin: realGit,
    cwd: localRepo,
    env: gitEnv,
  });

  expect(res.ok).toBe(true);
  if (!res.ok) return;

  const allAddedPaths = res.commits.flatMap((c) => c.addedPaths ?? []);
  expect(allAddedPaths).toEqual([`${QUOTE_EMPTY_PATH}.txt`, `${QUOTE_RENAMED_DIR}/README.md`]);
  expect(res.refs.map((r) => [r.kind, r.name])).toEqual([
    ["branch", "main"],
    ["branch", QUOTE_BRANCH],
    ["tag", QUOTE_LIGHT_TAG],
    ["tag", QUOTE_ANN_TAG],
  ]);
  expect(res.tags.map((t) => [t.tagName, t.message.trim()])).toEqual([[QUOTE_ANN_TAG, "clean tag note"]]);
});
