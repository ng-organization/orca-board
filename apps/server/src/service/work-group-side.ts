import { randomBytes } from "node:crypto";
import { join, posix } from "node:path";
import { renderRoleLaunchAssets, type RenderedRoleFile } from "@orca-board/charters";
import { HOME_ENV, formatRemoteDefaultPath } from "@orca-board/host-runtime";
import {
  DEFAULT_SIDE_CONCLUSION_MARKER, LOCAL_MACHINE_CODE, normalizeRoleAccountAliases,
  type AccountBindingEntry, type AiProgramEntry, type Identity, type RoleEntry,
  type StartSideTaskInput, type StartSideTaskOutput, type TrustConfirmed,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { createNoopLogger, type ServerLogger } from "../adapters/logger.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { BoardService } from "./board-service.ts";
import type { WorkGroupResult, WorkGroupServiceError } from "./work-group-access.ts";
import { refuseUnlessFresh, sideNeedsFreshWorktree } from "./work-group-freshness.ts";
import {
  checkStartSideTaskAccess,
  evaluateSideVendorPolicy,
  validateSideRole,
  type SideVendorOutcome,
} from "./work-group-side-checks.ts";
import { runLaunchStep } from "./work-group-launch-failure.ts";
import { launchSideProgram, reportSideFailure, sideTerminalName } from "./work-group-side-delivery.ts";
import { runSideExec, withSideRoleDir, writeSideRoleFiles, type SideRoleDirDeps } from "./work-group-side-role-dir.ts";
import { resolveTargetMachineFromViews, type ResolvedSpawnTargetMachine } from "./work-group-spawn-checks.ts";
import { appendExplicitEffortArg } from "./work-group-spawn-helpers.ts";
import { applyAccountBindingToCommand, validateRoleAccountBinding } from "./work-group-spawn-wiring.ts";

const SETTINGS_FILENAME = "role-settings.json";
const SIDE_FILE_MODE = 0o600;

export interface StartSideTaskDeps {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly boardService: Pick<BoardService, "listMachineStates">;
  readonly store: Pick<StoragePort, "ensureMachineCode">;
  readonly callerIdentity: Identity;
  readonly roles: readonly RoleEntry[];
  readonly aiPrograms: readonly AiProgramEntry[];
  readonly accountBindings: readonly AccountBindingEntry[];
  readonly localCoreId: string | null;
  readonly stateDir: string | undefined;
  readonly nowIso: string;
  readonly logger?: ServerLogger;
}

interface SideLaunchAsset {
  readonly command: readonly string[];
  readonly providerEnv: Readonly<Record<string, string>>;
  readonly settingsJson: string;
  readonly files: readonly RenderedRoleFile[];
}

/** A side task without its own project id belongs to its caller's project; the owner has none, so it stays unset. */
function resolveSideProjectId(input: StartSideTaskInput, caller: Identity): string | null {
  return input.projectId ?? (caller.kind === "role" ? caller.projectId : null);
}

function buildSideLabels(params: {
  readonly role: RoleEntry;
  readonly program: AiProgramEntry;
  readonly outputFile: string;
  readonly marker: string;
  readonly degradedToSameVendor: boolean;
  readonly projectId: string | null;
}): Record<string, string> {
  const primaryAccountAlias = normalizeRoleAccountAliases(params.role.accountAlias)[0];
  return {
    group: "side",
    "orca.managed": "1",
    "orca.side": "1",
    ...(params.projectId !== null ? { "orca.project": params.projectId } : {}),
    "orca.role": params.role.id,
    "orca.provider": params.program.id,
    "orca.name": params.role.displayName,
    "orca.model": params.role.model,
    "orca.side.output": params.outputFile,
    "orca.side.marker": params.marker,
    ...(primaryAccountAlias !== undefined ? { "orca.account": primaryAccountAlias } : {}),
    ...(params.degradedToSameVendor ? { "orca.vendor.degraded": "true" } : {}),
  };
}

function buildSideTaskPrompt(input: StartSideTaskInput, outputFile: string, marker: string): string {
  return [
    `# Side Task: ${input.purpose}`,
    "",
    input.prompt,
    "",
    `Write your final conclusion to: ${outputFile}`,
    `End the file on its last non-empty line with exactly: ${marker}`,
    "",
  ].join("\n");
}

function buildSideLaunchAsset(params: {
  readonly deps: StartSideTaskDeps;
  readonly role: RoleEntry;
  readonly program: AiProgramEntry;
  readonly target: ResolvedSpawnTargetMachine;
  readonly roleDirPath: string;
  readonly settingsFilePath: string;
  readonly cwd: string;
}): SideLaunchAsset {
  const rendered = renderRoleLaunchAssets({
    role: params.role,
    program: params.program,
    roleDirPath: params.roleDirPath,
    settingsFilePath: params.settingsFilePath,
    cwd: params.cwd,
  });
  const baseCommand = rendered.command.length > 0 ? rendered.command : [params.program.id];
  const commandWithEffort = appendExplicitEffortArg(baseCommand, params.role, params.program);
  const command = applyAccountBindingToCommand({
    command: commandWithEffort,
    role: params.role,
    targetMachineCoreId: params.target.hcMachineId,
    targetMachineName: params.target.hcMachineName,
    accountBindings: params.deps.accountBindings,
    localCoreId: params.deps.localCoreId,
  });
  return { command, providerEnv: rendered.providerEnv, settingsJson: rendered.settingsJson, files: rendered.files };
}

function buildSideEnv(params: {
  readonly providerEnv: Readonly<Record<string, string>>;
  readonly sideId: string;
  readonly outputFile: string;
  readonly marker: string;
  readonly roleId: string;
  readonly target: ResolvedSpawnTargetMachine;
  readonly projectId: string | undefined;
}): Record<string, string> {
  return {
    ...params.providerEnv,
    ORCA_SIDE_ID: params.sideId,
    ORCA_SIDE_OUTPUT: params.outputFile,
    ORCA_SIDE_MARKER: params.marker,
    ORCA_ROLE: params.roleId,
    ORCA_MACHINE: params.target.isLocal ? LOCAL_MACHINE_CODE : params.target.hcMachineName,
    ...(params.projectId !== undefined ? { ORCA_PROJECT_ID: params.projectId } : {}),
  };
}

/** 默认隔离目录：本机用 Hub 的数据目录；远端机用远端 HOME 下的默认数据目录，不拿 Hub 本机路径去远端建目录。 */
async function resolveSideDefaultDir(
  client: Pick<HerdrClientPort, "execOnMachine">,
  target: ResolvedSpawnTargetMachine,
  stateDir: string,
  sideId: string,
): Promise<string> {
  if (target.isLocal) return join(stateDir, "side", sideId);
  const rawHome = (await runSideExec(client, target, ["printenv", HOME_ENV])).replace(/[\r\n]+$/u, "");
  if (!rawHome.startsWith("/") || rawHome.includes("\0") || posix.resolve(rawHome) === "/") {
    throw new Error(`Invalid remote HOME path on "${target.hcMachineName}"`);
  }
  return formatRemoteDefaultPath("state", { homePrefix: posix.resolve(rawHome), subpaths: ["side", sideId] });
}

async function ensureSideDir(
  client: Pick<HerdrClientPort, "execOnMachine">,
  target: ResolvedSpawnTargetMachine,
  dirPath: string,
): Promise<void> {
  await runSideExec(client, target, ["mkdir", "-p", dirPath]);
  await runSideExec(client, target, ["chmod", "0700", dirPath]);
}

interface SideLaunchParams {
  readonly deps: StartSideTaskDeps;
  readonly input: StartSideTaskInput;
  readonly role: RoleEntry;
  readonly program: AiProgramEntry;
  readonly target: ResolvedSpawnTargetMachine;
  readonly vendorRes: SideVendorOutcome;
  readonly stateDir: string;
  readonly logger: ServerLogger;
  /** Filled as the launch goes, for the report when it fails. */
  readonly progress: { address: string | null };
}

interface SideTask {
  readonly sideId: string;
  readonly cwd: string;
  readonly outputFile: string;
  readonly marker: string;
  readonly labels: Record<string, string>;
}

/** Puts the role directory in place, then starts the program and hands it the task; the directory goes again on failure. */
async function stageAndLaunchSide(params: SideLaunchParams, task: SideTask) {
  const { sideId, cwd, outputFile, marker, labels } = task;
  const roleDirDeps: SideRoleDirDeps = { client: params.deps.herdrClient, dispatch: params.deps.herdrDispatch, target: params.target };
  const prompt = buildSideTaskPrompt(params.input, outputFile, marker);
  return withSideRoleDir(roleDirDeps, sideId, async (roleDirPath) => {
    const settingsFilePath = posix.join(roleDirPath, SETTINGS_FILENAME);
    const asset = await runLaunchStep("stage_files", async () => buildSideLaunchAsset({ ...params, roleDirPath, settingsFilePath, cwd }));
    await writeSideRoleFiles(roleDirDeps, roleDirPath, [
      { relativePath: SETTINGS_FILENAME, content: asset.settingsJson, mode: SIDE_FILE_MODE },
      ...asset.files,
      { relativePath: "task-prompt.md", content: prompt, mode: SIDE_FILE_MODE },
    ]);
    const env = buildSideEnv({
      providerEnv: asset.providerEnv, sideId, outputFile, marker,
      roleId: params.role.id, target: params.target, projectId: params.input.projectId,
    });
    return launchSideProgram({
      herdrClient: params.deps.herdrClient, herdrDispatch: params.deps.herdrDispatch, logger: params.logger, program: params.program, prompt,
      place: { cwd, machine: params.target.isLocal ? LOCAL_MACHINE_CODE : params.target.hcMachineName },
      run: {
        ...(params.target.isLocal ? {} : { on: params.target.hcMachineName }),
        cwd, name: sideTerminalName(params.role.id, sideId), argv: asset.command, labels, env,
      },
    }, (address) => { params.progress.address = address; });
  });
}

function sideOutput(
  params: SideLaunchParams,
  task: SideTask,
  launched: { readonly terminal: { readonly address: string }; readonly trustConfirmed?: TrustConfirmed },
): StartSideTaskOutput {
  const primaryAccountAlias = normalizeRoleAccountAliases(params.role.accountAlias)[0];
  return {
    sideId: task.sideId, role: params.role.id, terminalId: launched.terminal.address,
    machine: params.target.isLocal ? LOCAL_MACHINE_CODE : params.target.hcMachineName,
    aiProgram: params.program.id, model: params.role.model, vendor: params.vendorRes.vendor,
    ...(primaryAccountAlias !== undefined ? { accountAlias: primaryAccountAlias } : {}),
    outputFile: task.outputFile, marker: task.marker, degradedToSameVendor: params.vendorRes.degradedToSameVendor,
    ...(params.vendorRes.warning !== undefined ? { warning: params.vendorRes.warning } : {}),
    ...(launched.trustConfirmed !== undefined ? { trustConfirmed: launched.trustConfirmed } : {}),
    labels: task.labels,
  };
}

async function launchSideTerminal(params: SideLaunchParams): Promise<StartSideTaskOutput> {
  const sideId = `side-${randomBytes(6).toString("hex")}`;
  const needsDefaultDir = params.input.cwd === undefined || params.input.outputFile === undefined;
  const defaultDir = needsDefaultDir
    ? await resolveSideDefaultDir(params.deps.herdrClient, params.target, params.stateDir, sideId)
    : "";
  const outputFile = params.input.outputFile ?? (params.target.isLocal ? join(defaultDir, "report.md") : posix.join(defaultDir, "report.md"));
  const cwd = params.input.cwd ?? defaultDir;
  const marker = params.input.marker ?? DEFAULT_SIDE_CONCLUSION_MARKER;
  const labels = buildSideLabels({ role: params.role, program: params.program, outputFile, marker, degradedToSameVendor: params.vendorRes.degradedToSameVendor, projectId: resolveSideProjectId(params.input, params.deps.callerIdentity) });
  if (needsDefaultDir) {
    await ensureSideDir(params.deps.herdrClient, params.target, defaultDir);
  }
  const task: SideTask = { sideId, cwd, outputFile, marker, labels };
  return sideOutput(params, task, await stageAndLaunchSide(params, task));
}

async function resolveSideTarget(
  deps: StartSideTaskDeps,
  input: StartSideTaskInput,
  role: RoleEntry,
  program: AiProgramEntry,
): Promise<{ readonly ok: true; readonly target: ResolvedSpawnTargetMachine } | WorkGroupServiceError> {
  const listed = await deps.herdrClient.listTerminals(true);
  const targetRes = resolveTargetMachineFromViews({
    rawMachine: input.machine ?? role.machine ?? program.defaultMachine,
    machines: listed.machines,
    boardService: deps.boardService,
    store: deps.store,
    nowIso: deps.nowIso,
    localCoreId: deps.localCoreId,
  });
  if (!targetRes.ok) return targetRes;
  const bindingRes = validateRoleAccountBinding({ role, program, target: targetRes.target, accountBindings: deps.accountBindings, localCoreId: deps.localCoreId });
  return bindingRes.ok ? { ok: true, target: targetRes.target } : bindingRes;
}

/** Everything looked at before anything is made: the machine, the account, the vendor rules and the worktree. */
async function checkSideTarget(
  deps: StartSideTaskDeps,
  input: StartSideTaskInput,
  role: RoleEntry,
  program: AiProgramEntry,
): Promise<{ readonly ok: true; readonly target: ResolvedSpawnTargetMachine; readonly vendorRes: SideVendorOutcome } | WorkGroupServiceError> {
  const targetRes = await resolveSideTarget(deps, input, role, program);
  if (!targetRes.ok) return targetRes;
  const vendorRes = await evaluateSideVendorPolicy({
    herdrClient: deps.herdrClient, roles: deps.roles, aiPrograms: deps.aiPrograms, input, role, program, target: targetRes.target,
  });
  if (!vendorRes.ok) return vendorRes;
  if (input.cwd !== undefined && sideNeedsFreshWorktree(input)) {
    const refusal = await refuseUnlessFresh({ client: deps.herdrClient }, targetRes.target.hcMachineName, { kind: "existing_dir", dir: input.cwd });
    if (refusal !== null) return refusal;
  }
  return { ok: true, target: targetRes.target, vendorRes };
}

export async function startSideTaskOp(
  deps: StartSideTaskDeps,
  input: StartSideTaskInput,
): Promise<WorkGroupResult<StartSideTaskOutput>> {
  const denied = checkStartSideTaskAccess(deps.callerIdentity, deps.roles);
  if (denied !== null) return denied;
  const stateDir = deps.stateDir;
  if (stateDir === undefined || stateDir.trim().length === 0) {
    return { ok: false, code: "BACKEND_UNAVAILABLE", message: "Server stateDir is unavailable for side task output." };
  }
  const roleRes = validateSideRole(input.role, deps.roles, deps.aiPrograms);
  if (!roleRes.ok) return roleRes;
  const logger = deps.logger ?? createNoopLogger();
  const progress: SideLaunchParams["progress"] = { address: null };
  try {
    const checked = await runLaunchStep("prepare", () => checkSideTarget(deps, input, roleRes.role, roleRes.program));
    if (!checked.ok) return checked;
    const { target, vendorRes } = checked;
    return {
      ok: true,
      output: await launchSideTerminal({
        deps, input, role: roleRes.role, program: roleRes.program, target, vendorRes, stateDir, logger, progress,
      }),
    };
  } catch (err: unknown) {
    const message = await reportSideFailure({ herdrClient: deps.herdrClient, logger, err, address: progress.address });
    if (message === null) throw err;
    return { ok: false, code: "BACKEND_UNAVAILABLE", message };
  }
}
