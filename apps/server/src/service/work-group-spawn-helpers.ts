import { hasEmbeddedAgyEffortTier } from "@orca-board/charters";
import {
  LOCAL_MACHINE_CODE,
  SlotScopeSchema,
  normalizeRoleAccountAliases,
  parseModelMetadata,
  type AccountBindingEntry,
  type AgentId,
  type AiProgramEntry,
  type Identity,
  type ProjectOverridesTable,
  type ReasoningEffort,
  type RoleEntry,
  type SpawnWorkGroupInput,
  type SpawnWorkGroupWorktreeInput,
  type WorkGroupRosterDoc,
  type WorkflowNode,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { ProjectResolverPort } from "../adapters/project-resolver.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { AuthService } from "./auth-service.ts";
import type { BoardService } from "./board-service.ts";
import type { WorkGroupServiceError } from "./work-group-access.ts";
import type { AccountSelectionRuntime } from "./work-group-account-runtime.ts";
import type { WorkGroupCleanupTracker } from "./work-group-cleanup.ts";
import type { GeminiAppPreflightChecker } from "./work-group-gemini-preflight.ts";
import type { MergeMethodOverrideOrigin } from "./work-group-node-checks.ts";
import type { WorkGroupQuoteSync } from "./work-group-quote-sync.ts";
import { acquireSlotInDoc, releaseGroupHoldersInDoc, type SlotDeps } from "./work-group-slots.ts";
import type { SpawnPreCheckOutcome, ResolvedSpawnTargetMachine, ValidatedRoleAndTarget } from "./work-group-spawn-checks.ts";
import { resolveRoleTerminalPath, type StagedRoleAssets } from "./work-group-staging.ts";
import type { MachineLookupContext } from "./work-group-terminal-address.ts";
import { provisionWorkGroupWorktree } from "./work-group-worktree.ts";

export interface SpawnWorkGroupDeps {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly boardService: BoardService;
  readonly store: StoragePort;
  readonly authService?: AuthService;
  readonly projectResolver?: Pick<ProjectResolverPort, "resolveProject">;
  readonly cleanupTracker: WorkGroupCleanupTracker;
  readonly activePendingSlotHolders: Set<string>;
  readonly activeSpawningAgentIds: Set<AgentId>;
  readonly callerIdentity: Identity;
  readonly roles: readonly RoleEntry[];
  readonly aiPrograms: readonly AiProgramEntry[];
  readonly workflow: readonly WorkflowNode[];
  readonly accountBindings: readonly AccountBindingEntry[];
  readonly projectOverrides?: ProjectOverridesTable;
  readonly projectMergeMethodOrigins?: Readonly<Record<string, MergeMethodOverrideOrigin>>;
  readonly localCoreId: string | null;
  readonly accountRuntime?: AccountSelectionRuntime;
  readonly listRosters?: () => Promise<readonly WorkGroupRosterDoc[]>;
  readonly geminiPreflight: GeminiAppPreflightChecker;
  readonly quoteSync?: WorkGroupQuoteSync;
  readonly getApiBaseUrl: () => string;
  readonly getRemoteApiBaseUrl?: () => string | null;
  readonly allowInsecureRemoteSpawnUrl?: boolean;
  readonly logger: ServerLogger;
  readonly nowIso: string;
}

export interface SlotReservationSpec {
  readonly scope: string;
  readonly limit?: number;
}

export function buildSlotReservations(
  roster: WorkGroupRosterDoc,
  role: RoleEntry,
  extraScopes: readonly string[] | undefined,
): SlotReservationSpec[] {
  const seen = new Set<string>();
  const specs: SlotReservationSpec[] = [];
  if (role.maxConcurrentPerProject !== undefined) {
    const scope = SlotScopeSchema.parse(`project:${roster.projectId}`);
    seen.add(scope);
    specs.push({ scope, limit: role.maxConcurrentPerProject });
  }
  for (const extra of extraScopes ?? []) {
    if (!seen.has(extra)) {
      seen.add(extra);
      specs.push({ scope: extra });
    }
  }
  return specs;
}

export async function reserveSlotsForPendingSpawn(
  slotDeps: SlotDeps,
  specs: readonly SlotReservationSpec[],
  pendingHolder: string,
  machineCtx: MachineLookupContext,
): Promise<{ readonly ok: true } | WorkGroupServiceError> {
  for (const spec of specs) {
    const acquired = await acquireSlotInDoc(
      slotDeps,
      { scope: spec.scope, holder: pendingHolder, ...(spec.limit !== undefined ? { limit: spec.limit } : {}) },
      machineCtx,
    );
    if (acquired.status !== "acquired") {
      await releaseGroupHoldersInDoc(slotDeps, [pendingHolder], machineCtx);
      return { ok: false, code: "INVALID_INPUT", field: "slotScopes", message: `Concurrency slot "${spec.scope}" is full.` };
    }
  }
  return { ok: true };
}

export function resolveSpawnDisplayName(
  input: SpawnWorkGroupInput,
  roster: WorkGroupRosterDoc,
  role: RoleEntry,
): string {
  const ticket = input.ticket ?? roster.issueNumber;
  return input.name ?? `${role.id}-${String(ticket)}`;
}

/**
 * agy drops both the model and the effort for its own default model when `--effort`
 * disagrees with the tier in the model name (#1314), so there the name decides alone.
 */
function isEffortSetByModelName(
  role: Pick<RoleEntry, "model">,
  program: Pick<AiProgramEntry, "adapter">,
): boolean {
  return program.adapter === "builtin:agy" && hasEmbeddedAgyEffortTier(role.model);
}

/** The effort a role's terminal really runs with, as written to the `orca.effort` label. */
export function resolveRoleEffort(
  role: Pick<RoleEntry, "effort" | "model">,
  program: Pick<AiProgramEntry, "adapter">,
): ReasoningEffort | null {
  const modelEffort = parseModelMetadata(role.model).effort;
  return isEffortSetByModelName(role, program) ? modelEffort : (role.effort ?? modelEffort);
}

export function appendExplicitEffortArg(
  command: readonly string[],
  role: Pick<RoleEntry, "effort" | "model">,
  program: Pick<AiProgramEntry, "adapter">,
): readonly string[] {
  if (role.effort === undefined || isEffortSetByModelName(role, program)) {
    return command;
  }
  if (program.adapter !== "builtin:claude_code" && program.adapter !== "builtin:agy") {
    return command;
  }
  const hasEffortFlag = command.some(
    (arg) => arg === "--effort" || arg.startsWith("--effort="),
  );
  if (hasEffortFlag) {
    return command;
  }
  return [...command, "--effort", role.effort];
}

export function buildSpawnTerminalLabels(
  input: SpawnWorkGroupInput,
  roster: WorkGroupRosterDoc,
  validated: ValidatedRoleAndTarget,
  preChecks: SpawnPreCheckOutcome,
): Record<string, string> {
  const { role, program } = validated;
  const resolvedEffort = resolveRoleEffort(role, program);
  const primaryAccountAlias = normalizeRoleAccountAliases(role.accountAlias)[0];
  return {
    group: input.groupId,
    "orca.managed": "1",
    "orca.project": roster.projectId,
    "orca.role": role.id,
    "orca.provider": program.id,
    "orca.name": resolveSpawnDisplayName(input, roster, role),
    "orca.ticket": String(input.ticket ?? roster.issueNumber),
    "orca.model": role.model,
    ...(resolvedEffort !== null ? { "orca.effort": resolvedEffort } : {}),
    ...(primaryAccountAlias !== undefined ? { "orca.account": primaryAccountAlias } : {}),
    ...(preChecks.degradedToSameVendor ? { "orca.vendor.degraded": "true" } : {}),
    ...(preChecks.sameVendorReview === true ? { "orca.vendor.same_review": "true" } : {}),
  };
}

export function buildSpawnTerminalEnv(
  input: SpawnWorkGroupInput,
  validated: ValidatedRoleAndTarget,
  staged: StagedRoleAssets,
  backendUrl: string,
): Record<string, string> {
  const { role, target } = validated;
  return {
    ...staged.providerEnv,
    PATH: resolveRoleTerminalPath(staged),
    ORCA_API_URL: backendUrl,
    ORCA_TOKEN_FILE: staged.credentialFilePath,
    ORCA_WORK_GROUP_ID: input.groupId,
    ORCA_ROLE: role.id,
    ...(role.toolPolicy === "worker" ? { ORCA_ROLE_BRANCH: staged.roleBranch ?? "" } : {}),
    ORCA_MACHINE: target.isLocal ? LOCAL_MACHINE_CODE : target.hcMachineName,
  };
}

export async function provisionOptionalWorktree(
  deps: Pick<SpawnWorkGroupDeps, "herdrClient" | "herdrDispatch" | "logger">,
  hcMachineName: string,
  wt: SpawnWorkGroupWorktreeInput | undefined,
): Promise<{ readonly ok: true; readonly created: boolean } | WorkGroupServiceError> {
  if (wt === undefined) return { ok: true, created: false };
  const res = await provisionWorkGroupWorktree(
    { client: deps.herdrClient, dispatch: deps.herdrDispatch, logger: deps.logger },
    {
      machine: hcMachineName,
      originUrl: wt.originUrl,
      repoPath: wt.repoPath,
      worktreePath: wt.worktreePath,
      branch: wt.branch,
      base: wt.baseRef !== undefined ? { kind: "new_branch", baseRef: wt.baseRef } : { kind: "remote_branch" },
    },
  );
  return res.ok
    ? { ok: true, created: true }
    : { ok: false, code: "INVALID_INPUT", field: "worktree", message: res.message };
}

export async function ensureRemoteQuoteSnapshotSynced(params: {
  readonly quoteSync: WorkGroupQuoteSync | undefined;
  readonly target: ResolvedSpawnTargetMachine;
}): Promise<{ readonly ok: true } | WorkGroupServiceError> {
  if (params.target.isLocal) return { ok: true };
  if (params.quoteSync === undefined) {
    return {
      ok: false, code: "INVALID_INPUT", field: "machine",
      message: `Refusing remote spawn on "${params.target.hcMachineName}" because quote snapshot sync service is unavailable.`,
    };
  }
  const quoteRes = await params.quoteSync.ensureMachineQuoteSnapshot(params.target.hcMachineName);
  if (quoteRes.ok) return { ok: true };
  return {
    ok: false, code: "INVALID_INPUT", field: "machine",
    message: `Refusing remote spawn on "${params.target.hcMachineName}" because owner quote snapshot sync failed: ${quoteRes.reason}`,
  };
}
