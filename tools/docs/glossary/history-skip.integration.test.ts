import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const CHECK_GLOSSARY_CLI = join(REPO_ROOT, "tools/docs/glossary/check-glossary.ts");
const WORK_PREFIX = join(tmpdir(), "orca-glossary-base-");
const ZERO_SHA = "0".repeat(40);
const SAMPLE_BEFORE_SHA = "d".repeat(40);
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

afterEach(async () => {
  for (const dir of tempRoots.splice(0)) {
    if (dir.startsWith(WORK_PREFIX)) await rm(dir, { recursive: true, force: true });
  }
});

function buildCleanGitEnv(rootDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, val] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_")) env[key] = val;
  }
  env["GIT_CONFIG_GLOBAL"] = join(rootDir, "gitconfig");
  env["GIT_CONFIG_NOSYSTEM"] = "1";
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
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(repoDir, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, text, "utf8");
  }
}

async function commitAndAdvanceOriginMain(
  box: GitSandbox,
  files: Readonly<Record<string, string>>,
  msg: string,
): Promise<string> {
  await writeTreeFiles(box.repoDir, files);
  await execGit(box, ["add", "-A"]);
  await execGit(box, ["commit", "-q", "-m", msg]);
  const headSha = await execGit(box, ["rev-parse", "HEAD"]);
  await execGit(box, ["update-ref", "refs/remotes/origin/main", headSha]);
  return headSha;
}

async function initGitSandbox(initialFiles: Readonly<Record<string, string>>): Promise<{
  readonly box: GitSandbox;
  readonly initialSha: string;
}> {
  const rootDir = await mkdtemp(WORK_PREFIX);
  tempRoots.push(rootDir);
  const repoDir = join(rootDir, "repo");
  await mkdir(repoDir, { recursive: true });
  await writeFile(join(rootDir, "gitconfig"), "", "utf8");
  const box: GitSandbox = { rootDir, repoDir, env: buildCleanGitEnv(rootDir) };
  await execGit(box, ["init", "-q", "-b", "main"]);
  await execGit(box, ["config", "user.name", "Glossary Base Test"]);
  await execGit(box, ["config", "user.email", "glossary-base@example.invalid"]);
  await writeTreeFiles(repoDir, initialFiles);
  await execGit(box, ["add", "-A"]);
  await execGit(box, ["commit", "-q", "--allow-empty", "-m", "init"]);
  const initialSha = await execGit(box, ["rev-parse", "HEAD"]);
  await execGit(box, ["update-ref", "refs/remotes/origin/main", initialSha]);
  return { box, initialSha };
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

it("check-glossary.ts --base：空值、全 0 SHA、以 - 开头、重复传入与不存在的提交均非 0 退出且绝不回退到 merge-base", async () => {
  const { box } = await initGitSandbox(INITIAL_HISTORY_FILES);
  expect((await runCheckGlossaryCli(box)).exitCode).toBe(0);

  const invalidCases: readonly (readonly string[])[] = [
    ["--base"],
    ["--base", ""],
    ["--base="],
    ["--base", "   "],
    ["--base", ZERO_SHA],
    [`--base=${ZERO_SHA}`],
    ["--base", "-n"],
    ["--base=--help"],
    ["--base", "HEAD", "--base", "HEAD"],
    ["--base", "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"],
    ["--unknown-flag"],
  ];
  for (const args of invalidCases) {
    const res = await runCheckGlossaryCli(box, args);
    expect(res.exitCode, `参数 ${JSON.stringify(args)} 应非 0 退出`).not.toBe(0);
    expect(res.stderr.trim().length, `参数 ${JSON.stringify(args)} 应输出错误说明`).toBeGreaterThan(0);
  }
});

it("check-glossary.ts --base：模拟 push 到 main（HEAD === origin/main）时传入 before SHA 精准拦下新决定与新 ADR 行并跳过历史行", async () => {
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
    "fix pushed docs on main",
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
  await writeFile(join(binDir, "pnpm"), FAKE_PNPM_SCRIPT, "utf8");
  await chmod(join(binDir, "pnpm"), 0o755);
  await writeFile(logPath, "", "utf8");
  await writeFile(scriptPath, runScript, "utf8");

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
  const workflow = CiWorkflowSchema.parse(parseYaml(await readFile(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8")));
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
  expect(await invokeGlossaryCiStep(runScript, "push", "refs/heads/main", SAMPLE_BEFORE_SHA)).toEqual([SAMPLE_BEFORE_SHA]);
  expect(await invokeGlossaryCiStep(runScript, "push", "refs/heads/feat/727", SAMPLE_BEFORE_SHA)).toEqual([null]);
  expect(await invokeGlossaryCiStep(runScript, "pull_request", "refs/pull/730/merge", ZERO_SHA)).toEqual([null]);
});
