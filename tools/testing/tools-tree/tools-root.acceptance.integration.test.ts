import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { expect, it } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

const ROOT_ENTRY_FILES = [
  "check-git-push.ts",
  "check-outbound-github.ts",
  "check-pr-guard.ts",
  "git-push-shim.sh",
  "guard-shared.ts",
  "install-actionlint.sh",
  "install-gitleaks.sh",
  "install-shims.ts",
  "run-with-ci-env.ts",
] as const;

const THEME_DIRS = [
  "ci-guards",
  "docs",
  "eslint-rules",
  "guard",
  "i18n",
  "layout",
  "quality",
  "release",
  "testing",
  "workflows",
] as const;

function gitLsFiles(path: string): Promise<string[]> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn("git", ["ls-files", "-z", "--", path], { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    const errors: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => errors.push(chunk));
    child.on("error", rejectRun);
    child.on("close", (code) => {
      if (code !== 0) {
        rejectRun(new Error(`git ls-files 失败（${String(code)}）：${Buffer.concat(errors).toString("utf8")}`));
        return;
      }
      resolveRun(Buffer.concat(chunks).toString("utf8").split("\0").filter((rel) => rel.length > 0));
    });
  });
}

async function toolsRoot(): Promise<{ files: string[]; dirs: string[] }> {
  const rels = (await gitLsFiles("tools")).map((rel) => rel.slice("tools/".length));
  const files = rels.filter((rel) => !rel.includes("/")).sort();
  const dirs = [...new Set(rels.filter((rel) => rel.includes("/")).map((rel) => rel.slice(0, rel.indexOf("/"))))].sort();
  return { files, dirs };
}

it("第 3 条：tools 根上的文件正好是单子列的 9 个入口（位置和名字都没变）", async () => {
  const { files } = await toolsRoot();
  expect(files).toEqual([...ROOT_ENTRY_FILES].sort());
});

it("第 3 条：tools 根上的文件夹正好是 11 个主题文件夹加 git-push-hooks/", async () => {
  const { dirs } = await toolsRoot();
  expect(dirs).toEqual([...THEME_DIRS, "git-push-hooks"].sort());
});

it("第 3 条：点名不动的 git-push-hooks/pre-push 仍在 tools/git-push-hooks/ 原处", async () => {
  expect(await gitLsFiles("tools/git-push-hooks")).toContain("tools/git-push-hooks/pre-push");
});
