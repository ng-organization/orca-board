import { z } from "zod";
import type { WorkflowViolation } from "./types.ts";

const ALLOWED_ACTION_WITH_KEYS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["actions/checkout", new Set(["fetch-depth", "persist-credentials"])],
  ["pnpm/action-setup", new Set(["version", "dest", "standalone"])],
  [
    "actions/setup-node",
    new Set([
      "node-version",
      "node-version-file",
      "cache",
      "cache-dependency-path",
      "check-latest",
    ]),
  ],
]);

const CHECKOUT_FORBIDDEN_REF_KEYS: ReadonlySet<string> = new Set([
  "ref",
  "repository",
]);

const PINNED_ACTION_REF_RE = /^([^/\s@]+\/[^/\s@]+)@([0-9a-f]{40})$/u;
const ALLOWED_INSTALL_CMD = "pnpm install --frozen-lockfile --ignore-scripts";
const SHELL_META_CHAR_RE = /[;&|`<>'\\\r]|\$\(|\$\{/u;
const MANAGED_TOOL_SCRIPT_RE = /^tools\/[A-Za-z0-9][A-Za-z0-9._-]*\.ts$/u;
const SAFE_LITERAL_ARG_RE = /^(?:--[A-Za-z0-9][A-Za-z0-9-]*|[A-Za-z0-9][A-Za-z0-9._-]*)$/u;
const SAFE_QUOTED_ENV_ARG_RE = /^"\$[A-Z_][A-Z0-9_]*"$/u;

const PlainRecordSchema = z.record(z.string(), z.unknown());

function checkAllowedActionWithKeys(params: {
  readonly filePath: string;
  readonly stepLabel: string;
  readonly actionSlug: string;
  readonly allowedKeys: ReadonlySet<string>;
  readonly withValue: unknown;
  readonly violations: WorkflowViolation[];
}): void {
  if (params.withValue === undefined) {
    return;
  }
  const withParsed = PlainRecordSchema.safeParse(params.withValue);
  if (!withParsed.success) {
    params.violations.push({
      path: params.filePath,
      rule: "workflow-structure",
      message: `${params.stepLabel} 的 with 字段必须是映射对象。`,
    });
    return;
  }
  for (const rawKey of Object.keys(withParsed.data)) {
    const keyLower = rawKey.toLowerCase();
    if (params.allowedKeys.has(keyLower)) {
      continue;
    }
    if (
      params.actionSlug === "actions/checkout" &&
      CHECKOUT_FORBIDDEN_REF_KEYS.has(keyLower)
    ) {
      params.violations.push({
        path: params.filePath,
        rule: "pull-request-target-no-pr-checkout",
        message: `pull_request_target 工作流 ${params.stepLabel} actions/checkout 禁止指定 with.${rawKey}（防止检出并执行 PR/fork 代码导致 Pwn Request）。`,
      });
      continue;
    }
    params.violations.push({
      path: params.filePath,
      rule: "pull-request-target-disallowed-action-with",
      message: `pull_request_target 工作流 ${params.stepLabel} 的 ${params.actionSlug} 禁止传入未白名单参数 with.${rawKey}（仅允许：${[...params.allowedKeys].join("、")}）。`,
    });
  }
}

function checkStepUsesAndWith(params: {
  readonly filePath: string;
  readonly jobId: string;
  readonly stepIndex: number;
  readonly usesValue: unknown;
  readonly withValue: unknown;
  readonly violations: WorkflowViolation[];
}): void {
  const stepLabel = `job "${params.jobId}" 第 ${String(params.stepIndex + 1)} 步`;
  if (typeof params.usesValue !== "string") {
    params.violations.push({
      path: params.filePath,
      rule: "workflow-structure",
      message: `${stepLabel} 的 uses 字段必须是字符串。`,
    });
    return;
  }
  const trimmedUses = params.usesValue.trim();
  const pinnedMatch = PINNED_ACTION_REF_RE.exec(trimmedUses);
  const actionSlug = pinnedMatch?.[1]?.toLowerCase();
  const allowedKeys =
    actionSlug !== undefined ? ALLOWED_ACTION_WITH_KEYS.get(actionSlug) : undefined;
  if (actionSlug === undefined || allowedKeys === undefined) {
    params.violations.push({
      path: params.filePath,
      rule: "pull-request-target-disallowed-action",
      message: `pull_request_target 工作流 ${stepLabel} 使用了未白名单或未钉死 40 位 commit SHA 的 Action "${trimmedUses}"；仅允许白名单基础 Action（${[...ALLOWED_ACTION_WITH_KEYS.keys()].join("、")}）且必须钉死 40 位 SHA。`,
    });
    return;
  }
  checkAllowedActionWithKeys({
    filePath: params.filePath,
    stepLabel,
    actionSlug,
    allowedKeys,
    withValue: params.withValue,
    violations: params.violations,
  });
}

function isAllowedManagedToolCommand(commandLine: string): boolean {
  const tokens = commandLine.split(/\s+/u);
  const [bin, wrapper, nodeBin, scriptPath, ...restArgs] = tokens;
  if (
    bin !== "node" ||
    wrapper !== "tools/run-with-ci-env.ts" ||
    nodeBin !== "node" ||
    scriptPath === undefined
  ) {
    return false;
  }
  if (!MANAGED_TOOL_SCRIPT_RE.test(scriptPath) || scriptPath.includes("..")) {
    return false;
  }
  return restArgs.every(
    (arg) => SAFE_LITERAL_ARG_RE.test(arg) || SAFE_QUOTED_ENV_ARG_RE.test(arg),
  );
}

function isAllowedRunCommandLine(commandLine: string): boolean {
  if (SHELL_META_CHAR_RE.test(commandLine)) {
    return false;
  }
  const normalizedSpaces = commandLine.trim().replace(/\s+/gu, " ");
  if (normalizedSpaces === ALLOWED_INSTALL_CMD) {
    return true;
  }
  return isAllowedManagedToolCommand(normalizedSpaces);
}

function checkStepRunCommands(params: {
  readonly filePath: string;
  readonly jobId: string;
  readonly stepIndex: number;
  readonly runValue: unknown;
  readonly violations: WorkflowViolation[];
}): void {
  const stepLabel = `job "${params.jobId}" 第 ${String(params.stepIndex + 1)} 步`;
  if (typeof params.runValue !== "string") {
    params.violations.push({
      path: params.filePath,
      rule: "workflow-structure",
      message: `${stepLabel} 的 run 字段必须是字符串。`,
    });
    return;
  }
  const joinedContinuations = params.runValue.replace(/\\\r?\n/gu, " ");
  const commandLines = joinedContinuations
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));

  if (commandLines.length === 0) {
    params.violations.push({
      path: params.filePath,
      rule: "pull-request-target-disallowed-run-command",
      message: `pull_request_target 工作流 ${stepLabel} 的 run 不能为空。`,
    });
    return;
  }

  for (const commandLine of commandLines) {
    if (!isAllowedRunCommandLine(commandLine)) {
      params.violations.push({
        path: params.filePath,
        rule: "pull-request-target-disallowed-run-command",
        message: `pull_request_target 工作流 ${stepLabel} 含未白名单命令 "${commandLine.slice(0, 80)}"；仅允许 "${ALLOWED_INSTALL_CMD}" 或 "node tools/run-with-ci-env.ts node tools/<受管脚本>.ts [--flag|"$VAR"]"，且禁止复合命令/重定向/命令替换。`,
      });
    }
  }
}

export function checkPullRequestTargetSteps(
  filePath: string,
  jobId: string,
  stepsValue: unknown,
  violations: WorkflowViolation[],
): void {
  if (!Array.isArray(stepsValue)) {
    violations.push({
      path: filePath,
      rule: "workflow-structure",
      message: `pull_request_target 工作流 job "${jobId}" 缺少合法的 steps 数组。`,
    });
    return;
  }
  for (const [idx, rawStep] of stepsValue.entries()) {
    const stepParsed = PlainRecordSchema.safeParse(rawStep);
    if (!stepParsed.success) {
      violations.push({
        path: filePath,
        rule: "workflow-structure",
        message: `pull_request_target 工作流 job "${jobId}" 第 ${String(idx + 1)} 步不是合法的映射对象。`,
      });
      continue;
    }
    if (stepParsed.data["shell"] !== undefined) {
      violations.push({
        path: filePath,
        rule: "pull-request-target-disallowed-shell",
        message: `pull_request_target 工作流 job "${jobId}" 第 ${String(idx + 1)} 步禁止自定义 shell。`,
      });
    }
    if (stepParsed.data["uses"] !== undefined) {
      checkStepUsesAndWith({
        filePath,
        jobId,
        stepIndex: idx,
        usesValue: stepParsed.data["uses"],
        withValue: stepParsed.data["with"],
        violations,
      });
    }
    if (stepParsed.data["run"] !== undefined) {
      checkStepRunCommands({
        filePath,
        jobId,
        stepIndex: idx,
        runValue: stepParsed.data["run"],
        violations,
      });
    }
  }
}
