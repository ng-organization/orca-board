import { posix } from "node:path";
import { renderRoleLaunchAssets, type RenderedRoleFile } from "@orca-board/charters";
import {
  CONTRACT_VERSION,
  LOCAL_MACHINE_CODE,
  type AccountBindingEntry,
  type AiProgramEntry,
  type CommandSandboxRefusal,
  type RoleEntry,
} from "@orca-board/contract";
import { t } from "@orca-board/i18n";
import { DescribedError, atStep, describeFailure, exitDetail } from "../adapters/failure-code.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, RemoteExecParams } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { writeSpotlightMarkerOnMac } from "./work-group-spotlight.ts";
import { buildThinOrcaCliScript } from "./work-group-thin-cli.ts";
import { roleDirsToRemove } from "./work-groups/command-sandbox/output-dir.ts";
import { prepareCommandSandbox, type SandboxPreparation } from "./work-groups/command-sandbox/prepare.ts";
import { prepareWorkerRolePush, type WorkerRolePushPreparation } from "./work-groups/role-push/prepare.ts";

const STAGING_TIMEOUT_SECONDS = 15;
/** An absolute path of plain characters whose last part starts like the `mktemp` template. */
const ROLE_DIR_PATTERN = /^\/(?:[\w.+-]+\/)*orca-role[\w.+-]*$/u;

export interface StageRoleAssetsInput {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly hcMachineName: string;
  readonly isLocal: boolean;
  readonly role: RoleEntry;
  readonly program: AiProgramEntry;
  readonly wrapCliCommand?: (command: readonly string[]) => readonly string[];
  readonly geminiRunner?: { readonly filename: string; readonly script: string };
  readonly token: string;
  readonly backendUrl: string;
  readonly cwd?: string;
  readonly ticket?: string | number;
  readonly prompt?: string;
  /** The account binding the command is wrapped in; only read for a role with the command sandbox on. */
  readonly sandboxAccount?: AccountBindingEntry | null;
  /** Told of a role directory that could not be removed after staging failed. */
  readonly onLeftoverDir?: (dirPath: string) => Promise<void>;
  /** Start as today even though the role has the command sandbox on: it did not come up with it. */
  readonly withoutCommandSandbox?: boolean;
  readonly sameVendorReview?: boolean;
  /** 不挡投放的小问题（如 Spotlight 标记没写成）记到这里。 */
  readonly logger?: Pick<ServerLogger, "warn">;
}

export interface StagedRoleAssets {
  readonly dirPath: string;
  readonly credentialFilePath: string;
  readonly orcaScriptPath: string;
  readonly settingsFilePath: string;
  readonly devicePath: string;
  /** Value of `PATH` for the role terminal (`dirPath` prepended to `devicePath`). */
  readonly terminalPath?: string;
  readonly command: readonly string[];
  readonly providerEnv: Readonly<Record<string, string>>;
  /** Present for worker roles: live non-trunk branch read from explicit cwd, or empty string. */
  readonly roleBranch?: string;
  /** Absent for a role without the command sandbox. */
  readonly commandSandbox?: { readonly enabled: true } | { readonly enabled: false; readonly reason: CommandSandboxRefusal };
  /** The one directory the sandbox lets the role write; only there when it was started with the sandbox. */
  readonly outputDirPath?: string;
}

export function resolveRoleTerminalPath(
  staged: Pick<StagedRoleAssets, "dirPath" | "devicePath" | "terminalPath">,
): string {
  return staged.terminalPath ?? `${staged.dirPath}:${staged.devicePath}`;
}

function buildExec(hcMachineName: string, isLocal: boolean, argv: readonly string[]): RemoteExecParams {
  return {
    machineName: isLocal ? LOCAL_MACHINE_CODE : hcMachineName,
    ...(isLocal ? { onLocalCore: true } : {}),
    argv,
    timeoutSeconds: STAGING_TIMEOUT_SECONDS,
  };
}

async function execChecked(
  client: HerdrClientPort,
  hcMachineName: string,
  isLocal: boolean,
  argv: readonly string[],
): Promise<string> {
  const step = `staging command ${argv[0] ?? ""} on "${hcMachineName}"`;
  const res = await atStep(step, () => client.execOnMachine(buildExec(hcMachineName, isLocal, argv)));
  if (res.timed_out || res.code !== 0) {
    const detail = res.timed_out ? "timed out" : exitDetail(res);
    throw new DescribedError(`${step} failed: ${detail}; run it by hand on that machine to see why`);
  }
  return res.stdout.toString("utf8");
}

async function readTargetDevicePath(
  client: HerdrClientPort,
  hcMachineName: string,
  isLocal: boolean,
): Promise<string> {
  const res = await atStep(
    `reading PATH on "${hcMachineName}" via printenv PATH`,
    () => client.execOnMachine(buildExec(hcMachineName, isLocal, ["printenv", "PATH"])),
  );
  if (res.timed_out || res.code !== 0) {
    const detail = res.timed_out ? "timed out" : exitDetail(res);
    throw new DescribedError(
      `failed to read PATH on "${hcMachineName}" via printenv PATH (${detail}); refusing to stage role with a fallback PATH`,
    );
  }
  const segments = res.stdout
    .toString("utf8")
    .trim()
    .split(":")
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !s.includes("$"));
  if (segments.length === 0) {
    throw new DescribedError(
      `printenv PATH returned no usable entries on "${hcMachineName}"; refusing to stage role with a fallback PATH`,
    );
  }
  return segments.join(":");
}

async function writeTargetFileWithMode(params: {
  readonly client: HerdrClientPort;
  readonly dispatch: HerdrDispatchPort;
  readonly hcMachineName: string;
  readonly isLocal: boolean;
  readonly path: string;
  readonly content: string;
  readonly modeOctal: string;
}): Promise<void> {
  const { dispatch } = params;
  if (dispatch.writeFile === undefined) {
    throw new DescribedError("herdrDispatch.writeFile is unavailable");
  }
  const writeFile = dispatch.writeFile.bind(dispatch);
  await atStep(`writing role file "${posix.basename(params.path)}" on "${params.hcMachineName}"`, () => writeFile({
    ...(params.isLocal ? {} : { on: params.hcMachineName }),
    path: params.path,
    dataBase64: Buffer.from(params.content, "utf8").toString("base64"),
  }));
  await execChecked(params.client, params.hcMachineName, params.isLocal, ["chmod", params.modeOctal, params.path]);
}

async function writeRenderedCharterFiles(
  input: StageRoleAssetsInput,
  dirPath: string,
  files: readonly RenderedRoleFile[],
): Promise<void> {
  const createdDirs = new Set<string>([dirPath]);
  for (const file of files) {
    const fullPath = posix.join(dirPath, file.relativePath);
    const parentDir = posix.dirname(fullPath);
    if (!createdDirs.has(parentDir)) {
      await execChecked(input.herdrClient, input.hcMachineName, input.isLocal, ["mkdir", "-p", parentDir]);
      await execChecked(input.herdrClient, input.hcMachineName, input.isLocal, ["chmod", "0700", parentDir]);
      createdDirs.add(parentDir);
    }
    await writeTargetFileWithMode({
      client: input.herdrClient, dispatch: input.herdrDispatch,
      hcMachineName: input.hcMachineName, isLocal: input.isLocal,
      path: fullPath, content: file.content,
      modeOctal: (file.mode & 0o100) !== 0 ? "0700" : "0600",
    });
  }
}

async function resolveStagedLaunchCommand(
  input: StageRoleAssetsInput,
  dirPath: string,
  renderedCommand: readonly string[],
): Promise<readonly string[]> {
  if (input.program.mode === "gemini_app" && input.geminiRunner !== undefined) {
    const runnerPath = posix.join(dirPath, input.geminiRunner.filename);
    await writeTargetFileWithMode({
      client: input.herdrClient,
      dispatch: input.herdrDispatch,
      hcMachineName: input.hcMachineName,
      isLocal: input.isLocal,
      path: runnerPath,
      content: input.geminiRunner.script,
      modeOctal: "0700",
    });
    const cwd = input.cwd?.trim();
    return [
      "node",
      runnerPath,
      "--role-dir",
      dirPath,
      ...(cwd !== undefined && cwd.length > 0 ? ["--cwd", cwd] : []),
      "--task-file",
      posix.join(dirPath, "task-prompt.md"),
      "--model",
      input.role.model,
      ...(input.ticket !== undefined ? ["--ticket", String(input.ticket)] : []),
    ];
  }
  if (renderedCommand.length === 0) {
    throw new DescribedError(`Role "${input.role.id}" AI program "${input.program.id}" has no CLI command`);
  }
  return input.wrapCliCommand !== undefined ? input.wrapCliCommand(renderedCommand) : renderedCommand;
}

/** The renderer is this repository's own and only speaks of the program and role settings. */
function renderRoleFiles(
  input: StageRoleAssetsInput, roleDirPath: string, settingsFilePath: string,
  sandbox: SandboxPreparation, workerPush: WorkerRolePushPreparation | undefined,
) {
  try {
    return renderRoleLaunchAssets({
      role: input.role, program: input.program, roleDirPath, settingsFilePath, cwd: input.cwd ?? "/tmp",
      ...(sandbox.places !== undefined ? { commandSandbox: sandbox.places } : {}),
      ...(workerPush !== undefined ? { rolePushGuard: workerPush.rolePushGuard, roleBranch: workerPush.roleBranch } : {}),
      ...(input.sameVendorReview === true
        ? { sameVendorReviewLabel: t("zh-CN", "board.terminal_same_vendor_review_tag") }
        : {}),
    });
  } catch (err: unknown) {
    throw new DescribedError(err instanceof Error ? err.message : "rendering the role files failed", { cause: err });
  }
}

async function populateRoleDirectory(
  input: StageRoleAssetsInput,
  dirPath: string,
  devicePath: string,
): Promise<StagedRoleAssets> {
  await execChecked(input.herdrClient, input.hcMachineName, input.isLocal, ["chmod", "0700", dirPath]);
  const settingsFilePath = posix.join(dirPath, "role-settings.json");
  const credentialFilePath = posix.join(dirPath, "role-credential.json");
  const orcaScriptPath = posix.join(dirPath, "orca");
  const terminalPath = `${dirPath}:${devicePath}`;
  const runOnTarget = (argv: readonly string[]) =>
    input.herdrClient.execOnMachine(buildExec(input.hcMachineName, input.isLocal, argv));
  const warnOnTarget = (event: string, reason: string): void => {
    input.logger?.warn(event, { machine: input.hcMachineName, reason });
  };
  const sandbox: SandboxPreparation = input.role.commandSandbox !== true || input.withoutCommandSandbox === true ? {} : await prepareCommandSandbox({
    run: runOnTarget,
    adapter: input.program.adapter, cwd: input.cwd, account: input.sandboxAccount ?? null, roleDirPath: dirPath,
    warn: warnOnTarget,
  });
  const workerPush = input.role.toolPolicy === "worker"
    ? await prepareWorkerRolePush({ run: runOnTarget, roleDirPath: dirPath, terminalPath, cwd: input.cwd, warn: warnOnTarget })
    : undefined;
  const rendered = renderRoleFiles(input, dirPath, settingsFilePath, sandbox, workerPush);
  const launchCommand = await resolveStagedLaunchCommand(input, dirPath, rendered.command);
  const credentialJson = `${JSON.stringify({
    token: input.token, backendUrl: input.backendUrl, contractVersion: CONTRACT_VERSION,
    isWorkerRole: input.role.toolPolicy === "worker",
  })}\n`;

  await writeTargetFileWithMode({
    client: input.herdrClient, dispatch: input.herdrDispatch, hcMachineName: input.hcMachineName,
    isLocal: input.isLocal, path: credentialFilePath, content: credentialJson, modeOctal: "0600",
  });
  await writeTargetFileWithMode({
    client: input.herdrClient, dispatch: input.herdrDispatch, hcMachineName: input.hcMachineName,
    isLocal: input.isLocal, path: orcaScriptPath, content: buildThinOrcaCliScript(CONTRACT_VERSION), modeOctal: "0700",
  });
  await writeTargetFileWithMode({
    client: input.herdrClient, dispatch: input.herdrDispatch, hcMachineName: input.hcMachineName,
    isLocal: input.isLocal, path: settingsFilePath, content: rendered.settingsJson, modeOctal: "0600",
  });
  await writeRenderedCharterFiles(input, dirPath, rendered.files);
  if (input.prompt !== undefined) {
    await writeTargetFileWithMode({
      client: input.herdrClient, dispatch: input.herdrDispatch, hcMachineName: input.hcMachineName,
      isLocal: input.isLocal, path: posix.join(dirPath, "task-prompt.md"), content: `${input.prompt}\n`, modeOctal: "0600",
    });
  }
  return {
    dirPath, credentialFilePath, orcaScriptPath, settingsFilePath, devicePath, terminalPath,
    command: launchCommand, providerEnv: rendered.providerEnv,
    ...(workerPush !== undefined ? { roleBranch: workerPush.roleBranch } : {}),
    ...(sandbox.report !== undefined ? { commandSandbox: sandbox.report } : {}),
    ...(sandbox.places !== undefined ? { outputDirPath: sandbox.places.outputDirPath } : {}),
  };
}

/** Removes every path it can; throws when one of them is still there, so that nobody takes it for gone. */
export async function removeStagedRoleDir(
  client: HerdrClientPort,
  hcMachineName: string,
  isLocal: boolean,
  dirPath: string,
  /** False only when the caller knows no output directory was made next to this one. */
  mayHaveOutputDir = true,
): Promise<void> {
  const left: unknown[] = [];
  for (const path of mayHaveOutputDir ? roleDirsToRemove(dirPath) : [dirPath]) {
    try {
      await execChecked(client, hcMachineName, isLocal, ["rm", "-rf", "--", path]);
    } catch (err: unknown) {
      left.push(err);
    }
  }
  if (left.length > 0) throw left[0];
}

export async function stageWorkGroupRoleAssets(
  input: StageRoleAssetsInput,
): Promise<StagedRoleAssets> {
  const devicePath = await readTargetDevicePath(input.herdrClient, input.hcMachineName, input.isLocal);
  const rawDir = await execChecked(input.herdrClient, input.hcMachineName, input.isLocal, [
    "mktemp", "-d", "/tmp/orca-role.XXXXXXXXXX",
  ]);
  const dirPath = rawDir.trim();
  // Anything else the command printed must not reach the marker's log line or `rm -rf` below.
  if (!ROLE_DIR_PATTERN.test(dirPath)) {
    throw new DescribedError(`mktemp returned something that is not a directory path on "${input.hcMachineName}"`);
  }
  await writeSpotlightMarkerOnMac(
    { client: input.herdrClient, ...(input.logger !== undefined ? { logger: input.logger } : {}) },
    input.isLocal ? LOCAL_MACHINE_CODE : input.hcMachineName,
    dirPath,
  );
  try {
    return await populateRoleDirectory(input, dirPath, devicePath);
  } catch (err: unknown) {
    const failure = describeFailure(`staging the role files on "${input.hcMachineName}"`, err);
    try {
      await removeStagedRoleDir(input.herdrClient, input.hcMachineName, input.isLocal, dirPath, input.role.commandSandbox === true);
    } catch (cleanupErr: unknown) {
      await input.onLeftoverDir?.(dirPath);
      throw new DescribedError(failure.message, { cause: cleanupErr });
    }
    throw failure;
  }
}
