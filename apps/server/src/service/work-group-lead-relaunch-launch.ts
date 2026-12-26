import { LOCAL_MACHINE_CODE, type Identity, type WorkGroupRosterDoc } from "@orca-board/contract";
import { failureCode } from "../adapters/failure-code.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { ProjectResolverPort } from "../adapters/project-resolver.ts";
import type { AuthService } from "./auth-service.ts";
import { buildScopedIds, parseHerdrAddress } from "./board-helpers.ts";
import type { WorkGroupCleanupTracker } from "./work-group-cleanup.ts";
import { reportLaunchFailure, runLaunchStep } from "./work-group-launch-failure.ts";
import { rollbackLaunchedRole, type LaunchedRoleRollbackState } from "./work-group-launch-rollback.ts";
import { resolveDirectLeadBackendUrl } from "./work-group-lead-target.ts";
import { stopMemberTerminal } from "./work-group-roster-ops.ts";
import type { LeadLaunchRequest, LeadLauncher } from "./work-group-lead-launch.ts";

/** What a relaunch needs from the backend. Any part may be missing here; a lead is only started with all of them. */
export interface LeadRelaunchWiring {
  readonly leadLauncher?: LeadLauncher;
  readonly authService?: AuthService;
  readonly projectResolver?: Pick<ProjectResolverPort, "resolveProject">;
  readonly cleanupTracker?: WorkGroupCleanupTracker;
  readonly getApiBaseUrl?: () => string;
  readonly getRemoteApiBaseUrl?: () => string | null;
  readonly allowInsecureRemoteSpawnUrl?: boolean;
  readonly logger?: ServerLogger;
}

export interface LeadRelaunchDeps {
  readonly launcher: LeadLauncher;
  readonly authService: AuthService;
  readonly projectResolver?: Pick<ProjectResolverPort, "resolveProject">;
  readonly cleanupTracker: WorkGroupCleanupTracker;
  readonly backendUrl: string;
  readonly logger: ServerLogger;
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
}

export interface LaunchedReplacementLead {
  readonly address: string;
  /** Stops the terminal, revokes its credential and removes its directory; returns why, worded as for a first launch. */
  readonly abandon: (err: unknown) => Promise<string>;
}

type Failure = { readonly ok: false; readonly reason: string };

/** A lead started without its settings would fall back to the user's personal ones, so a missing part refuses the relaunch. */
export function resolveLeadRelaunchDeps(
  wiring: LeadRelaunchWiring, herdr: Pick<LeadRelaunchDeps, "herdrClient" | "herdrDispatch">, isLocal = true,
): { readonly ok: true; readonly deps: LeadRelaunchDeps } | Failure {
  const { leadLauncher: launcher, authService, cleanupTracker, logger } = wiring;
  const getApiBaseUrl = wiring.getApiBaseUrl;
  if (launcher === undefined || authService === undefined || cleanupTracker === undefined || logger === undefined || getApiBaseUrl === undefined) {
    return { ok: false, reason: "Refusing to relaunch the lead: its settings, charter and credential cannot be staged" };
  }
  const urlRes = resolveDirectLeadBackendUrl(
    {
      localCoreId: null,
      getApiBaseUrl,
      ...(wiring.getRemoteApiBaseUrl !== undefined ? { getRemoteApiBaseUrl: wiring.getRemoteApiBaseUrl } : {}),
      ...(wiring.allowInsecureRemoteSpawnUrl !== undefined ? { allowInsecureRemoteSpawnUrl: wiring.allowInsecureRemoteSpawnUrl } : {}),
    },
    isLocal,
  );
  if (!urlRes.ok) {
    const reason = "message" in urlRes && typeof urlRes.message === "string"
      ? urlRes.message
      : "Refusing to relaunch the lead: backend URL is unavailable";
    return { ok: false, reason };
  }
  return {
    ok: true,
    deps: {
      launcher, authService, cleanupTracker, backendUrl: urlRes.url, logger, ...herdr,
      ...(wiring.projectResolver !== undefined ? { projectResolver: wiring.projectResolver } : {}),
    },
  };
}

/** The labels a first launch writes, minus the account. Others on the old terminal, such as its pending report, stay behind. */
const PRESERVED_LEAD_LABEL_KEYS: readonly string[] = [
  "group", "orca.managed", "orca.project", "orca.role", "orca.ticket", "orca.model", "orca.provider", "orca.name", "orca.effort",
];

export function buildReplacementLabels(oldLabels: Readonly<Record<string, string>>, roster: WorkGroupRosterDoc, newAccountAlias: string): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const key of PRESERVED_LEAD_LABEL_KEYS) {
    const value = oldLabels[key];
    if (value !== undefined) labels[key] = value;
  }
  labels["group"] = oldLabels["group"] ?? roster.groupId;
  labels["orca.role"] = oldLabels["orca.role"] ?? "lead";
  labels["orca.account"] = newAccountAlias;
  return labels;
}

/** Null once the terminal is gone; else why not, in words that hold nothing of the error. */
export async function stopSafely(dispatch: HerdrDispatchPort, address: string): Promise<string | null> {
  try {
    await stopMemberTerminal(dispatch, address);
    return null;
  } catch (err: unknown) {
    return `Failed to stop the previous lead terminal (${failureCode(err)})`;
  }
}

/** What herdr-core accepts as a terminal name; it must also be unique among live terminals. */
const TERMINAL_NAME_PATTERN = /^[a-z0-9_-]{1,32}$/u;
const TERMINAL_NAME_MAX = 32;

/** The next free name after the previous lead's: `lead-1`, `lead-1-r2`, …; a later relaunch goes back to the first free one. */
function freeName(stem: string, taken: ReadonlySet<string>): string {
  const withSuffix = (suffix: string): string => `${stem.slice(0, TERMINAL_NAME_MAX - suffix.length)}${suffix}`;
  let name = withSuffix("");
  for (let n = 2; taken.has(name); n += 1) name = withSuffix(`-r${String(n)}`);
  return name;
}

/**
 * Where the replacement goes: beside the previous lead, under a name of its own. The previous lead is still running when
 * the replacement starts, and herdr-core refuses a name a live terminal holds and cannot rename one.
 * The `orca.name` label is no source for the name: people edit it on the board, in any language.
 */
export function resolveReplacementPlacement(from: {
  readonly previous: HerdrTerminal; readonly terminals: readonly HerdrTerminal[]; readonly roleId: string; readonly issueNumber: number;
}): Pick<LeadLaunchRequest, "name" | "parent"> {
  const { previous } = from;
  const live = from.terminals.filter((t) => t.state === "live" && t.address !== previous.address);
  const parent = live.some((t) => t.address === previous.parent) ? previous.parent : null;
  const taken = new Set([...live, previous].flatMap((t) => (typeof t.name === "string" ? [t.name] : [])));
  // An unnamed terminal is listed under its address, which is not a name to hand on.
  if (typeof previous.name === "string" && previous.name !== previous.address && TERMINAL_NAME_PATTERN.test(previous.name)) {
    return { name: freeName(previous.name.replace(/-r\d+$/u, ""), taken), parent };
  }
  const ticket = `-${String(from.issueNumber)}`;
  const base = from.roleId.toLowerCase().replace(/[^a-z0-9_-]/gu, "-").slice(0, TERMINAL_NAME_MAX - ticket.length);
  return { name: freeName(`${base}${ticket}`, taken), parent };
}

/** Takes back everything set up so far and words the failure, the same way as for a first launch. */
async function abandonLead(deps: LeadRelaunchDeps, state: LaunchedRoleRollbackState, err: unknown): Promise<string> {
  const leftovers = await rollbackLaunchedRole(deps, "work_group_lead_relaunch_rollback", state);
  return reportLaunchFailure({ herdrClient: deps.herdrClient, logger: deps.logger, err, address: state.terminalAddress, leftovers });
}

function registerLead(
  deps: LeadRelaunchDeps, request: LeadLaunchRequest, lead: { readonly address: string; readonly dirPath: string; readonly token: string; readonly identity: Identity },
  state: LaunchedRoleRollbackState,
): void {
  const machineCode = request.target?.machineCode ?? LOCAL_MACHINE_CODE;
  const hcMachineName = request.target?.hcMachineName ?? LOCAL_MACHINE_CODE;
  const isLocal = request.target?.isLocal ?? true;
  const { agentId, terminalId } = buildScopedIds(machineCode, parseHerdrAddress(lead.address).rawLocalId);
  state.agentId = agentId;
  deps.authService.registerPreparedCredential({
    token: lead.token, identity: lead.identity, origin: "restricted_role", boundAgentId: agentId, isWorkerRole: request.role.toolPolicy === "worker",
  });
  state.credentialRegistered = true;
  deps.cleanupTracker.track({
    groupId: request.groupId, agentId, terminalId, address: lead.address, hcMachineName, isLocal, dirPath: lead.dirPath,
  });
  state.tracked = true;
}

/**
 * Stages the replacement lead and starts it with its own credential, next to the previous one: whether and when the
 * previous lead stops is the caller's to decide.
 */
export async function launchReplacementLead(
  deps: LeadRelaunchDeps, request: LeadLaunchRequest,
): Promise<{ readonly ok: true; readonly lead: LaunchedReplacementLead } | Failure> {
  const identity = deps.launcher.buildIdentity(request);
  if (identity === null) return { ok: false, reason: "The replacement lead has no valid identity for this group" };
  const state: LaunchedRoleRollbackState = { staged: null, terminalAddress: null, agentId: null, credentialRegistered: false, tracked: false };
  const abandon = (err: unknown): Promise<string> => abandonLead(deps, state, err);
  try {
    const token = deps.authService.generateSecretToken();
    const staged = await runLaunchStep("stage_files", () => deps.launcher.stage(request, { token, backendUrl: deps.backendUrl }, deps.logger));
    state.hcMachineName = request.target?.hcMachineName ?? LOCAL_MACHINE_CODE;
    state.staged = staged;
    const { address } = await runLaunchStep("start_terminal", () => deps.launcher.run(request, staged, deps.backendUrl));
    state.terminalAddress = address;
    registerLead(deps, request, { address, dirPath: staged.dirPath, token, identity }, state);
    return { ok: true, lead: { address, abandon } };
  } catch (err: unknown) {
    return { ok: false, reason: await abandon(err) };
  }
}
