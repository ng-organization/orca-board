import { randomBytes } from "node:crypto";
import { resolveRoleCharterBundle } from "@orca-board/charters";
import {
  DEFAULT_LEAD_ROLE_ID, LOCAL_MACHINE_CODE, ORCA_BASE_ROLE_LABEL, ORCA_BASE_TERMINAL_NAME,
  WorkGroupRoleIdentitySchema, WorkGroupRosterDocSchema, normalizeRoleAccountAliases, parseModelMetadata, resolveRoleTargetMachine, workGroupRosterDocName,
  type AccountBindingEntry, type AgentId, type AiProgramEntry, type RoleEntry,
  type StartWorkGroupInput, type StartWorkGroupOutput, type WorkGroupDocGroupId,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { AuthService } from "./auth-service.ts";
import { buildScopedIds, parseHerdrAddress } from "./board-helpers.ts";
import type { WorkGroupResult, WorkGroupServiceError } from "./work-group-access.ts";
import type { WorkGroupCleanupTracker } from "./work-group-cleanup.ts";
import { readDocOrNull } from "./work-group-doc-cas.ts";
import { deliverFirstMessage } from "./work-group-first-message.ts";
import { GEMINI_APP_RUNNER_FILENAME, buildGeminiAppRunnerScript } from "./work-group-gemini-runner.ts";
import { launchErrorKind, reportLaunchFailure, runLaunchStep } from "./work-group-launch-failure.ts";
import {
  disbandWorkGroupInDocs, generateGroupId, startWorkGroupInDocs, stopMemberTerminal, type RosterOpContext,
} from "./work-group-roster-ops.ts";
import { appendExplicitEffortArg } from "./work-group-spawn-helpers.ts";
import { applyAccountBindingToCommand, validateRoleAccountBinding } from "./work-group-spawn-wiring.ts";
import { removeStagedRoleDir, stageWorkGroupRoleAssets, type StagedRoleAssets } from "./work-group-staging.ts";
import { buildMachineLookupFromViews, resolveTerminalRef, type MachineLookupContext } from "./work-group-terminal-address.ts";

interface BaseTerminalRef { readonly terminalId: string; readonly address: string; }
export interface BaseTerminalFlight { current: Promise<BaseTerminalRef> | null; }
export interface DirectLeadLaunchDeps {
  readonly ctx: RosterOpContext; readonly herdrClient: HerdrClientPort; readonly herdrDispatch: HerdrDispatchPort;
  readonly authService?: AuthService; readonly cleanupTracker: WorkGroupCleanupTracker; readonly baseTerminalFlight?: BaseTerminalFlight;
  readonly roles: readonly RoleEntry[]; readonly aiPrograms: readonly AiProgramEntry[]; readonly accountBindings: readonly AccountBindingEntry[];
  readonly localCoreId: string | null; readonly getApiBaseUrl: () => string; readonly logger: ServerLogger;
}
interface ValidatedDirectLead { readonly role: RoleEntry; readonly program: AiProgramEntry; readonly backendUrl: string; }

function invalidInput(field: string, message: string): WorkGroupServiceError {
  return { ok: false, code: "INVALID_INPUT", field, message };
}

function validateDirectLeadRequest(
  deps: DirectLeadLaunchDeps,
  input: StartWorkGroupInput,
): { readonly ok: true; readonly value: ValidatedDirectLead } | WorkGroupServiceError {
  const roleId = input.leadRole ?? DEFAULT_LEAD_ROLE_ID;
  if (input.machine !== undefined && input.machine !== LOCAL_MACHINE_CODE) {
    return invalidInput(
      "machine",
      `Role "${roleId}" can spawn children and is pinned to master machine ${LOCAL_MACHINE_CODE}; it cannot run on remote machine "${input.machine}".`,
    );
  }
  const role = deps.roles.find((r) => r.id === roleId);
  if (role === undefined) return invalidInput("leadRole", `Unknown role "${roleId}" in orchestration role table.`);
  if (!role.canSpawnChildren) {
    return invalidInput("leadRole", `Role "${role.id}" cannot start a work group because canSpawnChildren is false.`);
  }
  if (role.machine !== undefined && role.machine !== LOCAL_MACHINE_CODE) {
    return invalidInput(
      "machine",
      `Role "${role.id}" is pinned to master machine ${LOCAL_MACHINE_CODE} and cannot run on remote machine "${role.machine}".`,
    );
  }
  const program = deps.aiPrograms.find((p) => p.id === role.aiProgram);
  if (program === undefined) return invalidInput("leadRole", `Role "${role.id}" references unknown AI program "${role.aiProgram}".`);
  if (role.invocation !== program.mode) {
    return invalidInput("leadRole", `Role "${role.id}" invocation "${role.invocation}" does not match AI program "${program.id}" mode "${program.mode}".`);
  }
  const resolvedMachine = resolveRoleTargetMachine(role, program);
  if (resolvedMachine !== LOCAL_MACHINE_CODE) {
    return invalidInput("machine", `Role "${role.id}" must run on master machine ${LOCAL_MACHINE_CODE} (got "${resolvedMachine}").`);
  }
  const target = { isLocal: true, machineCode: LOCAL_MACHINE_CODE, hcMachineName: LOCAL_MACHINE_CODE, hcMachineId: deps.localCoreId };
  const bindingRes = validateRoleAccountBinding({ role, program, target, accountBindings: deps.accountBindings, localCoreId: deps.localCoreId });
  if (!bindingRes.ok) return bindingRes;
  const backendUrl = deps.getApiBaseUrl();
  if (backendUrl.length === 0) return { ok: false, code: "BACKEND_UNAVAILABLE", message: "Master local API URL is unavailable" };
  return { ok: true, value: { role, program, backendUrl } };
}

function findLiveMasterBase(
  terminals: readonly HerdrTerminal[],
  machineCtx: MachineLookupContext,
): BaseTerminalRef | null {
  for (const terminal of terminals) {
    if (terminal.state !== "live") continue;
    if (terminal.name !== ORCA_BASE_TERMINAL_NAME) continue;
    if (terminal.labels["orca.role"] !== ORCA_BASE_ROLE_LABEL) continue;
    const resolved = resolveTerminalRef(terminal.address, machineCtx);
    if (resolved.terminalId.startsWith(`${LOCAL_MACHINE_CODE}:`)) {
      return { terminalId: resolved.terminalId, address: resolved.address };
    }
  }
  return null;
}

async function createMasterBaseTerminal(
  herdrClient: HerdrClientPort,
  herdrDispatch: HerdrDispatchPort,
  machineCtx: MachineLookupContext,
): Promise<BaseTerminalRef> {
  // Re-check live terminals so a stale snapshot fetched before a previous launch finished reuses the existing base.
  const fresh = await herdrClient.listTerminals(true);
  const existing = findLiveMasterBase(fresh.terminals, machineCtx);
  if (existing !== null) return existing;
  // Shared controller base uses keep: true and is reused across work groups; never delete it on group rollback or disband.
  const created = await herdrDispatch.runTerminal({
    name: ORCA_BASE_TERMINAL_NAME,
    noParent: true,
    keep: true,
    labels: { "orca.role": ORCA_BASE_ROLE_LABEL },
    argv: ["bash", "--norc", "--noprofile"],
  });
  const resolved = resolveTerminalRef(created.address, machineCtx);
  return { terminalId: resolved.terminalId, address: created.address };
}

async function ensureMasterBaseTerminal(
  herdrClient: HerdrClientPort,
  herdrDispatch: HerdrDispatchPort,
  terminals: readonly HerdrTerminal[],
  machineCtx: MachineLookupContext,
  flight?: BaseTerminalFlight,
): Promise<BaseTerminalRef> {
  const existing = findLiveMasterBase(terminals, machineCtx);
  if (existing !== null) return existing;
  if (flight === undefined) return createMasterBaseTerminal(herdrClient, herdrDispatch, machineCtx);
  if (flight.current !== null) return flight.current;
  const promise = createMasterBaseTerminal(herdrClient, herdrDispatch, machineCtx);
  flight.current = promise;
  try {
    return await promise;
  } finally {
    if (flight.current === promise) flight.current = null;
  }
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
  const effort = role.effort ?? parseModelMetadata(role.model).effort;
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

export interface LaunchedRoleRollbackState {
  staged: StagedRoleAssets | null;
  terminalAddress: string | null;
  agentId: AgentId | null;
  credentialRegistered: boolean;
  tracked: boolean;
  docsCreated?: boolean;
}

async function runSafeRollback(logger: ServerLogger, event: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
  } catch (err: unknown) {
    logger.warn(event, { reason: launchErrorKind(err) });
  }
}

export async function rollbackLaunchedRole(
  deps: Pick<DirectLeadLaunchDeps, "herdrClient" | "herdrDispatch" | "authService" | "cleanupTracker" | "logger">,
  prefix: string,
  state: LaunchedRoleRollbackState,
): Promise<void> {
  if (state.terminalAddress !== null) {
    const addr = state.terminalAddress;
    await runSafeRollback(deps.logger, `${prefix}_terminal_failed`, () => stopMemberTerminal(deps.herdrDispatch, addr));
  }
  if (state.credentialRegistered && state.agentId !== null) {
    const id = state.agentId;
    await runSafeRollback(deps.logger, `${prefix}_cred_failed`, () => { deps.authService?.revokeCredentialsForAgent(id); });
  }
  if (state.tracked && state.agentId !== null) deps.cleanupTracker.untrack(state.agentId);
  if (state.staged !== null) {
    const dir = state.staged.dirPath;
    await runSafeRollback(deps.logger, `${prefix}_dir_failed`, () => removeStagedRoleDir(deps.herdrClient, LOCAL_MACHINE_CODE, true, dir));
  }
}

async function rollbackDirectLead(deps: DirectLeadLaunchDeps, groupId: WorkGroupDocGroupId, state: LaunchedRoleRollbackState): Promise<void> {
  await rollbackLaunchedRole(deps, "work_group_direct_lead_rollback", state);
  if (state.docsCreated === true) {
    await runSafeRollback(deps.logger, "work_group_direct_lead_rollback_docs_failed", async () => {
      await disbandWorkGroupInDocs(deps.ctx, { groupId, force: false });
    });
  }
}

function buildLeadIdentity(groupId: WorkGroupDocGroupId, input: StartWorkGroupInput, role: RoleEntry) {
  return WorkGroupRoleIdentitySchema.safeParse({
    kind: "role",
    role: role.id,
    machineCode: LOCAL_MACHINE_CODE,
    projectId: input.projectId,
    workGroupId: `${LOCAL_MACHINE_CODE}:${groupId}`,
    issueNumber: input.issueNumber,
    roleInstanceId: `rol:${randomBytes(6).toString("hex")}`,
  });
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
  const { deps, groupId, input, validated, baseAddress, token, state } = params;
  const { role, program, backendUrl } = validated;
  const displayName = input.name ?? `${role.id}-${String(input.issueNumber)}`;
  const staged = await runLaunchStep("stage_files", () => stageWorkGroupRoleAssets({
    herdrClient: deps.herdrClient, herdrDispatch: deps.herdrDispatch, hcMachineName: LOCAL_MACHINE_CODE, isLocal: true, role, program,
    wrapCliCommand: (command) => applyAccountBindingToCommand({
      command: appendExplicitEffortArg(command, role, program), role, targetMachineCoreId: deps.localCoreId,
      targetMachineName: LOCAL_MACHINE_CODE, accountBindings: deps.accountBindings, localCoreId: deps.localCoreId,
    }),
    ...(program.mode === "gemini_app" ? { geminiRunner: { filename: GEMINI_APP_RUNNER_FILENAME, script: buildGeminiAppRunnerScript() } } : {}),
    token, backendUrl, ...(input.cwd !== undefined ? { cwd: input.cwd } : {}), ticket: input.issueNumber,
    ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
  }));
  state.staged = staged;
  const terminal = await runLaunchStep("start_terminal", () => deps.herdrDispatch.runTerminal({
    parent: baseAddress, ...(input.cwd !== undefined ? { cwd: input.cwd } : {}), name: displayName, argv: staged.command,
    labels: buildLeadLabels(groupId, displayName, input, role, program),
    env: {
      ...staged.providerEnv, PATH: `${staged.dirPath}:${staged.devicePath}`, ORCA_API_URL: backendUrl,
      ORCA_TOKEN_FILE: staged.credentialFilePath, ORCA_WORK_GROUP_ID: groupId, ORCA_ROLE: role.id, ORCA_MACHINE: LOCAL_MACHINE_CODE,
    },
  }));
  state.terminalAddress = terminal.address;
  return { staged, terminal };
}

export async function startWorkGroupWithDirectLead(
  deps: DirectLeadLaunchDeps,
  input: StartWorkGroupInput,
  issueQueue: readonly number[] = [],
): Promise<WorkGroupResult<StartWorkGroupOutput>> {
  if (deps.authService === undefined) return { ok: false, code: "BACKEND_UNAVAILABLE", message: "authService unavailable" };
  const validRes = validateDirectLeadRequest(deps, input);
  if (!validRes.ok) return validRes;
  const { role } = validRes.value;
  const { base, groupId } = await runLaunchStep("prepare", async () => {
    const listed = await deps.herdrClient.listTerminals(true);
    const machineCtx = buildMachineLookupFromViews({ ...deps.ctx, machines: listed.machines });
    const ensured = await ensureMasterBaseTerminal(deps.herdrClient, deps.herdrDispatch, listed.terminals, machineCtx, deps.baseTerminalFlight);
    return { base: ensured, groupId: await allocateUniqueGroupId(deps.herdrClient, input.issueNumber) };
  });
  const identityRes = buildLeadIdentity(groupId, input, role);
  if (!identityRes.success) {
    return invalidInput("leadRole", `Lead identity rejected for "${role.id}": ${identityRes.error.issues.map((i) => i.message).join("; ")}`);
  }
  const state: LaunchedRoleRollbackState = { staged: null, terminalAddress: null, agentId: null, credentialRegistered: false, tracked: false, docsCreated: false };
  try {
    const token = deps.authService.generateSecretToken();
    const { staged, terminal } = await stageAndRunLeadTerminal({ deps, groupId, input, validated: validRes.value, baseAddress: base.address, token, state });
    const { agentId, terminalId } = buildScopedIds(LOCAL_MACHINE_CODE, parseHerdrAddress(terminal.address).rawLocalId);
    state.agentId = agentId;
    deps.authService.registerPreparedCredential({ token, identity: identityRes.data, origin: "restricted_role", boundAgentId: agentId, isWorkerRole: role.toolPolicy === "worker" });
    state.credentialRegistered = true;
    deps.cleanupTracker.track({ groupId, agentId, terminalId, address: terminal.address, hcMachineName: LOCAL_MACHINE_CODE, isLocal: true, dirPath: staged.dirPath });
    state.tracked = true;
    state.docsCreated = true;
    const started = await runLaunchStep("record", () => startWorkGroupInDocs(deps.ctx, { projectId: input.projectId, issueNumber: input.issueNumber, leadTerminalId: terminalId, groupId }, issueQueue));
    await deliverFirstMessage({
      ...deps, address: terminal.address, prompt: buildLeadInitialPrompt(role, input.prompt), program: validRes.value.program,
      place: { cwd: input.cwd ?? terminal.cwd, machine: LOCAL_MACHINE_CODE },
    });
    return { ok: true, output: { ...started, baseTerminalId: base.terminalId, leadLaunched: true } };
  } catch (err: unknown) {
    await rollbackDirectLead(deps, groupId, state);
    return { ok: false, code: "BACKEND_UNAVAILABLE", message: await reportLaunchFailure({ ...deps, err, address: state.terminalAddress }) };
  }
}
