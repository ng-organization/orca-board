import { posix } from "node:path";
import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrExecResult, RemoteExecParams } from "../adapters/herdr-types.ts";
import type { ResolvedSpawnTargetMachine } from "./work-group-spawn-checks.ts";

// 旁支任务的角色目录放在公共 /tmp 里，里面有章程、设置和整段任务，同机别的账号不许看到。
// 先收紧、后写：mktemp -d 一步建成 0700，子目录逐层建成 0700，然后才写内容。
// 核心的 file.write 不认权限参数，文件从落地到 chmod 之间，靠外层目录已经是 0700 挡住。
// 报错会原样进接口返回和日志（ADR 0032 §3.7）：message 只写哪一步、退出码或超时，路径、命令输出和别处来的异常原文只留在 cause。

const SIDE_EXEC_TIMEOUT_SECONDS = 30;
const PRIVATE_DIR_MODE = "0700";
const ROLE_DIR_PARENT = "/tmp";
const ROLE_DIR_PREFIX = "orca-side-";
const ROLE_DIR_RE = /^\/tmp\/orca-side-side-[0-9a-f]{12}\.[A-Za-z0-9]{10}$/u;

export interface SideRoleDirDeps {
  readonly client: Pick<HerdrClientPort, "execOnMachine">;
  readonly dispatch: Pick<HerdrDispatchPort, "writeFile">;
  readonly target: ResolvedSpawnTargetMachine;
}

export interface SideRoleFile {
  readonly relativePath: string;
  readonly content: string;
  readonly mode: number;
}

/** message 全是这里写死的话，可以放心再拼进别的报错。 */
class SideStepError extends Error {}

function sideExecParams(target: ResolvedSpawnTargetMachine, argv: readonly string[]): RemoteExecParams {
  return {
    machineName: target.isLocal ? LOCAL_MACHINE_CODE : target.hcMachineName,
    ...(target.isLocal ? { onLocalCore: true } : {}),
    argv,
    timeoutSeconds: SIDE_EXEC_TIMEOUT_SECONDS,
  };
}

export async function runSideExec(
  client: Pick<HerdrClientPort, "execOnMachine">,
  target: ResolvedSpawnTargetMachine,
  argv: readonly string[],
): Promise<string> {
  const failed = (outcome: string, cause: unknown): SideStepError =>
    new SideStepError(`side dir ${argv[0] ?? "exec"} failed on "${target.hcMachineName}" (${outcome})`, { cause });
  let res: HerdrExecResult;
  try {
    res = await client.execOnMachine(sideExecParams(target, argv));
  } catch (err: unknown) {
    throw failed("no result", err);
  }
  if (res.timed_out || res.code !== 0) {
    throw failed(res.timed_out ? "timed out" : `exit code ${String(res.code)}`, new Error(res.stderr.toString("utf8").trim()));
  }
  return res.stdout.toString("utf8");
}

/** 名字由目标机器当场随机取，已经有的目录 mktemp 不会拿来用。打印的路径不是预期的样子就不认，也不去删它。 */
async function createSideRoleDir(deps: SideRoleDirDeps, sideId: string): Promise<string> {
  const base = `${ROLE_DIR_PREFIX}${sideId}.`;
  const template = posix.join(ROLE_DIR_PARENT, `${base}XXXXXXXXXX`);
  const printed = await runSideExec(deps.client, deps.target, ["mktemp", "-d", template]);
  const dirPath = printed.replace(/\n$/u, "");
  if (!ROLE_DIR_RE.test(dirPath) || !dirPath.startsWith(posix.join(ROLE_DIR_PARENT, base))) {
    throw new SideStepError(`mktemp returned an unexpected side role dir on "${deps.target.hcMachineName}" for ${sideId}`, { cause: new Error(printed) });
  }
  return dirPath;
}

async function removeSideRoleDir(deps: SideRoleDirDeps, dirPath: string): Promise<void> {
  if (!ROLE_DIR_RE.test(dirPath)) throw new SideStepError("refusing to remove an unexpected side role dir", { cause: new Error(dirPath) });
  await runSideExec(deps.client, deps.target, ["rm", "-rf", "--", dirPath]);
}

/** 建一个只有自己能进的角色目录交给 use；use 失败就把这次建的目录删掉，原来的错原样抛出去。 */
export async function withSideRoleDir<T>(
  deps: SideRoleDirDeps,
  sideId: string,
  use: (dirPath: string) => Promise<T>,
): Promise<T> {
  const dirPath = await createSideRoleDir(deps, sideId);
  try {
    return await use(dirPath);
  } catch (err: unknown) {
    try {
      await removeSideRoleDir(deps, dirPath);
    } catch (cleanupErr: unknown) {
      const failed = err instanceof SideStepError ? err.message : "launching the side task failed";
      const why = cleanupErr instanceof SideStepError ? cleanupErr.message : "removal failed";
      throw new AggregateError([err, cleanupErr], `${failed}; the role dir of ${sideId} was not removed: ${why}`, { cause: cleanupErr });
    }
    throw err;
  }
}

/** 文件要用到的每一层子目录，外层在前。 */
function subdirsOf(files: readonly SideRoleFile[]): readonly string[] {
  const dirs = new Set<string>();
  for (const file of files) {
    const parents = file.relativePath.split("/").slice(0, -1);
    for (let depth = 1; depth <= parents.length; depth += 1) dirs.add(parents.slice(0, depth).join("/"));
  }
  return [...dirs];
}

export async function writeSideRoleFiles(
  deps: SideRoleDirDeps,
  dirPath: string,
  files: readonly SideRoleFile[],
): Promise<void> {
  const { client, dispatch, target } = deps;
  if (dispatch.writeFile === undefined) throw new Error("herdrDispatch.writeFile is unavailable");
  const subdirs = subdirsOf(files).map((dir) => posix.join(dirPath, dir));
  if (subdirs.length > 0) {
    await runSideExec(client, target, ["install", "-d", "-m", PRIVATE_DIR_MODE, ...subdirs]);
  }
  for (const file of files) {
    const path = posix.join(dirPath, file.relativePath);
    try {
      await dispatch.writeFile({
        ...(target.isLocal ? {} : { on: target.hcMachineName }),
        path,
        dataBase64: Buffer.from(file.content, "utf8").toString("base64"),
      });
    } catch (err: unknown) {
      throw new SideStepError(`side dir write of "${file.relativePath}" failed on "${target.hcMachineName}"`, { cause: err });
    }
    await runSideExec(client, target, ["chmod", file.mode.toString(8).padStart(4, "0"), path]);
  }
}
