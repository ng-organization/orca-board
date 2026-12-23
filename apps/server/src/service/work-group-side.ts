import { randomBytes } from "node:crypto";
import { join, posix } from "node:path";
import { renderRoleLaunchAssets } from "@orca-board/charters";
import { HOME_ENV, formatRemoteDefaultPath } from "@orca-board/host-runtime";
import {
  DEFAULT_SIDE_CONCLUSION_MARKER, LOCAL_MACHINE_CODE, normalizeRoleAccountAliases,
  type AccountBindingEntry, type AiProgramEntry, type Identity, type RoleEntry,
  type StartSideTaskInput, type StartSideTaskOutput,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, RemoteExecParams } from "../adapters/herdr-types.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { BoardService } from "./board-service.ts";
import type { WorkGroupResult, WorkGroupServiceError } from "./work-group-access.ts";
import {
  checkStartSideTaskAccess,
  evaluateSideVendorPolicy,
  validateSideRole,
  type SideVendorOutcome,
} from "./work-group-side-checks.ts";
import { resolveTargetMachineFromViews, type ResolvedSpawnTargetMachine } from "./work-group-spawn-checks.ts";
import { appendExplicitEffortArg } from "./work-group-spawn-helpers.ts";
import { applyAccountBindingToCommand, validateRoleAccountBinding } from "./work-group-spawn-wiring.ts";

const SIDE_EXEC_TIMEOUT_SECONDS = 30;

export interface StartSideTaskDeps {
  readonly herdrClient: Pick<HerdrClientPort, "listTerminals" | "execOnMachine">;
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
}

interface SideLaunchAsset {
  readonly command: readonly string[];
  readonly providerEnv: Readonly<Record<string, string>>;
  readonly settingsJson: string;
  readonly files: readonly { readonly relativePath: string; readonly content: string }[];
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
  });
  return { command, providerEnv: rendered.providerEnv, settingsJson: rendered.settingsJson, files: rendered.files };
}

async function writeSideAssets(params: {
  readonly dispatch: HerdrDispatchPort;
  readonly target: ResolvedSpawnTargetMachine;
  readonly roleDirPath: string;
  readonly settingsFilePath: string;
  readonly asset: SideLaunchAsset;
  readonly promptText: string;
}): Promise<void> {
  if (params.dispatch.writeFile === undefined) return;
  const targetOpt = params.target.isLocal ? {} : { on: params.target.hcMachineName };
  const write = async (path: string, content: string): Promise<void> => {
    await params.dispatch.writeFile?.({
      ...targetOpt,
      path,
      dataBase64: Buffer.from(content, "utf8").toString("base64"),
    });
  };
  await write(params.settingsFilePath, params.asset.settingsJson);
  for (const file of params.asset.files) {
    await write(posix.join(params.roleDirPath, file.relativePath), file.content);
  }
  await write(posix.join(params.roleDirPath, "task-prompt.md"), params.promptText);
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

function sideExecParams(target: ResolvedSpawnTargetMachine, argv: readonly string[]): RemoteExecParams {
  return {
    machineName: target.isLocal ? LOCAL_MACHINE_CODE : target.hcMachineName,
    ...(target.isLocal ? { onLocalCore: true } : {}),
    argv,
    timeoutSeconds: SIDE_EXEC_TIMEOUT_SECONDS,
  };
}

async function runSideExec(
  client: Pick<HerdrClientPort, "execOnMachine">,
  target: ResolvedSpawnTargetMachine,
  argv: readonly string[],
): Promise<string> {
  const res = await client.execOnMachine(sideExecParams(target, argv));
  if (res.timed_out || res.code !== 0) {
    const stderr = res.stderr.toString("utf8").trim();
    const outcome = res.timed_out ? "timed out" : `exit code ${String(res.code)}`;
    throw new Error(`side dir ${argv[0] ?? "exec"} failed on "${target.hcMachineName}" (${outcome})${stderr.length > 0 ? `: ${stderr}` : ""}`);
  }
  return res.stdout.toString("utf8");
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

async function launchSideTerminal(params: {
  readonly deps: StartSideTaskDeps;
  readonly input: StartSideTaskInput;
  readonly role: RoleEntry;
  readonly program: AiProgramEntry;
  readonly target: ResolvedSpawnTargetMachine;
  readonly vendorRes: SideVendorOutcome;
  readonly stateDir: string;
}): Promise<StartSideTaskOutput> {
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
  const roleDirPath = posix.join("/tmp", `orca-side-${sideId}`);
  const settingsFilePath = posix.join(roleDirPath, "role-settings.json");
  const asset = buildSideLaunchAsset({ ...params, roleDirPath, settingsFilePath, cwd });
  await writeSideAssets({
    dispatch: params.deps.herdrDispatch, target: params.target, roleDirPath,
    settingsFilePath, asset, promptText: buildSideTaskPrompt(params.input, outputFile, marker),
  });
  const env = buildSideEnv({
    providerEnv: asset.providerEnv, sideId, outputFile, marker,
    roleId: params.role.id, target: params.target, projectId: params.input.projectId,
  });
  const terminal = await params.deps.herdrDispatch.runTerminal({
    ...(params.target.isLocal ? {} : { on: params.target.hcMachineName }),
    cwd, name: params.role.displayName, argv: asset.command, labels, env,
  });
  const primaryAccountAlias = normalizeRoleAccountAliases(params.role.accountAlias)[0];
  return {
    sideId, role: params.role.id, terminalId: terminal.address,
    machine: params.target.isLocal ? LOCAL_MACHINE_CODE : params.target.hcMachineName,
    aiProgram: params.program.id, model: params.role.model, vendor: params.vendorRes.vendor,
    ...(primaryAccountAlias !== undefined ? { accountAlias: primaryAccountAlias } : {}),
    outputFile, marker, degradedToSameVendor: params.vendorRes.degradedToSameVendor,
    ...(params.vendorRes.warning !== undefined ? { warning: params.vendorRes.warning } : {}),
    labels,
  };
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
  const bindingRes = validateRoleAccountBinding({ role, program, target: targetRes.target, accountBindings: deps.accountBindings });
  return bindingRes.ok ? { ok: true, target: targetRes.target } : bindingRes;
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
  const targetRes = await resolveSideTarget(deps, input, roleRes.role, roleRes.program);
  if (!targetRes.ok) return targetRes;
  const vendorRes = await evaluateSideVendorPolicy({
    herdrClient: deps.herdrClient,
    roles: deps.roles,
    aiPrograms: deps.aiPrograms,
    input,
    role: roleRes.role,
    program: roleRes.program,
    target: targetRes.target,
  });
  if (!vendorRes.ok) return vendorRes;
  return {
    ok: true,
    output: await launchSideTerminal({
      deps,
      input,
      role: roleRes.role,
      program: roleRes.program,
      target: targetRes.target,
      vendorRes,
      stateDir,
    }),
  };
}
