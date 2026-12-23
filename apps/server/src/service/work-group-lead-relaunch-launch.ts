import type { AiProgramEntry, Identity, RoleEntry, WorkGroupDocGroupId } from "@orca-board/contract";
import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import { failureCode } from "../adapters/failure-code.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { AuthService } from "./auth-service.ts";
import { buildScopedIds, parseHerdrAddress } from "./board-helpers.ts";
import type { WorkGroupCleanupTracker } from "./work-group-cleanup.ts";
import { rollbackLaunchedRole, type LaunchedRoleRollbackState } from "./work-group-lead-launch.ts";
import { stopMemberTerminal } from "./work-group-roster-ops.ts";
import type { StagedRoleAssets } from "./work-group-staging.ts";

/** Everything that decides how a replacement lead starts, apart from its credential. */
export interface LeadLaunchRequest {
  readonly groupId: WorkGroupDocGroupId;
  readonly projectId: string;
  readonly issueNumber: number;
  readonly role: RoleEntry;
  readonly program: AiProgramEntry;
  /** Prefixes a finished launch command with the account the lead runs on. */
  readonly wrapCommand: (command: readonly string[]) => readonly string[];
  readonly cwd: string;
  readonly prompt: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly name: string;
  /** Null starts the terminal without a parent. */
  readonly parent: string | null;
}

/** The first-launch steps of a lead; a relaunch goes through the same ones instead of keeping its own. */
export interface LeadLauncher {
  /** Null when the group, project and role do not add up to a valid identity. */
  readonly buildIdentity: (request: LeadLaunchRequest) => Identity | null;
  /** Writes settings, permission rules, charter and credential file; rejects unless every one of them is in place. */
  readonly stage: (request: LeadLaunchRequest, credential: { readonly token: string; readonly backendUrl: string }) => Promise<StagedRoleAssets>;
  readonly run: (request: LeadLaunchRequest, staged: StagedRoleAssets, backendUrl: string) => Promise<HerdrTerminal>;
}

/** What a relaunch needs from the backend. Any part may be missing here; a lead is only started with all of them. */
export interface LeadRelaunchWiring {
  readonly leadLauncher?: LeadLauncher;
  readonly authService?: AuthService;
  readonly cleanupTracker?: WorkGroupCleanupTracker;
  readonly getApiBaseUrl?: () => string;
  readonly logger?: ServerLogger;
}

export interface LeadRelaunchDeps {
  readonly launcher: LeadLauncher;
  readonly authService: AuthService;
  readonly cleanupTracker: WorkGroupCleanupTracker;
  readonly backendUrl: string;
  readonly logger: ServerLogger;
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
}

export interface LaunchedReplacementLead {
  readonly address: string;
  /** Stops the terminal, revokes its credential and removes its directory; returns what could not be stopped. */
  readonly rollback: () => Promise<string | null>;
}

type Failure = { readonly ok: false; readonly reason: string };

/** A lead started without its settings would fall back to the user's personal ones, so a missing part refuses the relaunch. */
export function resolveLeadRelaunchDeps(
  wiring: LeadRelaunchWiring, herdr: Pick<LeadRelaunchDeps, "herdrClient" | "herdrDispatch">,
): { readonly ok: true; readonly deps: LeadRelaunchDeps } | Failure {
  const { leadLauncher: launcher, authService, cleanupTracker, logger } = wiring;
  const backendUrl = wiring.getApiBaseUrl?.() ?? "";
  if (launcher === undefined || authService === undefined || cleanupTracker === undefined || logger === undefined || backendUrl.length === 0) {
    return { ok: false, reason: "Refusing to relaunch the lead: its settings, charter and credential cannot be staged" };
  }
  return { ok: true, deps: { launcher, authService, cleanupTracker, backendUrl, logger, ...herdr } };
}

/** What herdr-core accepts as a terminal name; it must also be unique among live terminals. */
const TERMINAL_NAME_PATTERN = /^[a-z0-9_-]{1,32}$/u;
const TERMINAL_NAME_MAX = 32;

/**
 * Where the replacement goes: the name and parent of the previous lead, as far as herdr-core would still take them.
 * Settled before the previous lead is stopped, since a refused name would leave the group without any lead.
 * The `orca.name` label is no source for the name: people edit it on the board, in any language.
 */
export function resolveReplacementPlacement(from: {
  readonly previous: HerdrTerminal; readonly terminals: readonly HerdrTerminal[]; readonly roleId: string; readonly issueNumber: number;
}): Pick<LeadLaunchRequest, "name" | "parent"> {
  const { previous } = from;
  const live = from.terminals.filter((t) => t.state === "live" && t.address !== previous.address);
  const parent = live.some((t) => t.address === previous.parent) ? previous.parent : null;
  // An unnamed terminal is listed under its address, which is not a name to hand on.
  if (typeof previous.name === "string" && previous.name !== previous.address && TERMINAL_NAME_PATTERN.test(previous.name)) {
    return { name: previous.name, parent };
  }
  const base = from.roleId.toLowerCase().replace(/[^a-z0-9_-]/gu, "-");
  const withSuffix = (suffix: string): string => `${base.slice(0, TERMINAL_NAME_MAX - suffix.length)}${suffix}`;
  const ticket = `-${String(from.issueNumber)}`;
  const taken = new Set(live.map((t) => t.name));
  let name = withSuffix(ticket);
  for (let n = 2; taken.has(name); n += 1) name = withSuffix(`${ticket}-${String(n)}`);
  return { name, parent };
}

/** Stops the terminal first and on its own, so that one that cannot be stopped is reported instead of only logged. */
async function rollBack(deps: LeadRelaunchDeps, state: LaunchedRoleRollbackState): Promise<string | null> {
  let leftover: string | null = null;
  if (state.terminalAddress !== null) {
    try {
      await stopMemberTerminal(deps.herdrDispatch, state.terminalAddress);
    } catch (err: unknown) {
      leftover = `cleanup failed: ${failureCode(err)}`;
    }
  }
  await rollbackLaunchedRole(deps, "work_group_lead_relaunch_rollback", { ...state, terminalAddress: null });
  return leftover;
}

function registerLead(
  deps: LeadRelaunchDeps, request: LeadLaunchRequest, lead: { readonly address: string; readonly dirPath: string; readonly token: string; readonly identity: Identity },
  state: LaunchedRoleRollbackState,
): void {
  const { agentId, terminalId } = buildScopedIds(LOCAL_MACHINE_CODE, parseHerdrAddress(lead.address).rawLocalId);
  state.agentId = agentId;
  deps.authService.registerPreparedCredential({
    token: lead.token, identity: lead.identity, origin: "restricted_role", boundAgentId: agentId, isWorkerRole: request.role.toolPolicy === "worker",
  });
  state.credentialRegistered = true;
  deps.cleanupTracker.track({
    groupId: request.groupId, agentId, terminalId, address: lead.address, hcMachineName: LOCAL_MACHINE_CODE, isLocal: true, dirPath: lead.dirPath,
  });
  state.tracked = true;
}

/**
 * Stages the replacement lead, stops the previous one, then starts the replacement with its own credential.
 * The previous lead is stopped only once staging succeeded: a group whose staging failed still has a lead to retry from.
 */
export async function launchReplacementLead(
  deps: LeadRelaunchDeps, request: LeadLaunchRequest, stopPreviousLead: () => Promise<string | null>,
): Promise<{ readonly ok: true; readonly lead: LaunchedReplacementLead } | Failure> {
  const identity = deps.launcher.buildIdentity(request);
  if (identity === null) return { ok: false, reason: "The replacement lead has no valid identity for this group" };
  const state: LaunchedRoleRollbackState = { staged: null, terminalAddress: null, agentId: null, credentialRegistered: false, tracked: false };
  const fail = async (reason: string): Promise<Failure> => {
    const leftover = await rollBack(deps, state);
    return { ok: false, reason: leftover === null ? reason : `${reason} (${leftover})` };
  };
  let failedStep = "stage the settings and charter of the replacement lead";
  try {
    const token = deps.authService.generateSecretToken();
    const staged = await deps.launcher.stage(request, { token, backendUrl: deps.backendUrl });
    state.staged = staged;
    const stopFailure = await stopPreviousLead();
    if (stopFailure !== null) return await fail(stopFailure);
    failedStep = "start the replacement lead terminal";
    const { address } = await deps.launcher.run(request, staged, deps.backendUrl);
    state.terminalAddress = address;
    failedStep = "register the credential of the replacement lead";
    registerLead(deps, request, { address, dirPath: staged.dirPath, token, identity }, state);
    return { ok: true, lead: { address, rollback: () => rollBack(deps, state) } };
  } catch (err: unknown) {
    return fail(`Failed to ${failedStep} (${failureCode(err)})`);
  }
}
