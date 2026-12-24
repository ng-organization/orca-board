// 起带沙箱的角色时要说给别处的两样（#1505）：按哪个号的账号绑定去查，起来就退出时返回里写什么。
import {
  LOCAL_MACHINE_CODE, normalizeRoleAccountAliases, resolveAccountBindingForMachine,
  type AccountBindingEntry, type RoleEntry, type SpawnCommandSandbox,
} from "@orca-board/contract";
import { shownPath } from "../../work-group-worktree-helpers.ts";

/** `nextStep` 在接口定义里的上限。 */
const NEXT_STEP_MAX = 1000;

/** 启动命令套的是哪一条账号绑定；没套是 null。 */
export function boundAccount(params: {
  readonly role: RoleEntry;
  readonly machineId: string | null;
  readonly bindings: readonly AccountBindingEntry[];
  readonly localCoreId: string | null | undefined;
}): AccountBindingEntry | null {
  const alias = normalizeRoleAccountAliases(params.role.accountAlias)[0];
  if (alias === undefined || params.machineId === null) return null;
  return resolveAccountBindingForMachine([...params.bindings], params.machineId, params.localCoreId, alias);
}

/** 带沙箱起的那次退出了，返回里怎么说。屏幕上的字一个也不带。 */
export function sandboxStartFailure(params: {
  readonly programId: string;
  readonly target: { readonly isLocal: boolean; readonly hcMachineName: string };
  readonly worktreePath: string | undefined;
  readonly exitCode: number | undefined;
}): SpawnCommandSandbox {
  const { programId, target, worktreePath, exitCode } = params;
  const machine = target.isLocal ? LOCAL_MACHINE_CODE : target.hcMachineName;
  const say = (where: string): string =>
    `To see why, start AI program "${programId}" by hand on machine "${machine}"${where} with --settings '{"sandbox":{"enabled":true,"failIfUnavailable":true}}'.`;
  const full = say(worktreePath === undefined ? "" : ` in ${shownPath(worktreePath)}`);
  // 路径极长时不写路径：写法要完整，返回也得过得了自己的校验。
  const nextStep = full.length <= NEXT_STEP_MAX ? full : say(" in its working directory").slice(0, NEXT_STEP_MAX);
  return { enabled: false, reason: "sandbox_start_failed", ...(exitCode !== undefined ? { exitCode } : {}), nextStep };
}
