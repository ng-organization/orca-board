import { randomBytes } from "node:crypto";
import { resolveRoleCharterBundle } from "@orca-board/charters";
import {
  DEFAULT_DISPATCHER_ROLE_ID,
  DispatchInboxDocSchema,
  LIAISON_ROLE_ID,
  LOCAL_MACHINE_CODE,
  StandaloneAgentIdentitySchema,
  WORK_GROUP_DISPATCH_INBOX_DOC_GROUP_ID,
  WORK_GROUP_DISPATCH_INBOX_DOC_NAME,
  normalizeRoleAccountAliases,
  parseModelMetadata,
  resolveRoleTargetMachine,
  type AccountBindingEntry,
  type AiProgramEntry,
  type DispatchInboxDoc,
  type DispatchWorkGroupsInput,
  type DispatchWorkGroupsOutput,
  type Identity,
  type ProjectId,
  type ReportDispatchInput,
  type ReportDispatchOutput,
  type RoleEntry,
  type WorkGroupInboxEntry,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { AuthService } from "./auth-service.ts";
import type { BoardService } from "./board-service.ts";
import { forbiddenError, type WorkGroupResult, type WorkGroupServiceError } from "./work-group-access.ts";
import { buildInboxAsk, parseTicketLabel, placeReport, type PlacedReport } from "./work-group-ask-entry.ts";
import { runInAskLane } from "./work-group-ask-lane.ts";
import { tagEntryToAnswer } from "./work-group-asks.ts";
import type { WorkGroupCleanupTracker } from "./work-group-cleanup.ts";
import { casUpdateDoc } from "./work-group-doc-cas.ts";
import { deliverFirstMessage } from "./work-group-first-message.ts";
import { GEMINI_APP_RUNNER_FILENAME, buildGeminiAppRunnerScript } from "./work-group-gemini-runner.ts";
import { findMemberRoleFromTerminals, pruneInboxEntries, summarizeReportPayload } from "./work-group-inbox.ts";
import { notifyInboxChanged } from "./work-group-inbox-changes.ts";
import { reportLaunchFailure, runLaunchStep } from "./work-group-launch-failure.ts";
import { rollbackLaunchedRole, type LaunchedRoleRollbackState } from "./work-group-launch-rollback.ts";
import { appendExplicitEffortArg } from "./work-group-spawn-helpers.ts";
import { applyAccountBindingToCommand, validateRoleAccountBinding } from "./work-group-spawn-wiring.ts";
import { stageWorkGroupRoleAssets } from "./work-group-staging.ts";
import {
  buildMachineLookupFromViews,
  resolveTerminalRef,
  sameTerminalRef,
  type MachineLookupContext,
  type ResolvedTerminalRef,
} from "./work-group-terminal-address.ts";

export interface DispatchServiceDeps {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly boardService: BoardService;
  readonly store: StoragePort;
  readonly authService?: AuthService;
  readonly cleanupTracker: WorkGroupCleanupTracker;
  readonly roles: readonly RoleEntry[];
  readonly aiPrograms: readonly AiProgramEntry[];
  readonly accountBindings: readonly AccountBindingEntry[];
  readonly localCoreId: string | null;
  readonly getApiBaseUrl: () => string;
  readonly logger: ServerLogger;
  readonly nowIso: string;
}

function invalidInput(field: string, message: string): WorkGroupServiceError {
  return { ok: false, code: "INVALID_INPUT", field, message };
}

export function checkDispatchWorkGroupsAccess(identity: Identity, projectId: string): WorkGroupServiceError | null {
  if (identity.kind === "owner") return null;
  if (identity.kind === "role" && identity.role === LIAISON_ROLE_ID && identity.projectId === projectId) return null;
  return forbiddenError(identity, "workGroups.dispatch");
}

function validateDispatcherRequest(
  deps: DispatchServiceDeps,
  input: DispatchWorkGroupsInput,
): { readonly ok: true; readonly role: RoleEntry; readonly program: AiProgramEntry; readonly backendUrl: string } | WorkGroupServiceError {
  const roleId = input.role ?? DEFAULT_DISPATCHER_ROLE_ID;
  if (input.machine !== undefined && input.machine !== LOCAL_MACHINE_CODE) {
    return invalidInput(
      "machine",
      `Dispatcher role "${roleId}" is pinned to master machine ${LOCAL_MACHINE_CODE} and cannot run on remote machine "${input.machine}".`,
    );
  }
  const role = deps.roles.find((r) => r.id === roleId);
  if (role === undefined) return invalidInput("role", `Unknown role "${roleId}" in orchestration role table.`);
  if (role.layer !== 1) return invalidInput("role", `Role "${role.id}" must be layer 1 to run as dispatcher.`);
  if (role.machine !== undefined && role.machine !== LOCAL_MACHINE_CODE) {
    return invalidInput(
      "machine",
      `Dispatcher role "${role.id}" is pinned to master machine ${LOCAL_MACHINE_CODE} and cannot run on remote machine "${role.machine}".`,
    );
  }
  const program = deps.aiPrograms.find((p) => p.id === role.aiProgram);
  if (program === undefined) return invalidInput("role", `Role "${role.id}" references unknown AI program "${role.aiProgram}".`);
  if (role.invocation !== program.mode) {
    return invalidInput("role", `Role "${role.id}" invocation "${role.invocation}" does not match AI program "${program.id}" mode "${program.mode}".`);
  }
  const resolvedMachine = resolveRoleTargetMachine(role, program);
  if (resolvedMachine !== LOCAL_MACHINE_CODE) {
    return invalidInput(
      "machine",
      `Dispatcher role "${role.id}" must run on master machine ${LOCAL_MACHINE_CODE} (AI program "${program.id}" defaults to remote "${resolvedMachine}").`,
    );
  }
  const target = { isLocal: true, machineCode: LOCAL_MACHINE_CODE, hcMachineName: LOCAL_MACHINE_CODE, hcMachineId: deps.localCoreId };
  const bindingRes = validateRoleAccountBinding({ role, program, target, accountBindings: deps.accountBindings, localCoreId: deps.localCoreId });
  if (!bindingRes.ok) return bindingRes;
  const backendUrl = deps.getApiBaseUrl();
  if (backendUrl.length === 0) return { ok: false, code: "BACKEND_UNAVAILABLE", message: "Master local API URL is unavailable" };
  return { ok: true, role, program, backendUrl };
}

function buildDispatcherLabels(
  dispatchId: string,
  displayName: string,
  projectId: string,
  role: RoleEntry,
  program: AiProgramEntry,
): Record<string, string> {
  const effort = role.effort ?? parseModelMetadata(role.model).effort;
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

function buildDispatcherInitialPrompt(role: RoleEntry, event: string): string {
  const bundle = resolveRoleCharterBundle(role.id, role.charter, undefined, role.rootRoleId);
  return [bundle.commonRules, bundle.roleCharter, event].join("\n\n");
}

function extractRawLocalId(address: string): string {
  const slashIdx = address.lastIndexOf("/");
  return slashIdx >= 0 ? address.slice(slashIdx + 1) : address;
}

export async function dispatchWorkGroupsOp(
  deps: DispatchServiceDeps,
  input: DispatchWorkGroupsInput,
): Promise<WorkGroupResult<DispatchWorkGroupsOutput>> {
  if (deps.authService === undefined) return { ok: false, code: "BACKEND_UNAVAILABLE", message: "authService unavailable" };
  const validRes = validateDispatcherRequest(deps, input);
  if (!validRes.ok) return validRes;
  const { role, program, backendUrl } = validRes;
  const dispatchId = `dispatch-${randomBytes(6).toString("hex")}`;
  const displayName = input.name ?? `${role.id}-${dispatchId}`;
  const state: LaunchedRoleRollbackState = { staged: null, terminalAddress: null, agentId: null, credentialRegistered: false, tracked: false };
  try {
    const token = deps.authService.generateSecretToken();
    const staged = await runLaunchStep("stage_files", () => stageWorkGroupRoleAssets({
      herdrClient: deps.herdrClient, herdrDispatch: deps.herdrDispatch,
      hcMachineName: LOCAL_MACHINE_CODE, isLocal: true, role, program,
      wrapCliCommand: (command) => applyAccountBindingToCommand({
        command: appendExplicitEffortArg(command, role, program),
        role, targetMachineCoreId: deps.localCoreId, targetMachineName: LOCAL_MACHINE_CODE, accountBindings: deps.accountBindings, localCoreId: deps.localCoreId,
      }),
      ...(program.mode === "gemini_app" ? { geminiRunner: { filename: GEMINI_APP_RUNNER_FILENAME, script: buildGeminiAppRunnerScript() } } : {}),
      token, backendUrl, ...(input.cwd !== undefined ? { cwd: input.cwd } : {}), prompt: input.event,
    }));
    state.staged = staged;
    const terminal = await runLaunchStep("start_terminal", () => deps.herdrDispatch.runTerminal({
      noParent: true,
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      name: displayName,
      argv: staged.command,
      labels: buildDispatcherLabels(dispatchId, displayName, input.projectId, role, program),
      env: {
        ...staged.providerEnv, PATH: `${staged.dirPath}:${staged.devicePath}`,
        ORCA_API_URL: backendUrl, ORCA_TOKEN_FILE: staged.credentialFilePath,
        ORCA_DISPATCH_ID: dispatchId, ORCA_ROLE: role.id, ORCA_MACHINE: LOCAL_MACHINE_CODE,
      },
    }));
    state.terminalAddress = terminal.address;
    const terminalId = `${LOCAL_MACHINE_CODE}:${extractRawLocalId(terminal.address)}`;
    const agentIdentity = StandaloneAgentIdentitySchema.parse({ kind: "standalone_agent", machineCode: LOCAL_MACHINE_CODE, agentId: terminalId });
    state.agentId = agentIdentity.agentId;
    deps.authService.registerPreparedCredential({ token, identity: agentIdentity, origin: "restricted_role", boundAgentId: agentIdentity.agentId, isWorkerRole: role.toolPolicy === "worker" });
    state.credentialRegistered = true;
    deps.cleanupTracker.track({ groupId: null, agentId: agentIdentity.agentId, terminalId, address: terminal.address, hcMachineName: LOCAL_MACHINE_CODE, isLocal: true, dirPath: staged.dirPath });
    state.tracked = true;
    const { trustConfirmed } = await deliverFirstMessage({
      ...deps, address: terminal.address, prompt: buildDispatcherInitialPrompt(role, input.event), program,
      place: { cwd: input.cwd ?? terminal.cwd, machine: LOCAL_MACHINE_CODE },
    });
    return {
      ok: true,
      output: {
        dispatchId, terminalId, address: terminal.address, machine: LOCAL_MACHINE_CODE,
        role: role.id, aiProgram: program.id, model: role.model, inboxDocName: WORK_GROUP_DISPATCH_INBOX_DOC_NAME, ...(trustConfirmed !== undefined ? { trustConfirmed } : {}),
      },
    };
  } catch (err: unknown) {
    const leftovers = await rollbackLaunchedRole(deps, "work_group_dispatch_rollback", state);
    return { ok: false, code: "BACKEND_UNAVAILABLE", message: await reportLaunchFailure({ ...deps, err, address: state.terminalAddress, leftovers }) };
  }
}

function hasDispatchLabel(terminal: HerdrTerminal | undefined): boolean {
  const raw = terminal?.labels["orca.dispatch"];
  return raw !== undefined && raw.length > 0;
}

function canReportDispatch(
  identity: Identity,
  resolvedFrom: ResolvedTerminalRef,
  targetTerminal: HerdrTerminal | undefined,
  machineCtx: MachineLookupContext,
): boolean {
  if (identity.kind === "owner") return true;
  if (!hasDispatchLabel(targetTerminal)) return false;
  if (identity.kind === "standalone_agent") {
    return sameTerminalRef(identity.agentId, resolvedFrom.terminalId, machineCtx);
  }
  if (identity.role === LIAISON_ROLE_ID) {
    const projectLabel = targetTerminal?.labels["orca.project"];
    return projectLabel !== undefined && projectLabel === identity.projectId;
  }
  return false;
}

function findMasterLiaisonTerminal(
  terminals: readonly HerdrTerminal[],
  machineCtx: MachineLookupContext,
  preferredProjectId: string | undefined,
): HerdrTerminal | null {
  let fallback: HerdrTerminal | null = null;
  for (const terminal of terminals) {
    if (terminal.state !== "live" || terminal.labels["orca.role"] !== LIAISON_ROLE_ID) continue;
    if (!resolveTerminalRef(terminal.address, machineCtx).terminalId.startsWith(`${LOCAL_MACHINE_CODE}:`)) continue;
    const terminalProject = terminal.labels["orca.project"];
    if (preferredProjectId !== undefined && terminalProject !== undefined && terminalProject !== preferredProjectId) continue;
    if (preferredProjectId !== undefined && terminalProject === preferredProjectId) return terminal;
    fallback ??= terminal;
  }
  return fallback;
}

async function wakeLiaisonBestEffort(
  deps: Pick<DispatchServiceDeps, "herdrDispatch" | "logger">,
  liaison: HerdrTerminal,
  text: string,
): Promise<void> {
  try {
    await deps.herdrDispatch.sendToTerminal({ terminal: liaison.address, text });
  } catch (err: unknown) {
    deps.logger.warn("work_group_dispatch_wake_liaison_failed", {
      terminal: liaison.address,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** The project a terminal's label names, or `null` when the board does not know it. */
function findBoardProject(boardService: Pick<BoardService, "listAgents">, label: string | undefined): ProjectId | null {
  return boardService.listAgents({ kind: "owner" }).projects.find((project) => project.id === label)?.id ?? null;
}

/** A new version of a question waits for an answer to the old one that is being delivered. */
function recordDispatchReport(
  deps: Pick<DispatchServiceDeps, "herdrClient" | "herdrDispatch">, report: WorkGroupInboxEntry, replaces: string | undefined, machineCtx: MachineLookupContext,
): Promise<PlacedReport> {
  const place = () => casUpdateDoc<DispatchInboxDoc, PlacedReport>({
    herdrClient: deps.herdrClient, herdrDispatch: deps.herdrDispatch, docName: WORK_GROUP_DISPATCH_INBOX_DOC_NAME,
    parseDoc: (raw) => DispatchInboxDocSchema.parse(raw),
    mutate: (current) => {
      const base: DispatchInboxDoc = current ?? { groupId: WORK_GROUP_DISPATCH_INBOX_DOC_GROUP_ID, entries: [] };
      const isOwn = (item: WorkGroupInboxEntry): boolean => sameTerminalRef(item.from, report.from, machineCtx);
      const existing = base.entries.find((item) => item.id === report.id || (item.seq === report.seq && isOwn(item)));
      const placed = placeReport({ entries: base.entries, report, existing, replaces, isOwn });
      return { nextDoc: placed.changed ? { ...base, entries: pruneInboxEntries(placed.entries) } : base, shouldWrite: placed.changed, result: placed };
    },
  });
  return replaces === undefined ? place() : runInAskLane(deps.herdrClient, WORK_GROUP_DISPATCH_INBOX_DOC_GROUP_ID, replaces, place);
}

export async function runReportDispatchOp(
  deps: Pick<DispatchServiceDeps, "herdrClient" | "herdrDispatch" | "boardService" | "store" | "logger" | "nowIso">,
  identity: Identity,
  input: ReportDispatchInput,
): Promise<WorkGroupResult<ReportDispatchOutput>> {
  const listed = await deps.herdrClient.listTerminals(true);
  const machineCtx = buildMachineLookupFromViews({ boardService: deps.boardService, store: deps.store, machines: listed.machines, nowIso: deps.nowIso });
  const resolvedFrom = resolveTerminalRef(input.from, machineCtx);
  const targetTerminal = listed.terminals.find((t) => t.address === resolvedFrom.address);
  if (!canReportDispatch(identity, resolvedFrom, targetTerminal, machineCtx)) return forbiddenError(identity, "workGroups.reportDispatch");
  const compact = summarizeReportPayload(input.report);
  const projectId = findBoardProject(deps.boardService, targetTerminal?.labels["orca.project"]);
  const issueNumber = parseTicketLabel(targetTerminal?.labels["orca.ticket"]);
  const report: WorkGroupInboxEntry = {
    id: `${resolvedFrom.address}#${String(input.seq)}`, seq: input.seq, time: deps.nowIso, from: input.from,
    role: findMemberRoleFromTerminals(listed.terminals, resolvedFrom), kind: compact.kind, summary: compact.summary,
    links: [...compact.links], read: false,
    ...(input.report.kind === "decide" ? { ask: buildInboxAsk(input.report, { fromLead: false, issueNumber, projectId }, deps.nowIso) } : {}),
  };
  const outcome = await recordDispatchReport(deps, report, input.report.kind === "decide" ? input.report.replaces : undefined, machineCtx);
  if (!outcome.ok) return invalidInput("report.replaces", outcome.message);
  const { entry } = outcome;
  if (outcome.changed) {
    notifyInboxChanged(deps.herdrClient, { projectId, groupId: WORK_GROUP_DISPATCH_INBOX_DOC_GROUP_ID });
    const liaison = findMasterLiaisonTerminal(listed.terminals, machineCtx, targetTerminal?.labels["orca.project"]);
    if (liaison !== null) {
      await wakeLiaisonBestEffort(deps, liaison, `[${WORK_GROUP_DISPATCH_INBOX_DOC_NAME}] ${resolvedFrom.terminalId} (${entry.role}) ${entry.kind} #${String(entry.seq)}: ${entry.summary}${tagEntryToAnswer(entry)}`);
    }
  }
  return { ok: true, output: { inboxDocName: WORK_GROUP_DISPATCH_INBOX_DOC_NAME, entry, duplicate: !outcome.changed } };
}
