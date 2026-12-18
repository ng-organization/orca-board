import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, afterEach, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const CHECK_GLOSSARY_CLI = join(REPO_ROOT, "tools/docs/glossary/check-glossary.ts");
const WORK_PREFIX = join(tmpdir(), "orca-glossary-base-");
const ZERO_SHA = "0".repeat(40);
const SAMPLE_BEFORE_SHA = "d".repeat(40);
const MISSING_COMMIT_SHA = "deadbeef".repeat(5);
const TEST_GIT_USER_NAME = "Glossary Base Test";
const TEST_GIT_USER_EMAIL = "glossary-base@example.invalid";
const FAKE_PNPM_SCRIPT =
  "#!/usr/bin/env bash\n{ printf '%s\\x1f' \"$@\"; printf '\\x1e'; } >> \"$FAKE_PNPM_LOG\"\n";
const GLOSSARY_FIXTURE = "# 词汇表\n\n## 在哪看、在哪跑\n\n**置顶**：\n把常看的对话排在看板最上面。\n_别说_：钉住\n";
const INITIAL_HISTORY_FILES: Readonly<Record<string, string>> = {
  "GLOSSARY.md": GLOSSARY_FIXTURE,
  "README.md": "# 看板说明\n",
  "docs/decisions.md": "# 已定的事\n\n1. 2026-12-14：任何对话都能手动钉住，钉住的排在最上面。\n",
  "docs/adr/0001-history.md": "# ADR 0001：历史记录\n\n- 旧约定：加测试把边界钉住，防止回归。\n",
};

interface CmdResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface GitSandbox {
  readonly rootDir: string;
  readonly repoDir: string;
  readonly env: NodeJS.ProcessEnv;
}

const tempRoots: string[] = [];
const readonlyRoots: string[] = [];
let readonlySandboxPromise: Promise<GitSandbox> | null = null;

async function removeWorkDirs(dirs: string[]): Promise<void> {
  await Promise.all(
    dirs.splice(0).filter((d) => d.startsWith(WORK_PREFIX)).map((d) => rm(d, { recursive: true, force: true })),
  );
}

afterEach(async () => {
  await removeWorkDirs(tempRoots);
});

afterAll(async () => {
  readonlySandboxPromise = null;
  await removeWorkDirs(readonlyRoots);
});

function buildCleanGitEnv(rootDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, val] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_") && key !== "XDG_CONFIG_HOME" && key !== "EDITOR" && key !== "VISUAL") {
      env[key] = val;
    }
  }
  env["HOME"] = rootDir;
  env["GIT_CONFIG_NOSYSTEM"] = "1";
  env["GIT_AUTHOR_NAME"] = TEST_GIT_USER_NAME;
  env["GIT_AUTHOR_EMAIL"] = TEST_GIT_USER_EMAIL;
  env["GIT_COMMITTER_NAME"] = TEST_GIT_USER_NAME;
  env["GIT_COMMITTER_EMAIL"] = TEST_GIT_USER_EMAIL;
  return env;
}

function execProcess(
  cmd: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<CmdResult> {
  return new Promise((resolveDone, rejectDone) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", rejectDone);
    child.on("close", (code) => {
      resolveDone({
        exitCode: code ?? 1,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
  });
}

async function execGit(box: GitSandbox, args: readonly string[]): Promise<string> {
  const res = await execProcess("git", args, box.repoDir, box.env);
  if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

async function writeTreeFiles(repoDir: string, files: Readonly<Record<string, string>>): Promise<void> {
  await Promise.all(
    Object.entries(files).map(async ([rel, text]) => {
      const abs = join(repoDir, rel);
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, text, "utf8");
    }),
  );
}

async function commitAndAdvanceOriginMain(
  box: GitSandbox,
  files: Readonly<Record<string, string>>,
  msg: string,
): Promise<void> {
  await writeTreeFiles(box.repoDir, files);
  await execGit(box, ["add", "-A"]);
  await execGit(box, ["commit", "-q", "-m", msg]);
  await execGit(box, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
}

async function initGitSandbox(
  initialFiles: Readonly<Record<string, string>>,
  cleanupPool: string[] = tempRoots,
): Promise<{ readonly box: GitSandbox; readonly initialSha: string }> {
  const rootDir = await mkdtemp(WORK_PREFIX);
  cleanupPool.push(rootDir);
  const repoDir = join(rootDir, "repo");
  await mkdir(repoDir, { recursive: true });
  const box: GitSandbox = { rootDir, repoDir, env: buildCleanGitEnv(rootDir) };
  await execGit(box, ["init", "-q", "-b", "main"]);
  await writeTreeFiles(repoDir, initialFiles);
  await execGit(box, ["add", "-A"]);
  await execGit(box, ["commit", "-q", "--allow-empty", "-m", "init"]);
  const initialSha = await execGit(box, ["rev-parse", "HEAD"]);
  await execGit(box, ["update-ref", "refs/remotes/origin/main", initialSha]);
  return { box, initialSha };
}

function getReadonlyHistorySandbox(): Promise<GitSandbox> {
  readonlySandboxPromise ??= initGitSandbox(INITIAL_HISTORY_FILES, readonlyRoots)
    .then(({ box }) => box)
    .catch((err: unknown) => {
      readonlySandboxPromise = null;
      throw err;
    });
  return readonlySandboxPromise;
}

function runCheckGlossaryCli(box: GitSandbox, cliArgs: readonly string[] = []): Promise<CmdResult> {
  return execProcess(process.execPath, [CHECK_GLOSSARY_CLI, ...cliArgs], box.repoDir, box.env);
}

function collectViolationLocations(stderr: string): readonly string[] {
  return stderr
    .split(/\r?\n/u)
    .map((line) => /^([^:\s][^:]*:\d+):\d+: /u.exec(line)?.[1])
    .filter((loc): loc is string => loc !== undefined);
}

it("check-glossary.ts CLI：未知参数、缺值与重复 --base 在有效仓库中均非 0 退出并输出错误说明", async () => {
  const box = await getReadonlyHistorySandbox();
  const invalidArgGroups = [["--unknown-flag"], ["--base"], ["--base", "HEAD", "--base", "HEAD"]] as const;
  const results = await Promise.all(invalidArgGroups.map((args) => runCheckGlossaryCli(box, args)));
  for (const [idx, res] of results.entries()) {
    const label = JSON.stringify(invalidArgGroups[idx]);
    expect(res.exitCode, `参数 ${label} 应非 0 退出`).not.toBe(0);
    expect(res.stderr.trim().length, `参数 ${label} 应输出错误说明`).toBeGreaterThan(0);
  }
});

it("check-glossary.ts --base：非法基准值（空值、全 0 SHA、以 - 开头）非 0 退出且绝不回退到 merge-base", async () => {
  const box = await getReadonlyHistorySandbox();
  const [emptyRun, zeroShaRun, dashRun] = await Promise.all([
    runCheckGlossaryCli(box, ["--base="]),
    runCheckGlossaryCli(box, ["--base", ZERO_SHA]),
    runCheckGlossaryCli(box, ["--base", "-n"]),
  ]);
  expect(emptyRun.exitCode).not.toBe(0);
  expect(emptyRun.stderr).toContain("拒绝回退到 merge-base");
  expect(zeroShaRun.exitCode).not.toBe(0);
  expect(zeroShaRun.stderr).toContain("拒绝回退到 merge-base");
  expect(dashRun.exitCode).not.toBe(0);
  expect(dashRun.stderr).toContain('不能以 "-" 开头');
});

it("check-glossary.ts --base：默认 merge-base 可通过时，传入不存在的提交 SHA 非 0 退出且绝不回退到 merge-base", async () => {
  const box = await getReadonlyHistorySandbox();
  const [defaultRun, missingShaRun] = await Promise.all([
    runCheckGlossaryCli(box),
    runCheckGlossaryCli(box, ["--base", MISSING_COMMIT_SHA]),
  ]);
  expect(defaultRun.exitCode).toBe(0);
  expect(missingShaRun.exitCode).not.toBe(0);
  expect(missingShaRun.stderr).toContain("拒绝回退到 merge-base");
});

it("check-glossary.ts --base：push 到 main（HEAD === origin/main）传入 --base <beforeSha> 精准拦下新增决定与 ADR 违规行", async () => {
  const { box, initialSha: beforeSha } = await initGitSandbox(INITIAL_HISTORY_FILES);
  await commitAndAdvanceOriginMain(
    box,
    {
      "docs/decisions.md": [
        "# 已定的事",
        "",
        "1. （「钉住」已被第 2 条改写）2026-12-14：任何对话都能手动钉住，钉住的排在最上面。",
        "2. 2026-12-18：本次主干推送新增决定误用了钉住。",
        "",
      ].join("\n"),
      "docs/adr/0001-history.md":
        "# ADR 0001：历史记录\n\n- 旧约定：加测试把边界钉住，防止回归。\n- 本次主干推送新增 ADR 行误用了钉住。\n",
      "docs/adr/0002-pushed.md": "# ADR 0002\n\n本次主干推送新建 ADR 误用了钉住。\n",
    },
    "push bad docs to main",
  );
  const badRun = await runCheckGlossaryCli(box, ["--base", beforeSha]);
  expect(badRun.exitCode).not.toBe(0);
  expect(collectViolationLocations(badRun.stderr)).toEqual([
    "docs/adr/0001-history.md:4",
    "docs/adr/0002-pushed.md:3",
    "docs/decisions.md:4",
  ]);
});

it("check-glossary.ts --base：push 到 main（HEAD === origin/main）传入 --base=<beforeSha> 在新决定与 ADR 合规时 0 退出", async () => {
  const { box, initialSha: beforeSha } = await initGitSandbox(INITIAL_HISTORY_FILES);
  await commitAndAdvanceOriginMain(
    box,
    {
      "docs/decisions.md": [
        "# 已定的事",
        "",
        "1. （「钉住」已被第 2 条改写）2026-12-14：任何对话都能手动钉住，钉住的排在最上面。",
        "2. 2026-12-18：看板界面里「~~钉住~~」一律改叫「置顶」。",
        "",
      ].join("\n"),
      "docs/adr/0001-history.md":
        "# ADR 0001：历史记录\n\n- 旧约定：加测试把边界钉住，防止回归。\n- 新增补充：看板界面一律叫置顶。\n",
      "docs/adr/0002-pushed.md": "# ADR 0002\n\n看板界面统一叫置顶。\n",
    },
    "push valid docs to main",
  );
  const fixedRun = await runCheckGlossaryCli(box, [`--base=${beforeSha}`]);
  expect({ exitCode: fixedRun.exitCode, stderr: fixedRun.stderr.trim() }).toEqual({ exitCode: 0, stderr: "" });
});

const CiStepSchema = z.object({
  name: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  run: z.string().optional(),
});
const CiWorkflowSchema = z.object({
  jobs: z.record(z.string(), z.object({ steps: z.array(CiStepSchema) })),
});

async function invokeGlossaryCiStep(
  runScript: string,
  eventName: string,
  gitRef: string,
  pushBeforeSha: string,
): Promise<readonly (string | null)[]> {
  const workDir = await mkdtemp(WORK_PREFIX);
  tempRoots.push(workDir);
  const binDir = join(workDir, "bin");
  const logPath = join(workDir, "pnpm.log");
  const scriptPath = join(workDir, "step.sh");
  await mkdir(binDir, { recursive: true });
  await Promise.all([
    writeFile(join(binDir, "pnpm"), FAKE_PNPM_SCRIPT, "utf8"),
    writeFile(logPath, "", "utf8"),
    writeFile(scriptPath, runScript, "utf8"),
  ]);
  await chmod(join(binDir, "pnpm"), 0o755);

  const res = await execProcess("bash", ["--noprofile", "--norc", "-eo", "pipefail", scriptPath], workDir, {
    PATH: `${binDir}:${process.env["PATH"] ?? ""}`,
    HOME: workDir,
    FAKE_PNPM_LOG: logPath,
    EVENT_NAME: eventName,
    GIT_REF: gitRef,
    PUSH_BEFORE_SHA: pushBeforeSha,
  });
  expect(res.exitCode, `ci.yml 步骤执行失败：${res.stderr}`).toBe(0);

  return (await readFile(logPath, "utf8"))
    .split("\x1e")
    .filter((entry) => entry.length > 0)
    .map((entry) => entry.split("\x1f").slice(0, -1))
    .filter((args) => args.includes("check:glossary"))
    .map((args) => {
      const tail = args.slice(args.indexOf("check:glossary") + 1).filter((a) => a !== "--");
      const flagIdx = tail.indexOf("--base");
      if (flagIdx >= 0) return tail[flagIdx + 1] ?? "";
      const inline = tail.find((a) => a.startsWith("--base="));
      return inline === undefined ? null : inline.slice("--base=".length);
    });
}

it(".github/workflows/ci.yml：Check glossary forbidden terms 在 push 到 refs/heads/main 时传 --base $PUSH_BEFORE_SHA，其余事件不传 --base", async () => {
  const workflow = CiWorkflowSchema.parse(
    parseYaml(await readFile(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8")),
  );
  const steps = Object.values(workflow.jobs)
    .flatMap((job) => job.steps)
    .filter((candidate) => (candidate.run ?? "").includes("check:glossary"));
  expect(steps).toHaveLength(1);
  const step = steps[0];
  expect(step?.name).toBe("Check glossary forbidden terms");
  expect(step?.run ?? "").not.toContain("${{");
  expect(step?.env?.["EVENT_NAME"]).toContain("github.event_name");
  expect(step?.env?.["GIT_REF"]).toContain("github.ref");
  expect(step?.env?.["PUSH_BEFORE_SHA"]).toContain("github.event.before");

  const runScript = step?.run ?? "";
  const [mainPushBases, branchPushBases, prBases] = await Promise.all([
    invokeGlossaryCiStep(runScript, "push", "refs/heads/main", SAMPLE_BEFORE_SHA),
    invokeGlossaryCiStep(runScript, "push", "refs/heads/feat/727", SAMPLE_BEFORE_SHA),
    invokeGlossaryCiStep(runScript, "pull_request", "refs/pull/730/merge", ZERO_SHA),
  ]);
  expect(mainPushBases).toEqual([SAMPLE_BEFORE_SHA]);
  expect(branchPushBases).toEqual([null]);
  expect(prBases).toEqual([null]);
});
