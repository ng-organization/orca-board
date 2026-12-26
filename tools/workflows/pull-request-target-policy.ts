import { z } from "zod";
import { findDisallowedSecretsInString } from "./expr-scanner.ts";
import { checkPullRequestTargetSteps } from "./pull-request-target-steps.ts";
import type { WorkflowViolation } from "./types.ts";

// https://github.blog/changelog/2026-11-02-pull_request_target-blocked-by-default-december-2/
export const ALLOWED_PULL_REQUEST_TARGET_WORKFLOWS: ReadonlySet<string> = new Set([
  ".github/workflows/pr-policy-guard.yml",
]);

const READONLY_PERMISSION_LEVELS: ReadonlySet<string> = new Set([
  "read",
  "none",
]);

const PlainRecordSchema = z.record(z.string(), z.unknown());

function collectDisallowedPermissionEntries(
  permissionsValue: unknown,
  scopeLabel: string,
): readonly string[] {
  if (typeof permissionsValue === "string") {
    return permissionsValue === "read-all" || permissionsValue === "write-all"
      ? [`${scopeLabel}="${permissionsValue}"`]
      : [];
  }
  const recordParsed = PlainRecordSchema.safeParse(permissionsValue);
  if (!recordParsed.success) {
    return [`${scopeLabel} 不是合法权限对象`];
  }
  const bad: string[] = [];
  for (const [scope, level] of Object.entries(recordParsed.data)) {
    if (typeof level !== "string" || !READONLY_PERMISSION_LEVELS.has(level)) {
      bad.push(`${scopeLabel}.${scope}=${JSON.stringify(level)}`);
    }
  }
  return bad;
}

function collectDisallowedSecretsInValue(
  value: unknown,
  location: string,
  filePath: string,
  violations: WorkflowViolation[],
): void {
  if (typeof value === "string") {
    for (const badSecret of findDisallowedSecretsInString(value)) {
      violations.push({
        path: filePath,
        rule: "pull-request-target-disallowed-secret",
        message: `pull_request_target 工作流在 ${location} 引用了高权限密钥 ${badSecret}；仅允许引用 secrets.GITHUB_TOKEN。`,
      });
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const [idx, item] of value.entries()) {
      collectDisallowedSecretsInValue(
        item,
        `${location}[${String(idx)}]`,
        filePath,
        violations,
      );
    }
    return;
  }
  const parsedObj = PlainRecordSchema.safeParse(value);
  if (parsedObj.success) {
    for (const [key, nested] of Object.entries(parsedObj.data)) {
      collectDisallowedSecretsInValue(
        nested,
        `${location}.${key}`,
        filePath,
        violations,
      );
    }
  }
}

function checkDefaultsShell(
  filePath: string,
  defaultsValue: unknown,
  scopeLabel: string,
  violations: WorkflowViolation[],
): void {
  if (defaultsValue === undefined) {
    return;
  }
  const defaultsParsed = PlainRecordSchema.safeParse(defaultsValue);
  if (!defaultsParsed.success) {
    violations.push({
      path: filePath,
      rule: "workflow-structure",
      message: `${scopeLabel} 必须是映射对象。`,
    });
    return;
  }
  const runDefaults = defaultsParsed.data["run"];
  if (runDefaults === undefined) {
    return;
  }
  const runParsed = PlainRecordSchema.safeParse(runDefaults);
  if (!runParsed.success) {
    violations.push({
      path: filePath,
      rule: "workflow-structure",
      message: `${scopeLabel}.run 必须是映射对象。`,
    });
    return;
  }
  if (runParsed.data["shell"] !== undefined) {
    violations.push({
      path: filePath,
      rule: "pull-request-target-disallowed-shell",
      message: `pull_request_target 工作流禁止在 ${scopeLabel}.run.shell 自定义执行器。`,
    });
  }
}

function checkSinglePullRequestTargetJob(
  filePath: string,
  jobId: string,
  rawJob: unknown,
  violations: WorkflowViolation[],
): void {
  const jobParsed = PlainRecordSchema.safeParse(rawJob);
  if (!jobParsed.success) {
    violations.push({
      path: filePath,
      rule: "workflow-structure",
      message: `pull_request_target 工作流 job "${jobId}" 不是合法的映射对象。`,
    });
    return;
  }
  const job = jobParsed.data;
  if (job["uses"] !== undefined || job["secrets"] !== undefined) {
    violations.push({
      path: filePath,
      rule: "pull-request-target-disallowed-reusable-workflow",
      message: `pull_request_target 工作流 job "${jobId}" 禁止调用可复用工作流（jobs.<id>.uses / jobs.<id>.secrets）。`,
    });
    return;
  }
  checkDefaultsShell(filePath, job["defaults"], `jobs.${jobId}.defaults`, violations);
  if (job["permissions"] !== undefined) {
    const badJobPerms = collectDisallowedPermissionEntries(
      job["permissions"],
      `jobs.${jobId}.permissions`,
    );
    if (badJobPerms.length > 0) {
      violations.push({
        path: filePath,
        rule: "pull-request-target-readonly-permissions",
        message: `pull_request_target 工作流 job "${jobId}" 仅允许 read/none 权限，发现违规项：${badJobPerms.join("、")}。请移除写权限。`,
      });
    }
  }
  checkPullRequestTargetSteps(filePath, jobId, job["steps"], violations);
}

export function checkPullRequestTargetRules(
  filePath: string,
  root: Readonly<Record<string, unknown>>,
): readonly WorkflowViolation[] {
  const violations: WorkflowViolation[] = [];
  if (!ALLOWED_PULL_REQUEST_TARGET_WORKFLOWS.has(filePath)) {
    violations.push({
      path: filePath,
      rule: "pull-request-target-registration",
      message: `工作流 "${filePath}" 使用了 pull_request_target，但未在受保护白名单中登记。公开仓库默认拦截 pull_request_target（会直接 startup_failure）；如确需使用，请先在仓库 Settings -> Actions -> Policies 为该文件显式放行，再在 tools/workflows/pull-request-target-policy.ts 登记并用 node tools/workflows/check-workflows.ts --verify-github-policy 核验。`,
    });
  }
  checkDefaultsShell(filePath, root["defaults"], "defaults", violations);
  if (root["permissions"] !== undefined) {
    const badTopPerms = collectDisallowedPermissionEntries(
      root["permissions"],
      "permissions",
    );
    if (badTopPerms.length > 0) {
      violations.push({
        path: filePath,
        rule: "pull-request-target-readonly-permissions",
        message: `pull_request_target 工作流顶层仅允许 read/none 最小只读权限，发现违规项：${badTopPerms.join("、")}。请改为显式只读权限映射。`,
      });
    }
  }
  collectDisallowedSecretsInValue(root, "workflow", filePath, violations);

  const jobsParsed = PlainRecordSchema.safeParse(root["jobs"]);
  if (!jobsParsed.success || Object.keys(jobsParsed.data).length === 0) {
    violations.push({
      path: filePath,
      rule: "workflow-structure",
      message: "pull_request_target 工作流必须包含非空的 jobs 映射对象。",
    });
    return violations;
  }
  for (const [jobId, rawJob] of Object.entries(jobsParsed.data)) {
    checkSinglePullRequestTargetJob(filePath, jobId, rawJob, violations);
  }
  return violations;
}
