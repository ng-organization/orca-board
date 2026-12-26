import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { checkFileComments } from "../check-comments.ts";
import {
  createTempGitRepo,
  expectActionableViolation,
  type TempGitRepo,
} from "./comments.acceptance-test-fixture.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const CLI_SCRIPT_PATH = resolve(import.meta.dirname, "../check-comments.ts");
const FULL_DIRS_REL_PATH = "tools/quality/comments/full-dirs.txt";
const PackageSchema = z.object({ scripts: z.record(z.string(), z.string()) });

interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const repos: TempGitRepo[] = [];

async function makeRepo(files: Readonly<Record<string, string>>): Promise<TempGitRepo> {
  const repo = await createTempGitRepo(files);
  repos.push(repo);
  return repo;
}

function runCheckCommentsCli(args: readonly string[], cwd: string): Promise<CliResult> {
  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [CLI_SCRIPT_PATH, ...args],
      { cwd, encoding: "utf8" },
      (error, stdout, stderr) => {
        const exitCode =
          error === null ? 0 : typeof error.code === "number" ? error.code : 1;
        resolvePromise({ exitCode, stdout, stderr });
      },
    );
  });
}

afterEach(async () => {
  while (repos.length > 0) {
    await repos.pop()?.cleanup();
  }
});

describe("整份查目录名单文件与 --full-dirs-file", () => {
  it("package.json 的 check:comments 改用 --full-dirs-file tools/quality/comments/full-dirs.txt", async () => {
    const pkg = parseJson(await readFile(join(REPO_ROOT, "package.json"), "utf8"), PackageSchema);
    const script = pkg.scripts["check:comments"] ?? "";
    expect(script).toMatch(/--full-dirs-file\s+tools\/quality\/comments\/full-dirs\.txt(?:\s|$)/u);
    expect(script).not.toMatch(/--full-dir\s+tools\/docs(?:\s|$)/u);
  });

  it("仓库名单文件存在、非空且包含 tools/docs", async () => {
    const raw = await readFile(join(REPO_ROOT, FULL_DIRS_REL_PATH), "utf8");
    const dirs = raw
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => line.replace(/\/+$/u, ""));
    expect(dirs.length).toBeGreaterThan(0);
    expect(dirs).toContain("tools/docs");
  });

  it("名单文件不存在时退出码非 0 且给出明确中文报错", async () => {
    const repo = await makeRepo({ "src/base.ts": "export const base = 1;\n" });
    const result = await runCheckCommentsCli(
      ["--repo-root", repo.root, "--full-dirs-file", "missing-full-dirs.txt"],
      repo.root,
    );
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).not.toContain("Unknown option");
    expect(result.stderr).toMatch(/不存在|找不到|无法读取|读不到/u);
  });

  it("名单文件为空或仅有空白时退出码非 0 且给出明确中文报错", async () => {
    const repo = await makeRepo({ "src/base.ts": "export const base = 1;\n" });
    for (const content of ["", "   \n\t\n  \r\n"]) {
      await repo.write("full-dirs.txt", content);
      const result = await runCheckCommentsCli(
        ["--repo-root", repo.root, "--full-dirs-file", "full-dirs.txt"],
        repo.root,
      );
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).not.toContain("Unknown option");
      expect(result.stderr).toMatch(/为空|没有有效|无有效|至少/u);
    }
  });

  it("名单文件包含仓库里不存在的目录时退出码非 0 且给出明确中文报错", async () => {
    const repo = await makeRepo({ "src/base.ts": "export const base = 1;\n" });
    await repo.write("full-dirs.txt", "src/does-not-exist\n");
    const result = await runCheckCommentsCli(
      ["--repo-root", repo.root, "--full-dirs-file", "full-dirs.txt"],
      repo.root,
    );
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).not.toContain("Unknown option");
    expect(result.stderr).toMatch(/不存在|找不到|未找到/u);
  });

  it("名单文件里的路径实际是文件而非目录时退出码非 0 且给出明确中文报错", async () => {
    const repo = await makeRepo({
      "package.json": "{}\n",
      "src/base.ts": "export const base = 1;\n",
    });
    await repo.write("full-dirs.txt", "package.json\n");
    const result = await runCheckCommentsCli(
      ["--repo-root", repo.root, "--full-dirs-file", "full-dirs.txt"],
      repo.root,
    );
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).not.toContain("Unknown option");
    expect(result.stderr).toMatch(/不是目录|非目录|不是文件夹/u);
  });

  it("正常名单文件含空行、前后空白与末尾斜杠时按目录整份检查", async () => {
    const repo = await makeRepo({
      "src/cleaned/old.ts": "// 清理目录残留\nexport const a = 1;\n",
      "src/other-cleaned/ok.ts": "export const b = 2;\n",
      "src/pending/old.ts": "// 未清理目录旧注释\nexport const c = 3;\n",
    });
    await repo.git("checkout", "-b", "feat/full-dirs-file");
    await repo.write("src/unrelated.ts", "export const d = 4;\n");
    await repo.commitAll("feat: unrelated");
    await repo.write("full-dirs.txt", "\n   src/cleaned/   \n\t\n  src/other-cleaned  \n\n");

    const dirtyResult = await runCheckCommentsCli(
      ["--repo-root", repo.root, "--full-dirs-file", "full-dirs.txt"],
      repo.root,
    );
    expect(dirtyResult.exitCode).not.toBe(0);
    expect(dirtyResult.stderr).toContain("src/cleaned/old.ts:1:");
    expect(dirtyResult.stderr).not.toContain("src/pending/old.ts");

    await repo.write("full-dirs.txt", "\n  src/other-cleaned/  \n");
    const cleanResult = await runCheckCommentsCli(
      ["--repo-root", repo.root, "--full-dirs-file", "full-dirs.txt"],
      repo.root,
    );
    expect(cleanResult.exitCode).toBe(0);
    expect(cleanResult.stdout).toContain("注释检查通过");
  });
});

describe("示例网址与本地内网地址不算外部网址", () => {
  it.each([
    "https://example.com/doc",
    "https://EXAMPLE.COM/doc",
    "https://sub.example.com/doc",
    "https://example.com./doc",
    "https://example.org/doc",
    "https://a.b.example.org/doc",
    "https://example.net/doc",
    "https://foo.example.net/doc",
    "https://foo.example/doc",
    "https://api.test/v1",
    "https://bad.invalid/path",
    "http://app.localhost:3000/api",
    "http://localhost/api",
    "http://localhost:3000/api",
    "http://127.0.0.1/api",
    "http://127.1.2.3:8080/api",
    "http://10.0.0.1/api",
    "http://172.16.0.1/api",
    "http://172.31.255.254/api",
    "http://192.168.1.10/api",
    "http://169.254.1.1/latest/meta-data",
    "http://0.0.0.0:3000/",
    "http://[::1]:3000/api",
    "http://[::]/api",
    "http://[fe80::1]/api",
    "http://[fc00::1]/api",
    "http://[fd12:3456::1]/api",
  ])("判违规：%s", (url) => {
    const violations = checkFileComments("src/sample.ts", `// ${url}\nexport const x = 1;\n`);
    expect(violations).toHaveLength(1);
    expectActionableViolation(violations[0], "src/sample.ts", 1);
  });

  it.each([
    "https://vitest.dev/guide/",
    "https://github.com/vitest-dev/vitest",
    "https://myexample.com/doc",
    "https://example.company/doc",
    "https://test-service.dev/doc",
    "https://notlocalhost.dev/doc",
    "http://172.15.255.254/",
    "http://172.32.0.1/",
    "http://11.0.0.1/",
    "http://192.169.1.1/",
    "http://169.255.1.1/",
    "http://[2001:db8::1]/",
  ])("继续放行：%s", (url) => {
    const violations = checkFileComments("src/real.ts", `// ${url}\nexport const x = 1;\n`);
    expect(violations).toEqual([]);
  });

  it("混合场景：同一连续注释段同时含示例网址与真外部网址时仍整段放行", () => {
    const code = [
      "// https://example.com/a",
      "// https://vitest.dev/guide/",
      "export const x = 1;",
      "",
    ].join("\n");
    expect(checkFileComments("src/mixed.ts", code)).toEqual([]);
  });
});
