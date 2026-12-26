import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { expect } from "vitest";
import type { CommentViolation } from "../check-comments.ts";

const execFileAsync = promisify(execFile);

export function sg(suffix: string): string {
  return ["STOP", "GAP", suffix].join("");
}

export function expectActionableViolation(
  violation: CommentViolation | undefined,
  expectedFile: string,
  expectedLine: number,
): void {
  expect(violation).toBeDefined();
  expect(violation?.file).toBe(expectedFile);
  expect(violation?.line).toBe(expectedLine);
  expect(violation?.message).toContain("删");
  expect(violation?.message).toContain("测试");
}

export interface TempGitRepo {
  readonly root: string;
  readonly git: (...args: readonly string[]) => Promise<string>;
  readonly write: (relPath: string, content: string) => Promise<void>;
  readonly commitAll: (message: string) => Promise<string>;
  readonly cleanup: () => Promise<void>;
}

export async function createTempGitRepo(initialFiles: Readonly<Record<string, string>>): Promise<TempGitRepo> {
  const root = await mkdtemp(join(tmpdir(), "orca-comments-"));
  const git = async (...args: readonly string[]): Promise<string> => {
    const { stdout } = await execFileAsync(
      "git",
      ["--no-pager", ...args],
      {
        cwd: root,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test Author",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test Committer",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      },
    );
    return stdout.trim();
  };
  const write = async (relPath: string, content: string): Promise<void> => {
    const fullPath = join(root, relPath);
    await mkdir(dirname(fullPath), { recursive: true });
    await writeFile(fullPath, content, "utf8");
  };
  const commitAll = async (message: string): Promise<string> => {
    await git("add", "-A");
    await git("commit", "-m", message);
    return git("rev-parse", "HEAD");
  };

  await git("init", "-b", "main");
  await git("config", "user.name", "Test User");
  await git("config", "user.email", "test@example.com");
  for (const [relPath, content] of Object.entries(initialFiles)) {
    await write(relPath, content);
  }
  const baseSha = await commitAll("chore: initial");
  await git("update-ref", "refs/remotes/origin/main", baseSha);

  return {
    root,
    git,
    write,
    commitAll,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}
