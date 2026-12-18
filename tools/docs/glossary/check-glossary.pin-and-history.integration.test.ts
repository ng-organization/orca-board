import { spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const CHECK_GLOSSARY_CLI = join(REPO_ROOT, "tools/docs/glossary/check-glossary.ts");
const WORK_PREFIX = join(tmpdir(), "orca-glossary-727-");
const UI_V2_FILES = [
  "docs/design/ui-v2/README.md",
  "docs/design/ui-v2/more-pages.html",
  "docs/design/ui-v2/screens.html",
] as const;

const HISTORY_GLOSSARY = [
  "# 词汇表",
  "",
  "## 在哪看、在哪跑",
  "",
  "**置顶**：",
  "把常看的对话排在看板最上面。",
  "_别说_：钉住",
  "",
].join("\n");

const BASE_DECISIONS = [
  "# 已定的事",
  "",
  "1. 2026-12-14：任何对话都能手动钉住，钉住的排在最上面。",
  "",
].join("\n");

const BASE_ADR = [
  "# ADR 0001：历史记录",
  "",
  "- 旧约定：加测试把边界钉住，防止回归。",
  "",
].join("\n");

interface RunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface TempGitRepo {
  readonly workDir: string;
  readonly repoDir: string;
  readonly env: NodeJS.ProcessEnv;
}

const createdWorkDirs: string[] = [];

afterEach(async () => {
  for (const dir of createdWorkDirs.splice(0)) {
    if (dir.startsWith(WORK_PREFIX)) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function createIsolatedEnv(workDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_")) {
      env[key] = value;
    }
  }
  env["GIT_CONFIG_GLOBAL"] = join(workDir, "empty-gitconfig");
  env["GIT_CONFIG_NOSYSTEM"] = "1";
  return env;
}

function runCommand(
  command: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<RunResult> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });
    child.on("error", rejectRun);
    child.on("close", (code) => {
      resolveRun({
        exitCode: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

async function runGit(repo: TempGitRepo, args: readonly string[]): Promise<string> {
  const result = await runCommand("git", args, repo.repoDir, repo.env);
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} 失败（exit=${String(result.exitCode)}）：${result.stderr}`);
  }
  return result.stdout.trim();
}

async function writeRepoFiles(
  repoDir: string,
  files: Readonly<Record<string, string>>,
): Promise<void> {
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = join(repoDir, relPath);
    await mkdir(dirname(fullPath), { recursive: true });
    await writeFile(fullPath, content, "utf8");
  }
}

async function createTempGitRepo(
  baseFiles: Readonly<Record<string, string>>,
): Promise<TempGitRepo> {
  const workDir = await mkdtemp(WORK_PREFIX);
  createdWorkDirs.push(workDir);
  const repoDir = join(workDir, "repo");
  await mkdir(repoDir, { recursive: true });
  await writeFile(join(workDir, "empty-gitconfig"), "", "utf8");
  const repo: TempGitRepo = { workDir, repoDir, env: createIsolatedEnv(workDir) };
  await runGit(repo, ["init", "-q", "-b", "main"]);
  await runGit(repo, ["config", "user.name", "Glossary Test"]);
  await runGit(repo, ["config", "user.email", "glossary-test@example.invalid"]);
  await writeRepoFiles(repoDir, baseFiles);
  await runGit(repo, ["add", "-A"]);
  await runGit(repo, ["commit", "-q", "--allow-empty", "-m", "base"]);
  const baseSha = await runGit(repo, ["rev-parse", "HEAD"]);
  await runGit(repo, ["update-ref", "refs/remotes/origin/main", baseSha]);
  return repo;
}

async function commitFiles(
  repo: TempGitRepo,
  files: Readonly<Record<string, string>>,
  message: string,
): Promise<void> {
  await writeRepoFiles(repo.repoDir, files);
  await runGit(repo, ["add", "-A"]);
  await runGit(repo, ["commit", "-q", "-m", message]);
}

function runGlossaryCli(repo: TempGitRepo): Promise<RunResult> {
  return runCommand(process.execPath, [CHECK_GLOSSARY_CLI], repo.repoDir, repo.env);
}

function parseViolationLines(stderr: string): readonly string[] {
  return stderr
    .split(/\r?\n/u)
    .filter((line) => /^[^:\s][^:]*:\d+:\d+: /u.test(line));
}

it("#727 标准 2：真实 GLOSSARY.md 的「正式词：置顶、别说：钉住」规则对产品词典生效", async () => {
  const repo = await createTempGitRepo({});
  await copyFile(join(REPO_ROOT, "GLOSSARY.md"), join(repo.repoDir, "GLOSSARY.md"));
  await commitFiles(
    repo,
    {
      "packages/i18n/zh-CN/sample.ts": 'export const sample = { pin: "钉住这条对话" } as const;\n',
    },
    "add dict with avoid word",
  );

  const failed = await runGlossaryCli(repo);
  expect(failed.exitCode).not.toBe(0);
  expect(failed.stderr).toContain("packages/i18n/zh-CN/sample.ts");
  expect(failed.stderr).toContain("钉住");
  expect(failed.stderr).toContain("置顶");

  await commitFiles(
    repo,
    {
      "packages/i18n/zh-CN/sample.ts": 'export const sample = { pin: "置顶这条对话" } as const;\n',
    },
    "replace avoid word with formal word",
  );

  const passed = await runGlossaryCli(repo);
  expect({ exitCode: passed.exitCode, stderr: passed.stderr.trim() }).toEqual({
    exitCode: 0,
    stderr: "",
  });
});

it("#727 标准 3A：旧 decisions 条目（含改写标注）与旧 ADR 行跳过「别说」，新增条目用正式词与删除线通过", async () => {
  const repo = await createTempGitRepo({
    "GLOSSARY.md": HISTORY_GLOSSARY,
    "docs/decisions.md": BASE_DECISIONS,
    "docs/adr/0001-history.md": BASE_ADR,
  });

  await commitFiles(
    repo,
    {
      "docs/decisions.md": [
        "# 已定的事",
        "",
        "1. （「钉住」已被第 2 条改写）2026-12-14：任何对话都能手动钉住，钉住的排在最上面。",
        "2. 2026-12-18：看板界面里「~~钉住~~」一律改叫「置顶」。",
        "",
      ].join("\n"),
    },
    "add decision 2 with formal word and strikethrough",
  );

  const result = await runGlossaryCli(repo);
  expect({ exitCode: result.exitCode, stderr: result.stderr.trim() }).toEqual({
    exitCode: 0,
    stderr: "",
  });
});

it("#727 标准 3B：docs/decisions.md 新增条目直接写「钉住」照常报错，不报旧条目与旧 ADR", async () => {
  const repo = await createTempGitRepo({
    "GLOSSARY.md": HISTORY_GLOSSARY,
    "docs/decisions.md": BASE_DECISIONS,
    "docs/adr/0001-history.md": BASE_ADR,
  });

  await commitFiles(
    repo,
    {
      "docs/decisions.md": [
        "# 已定的事",
        "",
        "1. 2026-12-14：任何对话都能手动钉住，钉住的排在最上面。",
        "2. 2026-12-18：新增条目误用了钉住。",
        "",
      ].join("\n"),
    },
    "add decision 2 using avoid word",
  );

  const result = await runGlossaryCli(repo);
  const violations = parseViolationLines(result.stderr);
  expect(result.exitCode).not.toBe(0);
  expect(violations.some((line) => line.startsWith("docs/decisions.md:4:") && line.includes("钉住") && line.includes("置顶"))).toBe(true);
  expect(violations.some((line) => line.startsWith("docs/decisions.md:3:"))).toBe(false);
  expect(violations.some((line) => line.startsWith("docs/adr/0001-history.md:"))).toBe(false);
});

it("#727 标准 3C：docs/adr/ 新增文件与旧 ADR 新增行写「钉住」照常报错，不报旧 ADR 历史行", async () => {
  const repo = await createTempGitRepo({
    "GLOSSARY.md": HISTORY_GLOSSARY,
    "docs/decisions.md": BASE_DECISIONS,
    "docs/adr/0001-history.md": BASE_ADR,
  });

  await commitFiles(
    repo,
    {
      "docs/adr/0002-new.md": [
        "# ADR 0002：新决定",
        "",
        "新增 ADR 文件里误用了钉住。",
        "",
      ].join("\n"),
      "docs/adr/0001-history.md": [
        "# ADR 0001：历史记录",
        "",
        "- 旧约定：加测试把边界钉住，防止回归。",
        "- 新增补充：旧 ADR 新增行误用了钉住。",
        "",
      ].join("\n"),
    },
    "add new adr and append avoid line to old adr",
  );

  const result = await runGlossaryCli(repo);
  const violations = parseViolationLines(result.stderr);
  expect(result.exitCode).not.toBe(0);
  expect(violations.some((line) => line.startsWith("docs/adr/0002-new.md:3:") && line.includes("钉住") && line.includes("置顶"))).toBe(true);
  expect(violations.some((line) => line.startsWith("docs/adr/0001-history.md:4:") && line.includes("钉住") && line.includes("置顶"))).toBe(true);
  expect(violations.some((line) => line.startsWith("docs/adr/0001-history.md:3:"))).toBe(false);
  expect(violations.some((line) => line.startsWith("docs/decisions.md:"))).toBe(false);
});

it("#727 标准 4：样子图 docs/design/ui-v2/ 不再残留界面词「钉住」", async () => {
  const filesWithOldWord: string[] = [];
  for (const relPath of UI_V2_FILES) {
    const content = await readFile(join(REPO_ROOT, relPath), "utf8");
    if (content.includes("钉住")) {
      filesWithOldWord.push(relPath);
    }
  }
  expect(filesWithOldWord).toEqual([]);
});
