import {
  GIT_AI_ENV_WHITELIST,
  GIT_FAST_PATH_REV_PARSE_FLAGS,
  GIT_GLOBAL_VALUE_FLAGS,
  resolveGitCommand,
  resolveGitCommandSync,
  stripInjectedHooksPathParam,
  type GitCommandDecision,
  type GitDenyCode,
  type ResolveGitCommandOptions,
} from "@orca-board/outbound-args";

export {
  GIT_AI_ENV_WHITELIST,
  GIT_FAST_PATH_REV_PARSE_FLAGS,
  GIT_GLOBAL_VALUE_FLAGS,
  stripInjectedHooksPathParam,
};

export type GitCommandPlan =
  | { readonly kind: "passthrough"; readonly runArgs: readonly string[] }
  | {
      readonly kind: "push";
      readonly globalArgs: readonly string[];
      readonly sanitizedPushArgs: readonly string[];
      readonly skipRepoHook: boolean;
      /** 只在角色推时才有。 */
      readonly pushArgs?: readonly string[];
    }
  | {
      readonly kind: "deny";
      readonly code: GitDenyCode;
      readonly reason: string;
      /** 只在角色推时才有；有就说明拦下的是推送。 */
      readonly pushArgs?: readonly string[];
    };

function formatGitDenyReason(code: GitDenyCode, detail: string): string {
  switch (code) {
    case "disallowed_subcommand":
      return `已拦下 git ${detail}：禁止绕过 git push 直接调用底层远端写或间接执行子命令。`;
    case "disallowed_subcommand_flag":
      return `已拦下 git 受禁子命令参数（${detail}）：禁止使用可执行外部命令、pager 或传输程序的参数。`;
    case "disallowed_merge_strategy":
      return `已拦下 git 不允许的合并策略（${detail}）：只允许六个自带策略（ort、recursive、resolve、octopus、ours、subtree）。`;
    case "unrecognized_subcommand_flag":
      return `已拦下未识别的 git 子命令参数（${detail}）：不在已知安全参数表内，拒绝直接放行。`;
    case "unrecognized_subcommand":
      return `已拦下未识别的 git 子命令（${detail}）：不能确认非远端写入，拒绝直接放行。`;
    case "unrecognized_global_flag":
      return `已拦下未识别的 git 全局参数（${detail}）：不能确认后续子命令类型，拒绝直接放行。`;
    case "disallowed_global_flag":
      return `已拦下受禁的 git 全局参数（${detail}）：禁止通过命令行覆写配置、仓库位置、裸仓或可执行查找路径。`;
    case "disallowed_env_var":
      return `已拦下受禁的 git 环境变量（${detail}）：不在允许白名单内。`;
    case "missing_global_flag_value":
      return `已拦下 git 命令：全局参数 ${detail} 缺少参数值。`;
    case "shell_alias_denied":
      return `已拦下 git 别名 ${detail}：禁止放行以 ! 开头的 shell 别名。`;
    case "invalid_alias":
      return `已拦下 git 别名 ${detail}：别名语法无法解析，不能查就不放行。`;
    case "alias_depth_exceeded":
      return `已拦下 git 别名 ${detail}：别名展开层级超限（可能存在循环别名）。`;
    case "alias_lookup_failed":
      return `已拦下 git 命令：查询别名配置失败（${detail}），不能查就不放行。`;
    case "disallowed_push_flag":
      return `已拦下 git push：禁止使用可绕过检查或抢先执行命令的参数（${detail}）。`;
    case "unrecognized_push_flag":
      return `已拦下 git push：未识别或缩写参数（${detail}），请写完整标准参数。`;
    case "force_refspec_denied":
      return `已拦下 git push：禁止使用带 + 的强推 refspec（${detail}）。`;
    case "invalid_refspec":
      return `已拦下 git push：非法的 refspec（${detail}）。`;
  }
}

function adaptDecisionToPlan(decision: GitCommandDecision): GitCommandPlan {
  if (decision.kind === "passthrough") return { kind: "passthrough", runArgs: decision.runArgs };
  const pushArgs = decision.pushArgs === undefined ? {} : { pushArgs: decision.pushArgs };
  if (decision.kind === "deny") {
    return {
      kind: "deny",
      code: decision.code,
      reason: formatGitDenyReason(decision.code, decision.detail),
      ...pushArgs,
    };
  }
  return {
    kind: "push",
    globalArgs: decision.globalArgs,
    sanitizedPushArgs: decision.sanitizedPushArgs,
    skipRepoHook: decision.skipRepoHook,
    ...pushArgs,
  };
}

/**
 * 同步解析 git 参数：按机械表校验全局参数与子命令参数、拒绝全局改写项、底层远端写与 + 强推。
 */
export function analyzeGitArgs(
  rawArgs: readonly string[],
  options?: Omit<ResolveGitCommandOptions, "lookupConfigAlias">,
): GitCommandPlan {
  return adaptDecisionToPlan(resolveGitCommandSync(rawArgs, options));
}

/**
 * 异步解析 git 参数：在清洗后环境下通过受控只读 git config 查询展开仓库与全局别名。
 */
export async function analyzeGitArgsAsync(
  rawArgs: readonly string[],
  options?: ResolveGitCommandOptions,
): Promise<GitCommandPlan> {
  return adaptDecisionToPlan(await resolveGitCommand(rawArgs, options));
}
