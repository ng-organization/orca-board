// 起带沙箱开关的角色之前（#1505）：查这台电脑，全过了就建好沙箱里唯一能写的产出目录。
import type { CommandSandboxPlaces } from "@orca-board/charters";
import type { CommandSandboxRefusal } from "@orca-board/contract";
import { failureCode } from "../../../adapters/failure-code.ts";
import type { HerdrExecResult } from "../../../adapters/herdr-types.ts";
import { outputDirPathFor } from "./output-dir.ts";
import { planCommandSandbox } from "./plan.ts";

export interface SandboxPreparation {
  readonly report?: { readonly enabled: true } | { readonly enabled: false; readonly reason: CommandSandboxRefusal };
  /** Only there when the role is to be started with the sandbox. */
  readonly places?: CommandSandboxPlaces;
}

interface PrepareInput {
  /** Runs one program on the machine the role is to start on. */
  readonly run: (argv: readonly string[]) => Promise<HerdrExecResult>;
  readonly adapter: string;
  readonly cwd: string | undefined;
  readonly account: Parameters<typeof planCommandSandbox>[0]["account"];
  readonly roleDirPath: string;
  readonly warn: (event: string, reason: string) => void;
}

const failed = (res: HerdrExecResult): boolean => res.timed_out || res.truncated || res.code !== 0;

const refused = (reason: CommandSandboxRefusal): SandboxPreparation => ({ report: { enabled: false, reason } });

async function plan(params: PrepareInput) {
  return planCommandSandbox({
    // 超时的、输出被截掉一截的，都当没问成。
    exec: async (argv): Promise<{ code: number | null; stdout: string }> => {
      const res = await params.run(argv);
      return { code: res.timed_out || res.truncated ? null : res.code ?? null, stdout: res.stdout.toString("utf8") };
    },
    adapter: params.adapter,
    cwd: params.cwd,
    account: params.account,
  });
}

/** 建一半、超时的也删掉。删不掉不碍事：以后清角色目录时，这个目录跟着一起清。 */
async function makeOutputDir(params: PrepareInput, path: string): Promise<boolean> {
  try {
    if (!failed(await params.run(["mkdir", "-m", "0700", path]))) return true;
  } catch (err: unknown) {
    params.warn("work_group_command_sandbox_output_dir_failed", failureCode(err));
  }
  try {
    await params.run(["rm", "-rf", "--", path]);
  } catch (err: unknown) {
    params.warn("work_group_command_sandbox_output_dir_left", failureCode(err));
  }
  return false;
}

/** 查不成、建不成都不让起角色失败：照今天的样子起。抛出来的原文不往外带。 */
export async function prepareCommandSandbox(params: PrepareInput): Promise<SandboxPreparation> {
  try {
    const planned = await plan(params);
    if (!planned.ok) return refused(planned.reason);
    const outputDirPath = outputDirPathFor(params.roleDirPath);
    if (!await makeOutputDir(params, outputDirPath)) return refused("output_dir_failed");
    return { report: { enabled: true }, places: { ...planned.places, outputDirPath } };
  } catch (err: unknown) {
    params.warn("work_group_command_sandbox_check_failed", failureCode(err));
    return refused("check_failed");
  }
}
