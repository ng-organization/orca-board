import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { expect, it } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

const BOARD_ROOT_FILES: readonly string[] = [
  "BoardApp.tsx",
  "BoardMainView.tsx",
  "index.ts",
  "mount.tsx",
  "styles.css",
  "use-board-effects.ts",
  "use-board-session.ts",
];

const CLI_ROOT_FILES: readonly string[] = [
  "bin.ts",
  "builtin-handlers.ts",
  "index.ts",
  "runner.ts",
  "runtime-deps.ts",
];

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

async function srcRootFiles(srcDir: string): Promise<string[]> {
  const rels = (await gitLsFiles(srcDir)).map((rel) => rel.slice(`${srcDir}/`.length));
  return rels.filter((rel) => !rel.includes("/")).sort();
}

it("第 5 条：apps/board/src 根上的文件不超出单子列的 7 个", async () => {
  const extra = (await srcRootFiles("apps/board/src")).filter((name) => !BOARD_ROOT_FILES.includes(name));
  expect(extra, `apps/board/src 根上多出 ${String(extra.length)} 个文件`).toEqual([]);
});

it("第 5 条：apps/cli/src 根上的文件不超出单子列的 5 个", async () => {
  const extra = (await srcRootFiles("apps/cli/src")).filter((name) => !CLI_ROOT_FILES.includes(name));
  expect(extra, `apps/cli/src 根上多出 ${String(extra.length)} 个文件`).toEqual([]);
});
