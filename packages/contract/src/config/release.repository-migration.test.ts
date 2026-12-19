// Repository moved to the ng-organization account: the release constant and the top-level docs name the new
// repository, history (decisions and ADRs) keeps its original wording, and docs/ explains how to switch every
// checkout's `origin`. Only file contents and exported values are checked, not how the docs are organised.
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { expect, it } from "vitest";
import { RELEASE_REPOSITORY } from "../index.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const OLD_REPOSITORY = "ng-technology-llc/orca-board";
const NEW_REPOSITORY = "ng-organization/orca-board";

function readRepoFile(path: string): string {
  return readFileSync(join(REPO_ROOT, path), "utf8");
}

/** Every Markdown file under `dir` (repo-relative), recursively. */
function markdownFilesUnder(dir: string): readonly string[] {
  const entries = readdirSync(join(REPO_ROOT, dir), { recursive: true, encoding: "utf8" });
  return entries
    .filter((entry) => entry.endsWith(".md"))
    .map((entry) => relative(REPO_ROOT, join(REPO_ROOT, dir, entry)))
    .sort();
}

function historyFiles(): readonly string[] {
  return ["docs/decisions.md", ...markdownFilesUnder("docs/adr")];
}

function isHistoryFile(path: string): boolean {
  return path === "docs/decisions.md" || path.startsWith("docs/adr/");
}

it("标准1：RELEASE_REPOSITORY 是新仓库 ng-organization/orca-board", () => {
  expect(RELEASE_REPOSITORY).toBe(NEW_REPOSITORY);
});

it.each(["AGENTS.md", "README.md", "README.zh-CN.md"])(
  "标准1：%s 里不再出现旧仓库名 ng-technology-llc/orca-board",
  (path) => {
    expect(readRepoFile(path)).not.toContain(OLD_REPOSITORY);
  },
);

it("标准1：docs/decisions.md 与 docs/adr/ 的历史记录保留原文（旧仓库名没被替换）", () => {
  const history = historyFiles().map((path) => readRepoFile(path)).join("\n");
  expect(readRepoFile("docs/decisions.md")).toContain("仓库 `ng-technology-llc/orca-board` 设为公开");
  expect(history).toContain("https://github.com/ng-technology-llc/orca-board/issues/746");
});

/** docs/ files (history excluded) that tell how to point `origin` at the new repository. */
function migrationGuides(): readonly string[] {
  return markdownFilesUnder("docs")
    .filter((path) => !isHistoryFile(path))
    .filter((path) => {
      const text = readRepoFile(path);
      return /git remote set-url\b/u.test(text) && text.includes(NEW_REPOSITORY);
    });
}

it("标准4：docs/ 下有换远端步骤说明：用 git remote set-url 把 origin 换成新地址，并给出核对命令", () => {
  const guides = migrationGuides();
  expect(guides, "docs/ 下没有同时写 `git remote set-url` 和新仓库地址的说明").not.toEqual([]);
  const text = guides.map((path) => readRepoFile(path)).join("\n");
  expect(text).toMatch(/git remote (?:-v|get-url)|git config --get remote\.origin\.url|git ls-remote/u);
});

it("标准4：换远端说明涵盖各机器、各工作目录与在用的看板", () => {
  const text = migrationGuides().map((path) => readRepoFile(path)).join("\n");
  expect(text, "没讲到各台机器").toMatch(/机器|电脑|machine/iu);
  expect(text, "没讲到各个工作目录").toMatch(/工作目录|worktree/iu);
  expect(text, "没讲到在用的看板").toMatch(/看板|board/iu);
});

it("标准4：换远端说明不含本机绝对路径（家目录）", () => {
  const guides = migrationGuides();
  expect(guides).not.toEqual([]);
  for (const path of guides) {
    expect(readRepoFile(path), path).not.toMatch(/\/Users\/[^\s<>{}$]|\/home\/[a-z][^\s<>{}$]*|[A-Za-z]:\\Users\\/u);
  }
});
