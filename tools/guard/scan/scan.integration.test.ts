import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { findRealGitBinary } from "../../check-git-push.ts";
import { runRealGit } from "../../testing/fixtures/guard-runner.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const SOLE_GITLEAKS_RUNNER = "packages/leak-scan/src/leak-guard/gitleaks-runner.ts";
const TS_DIRECT_SPAWN_RE =
  /\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync)\s*\(\s*[^,)]*gitleaks/i;
const SHELL_SCAN_RE =
  /(?:^|[\s"'=/])gitleaks["']?\s+(?:--?[A-Za-z0-9-]+(?:=\S+)?\s+)*(git|stdin|dir|detect|protect)\b/;

interface RepoFileEntry {
  readonly path: string;
  readonly content: string;
}

function checkSoleRunnerFile(content: string): readonly string[] {
  const issues: string[] = [];
  if (!content.includes("--ignore-gitleaks-allow")) {
    issues.push(`${SOLE_GITLEAKS_RUNNER} 缺少 --ignore-gitleaks-allow`);
  }
  if (/subcommand:\s*"git"/.test(content)) {
    issues.push(
      `${SOLE_GITLEAKS_RUNNER} 不得再调用 gitleaks git（应改用 git 提取 + gitleaks stdin）`,
    );
  }
  return issues;
}

function checkShellFile(file: RepoFileEntry): readonly string[] {
  const issues: string[] = [];
  const joined = file.content.replace(/\\\r?\n/g, " ");
  for (const [idx, rawLine] of joined.split(/\r?\n/).entries()) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    if (SHELL_SCAN_RE.test(trimmed)) {
      issues.push(
        `${file.path}:${String(idx + 1)} 直接调用了 gitleaks 扫描，请统一经 tools/guard-shared.ts`,
      );
    }
  }
  return issues;
}

function findDirectGitleaksScanViolations(
  files: readonly RepoFileEntry[],
): readonly string[] {
  const violations: string[] = [];
  for (const file of files) {
    if (file.path.endsWith(".md") || file.path.endsWith(".test.ts")) continue;
    if (file.path === SOLE_GITLEAKS_RUNNER) {
      violations.push(...checkSoleRunnerFile(file.content));
      continue;
    }
    if (file.path.endsWith(".ts")) {
      if (TS_DIRECT_SPAWN_RE.test(file.content)) {
        violations.push(
          `${file.path} 直接调用了 gitleaks，请统一经 @orca-board/leak-scan`,
        );
      }
      continue;
    }
    violations.push(...checkShellFile(file));
  }
  return violations;
}

it("检查函数能识别违规的 TS 直接调用和 shell/工作流直接调用，同时放行非扫描命令", () => {
  const bad = findDirectGitleaksScanViolations([
    { path: SOLE_GITLEAKS_RUNNER, content: 'const args = ["stdin"];' },
    { path: "tools/other.ts", content: 'spawn("gitleaks", ["stdin"]);' },
    { path: ".githooks/pre-commit", content: "gitleaks git --staged ." },
    {
      path: ".github/workflows/extra.yml",
      content: '  run: "$RUNNER_TEMP/bin/gitleaks" dir --redact .',
    },
    { path: "tools/install-gitleaks.sh", content: '"$dest/gitleaks" version' },
    { path: "docs/note.md", content: "gitleaks git --redact ." },
  ]);
  expect(bad).toHaveLength(4);
  expect(bad.join("\n")).toContain(SOLE_GITLEAKS_RUNNER);
  expect(bad.join("\n")).toContain("tools/other.ts");
  expect(bad.join("\n")).toContain(".githooks/pre-commit");
  expect(bad.join("\n")).toContain(".github/workflows/extra.yml");
  expect(bad.join("\n")).not.toContain("install-gitleaks.sh");
  expect(bad.join("\n")).not.toContain("docs/note.md");
});

it("仓库全部跟踪与新增源码文件都统一经唯一入口调用 gitleaks", async () => {
  const realGit = await findRealGitBinary({ env: process.env });
  if (realGit === null) throw new Error("未找到真 git");
  const listFiles = async (...args: readonly string[]): Promise<readonly string[]> =>
    (await runRealGit(realGit, REPO_ROOT, ["ls-files", ...args], { PATH: process.env["PATH"] })).split("\n");
  const [listed, deleted] = await Promise.all([
    listFiles("--cached", "--others", "--exclude-standard"),
    listFiles("--deleted"),
  ]);
  const files = await Promise.all(
    listed
      .filter((p) => p.length > 0 && !deleted.includes(p) && !p.endsWith(".md") && !p.endsWith(".test.ts"))
      .map(async (path) => ({ path, content: await readFile(join(REPO_ROOT, path), "utf8") })),
  );
  expect(files.map((f) => f.path)).toContain(SOLE_GITLEAKS_RUNNER);
  expect(findDirectGitleaksScanViolations(files)).toEqual([]);
});
