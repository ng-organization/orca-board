import { parseDocument } from "yaml";
import { z } from "zod";
import { compareCodeUnitOrder } from "../quality/check-shared.ts";
import { checkWorkflowActionPinning } from "./action-pinning-policy.ts";
import {
  ALLOWED_PULL_REQUEST_TARGET_WORKFLOWS,
  checkPullRequestTargetRules,
} from "./pull-request-target-policy.ts";
import type { WorkflowFileInput, WorkflowViolation } from "./types.ts";

export { ALLOWED_PULL_REQUEST_TARGET_WORKFLOWS, type WorkflowFileInput, type WorkflowViolation };

const PlainRecordSchema = z.record(z.string(), z.unknown());
const StringArraySchema = z.array(z.string());

function parseWorkflowRoot(
  file: WorkflowFileInput,
):
  | { readonly ok: true; readonly root: Record<string, unknown> }
  | { readonly ok: false; readonly violations: readonly WorkflowViolation[] } {
  const doc = parseDocument(file.content);
  if (doc.errors.length > 0) {
    return {
      ok: false,
      violations: doc.errors.map((err) => {
        const pos = err.linePos?.[0];
        return {
          path: file.path,
          rule: "yaml-syntax",
          message: `YAML 语法错误：${err.message}。请修复工作流 YAML 语法，否则 GitHub Actions 会直接 startup_failure。`,
          ...(pos !== undefined ? { line: pos.line, column: pos.col } : {}),
        };
      }),
    };
  }
  const parsed = PlainRecordSchema.safeParse(doc.toJS());
  if (!parsed.success) {
    return {
      ok: false,
      violations: [
        {
          path: file.path,
          rule: "workflow-root",
          message:
            "工作流文件顶层必须是 YAML 映射对象（包含 on、permissions、jobs 等键）。",
        },
      ],
    };
  }
  return { ok: true, root: parsed.data };
}

export function extractWorkflowTriggerEvents(
  root: Readonly<Record<string, unknown>>,
): readonly string[] {
  const onValue = root["on"];
  if (typeof onValue === "string") {
    return [onValue];
  }
  const arrayParsed = StringArraySchema.safeParse(onValue);
  if (arrayParsed.success) {
    return [...new Set(arrayParsed.data)].sort(compareCodeUnitOrder);
  }
  const mapParsed = PlainRecordSchema.safeParse(onValue);
  if (mapParsed.success) {
    return Object.keys(mapParsed.data).sort(compareCodeUnitOrder);
  }
  return [];
}

export function evaluateWorkflowFilePolicies(
  file: WorkflowFileInput,
): readonly WorkflowViolation[] {
  const parsed = parseWorkflowRoot(file);
  if (!parsed.ok) {
    return parsed.violations;
  }
  const violations: WorkflowViolation[] = [];
  if (parsed.root["permissions"] === undefined) {
    violations.push({
      path: file.path,
      rule: "explicit-top-level-permissions",
      message:
        '工作流必须显式声明顶层 "permissions"（按最小权限原则配置），请补充顶层 permissions 字段。',
    });
  }
  violations.push(...checkWorkflowActionPinning(file.path, parsed.root));
  const triggers = extractWorkflowTriggerEvents(parsed.root);
  if (triggers.includes("pull_request_target")) {
    violations.push(...checkPullRequestTargetRules(file.path, parsed.root));
  }
  return violations;
}

export function collectPullRequestTargetWorkflows(
  files: readonly WorkflowFileInput[],
): readonly string[] {
  const matched: string[] = [];
  for (const file of files) {
    const parsed = parseWorkflowRoot(file);
    if (!parsed.ok) continue;
    if (extractWorkflowTriggerEvents(parsed.root).includes("pull_request_target")) {
      matched.push(file.path);
    }
  }
  return matched.sort(compareCodeUnitOrder);
}
