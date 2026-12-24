// #495 验收预写（功能工单 #493 的小单）：临时目录经过符号链接时，边界检查和几处测试误报。
// 第 2 条：TMPDIR 指到符号链接目录时，单子表里的测试文件全绿（改之前会红）。
//   做法：一个文件起一次子 vitest（直接 node vitest.mjs run，用仓库自己的 vitest 配置，不经 pnpm），
//   TMPDIR 指到本测试 mkdtemp 建的目录里的一个符号链接（链到同一目录里的真目录），只看 JSON 报告里这个文件的结果：
//   文件在报告里、至少跑了一条、每条都是 passed（失败、跳过、待写的都不算绿），子进程退出码 0。
//   表里的 tools/testing/apps-tree/apps-layout.acceptance.e2e.test.ts 不在这里跑：它单独跑就要 10 秒上下（七次整仓副本加整仓检查），
//   放进一次子 vitest 会在 CI 忙时顶到 e2e 每条 20 秒的上限；改之前它在 Linux 的符号链接 TMPDIR 下本来就绿。判的时候手工跑它。
//   平常的 Linux 跑法（不改 TMPDIR）照旧绿，由整套测试本身管，这里不重跑。
//   表里的 layout.opening 不含「真仓库整仓 check:layout + check:deps」那一条（#1743 删的重复项）：它查真仓库、跟符号链接 TMPDIR 无关，
//   单独就要好几秒，别放回去；同样的检查在 layout.packages 和 tools-tree/tools-layout 两个验收测试里。
// 其余几条不在本文件：第 1 条（Mac 上全绿）在 Mac 上跑表里的文件；第 3 条（改回去会红）判的时候把修好的地方改回去看；
// 第 4 条（不放宽、条数不减、不硬替换前缀）判的时候看差异；第 5 条看 pnpm run check 和 CI。
// 安全：子 vitest 的环境照搬本进程（测试运行器已隔离过的 HOME、XDG 目录），只去掉 VITEST* 变量、只换 TMPDIR；
// 子进程超时直接杀掉；删目录只删 mkdtemp 返回、前缀核对过的路径。
import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseJson } from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const VITEST_CLI = join(REPO, "node_modules", "vitest", "vitest.mjs");
const WORK_PREFIX = join(tmpdir(), "orca-495-tmpdir-link-");
const CHILD_TIMEOUT_MS = 18_000;

/** 单子表里的文件，去掉 apps-layout（见文件头）。 */
const TABLE_FILES = [
  "tools/layout/layout.allowed-names.acceptance.e2e.test.ts",
  "tools/quality/deps/deps.integration.test.ts",
  "tools/layout/layout.opening.acceptance.e2e.test.ts",
  "tools/layout/layout.test-dirs.acceptance.e2e.test.ts",
  "tools/testing/boundary-rules/check-deps.acceptance.integration.test.ts",
  "tools/eslint-rules/test-rules/test-rules.guards.integration.test.ts",
  "packages/leak-scan/src/conversation/owner-quote-cache.test.ts",
] as const;

const ReportSchema = z.object({
  testResults: z.array(z.object({
    name: z.string(),
    status: z.string(),
    message: z.string().optional(),
    assertionResults: z.array(z.object({
      fullName: z.string(),
      status: z.string(),
      failureMessages: z.array(z.string()).optional(),
    })),
  })),
});
type FileResult = z.infer<typeof ReportSchema>["testResults"][number];

const workDirs: string[] = [];

afterEach(async () => {
  for (const dir of workDirs.splice(0)) {
    if (dir.startsWith(WORK_PREFIX)) await rm(dir, { recursive: true, force: true });
  }
});

interface LinkedTmp {
  readonly link: string;
  readonly report: string;
}

/** work/real 是真目录，work/link 是指向它的符号链接；报告写在 work/ 下、不经过链接。 */
async function makeLinkedTmp(): Promise<LinkedTmp> {
  const work = await mkdtemp(WORK_PREFIX);
  workDirs.push(work);
  const real = join(work, "real");
  const link = join(work, "link");
  await mkdir(real);
  await symlink(real, link, "dir");
  if (!(await lstat(link)).isSymbolicLink() || realpathSync(link) === link) {
    throw new Error(`没建成符号链接临时目录：${link}`);
  }
  return { link, report: join(work, "report.json") };
}

function childEnv(tmpLink: string): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST")));
  return { ...inherited, TMPDIR: tmpLink };
}

interface ChildRun {
  readonly code: number | null;
  readonly timedOut: boolean;
  readonly output: string;
}

function runChildVitest(file: string, tmp: LinkedTmp): Promise<ChildRun> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [VITEST_CLI, "run", "--root", REPO, "--reporter=json", `--outputFile=${tmp.report}`, file], {
      cwd: REPO,
      env: childEnv(tmp.link),
      stdio: ["ignore", "pipe", "pipe"],
      timeout: CHILD_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    let output = "";
    child.stdout.on("data", (c: Buffer) => { output += c.toString("utf8"); });
    child.stderr.on("data", (c: Buffer) => { output += c.toString("utf8"); });
    child.once("error", fail);
    child.once("close", (code, signal) => { done({ code, timedOut: signal === "SIGKILL", output }); });
  });
}

function excerpt(text: string, lines = 6): string {
  return text.split("\n").filter((line) => line.trim() !== "").slice(0, lines).join("\n").slice(0, 1_500);
}

function fileProblems(file: string, run: ChildRun, result: FileResult | undefined): string[] {
  if (run.timedOut) return [`子 vitest 跑 ${file} 超过 ${String(CHILD_TIMEOUT_MS / 1000)} 秒被杀`];
  if (result === undefined) return [`JSON 报告里没有 ${file}`];
  const problems: string[] = [];
  if (result.assertionResults.length === 0) problems.push(`${file} 一条测试都没跑`);
  for (const test of result.assertionResults) {
    if (test.status !== "passed") problems.push(`${test.status}: ${test.fullName}`);
  }
  if (result.status !== "passed") problems.push(`文件状态 ${result.status}`);
  if (run.code !== 0) problems.push(`子 vitest 退出码 ${String(run.code)}`);
  return problems;
}

function failureDetail(run: ChildRun, result: FileResult | undefined): string {
  const parts = [result?.message ?? ""];
  for (const test of result?.assertionResults ?? []) {
    const first = test.failureMessages?.[0];
    if (first !== undefined) parts.push(`--- ${test.fullName}\n${excerpt(first)}`);
  }
  if (result === undefined) parts.push(excerpt(run.output, 40));
  return parts.filter((part) => part !== "").join("\n");
}

async function readFileResult(file: string, report: string): Promise<FileResult | undefined> {
  if (!existsSync(report)) return undefined;
  const absolute = join(REPO, file);
  return parseJson(await readFile(report, "utf8"), ReportSchema).testResults.find((entry) => entry.name === absolute || entry.name.endsWith(`/${file}`));
}

describe("#495 第 2 条：TMPDIR 指到符号链接目录时，单子表里的文件全绿", () => {
  it.each(TABLE_FILES)("#495 第 2 条：TMPDIR 指到符号链接目录，%s 全绿（每条 passed、不跳过）", async (file) => {
    const tmp = await makeLinkedTmp();
    const run = await runChildVitest(file, tmp);
    const result = await readFileResult(file, tmp.report);
    expect(fileProblems(file, run, result), failureDetail(run, result)).toEqual([]);
  });
});
