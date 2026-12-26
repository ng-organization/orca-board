import type { Identity } from "@orca-board/contract";
import { ORPCError, ValidationError, os } from "@orpc/server";
import type { WorkGroupResult, WorkGroupService, WorkGroupServiceError } from "../service/work-group-service.ts";
import type { RequestContext } from "./orpc-shared.ts";
import { buildOrpcError, requireService } from "./segment3-handlers.ts";

export interface RawJsonBodySpec {
  readonly expectedTypes?: Readonly<Record<string, "number" | "boolean">>;
  readonly allowedKeys?: readonly string[];
  readonly nestedAllowedKeys?: Readonly<Record<string, readonly string[]>>;
}

export const CHECK_DEVICE_RAW_BODY_SPEC: RawJsonBodySpec = {
  allowedKeys: ["machine"],
};

export const START_SIDE_RAW_BODY_SPEC: RawJsonBodySpec = {
  allowedKeys: [
    "role",
    "purpose",
    "prompt",
    "projectId",
    "outputFile",
    "cwd",
    "machine",
    "authorRole",
    "authorVendor",
    "marker",
  ],
};

export const DISBAND_RAW_BODY_SPEC: RawJsonBodySpec = {
  expectedTypes: { force: "boolean" },
  allowedKeys: ["groupId", "force"],
};

export const MERGE_RAW_BODY_SPEC: RawJsonBodySpec = {
  expectedTypes: { pr: "number", waitMinutes: "number", wait: "boolean", moveForward: "boolean", jump: "boolean", confirmJump: "boolean" },
  allowedKeys: ["groupId", "pr", "waitMinutes", "headCommit", "wait", "moveForward", "jump", "confirmJump"],
};

export const WAIT_ALL_RAW_BODY_SPEC: RawJsonBodySpec = {
  expectedTypes: { timeoutSeconds: "number", includeMainAhead: "boolean" },
  allowedKeys: ["timeoutSeconds", "groupIds", "includeMainAhead"],
};

export const DISPATCH_RAW_BODY_SPEC: RawJsonBodySpec = {
  allowedKeys: ["projectId", "event", "role", "machine", "name", "cwd"],
};

export const SPAWN_RAW_BODY_SPEC: RawJsonBodySpec = {
  expectedTypes: { ticket: "number" },
  allowedKeys: [
    "groupId",
    "role",
    "machine",
    "name",
    "ticket",
    "prompt",
    "worktree",
    "slotScopes",
    "workflowNode",
    "pretests",
  ],
  nestedAllowedKeys: {
    worktree: ["originUrl", "repoPath", "worktreePath", "branch", "baseRef"],
    pretests: ["repoPath", "pretestsCommit", "headCommit"],
  },
};

function throwInvalidField(field: string, message?: string): never {
  throw new ORPCError("INVALID_INPUT", {
    status: 400,
    message: message ?? "INVALID_INPUT",
    data: {
      params: field.length > 0 ? { field } : {},
      retryable: false,
      aiHint: "fix_input",
    },
  });
}

function throwWorkGroupServiceError(err: WorkGroupServiceError): never {
  if (err.code === "FORBIDDEN") {
    throw buildOrpcError("FORBIDDEN", 403, { identity: err.identity, procedure: err.procedure }, false, "request_owner_action");
  }
  if (err.code === "INVALID_INPUT") {
    throwInvalidField(err.field ?? "", err.message);
  }
  throw new ORPCError("BACKEND_UNAVAILABLE", {
    status: 503,
    message: err.message ?? "BACKEND_UNAVAILABLE",
    data: {
      params: err.reason !== undefined ? { reason: err.reason } : {},
      retryable: true,
      aiHint: "retry_with_backoff",
      ...(err.explained === true ? { explained: true } : {}),
    },
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkAllowedKeysOnObject(obj: Record<string, unknown>, allowedKeys: readonly string[], prefix = ""): void {
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      const fullField = prefix.length > 0 ? `${prefix}.${key}` : key;
      throwInvalidField(fullField, `Unknown input field "${fullField}" is not allowed.`);
    }
  }
}

function checkNestedAllowedKeys(
  raw: Record<string, unknown>,
  nestedMap: Readonly<Record<string, readonly string[]>>,
): void {
  for (const [nestedField, allowed] of Object.entries(nestedMap)) {
    const nestedVal = raw[nestedField];
    if (isPlainRecord(nestedVal)) {
      checkAllowedKeysOnObject(nestedVal, allowed, nestedField);
    }
  }
}

function checkExpectedFieldTypes(
  raw: Record<string, unknown>,
  expected: Readonly<Record<string, "number" | "boolean">>,
): void {
  for (const [field, expectedType] of Object.entries(expected)) {
    if (!Object.hasOwn(raw, field)) continue;
    const val = raw[field];
    if (val !== undefined && typeof val !== expectedType) {
      throwInvalidField(field);
    }
  }
}

async function readParsedJsonRecord(context: RequestContext): Promise<Record<string, unknown> | null> {
  if (context.readRawJsonBody === undefined) return null;
  try {
    const raw = await context.readRawJsonBody();
    return isPlainRecord(raw) ? raw : null;
  } catch (err: unknown) {
    if (err instanceof SyntaxError) return null;
    throw err;
  }
}

async function assertStrictRawJsonBody(
  context: RequestContext,
  spec: RawJsonBodySpec,
): Promise<void> {
  const raw = await readParsedJsonRecord(context);
  if (raw === null) return;
  if (spec.allowedKeys !== undefined) checkAllowedKeysOnObject(raw, spec.allowedKeys);
  if (spec.nestedAllowedKeys !== undefined) checkNestedAllowedKeys(raw, spec.nestedAllowedKeys);
  if (spec.expectedTypes !== undefined) checkExpectedFieldTypes(raw, spec.expectedTypes);
}

export async function unwrapWorkGroupResult<T>(
  promise: Promise<WorkGroupResult<T>>,
): Promise<T> {
  const res = await promise;
  if (!res.ok) throwWorkGroupServiceError(res);
  return res.output;
}

export async function runCheckedWorkGroupCall<T>(
  context: RequestContext,
  spec: RawJsonBodySpec,
  call: () => Promise<WorkGroupResult<T>>,
): Promise<T> {
  await assertStrictRawJsonBody(context, spec);
  return unwrapWorkGroupResult(call());
}

interface AuthenticatedContext extends RequestContext {
  readonly identity: Identity | null;
}

function isInputValidationError(err: unknown): boolean {
  return err instanceof ORPCError && err.code === "BAD_REQUEST" && err.cause instanceof ValidationError;
}

type WithdrawRefusedReport = (identity: Identity, rawInput: unknown) => Promise<unknown> | undefined;

function buildRefusedReportMiddleware(withdraw: WithdrawRefusedReport) {
  return os.$context<AuthenticatedContext>().middleware(async ({ context, next }, rawInput: unknown) => {
    try {
      return await next();
    } catch (err: unknown) {
      if (context.identity !== null && isInputValidationError(err)) await withdraw(context.identity, rawInput);
      throw err;
    }
  });
}

/**
 * 字段不齐的上报在进服务之前就被退回，它的占位也要撤：在这里接住，交给 `withdraw`，再把原来的错误照样抛出去。
 * 要挂在 `report` 的上一层（鉴权之后、字段校验之前），直接挂在 `report` 上就晚了。`withdraw` 自己接住失败，不 reject。
 */
export function createRefusedReportMiddleware(withdraw: WithdrawRefusedReport): ReturnType<typeof buildRefusedReportMiddleware> {
  return buildRefusedReportMiddleware(withdraw);
}

export function requireWorkGroupService(service: WorkGroupService | undefined): WorkGroupService {
  return requireService(service);
}
