import {
  isContractProcedure,
  oc,
  type AnyContractProcedure,
  type AnyContractRouter,
  type HTTPMethod,
  type HTTPPath,
} from "@orpc/contract";
import { z } from "zod";
import { COMMON_ERRORS } from "./errors.ts";
import type { Identity } from "../shared/identity.ts";
import {
  IdentityKindSchema,
  RoleIdSchema,
  SendableAgentStatusSchema,
  type AgentStatus,
  type IdentityKind,
  type RoleId,
} from "../shared/vocabulary.ts";

export const BearerAccessSchema = z
  .strictObject({
    auth: z.literal("bearer"),
    allowedIdentities: z
      .array(IdentityKindSchema)
      .min(1)
      .refine(
        (items) => new Set(items).size === items.length,
        "allowedIdentities must not contain duplicates",
      ),
    allowedRoles: z
      .array(RoleIdSchema)
      .min(1)
      .refine(
        (items) => new Set(items).size === items.length,
        "allowedRoles must not contain duplicates",
      )
      .optional(),
  })
  .superRefine((access, ctx) => {
    if (
      access.allowedRoles !== undefined &&
      !access.allowedIdentities.includes("role")
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["allowedRoles"],
        message: "allowedRoles requires role to be included in allowedIdentities",
      });
    }
  });

export const OneTimeCodeAccessSchema = z.strictObject({
  auth: z.literal("one_time_code"),
});

export const ProcedureAccessSchema = z.discriminatedUnion("auth", [
  BearerAccessSchema,
  OneTimeCodeAccessSchema,
]);

export type ProcedureAccess =
  | {
      readonly auth: "bearer";
      readonly allowedIdentities: readonly [IdentityKind, ...IdentityKind[]];
      readonly allowedRoles?: readonly [RoleId, ...RoleId[]];
    }
  | {
      readonly auth: "one_time_code";
    };

export const ProcedureCliSchema = z.strictObject({
  exposeToAiCli: z.boolean(),
  exposeToOwnerCli: z.boolean().default(false),
});
export interface ProcedureCli {
  readonly exposeToAiCli: boolean;
  readonly exposeToOwnerCli?: boolean;
}

export const ProcedureRateLimitSchema = z.strictObject({
  scope: z.enum(["global"]),
  maxRequests: z.number().int().min(1),
  windowSeconds: z.number().int().min(1),
  invalidateOnFailure: z.boolean(),
});
export type ProcedureRateLimit = z.infer<typeof ProcedureRateLimitSchema>;

export const ProcedureAllowedAgentStatusesSchema = z
  .array(SendableAgentStatusSchema)
  .min(1)
  .refine(
    (items) => new Set(items).size === items.length,
    "allowedAgentStatuses must not contain duplicates",
  );

export const ProcedureScopeSchema = z
  .strictObject({
    owner: z.literal("all").optional(),
    role: z
      .enum(["self_only", "bound_project", "bound_work_group", "bound_issue"])
      .optional(),
    standaloneAgent: z.literal("self_only").optional(),
  })
  .refine(
    (scope) =>
      scope.owner !== undefined ||
      scope.role !== undefined ||
      scope.standaloneAgent !== undefined,
    "scope must declare at least one identity scope",
  );
export type ProcedureScope = z.infer<typeof ProcedureScopeSchema>;

export interface ProcedureMeta {
  readonly access?: ProcedureAccess;
  readonly cli?: ProcedureCli;
  readonly rateLimit?: ProcedureRateLimit;
  readonly allowedAgentStatuses?: readonly [AgentStatus, ...AgentStatus[]];
  readonly scope?: ProcedureScope;
}

export interface ProcedureRouteOptions {
  readonly method: HTTPMethod;
  readonly path: HTTPPath;
  readonly summary: string;
  readonly description: string;
  readonly tags: readonly [string, ...string[]];
  readonly successStatus?: number;
  readonly access: ProcedureAccess;
  readonly cli: ProcedureCli;
  readonly rateLimit?: ProcedureRateLimit;
  readonly allowedAgentStatuses?: readonly [AgentStatus, ...AgentStatus[]];
  readonly scope?: ProcedureScope;
}

export const baseProcedure = oc.$meta<ProcedureMeta>({}).errors(COMMON_ERRORS);

export function defineProcedure(
  options: ProcedureRouteOptions,
): ReturnType<typeof createConfiguredProcedure> {
  return createConfiguredProcedure(options);
}

function createConfiguredProcedure(options: ProcedureRouteOptions) {
  const security =
    options.access.auth === "bearer" ? [{ bearerAuth: [] }] : [];
  const meta: ProcedureMeta = {
    access: options.access,
    cli: options.cli,
    ...(options.rateLimit !== undefined
      ? { rateLimit: options.rateLimit }
      : {}),
    ...(options.allowedAgentStatuses !== undefined
      ? { allowedAgentStatuses: options.allowedAgentStatuses }
      : {}),
    ...(options.scope !== undefined ? { scope: options.scope } : {}),
  };
  return baseProcedure.meta(meta).route({
    method: options.method,
    path: options.path,
    summary: options.summary,
    description: options.description,
    tags: [...options.tags],
    ...(options.successStatus !== undefined
      ? { successStatus: options.successStatus }
      : {}),
    spec: (spec) => ({
      ...spec,
      security,
      "x-orca-access": options.access,
      "x-orca-cli": options.cli,
      ...(options.rateLimit !== undefined
        ? { "x-orca-rate-limit": options.rateLimit }
        : {}),
      ...(options.allowedAgentStatuses !== undefined
        ? { "x-orca-allowed-statuses": options.allowedAgentStatuses }
        : {}),
      ...(options.scope !== undefined ? { "x-orca-scope": options.scope } : {}),
    }),
  });
}

export interface ContractProcedureEntry {
  readonly keyPath: string;
  readonly procedure: AnyContractProcedure;
}

function collectProcedures(
  node: AnyContractRouter,
  prefix: readonly string[],
  out: ContractProcedureEntry[],
): void {
  if (isContractProcedure(node)) {
    out.push({ keyPath: prefix.join("."), procedure: node });
    return;
  }
  const entries = Object.entries(node).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  for (const [key, child] of entries) {
    collectProcedures(child, [...prefix, key], out);
  }
}

export function listContractProcedures(
  router: AnyContractRouter,
): readonly ContractProcedureEntry[] {
  const out: ContractProcedureEntry[] = [];
  collectProcedures(router, [], out);
  return out;
}

export function canIdentityCallProcedureAccess(
  identity: Identity,
  access: ProcedureAccess,
): boolean {
  if (access.auth !== "bearer") {
    return false;
  }
  if (!access.allowedIdentities.includes(identity.kind)) {
    return false;
  }
  if (identity.kind === "role" && access.allowedRoles !== undefined) {
    return access.allowedRoles.includes(identity.role);
  }
  return true;
}

export function readRecordProperty(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  for (const [entryKey, entryValue] of Object.entries(value)) {
    if (entryKey === key) {
      return entryValue;
    }
  }
  return undefined;
}
