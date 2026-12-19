import type { WorkGroupResult, WorkGroupService, WorkGroupServiceError } from "../service/work-group-service.ts";
import type { RequestContext } from "./orpc-shared.ts";
import { buildOrpcError, requireService } from "./segment3-handlers.ts";

function throwWorkGroupServiceError(err: WorkGroupServiceError): never {
  if (err.code === "FORBIDDEN") {
    throw buildOrpcError(
      "FORBIDDEN",
      403,
      { identity: err.identity, procedure: err.procedure },
      false,
      "request_owner_action",
    );
  }
  if (err.code === "INVALID_INPUT") {
    throw buildOrpcError(
      "INVALID_INPUT",
      400,
      err.field !== undefined ? { field: err.field } : {},
      false,
      "fix_input",
    );
  }
  throw buildOrpcError("BACKEND_UNAVAILABLE", 503, {}, true, "retry_with_backoff");
}

export async function assertStrictJsonTypes(
  context: RequestContext,
  expected: Readonly<Record<string, "number" | "boolean">>,
): Promise<void> {
  if (context.readRawJsonBody === undefined) return;
  let raw: unknown;
  try {
    raw = await context.readRawJsonBody();
  } catch (err: unknown) {
    if (err instanceof SyntaxError) return;
    throw err;
  }
  if (typeof raw !== "object" || raw === null) return;
  for (const [field, expectedType] of Object.entries(expected)) {
    if (!Object.hasOwn(raw, field)) continue;
    const val: unknown = Reflect.get(raw, field);
    if (val !== undefined && typeof val !== expectedType) {
      throw buildOrpcError("INVALID_INPUT", 400, { field }, false, "fix_input");
    }
  }
}

export async function unwrapWorkGroupResult<T>(
  promise: Promise<WorkGroupResult<T>>,
): Promise<T> {
  const res = await promise;
  if (!res.ok) {
    throwWorkGroupServiceError(res);
  }
  return res.output;
}

export function requireWorkGroupService(
  service: WorkGroupService | undefined,
): WorkGroupService {
  return requireService(service);
}
