// #1105 验收测试用：照真实合并队列 ci 日志的样子造假 job 日志。
// 每行带 GitHub 的时间戳前缀，Vitest 输出带 ANSI 颜色转义；FAIL 行覆盖三种常见格式：
// 「FAIL [project] path > test」「FAIL <project> path > test」「FAIL path > test」。
// 另放几处干扰：通过的测试行、成功 job 里的 FAIL 行、汇总 job check 里的 FAIL 行与报错，这些都不该被记账。

const ESC = "\u001b";
const c = (code: number): string => `${ESC}[${String(code)}m`;
const FAIL_BADGE = `${c(41)}${c(1)} FAIL ${c(22)}${c(49)}`;
const SEP = `${c(2)} > ${c(22)}`;

type FailFormat = "bracket-project" | "badge-project" | "no-project";

export interface FailingFile {
  readonly format: FailFormat;
  readonly project: string;
  readonly path: string;
  readonly tests: readonly string[];
}

export interface JobSpec {
  readonly name: string;
  readonly conclusion: "success" | "failure";
  readonly lines: readonly string[];
}

const CHECK_JOB_ERROR_TEXT = "Upstream job";
const CHECK_JOB_FAULT_TEXT = "check summary job is not a test job";

/** 成功 job、汇总 job check、通过的测试里出现的路径与文字：记账结果里一律不该出现。 */
export const NOISE_TEXTS: readonly string[] = [
  "tools/static-success-noise.test.ts",
  "printed by a passing job",
  "tools/check-summary-noise.test.ts",
  "should never be recorded",
  CHECK_JOB_ERROR_TEXT,
  CHECK_JOB_FAULT_TEXT,
  "packages/contract/src/passing-neighbour.test.ts",
];

const projectBadge = (project: string): string => `${c(30)}${c(45)} ${project} ${c(49)}${c(39)}`;

function failLine(file: FailingFile, testName: string): string {
  const tail = `${file.path}${SEP}${testName.split(" > ").join(SEP)}`;
  if (file.format === "bracket-project") return `${FAIL_BADGE} ${c(2)}[${file.project}]${c(22)} ${tail}`;
  if (file.format === "badge-project") return `${FAIL_BADGE} ${projectBadge(file.project)} ${tail}`;
  return `${FAIL_BADGE} ${tail}`;
}

function passLine(project: string, path: string): string {
  return ` ${c(32)}✓${c(39)} ${projectBadge(project)} ${path} ${c(2)}(3 tests)${c(22)}${c(33)} 348${c(2)}ms${c(22)}${c(39)}`;
}

function assertionDetail(path: string): readonly string[] {
  return [
    `${c(31)}${c(1)}AssertionError${c(22)}: expected true to be false // Object.is equality${c(39)}`,
    "",
    `${c(36)} ${c(2)}❯${c(22)} ${path}:${c(2)}165:33${c(22)}${c(39)}`,
    `    ${c(90)}165|${c(39)}         ${c(34)}expect${c(39)}(alive)${c(33)}.${c(39)}${c(34)}toBe${c(39)}(${c(35)}false${c(39)})`,
    "",
  ];
}

const JOB_PREAMBLE: readonly string[] = [
  "Current runner version: '2.330.0'",
  "##[group]Run pnpm install --frozen-lockfile",
  "Lockfile is up to date, resolution step is skipped",
  "##[endgroup]",
];

const PROCESS_FAILED: readonly string[] = [
  "[ELIFECYCLE] Test failed. See above for more details.",
  "##[error]Process completed with exit code 1.",
  "Post job cleanup.",
];

/** 一个 Vitest 测试 job 的失败日志：进度行、Failed Tests 汇总里的 FAIL 行与断言细节、合计行。 */
export function vitestFailureLines(files: readonly FailingFile[]): readonly string[] {
  const failCount = files.reduce((sum, f) => sum + f.tests.length, 0);
  const progress = files.map(
    (f) => ` ${c(31)}❯${c(39)} ${projectBadge(f.project)} ${f.path} ${c(2)}(${String(f.tests.length + 2)} tests | ${c(22)}${c(31)}${String(f.tests.length)} failed${c(39)}${c(2)})${c(22)}`,
  );
  const details = files.flatMap((f) => f.tests.flatMap((t) => [failLine(f, t), ...assertionDetail(f.path)]));
  return [
    ...JOB_PREAMBLE,
    passLine("unit", "packages/contract/src/passing-neighbour.test.ts"),
    ...progress,
    "Error: socket hang up",
    "",
    `${c(31)}⎯⎯⎯⎯⎯⎯⎯${c(39)}${c(1)}${c(41)} Failed Tests ${String(failCount)} ${c(49)}${c(22)}${c(31)}⎯⎯⎯⎯⎯⎯⎯${c(39)}`,
    "",
    ...details,
    `${c(2)} Test Files ${c(22)} ${c(1)}${c(31)}${String(files.length)} failed${c(39)}${c(22)}${c(2)} | ${c(22)}${c(1)}${c(32)}188 passed${c(39)}${c(22)}`,
    "##[error]AssertionError: expected true to be false // Object.is equality",
    ...PROCESS_FAILED,
  ];
}

/** 没有标准 FAIL 文件行的测试 job 失败：清理阶段的未处理异常（真实出现过的 Response has been disposed）。 */
export function disposedResponseLines(): readonly string[] {
  return [
    ...JOB_PREAMBLE,
    passLine("e2e", "apps/server/src/board-seg3.e2e.test.ts"),
    "",
    `${c(31)}${c(1)}${c(7)} Unhandled Errors ${c(27)}${c(22)}${c(39)}`,
    `${c(31)}Vitest caught 1 unhandled error during the test run.${c(39)}`,
    `${c(31)}${c(1)}${c(7)} Unhandled Rejection ${c(27)}${c(22)}${c(39)}`,
    `${c(31)}${c(1)}Error${c(22)}: apiResponse.json: Response has been disposed${c(39)}`,
    `${c(36)} ${c(2)}❯${c(22)} ProtocolChannel.dispatch node_modules/playwright-core/lib/client/network.js:${c(2)}412:11${c(22)}${c(39)}`,
    "",
    `${c(2)} Test Files ${c(22)} ${c(1)}${c(32)}31 passed${c(39)}${c(22)}`,
    `${c(2)}     Errors ${c(22)} ${c(1)}${c(31)}1 error${c(39)}${c(22)}`,
    ...PROCESS_FAILED,
  ];
}

const CHECK_JOB_LINES: readonly string[] = [
  "##[group]Run node -e 'const needs = JSON.parse(process.env.NEEDS_JSON)'",
  "##[endgroup]",
  `${FAIL_BADGE} ${c(2)}[unit]${c(22)} tools/check-summary-noise.test.ts${SEP}should never be recorded`,
  `${CHECK_JOB_ERROR_TEXT} "test-integration" finished with result "failure"`,
  `Error: ${CHECK_JOB_FAULT_TEXT}`,
  "##[error]Process completed with exit code 1.",
];

const STATIC_JOB_LINES: readonly string[] = [
  ...JOB_PREAMBLE,
  `${FAIL_BADGE} ${c(2)}[unit]${c(22)} tools/static-success-noise.test.ts${SEP}printed by a passing job`,
  "Done in 2m33s",
];

const MERGE_QUEUE_JOB_NAMES: readonly string[] = [
  "pr-guard", "static", "bug-regression", "test-unit", "test-integration",
  "test-e2e (1)", "test-e2e (2)", "test-e2e (3)", "test-e2e (4)", "test-e2e (5)", "test-e2e (6)",
];

/** 一次合并队列 ci 的全部 job：failing 里点名的 job 失败，其余成功，另加必然失败的汇总 job check。 */
export function mergeQueueJobs(failing: Readonly<Record<string, readonly string[]>>): readonly JobSpec[] {
  const jobs = MERGE_QUEUE_JOB_NAMES.map((name): JobSpec => {
    const failedLines = failing[name];
    if (failedLines !== undefined) return { name, conclusion: "failure", lines: failedLines };
    if (name === "static") return { name, conclusion: "success", lines: STATIC_JOB_LINES };
    return { name, conclusion: "success", lines: [...JOB_PREAMBLE, passLine("unit", `tools/${name}-ok.test.ts`)] };
  });
  return [...jobs, { name: "check", conclusion: "failure", lines: CHECK_JOB_LINES }];
}

/** 按 GitHub 下载 job 日志的格式给每行加 7 位小数的 UTC 时间戳前缀。 */
export function githubLogText(lines: readonly string[], startMs: number): string {
  return lines
    .map((line, idx) => {
      const iso = new Date(startMs + idx * 7).toISOString();
      return `${iso.slice(0, -1)}0000Z ${line}`;
    })
    .join("\n");
}
