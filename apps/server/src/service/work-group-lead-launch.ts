import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { resolveRoleCharterBundle } from "@orca-board/charters";
import {
  DEFAULT_LEAD_ROLE_ID, LOCAL_MACHINE_CODE,
  WorkGroupRoleIdentitySchema, WorkGroupRosterDocSchema, normalizeRoleAccountAliases, workGroupRosterDocName,
  type AccountBindingEntry, type AiProgramEntry, type Identity, type RoleEntry,
  type StartWorkGroupInput, type StartWorkGroupOutput, type WorkGroupDocGroupId,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { ProjectResolverPort } from "../adapters/project-resolver.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { AuthService } from "./auth-service.ts";
import type { BoardService } from "./board-service.ts";
import { ensureMasterBaseTerminal, holdBaseForLaunch, type BaseTerminalFlight } from "./work-group-base-terminal.ts";
import { buildScopedIds, parseHerdrAddress } from "./board-helpers.ts";
import type { WorkGroupResult, WorkGroupServiceError } from "./work-group-access.ts";
import type { WorkGroupCleanupTracker } from "./work-group-cleanup.ts";
import { readDocOrNull } from "./work-group-doc-cas.ts";
import { deliverFirstMessage } from "./work-group-first-message.ts";
import { GEMINI_APP_RUNNER_FILENAME, buildGeminiAppRunnerScript } from "./work-group-gemini-runner.ts";
import { reportLaunchFailure, runLaunchStep } from "./work-group-launch-failure.ts";
import { rollbackLaunchedRole, runSafeRollback, type LaunchedRoleRollbackState } from "./work-group-launch-rollback.ts";
import { resolveDirectLeadBackendUrl, resolveDirectLeadTarget } from "./work-group-lead-target.ts";
import { formatPreflightRefusalMessage, runControllerDevicePreflight } from "./work-group-preflight-expected.ts";
import type { WorkGroupQuoteSync } from "./work-group-quote-sync.ts";
import {
  disbandWorkGroupInDocs, generateGroupId, startWorkGroupInDocs, type RosterOpContext,
} from "./work-group-roster-ops.ts";
import type { ResolvedSpawnTargetMachine } from "./work-group-spawn-checks.ts";
import { appendExplicitEffortArg, ensureRemoteQuoteSnapshotSynced, resolveRoleEffort } from "./work-group-spawn-helpers.ts";
import { applyAccountBindingToCommand, resolveSelectionMachineId, validateRoleAccountBinding } from "./work-group-spawn-wiring.ts";
import { resolveRoleTerminalPath, stageWorkGroupRoleAssets, type StagedRoleAssets } from "./work-group-staging.ts";
import { buildMachineLookupFromViews } from "./work-group-terminal-address.ts";

export interface DirectLeadLaunchDeps {
  readonly ctx: RosterOpContext; readonly herdrClient: HerdrClientPort; readonly herdrDispatch: HerdrDispatchPort;
  readonly boardService?: Pick<BoardService, "listMachineStates">; readonly store?: Pick<StoragePort, "ensureMachineCode">;
  readonly authService?: AuthService; readonly projectResolver?: Pick<ProjectResolverPort, "resolveProject">;
  readonly quoteSync?: WorkGroupQuoteSync;
  readonly cleanupTracker: WorkGroupCleanupTracker; readonly baseTerminalFlight?: BaseTerminalFlight;
  readonly roles: readonly RoleEntry[]; readonly aiPrograms: readonly AiProgramEntry[]; readonly accountBindings: readonly AccountBindingEntry[];
  readonly localCoreId: string | null; readonly getApiBaseUrl: () => string;
  readonly getRemoteApiBaseUrl?: () => string | null; readonly allowInsecureRemoteSpawnUrl?: boolean;
  readonly logger: ServerLogger; readonly nowIso?: string;
}
export type { BaseTerminalFlight };
interface ValidatedDirectLead {
  readonly role: RoleEntry; readonly program: AiProgramEntry;
  readonly target: ResolvedSpawnTargetMachine; readonly backendUrl: string;
}

function invalidInput(field: string, message: string): WorkGroupServiceError {
  return { ok: false, code: "INVALID_INPUT", field, message };
}

function validateDirectLeadRole(
  deps: DirectLeadLaunchDeps,
  input: StartWorkGroupInput,
): { readonly ok: true; readonly role: RoleEntry; readonly program: AiProgramEntry } | WorkGroupServiceError {
  const roleId = input.leadRole ?? DEFAULT_LEAD_ROLE_ID;
  const role = deps.roles.find((r) => r.id === roleId);
  if (role === undefined) return invalidInput("leadRole", `Unknown role "${roleId}" in orchestration role table.`);
  if (!role.canSpawnChildren) {
    return invalidInput("leadRole", `Role "${role.id}" cannot start a work group because canSpawnChildren is false.`);
  }
  const program = deps.aiPrograms.find((p) => p.id === role.aiProgram);
  if (program === undefined) return invalidInput("leadRole", `Role "${role.id}" references unknown AI program "${role.aiProgram}".`);
  if (role.invocation !== program.mode) {
    return invalidInput("leadRole", `Role "${role.id}" invocation "${role.invocation}" does not match AI program "${program.id}" mode "${program.mode}".`);
  }
  return { ok: true, role, program };
}

async function allocateUniqueGroupId(herdrClient: HerdrClientPort, issueNumber: number): Promise<WorkGroupDocGroupId> {
  for (let i = 0; i < 8; i += 1) {
    const candidate = generateGroupId(issueNumber);
    const existing = await readDocOrNull(herdrClient, workGroupRosterDocName(candidate), (raw) => WorkGroupRosterDocSchema.parse(raw));
    if (existing.value === null) return candidate;
  }
  throw new Error("failed to allocate unique work group id");
}

function buildLeadLabels(groupId: WorkGroupDocGroupId, displayName: string, input: StartWorkGroupInput, role: RoleEntry, program: AiProgramEntry): Record<string, string> {
  const effort = resolveRoleEffort(role, program);
  const primaryAccountAlias = normalizeRoleAccountAliases(role.accountAlias)[0];
  return {
    group: groupId, "orca.managed": "1", "orca.project": input.projectId, "orca.role": role.id, "orca.ticket": String(input.issueNumber),
    "orca.model": role.model, "orca.provider": program.id, "orca.name": displayName,
    ...(effort !== null ? { "orca.effort": effort } : {}),
    ...(primaryAccountAlias !== undefined ? { "orca.account": primaryAccountAlias } : {}),
  };
}

function buildLeadInitialPrompt(role: RoleEntry, prompt?: string): string {
  const bundle = resolveRoleCharterBundle(role.id, role.charter, undefined, role.rootRoleId);
  const parts = [bundle.commonRules, bundle.roleCharter];
  if (prompt !== undefined && prompt.trim().length > 0) parts.push(prompt);
  return parts.join("\n\n");
}

export function buildDispatcherLabels(
  dispatchId: string,
  displayName: string,
  projectId: string,
  role: RoleEntry,
  program: AiProgramEntry,
): Record<string, string> {
  const effort = resolveRoleEffort(role, program);
  const primaryAccountAlias = normalizeRoleAccountAliases(role.accountAlias)[0];
  return {
    "orca.managed": "1",
    "orca.role": role.id,
    "orca.provider": program.id,
    "orca.name": displayName,
    "orca.model": role.model,
    "orca.dispatch": dispatchId,
    "orca.project": projectId,
    ...(effort !== null ? { "orca.effort": effort } : {}),
    ...(primaryAccountAlias !== undefined ? { "orca.account": primaryAccountAlias } : {}),
  };
}

export function buildDispatcherInitialPrompt(role: RoleEntry, event: string): string {
  const bundle = resolveRoleCharterBundle(role.id, role.charter, undefined, role.rootRoleId);
  return [bundle.commonRules, bundle.roleCharter, event].join("\n\n");
}

async function rollbackDirectLead(deps: DirectLeadLaunchDeps, groupId: WorkGroupDocGroupId, state: LaunchedRoleRollbackState): Promise<readonly string[]> {
  const leftovers = await rollbackLaunchedRole(deps, "work_group_direct_lead_rollback", state);
  if (state.docsCreated !== true) return leftovers;
  return [...leftovers, ...await runSafeRollback(deps.logger, "work_group_direct_lead_rollback_docs_failed", "work group record", async () => {
    await disbandWorkGroupInDocs(deps.ctx, { groupId, force: false });
  })];
}

/** Everything that decides how a lead starts, apart from its credential. */
export interface LeadLaunchRequest {
  readonly groupId: WorkGroupDocGroupId;
  readonly projectId: string;
  readonly issueNumber: number;
  readonly role: RoleEntry;
  readonly program: AiProgramEntry;
  readonly target?: ResolvedSpawnTargetMachine;
  /** Prefixes a finished launch command with the account the lead runs on. */
  readonly wrapCommand: (command: readonly string[]) => readonly string[];
  readonly cwd: string | undefined;
  readonly prompt: string | undefined;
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
  readonly stage: (
    request: LeadLaunchRequest,
    credential: { readonly token: string; readonly backendUrl: string },
    logger?: Pick<ServerLogger, "warn">,
  ) => Promise<StagedRoleAssets>;
  readonly run: (request: LeadLaunchRequest, staged: StagedRoleAssets, backendUrl: string) => Promise<HerdrTerminal>;
}

function buildLeadIdentity({ groupId, projectId, issueNumber, role, target }: Pick<LeadLaunchRequest, "groupId" | "projectId" | "issueNumber" | "role" | "target">) {
  const machineCode = target?.machineCode ?? LOCAL_MACHINE_CODE;
  return WorkGroupRoleIdentitySchema.safeParse({
    kind: "role", role: role.id, machineCode, projectId, workGroupId: `${machineCode}:${groupId}`,
    issueNumber, roleInstanceId: `rol:${randomBytes(6).toString("hex")}`,
  });
}

export function createLeadLauncher(
  deps: Pick<DirectLeadLaunchDeps, "herdrClient" | "herdrDispatch"> & { readonly logger: Pick<ServerLogger, "warn"> },
): LeadLauncher {
  return {
    buildIdentity: (request) => buildLeadIdentity(request).data ?? null,
    stage: ({ role, program, target, wrapCommand, cwd, prompt, issueNumber }, credential, stageLogger) => {
      const logger = stageLogger ?? deps.logger;
      return stageWorkGroupRoleAssets({
        herdrClient: deps.herdrClient, herdrDispatch: deps.herdrDispatch,
        logger,
        hcMachineName: target?.hcMachineName ?? LOCAL_MACHINE_CODE, isLocal: target?.isLocal ?? true, role, program,
        wrapCliCommand: (command) => wrapCommand(appendExplicitEffortArg(command, role, program)),
        ...(program.mode === "gemini_app" ? { geminiRunner: { filename: GEMINI_APP_RUNNER_FILENAME, script: buildGeminiAppRunnerScript() } } : {}),
        ...credential, ...(cwd !== undefined ? { cwd } : {}), ticket: issueNumber, ...(prompt !== undefined ? { prompt } : {}),
      });
    },
    run: ({ groupId, role, target, cwd, name, parent, labels }, staged, backendUrl) => {
      const machineCode = target?.machineCode ?? LOCAL_MACHINE_CODE;
      const isLocal = target?.isLocal ?? true;
      const hcMachineName = target?.hcMachineName ?? LOCAL_MACHINE_CODE;
      return deps.herdrDispatch.runTerminal({
        ...(isLocal
          ? (parent !== null ? { parent } : { noParent: true })
          : { on: hcMachineName, ...(parent !== null ? { caller: parent, outliveParent: true } : { noParent: true }) }),
        ...(cwd !== undefined ? { cwd } : {}), name, argv: staged.command, labels,
        env: {
          ...staged.providerEnv, PATH: resolveRoleTerminalPath(staged), ORCA_API_URL: backendUrl,
          ORCA_TOKEN_FILE: staged.credentialFilePath, ORCA_WORK_GROUP_ID: groupId, ORCA_ROLE: role.id,
          ...(role.toolPolicy === "worker" ? { ORCA_ROLE_BRANCH: staged.roleBranch ?? "" } : {}),
          ORCA_MACHINE: machineCode,
        },
      });
    },
  };
}

async function stageAndRunLeadTerminal(params: {
  readonly deps: DirectLeadLaunchDeps;
  readonly groupId: WorkGroupDocGroupId;
  readonly input: StartWorkGroupInput;
  readonly validated: ValidatedDirectLead;
  readonly baseAddress: string;
  readonly token: string;
  readonly state: LaunchedRoleRollbackState;
}) {
  const { deps, groupId, input, validated: { role, program, target, backendUrl }, state } = params;
  const name = input.name ?? `${role.id}-${String(input.issueNumber)}`;
  const launcher = createLeadLauncher(deps);
  const request: LeadLaunchRequest = {
    groupId, projectId: input.projectId, issueNumber: input.issueNumber, role, program, target, cwd: input.cwd, prompt: input.prompt,
    name, parent: params.baseAddress, labels: buildLeadLabels(groupId, name, input, role, program),
    wrapCommand: (command) => applyAccountBindingToCommand({
      command, role, targetMachineCoreId: resolveSelectionMachineId(target), targetMachineName: target.hcMachineName,
      accountBindings: deps.accountBindings, localCoreId: deps.localCoreId,
    }),
  };
  const staged = await runLaunchStep("stage_files", () => launcher.stage(request, { token: params.token, backendUrl }, deps.logger));
  state.hcMachineName = target.hcMachineName;
  state.staged = staged;
  const terminal = await runLaunchStep("start_terminal", () => launcher.run(request, staged, backendUrl));
  state.terminalAddress = terminal.address;
  return { staged, terminal };
}

function checkRemoteLeadCwd(
  cwd: string | undefined,
  machineSpecified: boolean,
  target: ResolvedSpawnTargetMachine,
  logger: Pick<ServerLogger, "getSanitizerContext">,
): WorkGroupServiceError | null {
  if (target.isLocal || cwd === undefined) return null;
  if (cwd === "~" || cwd.startsWith("~/")) {
    return invalidInput(
      "cwd",
      `A path starting with "~" cannot be expanded for remote machine "${target.machineCode}". Pass an absolute path on "${target.machineCode}" instead.`,
    );
  }
  if (!machineSpecified) {
    const controllerHome = (logger.getSanitizerContext?.().homeDir ?? homedir()).replace(/\/+$/u, "");
    if (controllerHome.length > 0 && (cwd === controllerHome || cwd.startsWith(`${controllerHome}/`))) {
      return invalidInput(
        "cwd",
        `Refusing to use controller home directory path for remote machine "${target.machineCode}" when "machine" is omitted. Pass an absolute path on "${target.machineCode}" instead.`,
      );
    }
  }
  return null;
}

export async function startWorkGroupWithDirectLead(
  deps: DirectLeadLaunchDeps,
  input: StartWorkGroupInput,
  issueQueue: readonly number[] = [],
): Promise<WorkGroupResult<StartWorkGroupOutput>> {
  if (deps.authService === undefined) return { ok: false, code: "BACKEND_UNAVAILABLE", message: "authService unavailable" };
  const roleRes = validateDirectLeadRole(deps, input);
  if (!roleRes.ok) return roleRes;
  const listed = await runLaunchStep("prepare", () => deps.herdrClient.listTerminals(true));
  const targetRes = resolveDirectLeadTarget({
    deps, input, role: roleRes.role, program: roleRes.program, machines: listed.machines,
  });
  if (!targetRes.ok) return targetRes;
  const cwdErr = checkRemoteLeadCwd(input.cwd, input.machine !== undefined, targetRes.target, deps.logger);
  if (cwdErr !== null) return cwdErr;
  const bindingRes = validateRoleAccountBinding({
    role: roleRes.role, program: roleRes.program, target: targetRes.target, accountBindings: deps.accountBindings, localCoreId: deps.localCoreId,
  });
  if (!bindingRes.ok) return bindingRes;
  const urlRes = resolveDirectLeadBackendUrl(deps, targetRes.target.isLocal);
  if (!urlRes.ok) return urlRes;
  const validated: ValidatedDirectLead = {
    role: roleRes.role, program: roleRes.program, target: targetRes.target, backendUrl: urlRes.url,
  };
  // 从找底座到组记下来（起失败的话到回滚完）都占着它：别的组这时解散不关。
  const release = await holdBaseForLaunch(deps.ctx.herdrClient);
  try {
    const freshListed = await runLaunchStep("prepare", () => deps.herdrClient.listTerminals(true));
    return await launchDirectLead(deps, input, validated, freshListed, issueQueue);
  } finally {
    release();
  }
}

async function launchDirectLead(
  deps: DirectLeadLaunchDeps,
  input: StartWorkGroupInput,
  validated: ValidatedDirectLead,
  listed: Awaited<ReturnType<HerdrClientPort["listTerminals"]>>,
  issueQueue: readonly number[],
): Promise<WorkGroupResult<StartWorkGroupOutput>> {
  if (deps.authService === undefined) return { ok: false, code: "BACKEND_UNAVAILABLE", message: "authService unavailable" };
  const { role, target } = validated;
  if (!target.isLocal) {
    const preflight = await runLaunchStep("prepare", () => runControllerDevicePreflight(deps.herdrClient, target.hcMachineName));
    if (!preflight.ok) return invalidInput("machine", formatPreflightRefusalMessage(preflight));
    const quoteRes = await runLaunchStep("prepare", () => ensureRemoteQuoteSnapshotSynced({ quoteSync: deps.quoteSync, target }));
    if (!quoteRes.ok) return quoteRes;
  }
  const { base, groupId } = await runLaunchStep("prepare", async () => {
    const machineCtx = buildMachineLookupFromViews({ ...deps.ctx, machines: listed.machines });
    const ensured = await ensureMasterBaseTerminal(deps.herdrClient, deps.herdrDispatch, listed.terminals, machineCtx, deps.baseTerminalFlight);
    return { base: ensured, groupId: await allocateUniqueGroupId(deps.herdrClient, input.issueNumber) };
  });
  const identityRes = buildLeadIdentity({ groupId, projectId: input.projectId, issueNumber: input.issueNumber, role, target });
  if (!identityRes.success) {
    return invalidInput("leadRole", `Lead identity rejected for "${role.id}": ${identityRes.error.issues.map((i) => i.message).join("; ")}`);
  }
  const state: LaunchedRoleRollbackState = { staged: null, terminalAddress: null, agentId: null, credentialRegistered: false, tracked: false, docsCreated: false };
  try {
    const token = deps.authService.generateSecretToken();
    const { staged, terminal } = await stageAndRunLeadTerminal({ deps, groupId, input, validated, baseAddress: base.address, token, state });
    const { agentId, terminalId } = buildScopedIds(target.machineCode, parseHerdrAddress(terminal.address).rawLocalId);
    state.agentId = agentId;
    deps.authService.registerPreparedCredential({ token, identity: identityRes.data, origin: "restricted_role", boundAgentId: agentId, isWorkerRole: role.toolPolicy === "worker" });
    state.credentialRegistered = true;
    deps.cleanupTracker.track({ groupId, agentId, terminalId, address: terminal.address, hcMachineName: target.hcMachineName, isLocal: target.isLocal, dirPath: staged.dirPath });
    state.tracked = true;
    state.docsCreated = true;
    const started = await runLaunchStep("record", () => startWorkGroupInDocs(deps.ctx, { projectId: input.projectId, issueNumber: input.issueNumber, leadTerminalId: terminalId, groupId }, issueQueue));
    const { trustConfirmed } = await deliverFirstMessage({
      ...deps, address: terminal.address, prompt: buildLeadInitialPrompt(role, input.prompt), program: validated.program,
      place: { cwd: input.cwd ?? terminal.cwd, machine: target.hcMachineName, machineCode: target.machineCode, projectId: input.projectId },
    });
    return {
      ok: true,
      output: { ...started, baseTerminalId: base.terminalId, leadLaunched: true, ...(trustConfirmed !== undefined ? { trustConfirmed } : {}) },
    };
  } catch (err: unknown) {
    const leftovers = await rollbackDirectLead(deps, groupId, state);
    return { ok: false, code: "BACKEND_UNAVAILABLE", message: await reportLaunchFailure({ ...deps, err, address: state.terminalAddress, leftovers }) };
  }
}
