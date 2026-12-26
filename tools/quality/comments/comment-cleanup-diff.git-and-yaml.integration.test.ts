import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { diffFileCommentCleanup } from "./comment-cleanup-diff.ts";
import {
  createPoisonedCommentExtractor,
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

describe("YAML 解析值独立核对：点号键碰撞与特殊集合类型", () => {
  it("含点号顶层键名与真实 jobs.<id>.steps[i].run 撞路径时篡改值仍必红", async () => {
    const oldContent = [
      '"jobs.b.steps.0.run": keep-value',
      "jobs:",
      "  b:",
      "    steps:",
      "      - run: |",
      "          # removable shell comment",
      "          echo ok",
      "",
    ].join("\n");
    const newContent = [
      '"jobs.b.steps.0.run": keep-',
      "jobs:",
      "  b:",
      "    steps:",
      "      - run: |",
      "          echo ok",
      "",
    ].join("\n");

    const result = await diffFileCommentCleanup({
      filePath: ".github/workflows/collision.yml",
      oldContent,
      newContent,
      extractor: createPoisonedCommentExtractor(oldContent, "value"),
    });
    expect(result.ok).toBe(false);
    expect(result.issues.length).toBeGreaterThan(0);
  });

  it("YAML !!set 集合元素被坏提取器误删时独立核对仍必红", async () => {
    const oldContent = "tags: !!set\n  ? alpha\n  ? beta\n";
    const newContent = "tags: !!set\n  ? alpha\n";

    const result = await diffFileCommentCleanup({
      filePath: "config/tags.yml",
      oldContent,
      newContent,
      extractor: createPoisonedCommentExtractor(oldContent, "  ? beta"),
    });
    expect(result.ok).toBe(false);
    expect(result.issues.length).toBeGreaterThan(0);
  });
});

describe("CLI Git 范围模式：删除、改非受检后缀、二进制破坏与带空格路径", () => {
  it("git rm 删除受检源码文件时退出码非 0", async () => {
    const repo = await initRepo({
      "src/keep.ts": "// old\nexport const keep = 1;\n",
      "src/removed.ts": "export const important = 42;\n",
    });
    const baseSha = await repo.git("rev-parse", "HEAD");
    await repo.write("src/keep.ts", "export const keep = 1;\n");
    await repo.git("rm", "src/removed.ts");
    await repo.commitAll("chore: accidental file removal");

    const res = await runCommentCleanupCli(["--base", baseSha, "--repo-root", repo.root]);
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr).toContain("src/removed.ts");
  });

  it("工作区未暂存删除受检源码文件时退出码非 0", async () => {
    const repo = await initRepo({
      "src/ws-removed.ts": "export const alive = true;\n",
    });
    const baseSha = await repo.git("rev-parse", "HEAD");
    await rm(join(repo.root, "src/ws-removed.ts"));

    const res = await runCommentCleanupCli(["--base", baseSha, "--repo-root", repo.root]);
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr).toContain("src/ws-removed.ts");
  });

  it("将受检源码文件重命名为非受检扩展名时退出码非 0", async () => {
    const repo = await initRepo({
      "src/module.ts": "export const mod = 1;\n",
    });
    const baseSha = await repo.git("rev-parse", "HEAD");
    await repo.git("mv", "src/module.ts", "src/module.txt");
    await repo.commitAll("chore: rename ts to txt");

    const res = await runCommentCleanupCli(["--base", baseSha, "--repo-root", repo.root]);
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr).toContain("src/module");
  });

  it("将受检文本源码覆写为含 NUL 字节的二进制内容时退出码非 0", async () => {
    const repo = await initRepo({
      "src/corrupted.ts": "export const clean = 1;\n",
    });
    const baseSha = await repo.git("rev-parse", "HEAD");
    await repo.write("src/corrupted.ts", "broken\0binary");

    const res = await runCommentCleanupCli(["--base", baseSha, "--repo-root", repo.root]);
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr).toContain("src/corrupted.ts");
  });

  it("带空格的受检文件名仅删注释通过，改动非注释代码失败", async () => {
    const spacedPath = "src/my spaced module.ts";
    const repo = await initRepo({
      [spacedPath]: "// old note\nexport const count = 1;\n",
    });
    const baseSha = await repo.git("rev-parse", "HEAD");
    await repo.write(spacedPath, "export const count = 1;\n");

    const okRes = await runCommentCleanupCli(["--base", baseSha, "--repo-root", repo.root]);
    expect(okRes.exitCode).toBe(0);

    await repo.write(spacedPath, "export const count = 2;\n");
    const badRes = await runCommentCleanupCli(["--base", baseSha, "--repo-root", repo.root]);
    expect(badRes.exitCode).not.toBe(0);
    expect(badRes.stderr).toContain(spacedPath);
  });
});
