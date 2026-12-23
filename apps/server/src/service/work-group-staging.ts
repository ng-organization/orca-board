import { posix } from "node:path";
import { renderRoleLaunchAssets, type RenderedRoleFile } from "@orca-board/charters";
import {
  CONTRACT_VERSION,
  LOCAL_MACHINE_CODE,
  type AiProgramEntry,
  type RoleEntry,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, RemoteExecParams } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { writeSpotlightMarkerOnMac } from "./work-group-spotlight.ts";
import { buildThinOrcaCliScript } from "./work-group-thin-cli.ts";

const STAGING_TIMEOUT_SECONDS = 15;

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
  /** 不挡投放的小问题（如 Spotlight 标记没写成）记到这里。 */
  readonly logger?: Pick<ServerLogger, "warn">;
}

export interface StagedRoleAssets {
  readonly dirPath: string;
  readonly credentialFilePath: string;
  readonly orcaScriptPath: string;
  readonly settingsFilePath: string;
  readonly devicePath: string;
  readonly command: readonly string[];
  readonly providerEnv: Readonly<Record<string, string>>;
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
  const res = await client.execOnMachine(buildExec(hcMachineName, isLocal, argv));
  if (res.timed_out || res.code !== 0) {
    const stderr = res.stderr.toString("utf8").trim();
    const detail = stderr.length > 0 ? stderr : String(res.code ?? "timeout");
    throw new Error(`staging command ${argv[0] ?? ""} failed on "${hcMachineName}": ${detail}`);
  }
  return res.stdout.toString("utf8");
}

async function readTargetDevicePath(
  client: HerdrClientPort,
  hcMachineName: string,
  isLocal: boolean,
): Promise<string> {
  const res = await client.execOnMachine(buildExec(hcMachineName, isLocal, ["printenv", "PATH"]));
  if (res.timed_out || res.code !== 0) {
    const stderr = res.stderr.toString("utf8").trim();
    const detail = res.timed_out
      ? "timeout"
      : (stderr.length > 0 ? stderr : `exit code ${String(res.code ?? "null")}`);
    throw new Error(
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
    throw new Error(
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
  if (params.dispatch.writeFile === undefined) {
    throw new Error("herdrDispatch.writeFile is unavailable");
  }
  await params.dispatch.writeFile({
    ...(params.isLocal ? {} : { on: params.hcMachineName }),
    path: params.path,
    dataBase64: Buffer.from(params.content, "utf8").toString("base64"),
  });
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
    throw new Error(`Role "${input.role.id}" AI program "${input.program.id}" has no CLI command`);
  }
  return input.wrapCliCommand !== undefined ? input.wrapCliCommand(renderedCommand) : renderedCommand;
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
  const rendered = renderRoleLaunchAssets({
    role: input.role, program: input.program, roleDirPath: dirPath, settingsFilePath, cwd: input.cwd ?? "/tmp",
  });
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
    dirPath, credentialFilePath, orcaScriptPath, settingsFilePath, devicePath,
    command: launchCommand, providerEnv: rendered.providerEnv,
  };
}

export async function removeStagedRoleDir(
  client: HerdrClientPort,
  hcMachineName: string,
  isLocal: boolean,
  dirPath: string,
): Promise<void> {
  await client.execOnMachine(buildExec(hcMachineName, isLocal, ["rm", "-rf", "--", dirPath]));
}

export async function stageWorkGroupRoleAssets(
  input: StageRoleAssetsInput,
): Promise<StagedRoleAssets> {
  const devicePath = await readTargetDevicePath(input.herdrClient, input.hcMachineName, input.isLocal);
  const rawDir = await execChecked(input.herdrClient, input.hcMachineName, input.isLocal, [
    "mktemp", "-d", "/tmp/orca-role.XXXXXXXXXX",
  ]);
  const dirPath = rawDir.trim();
  if (!dirPath.startsWith("/")) {
    throw new Error(`mktemp returned invalid directory path "${dirPath}"`);
  }
  await writeSpotlightMarkerOnMac(
    { client: input.herdrClient, ...(input.logger !== undefined ? { logger: input.logger } : {}) },
    input.isLocal ? LOCAL_MACHINE_CODE : input.hcMachineName,
    dirPath,
  );
  try {
    return await populateRoleDirectory(input, dirPath, devicePath);
  } catch (err: unknown) {
    try {
      await removeStagedRoleDir(input.herdrClient, input.hcMachineName, input.isLocal, dirPath);
    } catch (cleanupErr: unknown) {
      throw new AggregateError([err, cleanupErr], err instanceof Error ? err.message : String(err), { cause: cleanupErr });
    }
    throw err;
  }
}
