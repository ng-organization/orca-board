import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  RepoRelativePathSchema,
  compareCodeUnitOrder,
  formatUnknownError,
  listGitWorkspaceFiles,
  runCliIfMain,
} from "../quality/check-shared.ts";
import { resolveGitHubCredentialsAndRepo } from "../quality/stopgap-github.ts";
import { runActionlintOnFiles } from "./actionlint-runner.ts";
import {
  evaluateGitHubActionsPolicies,
  fetchRepositoryActionsPolicies,
  type GitHubActionsPolicy,
} from "./github-policy.ts";
import {
  collectPullRequestTargetWorkflows,
  evaluateWorkflowFilePolicies,
  type WorkflowFileInput,
  type WorkflowViolation,
} from "./policy.ts";

const WORKFLOW_FILE_RE = /^\.github\/workflows\/[^/]+\.ya?ml$/u;

export interface WorkflowCheckOptions {
  readonly cwd: string;
  readonly workflowFiles?: readonly WorkflowFileInput[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly actionlintBin?: string;
  readonly skipActionlint?: boolean;
  readonly githubPolicies?: readonly GitHubActionsPolicy[];
}

export interface WorkflowCheckResult {
  readonly ok: boolean;
  readonly checkedFiles: number;
  readonly pullRequestTargetWorkflows: readonly string[];
  readonly violations: readonly WorkflowViolation[];
}

async function readStrictWorkflowFile(
  cwd: string,
  filePath: string,
): Promise<
  | { readonly ok: true; readonly file: WorkflowFileInput }
  | { readonly ok: false; readonly violation: WorkflowViolation }
> {
  const validated = RepoRelativePathSchema.parse(filePath);
  const fullPath = join(cwd, validated);
  let stats;
  try {
    stats = await lstat(fullPath);
  } catch (err: unknown) {
    return {
      ok: false,
      violation: {
        path: filePath,
        rule: "workflow-invalid-file",
        message: `无法读取工作流文件状态（${formatUnknownError(err)}），请修复后重试。`,
      },
    };
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    return {
      ok: false,
      violation: {
        path: filePath,
        rule: "workflow-invalid-file",
        message:
          "工作流文件必须是普通文本文件，禁止使用软链接或非常规文件（GitHub Actions 会直接 startup_failure）。",
      },
    };
  }
  const rawBuf = await readFile(fullPath);
  if (rawBuf.includes(0)) {
    return {
      ok: false,
      violation: {
        path: filePath,
        rule: "workflow-invalid-file",
        message:
          "工作流文件包含 NUL 二进制字节，禁止提交损坏或二进制工作流文件（GitHub Actions 会直接 startup_failure）。",
      },
    };
  }
  try {
    const content = new TextDecoder("utf-8", { fatal: true }).decode(rawBuf);
    return { ok: true, file: { path: filePath, content } };
  } catch (err: unknown) {
    return {
      ok: false,
      violation: {
        path: filePath,
        rule: "workflow-invalid-file",
        message: `工作流文件不是合法 UTF-8 文本（${formatUnknownError(err)}）。`,
      },
    };
  }
}

async function loadRepoWorkflowFiles(cwd: string): Promise<{
  readonly files: readonly WorkflowFileInput[];
  readonly invalidFileViolations: readonly WorkflowViolation[];
}> {
  const allFiles = await listGitWorkspaceFiles(cwd);
  const workflowPaths = allFiles
    .filter((filePath) => WORKFLOW_FILE_RE.test(filePath))
    .sort(compareCodeUnitOrder);
  const files: WorkflowFileInput[] = [];
  const invalidFileViolations: WorkflowViolation[] = [];
  for (const filePath of workflowPaths) {
    const loaded = await readStrictWorkflowFile(cwd, filePath);
    if (loaded.ok) {
      files.push(loaded.file);
    } else {
      invalidFileViolations.push(loaded.violation);
    }
  }
  return { files, invalidFileViolations };
}

function compareViolations(a: WorkflowViolation, b: WorkflowViolation): number {
  if (a.path !== b.path) {
    return compareCodeUnitOrder(a.path, b.path);
  }
  const lineDiff = (a.line ?? 0) - (b.line ?? 0);
  if (lineDiff !== 0) {
    return lineDiff;
  }
  return compareCodeUnitOrder(a.rule, b.rule);
}

export async function checkWorkflows(
  options: WorkflowCheckOptions,
): Promise<WorkflowCheckResult> {
  const violations: WorkflowViolation[] = [];
  let files: readonly WorkflowFileInput[];
  let totalCheckedCount: number;
  if (options.workflowFiles !== undefined) {
    files = options.workflowFiles;
    totalCheckedCount = files.length;
  } else {
    const loaded = await loadRepoWorkflowFiles(options.cwd);
    files = loaded.files;
    violations.push(...loaded.invalidFileViolations);
    totalCheckedCount = loaded.files.length + loaded.invalidFileViolations.length;
  }

  for (const file of files) {
    violations.push(...evaluateWorkflowFilePolicies(file));
  }

  if (options.skipActionlint !== true && files.length > 0) {
    const actionlintViolations = await runActionlintOnFiles({
      cwd: options.cwd,
      workflowPaths: files.map((file) => file.path),
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.actionlintBin !== undefined
        ? { actionlintBin: options.actionlintBin }
        : {}),
    });
    violations.push(...actionlintViolations);
  }

  const prTargetWorkflows = collectPullRequestTargetWorkflows(files);
  if (options.githubPolicies !== undefined) {
    violations.push(
      ...evaluateGitHubActionsPolicies({
        requiredPullRequestTargetWorkflows: prTargetWorkflows,
        policies: options.githubPolicies,
      }),
    );
  }

  violations.sort(compareViolations);
  return {
    ok: violations.length === 0,
    checkedFiles: totalCheckedCount,
    pullRequestTargetWorkflows: prTargetWorkflows,
    violations,
  };
}

export function formatWorkflowViolations(
  violations: readonly WorkflowViolation[],
): string {
  return violations
    .map((v) => {
      const loc =
        v.line !== undefined
          ? `:${String(v.line)}${v.column !== undefined ? `:${String(v.column)}` : ""}`
          : "";
      return `${v.path}${loc} [${v.rule}]: ${v.message}`;
    })
    .join("\n");
}

function parseCliArgs(argv: readonly string[]): {
  readonly verifyGitHubPolicy: boolean;
} {
  let verifyGitHubPolicy = false;
  for (const arg of argv) {
    if (arg === "--verify-github-policy" && !verifyGitHubPolicy) {
      verifyGitHubPolicy = true;
      continue;
    }
    throw new Error(
      `未知或重复参数 "${arg}"；用法：node tools/workflows/check-workflows.ts [--verify-github-policy]`,
    );
  }
  return { verifyGitHubPolicy };
}

async function runCli(): Promise<void> {
  const { verifyGitHubPolicy } = parseCliArgs(process.argv.slice(2));
  const cwd = process.cwd();

  let githubPolicies: readonly GitHubActionsPolicy[] | undefined;
  if (verifyGitHubPolicy) {
    const creds = await resolveGitHubCredentialsAndRepo(cwd);
    githubPolicies = await fetchRepositoryActionsPolicies({
      repo: creds.repo,
      token: creds.token,
    });
  }

  const result = await checkWorkflows({
    cwd,
    ...(githubPolicies !== undefined ? { githubPolicies } : {}),
  });
  if (!result.ok) {
    process.stderr.write(
      `GitHub Actions 工作流检查未通过，共 ${String(result.violations.length)} 处问题：\n${formatWorkflowViolations(result.violations)}\n`,
    );
    process.exitCode = 1;
    return;
  }
  const policyNote = verifyGitHubPolicy
    ? `，已在线核验仓库 Actions Policies 放行 ${String(result.pullRequestTargetWorkflows.length)} 个 pull_request_target 工作流`
    : "";
  process.stdout.write(
    `GitHub Actions 工作流检查通过：已通过 actionlint 与策略守卫校验 ${String(result.checkedFiles)} 个工作流文件${policyNote}。\n`,
  );
}

runCliIfMain(import.meta.url, "GitHub Actions 工作流检查", () =>
  runCli().catch((err: unknown) => {
    process.stderr.write(
      `GitHub Actions 工作流检查执行失败：${formatUnknownError(err)}\n`,
    );
    process.exitCode = 1;
  }),
);

// 试验：故意埋一处类型错、一处 lint 错，不合入
const experimentWrongType: number = "text";
void (experimentWrongType as any);
