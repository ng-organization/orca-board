import { afterEach, describe, expect, it } from "vitest";
import {
  createTempGitRepo,
  runCommentCleanupCli,
  type TempGitRepo,
} from "./comment-cleanup-diff-test-fixture.ts";

const activeRepos: TempGitRepo[] = [];

async function initRepo(files: Readonly<Record<string, string>>): Promise<TempGitRepo> {
  const repo = await createTempGitRepo(files);
  activeRepos.push(repo);
  return repo;
}

afterEach(async () => {
  while (activeRepos.length > 0) {
    await activeRepos.pop()?.cleanup();
  }
});

describe("CLI Git 范围模式：禁止新增、重命名、跨语言改后缀或移入受检文件", () => {
  it("新增空受检源码文件时退出码非 0", async () => {
    const repo = await initRepo({
      "src/keep.ts": "// old\nexport const keep = 1;\n",
    });
    const baseSha = await repo.git("rev-parse", "HEAD");
    await repo.write("src/keep.ts", "export const keep = 1;\n");
    await repo.write("src/added-empty.ts", "");
    await repo.git("add", "src/added-empty.ts");

    const res = await runCommentCleanupCli(["--base", baseSha, "--repo-root", repo.root]);
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr).toContain("src/added-empty.ts");
  });

  it("重命名或挪动受检源码文件时退出码非 0", async () => {
    const repo = await initRepo({
      "src/original.ts": "// old\nexport const value = 1;\n",
    });
    const baseSha = await repo.git("rev-parse", "HEAD");
    await repo.write("src/original.ts", "export const value = 1;\n");
    await repo.git("mv", "src/original.ts", "src/moved.ts");
    await repo.commitAll("chore: move file during cleanup");

    const res = await runCommentCleanupCli(["--base", baseSha, "--repo-root", repo.root]);
    expect(res.exitCode).not.toBe(0);
  });

  it("将非受检文件重命名为受检扩展名时退出码非 0", async () => {
    const repo = await initRepo({
      "src/raw.txt": "export const value = 1;\n",
    });
    const baseSha = await repo.git("rev-parse", "HEAD");
    await repo.git("mv", "src/raw.txt", "src/sneaked.ts");
    await repo.commitAll("chore: move txt into ts");

    const res = await runCommentCleanupCli(["--base", baseSha, "--repo-root", repo.root]);
    expect(res.exitCode).not.toBe(0);
  });
});
