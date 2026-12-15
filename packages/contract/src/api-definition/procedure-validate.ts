import type { AnyContractRouter } from "@orpc/contract";
import { z } from "zod";
import { AllErrorCodeSchema } from "./errors.ts";
import {
  ProcedureAccessSchema,
  ProcedureAllowedAgentStatusesSchema,
  ProcedureCliSchema,
  ProcedureRateLimitSchema,
  ProcedureScopeSchema,
  listContractProcedures,
  readRecordProperty,
  type ContractProcedureEntry,
} from "./procedure.ts";

export interface ContractMetadataViolation {
  readonly procedure: string;
  readonly message: string;
}

/**
 * Exhaustive allowlist of procedures permitted to use `auth: "one_time_code"`
 * without a bearer token (ADR 0014). Adding any other unauthenticated endpoint
 * is rejected by `validateContractMetadata`.
 */
const REGISTERED_ONE_TIME_CODE_PROCEDURES: ReadonlySet<string> = new Set([
  "pairing.exchange",
]);

function hasFourFieldErrorDataShape(schema: unknown): boolean {
  if (!(schema instanceof z.ZodType)) {
    return false;
  }
  const jsonSchema = z.toJSONSchema(schema, { unrepresentable: "any" });
  const typeValue = readRecordProperty(jsonSchema, "type");
  const additional = readRecordProperty(jsonSchema, "additionalProperties");
  const required = readRecordProperty(jsonSchema, "required");
  if (typeValue !== "object" || additional !== false || !Array.isArray(required)) {
    return false;
  }
  const requiredSet = new Set(required);
  return (
    requiredSet.size === 3 &&
    requiredSet.has("params") &&
    requiredSet.has("retryable") &&
    requiredSet.has("aiHint")
  );
}

function validateProcedureErrors(
  keyPath: string,
  errorMap: unknown,
  violations: ContractMetadataViolation[],
): void {
  if (typeof errorMap !== "object" || errorMap === null) {
    violations.push({
      procedure: keyPath,
      message: `Procedure "${keyPath}" is missing errorMap; declare unified 4-field errors via defineProcedure`,
    });
    return;
  }
  for (const [code, item] of Object.entries(errorMap).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    if (!AllErrorCodeSchema.safeParse(code).success) {
      violations.push({
        procedure: keyPath,
        message: `Procedure "${keyPath}" declares unregistered error code "${code}"; register it in ALL_ERROR_CODES and ALL_ERROR_MESSAGE_I18N_KEYS`,
      });
      continue;
    }
    const status = readRecordProperty(item, "status");
    const data = readRecordProperty(item, "data");
    const validStatus =
      typeof status === "number" &&
      Number.isInteger(status) &&
      status >= 400 &&
      status <= 599;
    if (!validStatus || !hasFourFieldErrorDataShape(data)) {
      violations.push({
        procedure: keyPath,
        message: `Procedure "${keyPath}" error "${code}" must declare HTTP error status (400..599) and strict 4-field data schema { params, retryable, aiHint }`,
      });
    }
  }
}

function validateProcedureRateLimit(
  keyPath: string,
  meta: unknown,
  accessAuth: "bearer" | "one_time_code" | null,
  errorMap: unknown,
  violations: ContractMetadataViolation[],
): void {
  const rawRateLimit = readRecordProperty(meta, "rateLimit");
  if (rawRateLimit === undefined) {
    if (accessAuth === "one_time_code") {
      violations.push({
        procedure: keyPath,
        message: `Procedure "${keyPath}" uses auth="one_time_code" and must declare rateLimit metadata and RATE_LIMITED error (ADR 0014)`,
      });
    }
    return;
  }
  const parsedRateLimit = ProcedureRateLimitSchema.safeParse(rawRateLimit);
  if (!parsedRateLimit.success) {
    violations.push({
      procedure: keyPath,
      message: `Procedure "${keyPath}" declares invalid rateLimit metadata; use ProcedureRateLimitSchema via defineProcedure`,
    });
    return;
  }
  if (readRecordProperty(errorMap, "RATE_LIMITED") === undefined) {
    violations.push({
      procedure: keyPath,
      message: `Procedure "${keyPath}" declares rateLimit metadata but does not declare RATE_LIMITED error in errorMap`,
    });
  }
}

function validateProcedureScope(
  keyPath: string,
  meta: unknown,
  access: z.infer<typeof ProcedureAccessSchema> | null,
  violations: ContractMetadataViolation[],
): void {
  const rawScope = readRecordProperty(meta, "scope");
  if (rawScope === undefined) {
    return;
  }
  const parsedScope = ProcedureScopeSchema.safeParse(rawScope);
  if (!parsedScope.success) {
    violations.push({
      procedure: keyPath,
      message: `Procedure "${keyPath}" declares invalid scope metadata; use ProcedureScopeSchema via defineProcedure`,
    });
    return;
  }
  if (access === null) {
    return;
  }
  if (access.auth !== "bearer") {
    violations.push({
      procedure: keyPath,
      message: `Procedure "${keyPath}" declares scope metadata with non-bearer auth; scope requires auth="bearer"`,
    });
    return;
  }
  const allowed = access.allowedIdentities;
  const allowsOwner = allowed.includes("owner");
  if (allowsOwner !== (parsedScope.data.owner !== undefined)) {
    violations.push({
      procedure: keyPath,
      message: `Procedure "${keyPath}" scope.owner must be declared if and only if access.allowedIdentities includes "owner"`,
    });
  }
  const allowsRole = allowed.includes("role");
  if (allowsRole !== (parsedScope.data.role !== undefined)) {
    violations.push({
      procedure: keyPath,
      message: `Procedure "${keyPath}" scope.role must be declared if and only if access.allowedIdentities includes "role"`,
    });
  }
  const allowsStandalone = allowed.includes("standalone_agent");
  if (allowsStandalone !== (parsedScope.data.standaloneAgent !== undefined)) {
    violations.push({
      procedure: keyPath,
      message: `Procedure "${keyPath}" scope.standaloneAgent must be declared if and only if access.allowedIdentities includes "standalone_agent"`,
    });
  }
}

function validateProcedureAllowedStatuses(
  keyPath: string,
  meta: unknown,
  errorMap: unknown,
  violations: ContractMetadataViolation[],
): void {
  const rawStatuses = readRecordProperty(meta, "allowedAgentStatuses");
  if (rawStatuses === undefined) {
    return;
  }
  if (!ProcedureAllowedAgentStatusesSchema.safeParse(rawStatuses).success) {
    violations.push({
      procedure: keyPath,
      message: `Procedure "${keyPath}" declares invalid allowedAgentStatuses metadata; must be a non-empty unique subset of SENDABLE_AGENT_STATUSES`,
    });
  } else if (
    readRecordProperty(errorMap, "AGENT_STATUS_NOT_SENDABLE") === undefined
  ) {
    violations.push({
      procedure: keyPath,
      message: `Procedure "${keyPath}" declares allowedAgentStatuses metadata but does not declare AGENT_STATUS_NOT_SENDABLE error in errorMap`,
    });
  }
}

function validateProcedureCli(
  keyPath: string,
  meta: unknown,
  access: z.infer<typeof ProcedureAccessSchema> | null,
  violations: ContractMetadataViolation[],
): void {
  const parsedCli = ProcedureCliSchema.safeParse(
    readRecordProperty(meta, "cli"),
  );
  if (!parsedCli.success) {
    violations.push({
      procedure: keyPath,
      message: `Procedure "${keyPath}" is missing valid cli metadata; declare cli: { exposeToAiCli: boolean; exposeToOwnerCli?: boolean } via defineProcedure`,
    });
    return;
  }
  if (access === null) {
    return;
  }
  if (parsedCli.data.exposeToAiCli) {
    const allowsAi =
      access.auth === "bearer" &&
      access.allowedIdentities.some(
        (id) => id === "role" || id === "standalone_agent",
      );
    if (!allowsAi) {
      violations.push({
        procedure: keyPath,
        message: `Procedure "${keyPath}" sets cli.exposeToAiCli=true but access does not allow role or standalone_agent`,
      });
    }
  }
  if (parsedCli.data.exposeToOwnerCli) {
    const isOwnerOnly =
      access.auth === "bearer" &&
      access.allowedIdentities.length === 1 &&
      access.allowedIdentities[0] === "owner";
    if (!isOwnerOnly) {
      violations.push({
        procedure: keyPath,
        message: `Procedure "${keyPath}" sets cli.exposeToOwnerCli=true but access must be bearer owner-only`,
      });
    }
  }
}

function validateSingleProcedure(
  entry: ContractProcedureEntry,
  violations: ContractMetadataViolation[],
  unauthenticatedProcedures: string[],
): void {
  const def = entry.procedure["~orpc"];
  const meta: unknown = def.meta;
  const parsedAccess = ProcedureAccessSchema.safeParse(
    readRecordProperty(meta, "access"),
  );
  if (!parsedAccess.success) {
    violations.push({
      procedure: entry.keyPath,
      message: `Procedure "${entry.keyPath}" is missing valid access metadata; declare access via defineProcedure({ access, cli })`,
    });
  } else if (parsedAccess.data.auth !== "bearer") {
    unauthenticatedProcedures.push(entry.keyPath);
    if (!REGISTERED_ONE_TIME_CODE_PROCEDURES.has(entry.keyPath)) {
      violations.push({
        procedure: entry.keyPath,
        message: `Procedure "${entry.keyPath}" uses unregistered auth="one_time_code"; ADR 0014 only allows pairing.exchange`,
      });
    }
  }
  validateProcedureCli(
    entry.keyPath,
    meta,
    parsedAccess.success ? parsedAccess.data : null,
    violations,
  );
  if (def.route.method === undefined || def.route.path === undefined) {
    violations.push({
      procedure: entry.keyPath,
      message: `Procedure "${entry.keyPath}" is missing explicit HTTP method or path in route metadata`,
    });
  }
  const errorMap: unknown = def.errorMap;
  validateProcedureErrors(entry.keyPath, errorMap, violations);
  const accessAuth = parsedAccess.success ? parsedAccess.data.auth : null;
  validateProcedureRateLimit(entry.keyPath, meta, accessAuth, errorMap, violations);
  validateProcedureAllowedStatuses(entry.keyPath, meta, errorMap, violations);
  validateProcedureScope(
    entry.keyPath,
    meta,
    parsedAccess.success ? parsedAccess.data : null,
    violations,
  );
}

export function validateContractMetadata(
  router: AnyContractRouter,
): readonly ContractMetadataViolation[] {
  const violations: ContractMetadataViolation[] = [];
  const unauthenticatedProcedures: string[] = [];
  for (const entry of listContractProcedures(router)) {
    validateSingleProcedure(entry, violations, unauthenticatedProcedures);
  }
  if (unauthenticatedProcedures.length > 1) {
    violations.push({
      procedure: unauthenticatedProcedures.join(", "),
      message: `Contract router declares ${String(unauthenticatedProcedures.length)} unauthenticated procedures (${unauthenticatedProcedures.join(", ")}); ADR 0014 allows at most one unauthenticated exchange endpoint`,
    });
  }
  return violations;
}
