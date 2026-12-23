import {
  analyzeGhCommand,
  type AnalyzeGhOptions,
  type GhCommandDecision,
  type GhDenyCode,
  type GhFileRefItem,
  type GhInlineTextItem,
  type ParsedGhRepoRef,
} from "@orca-board/outbound-args";

interface InlineTextItem {
  readonly label: string;
  readonly text: string;
}

interface FileRefItem {
  readonly label: string;
  readonly pathText: string;
  readonly longerPathTexts?: readonly string[];
  readonly expandsGlob?: true;
}

type SentNameItem = NonNullable<Extract<GhCommandDecision, { readonly kind: "outbound" }>["sentNames"]>[number];

export interface OutboundCommandPlan {
  readonly isOutbound: boolean;
  readonly summary: string;
  readonly inlineTexts: readonly InlineTextItem[];
  readonly fileRefs: readonly FileRefItem[];
  readonly sentNames?: readonly SentNameItem[];
  readonly readsStdin: boolean;
  readonly fillsFromGit?: boolean;
  readonly baseBranch?: string;
  readonly headBranch?: string;
  readonly targetRepo?: ParsedGhRepoRef;
  readonly targetRepoRaw?: string;
  readonly usesCwdRepo?: boolean;
  readonly denied?: {
    readonly code: GhDenyCode;
    readonly reason: string;
  };
}

function mapInlineLabel(item: GhInlineTextItem): string {
  if (item.kind === "release_asset_label") return "release 附件标签";
  if (item.kind === "attach_alt") return "--attach 说明";
  return item.label;
}

function mapFileRefLabel(item: GhFileRefItem): string {
  if (item.kind === "api_field_file") return "-F @文件";
  if (item.kind === "release_asset") return "release 附件";
  if (item.kind === "attach_file") return "--attach 附件";
  if (item.kind === "gist_file") return "gist 文件";
  return item.label;
}

/**
 * 认不出的参数、子命令原样打印会把写在里面的内容带出来：去掉 `=` 后面的值，
 * 剩下的不像参数名或命令名（只有字母和连字符）就不显示。
 */
function describeUnrecognized(detail: string): string {
  const name = detail.startsWith("-") ? detail.replace(/=.*$/su, "") : detail;
  const looksLikeName = /^(?:-{1,2}[A-Za-z][A-Za-z-]*|[A-Za-z][A-Za-z-]*(?: [A-Za-z][A-Za-z-]*)?)$/u.test(name);
  return looksLikeName ? name : "写法不像参数名或命令名，不显示";
}

function formatGhDenyReason(decision: Extract<GhCommandDecision, { readonly kind: "deny" }>): string {
  const prefix = decision.summary !== undefined ? `已拦下 ${decision.summary}` : "已拦下 gh 命令";
  switch (decision.code) {
    case "repo_mismatch":
      return `${prefix}：-R/--repo（或 GH_REPO）指向的仓库（${decision.actualRepo ?? decision.detail}）与当前绑定项目（${decision.expectedRepo ?? ""}）不一致，拒绝跨仓操作。`;
    case "conflicting_target_repo":
      return `${prefix}：传入了多个互相冲突的 -R/--repo 目标仓库（${decision.detail}），已拒绝。`;
    case "invalid_target_repo":
      return `${prefix}：目标仓库或绑定仓库配置格式非法（${decision.detail}），已拒绝。`;
    case "unrecognized_global_flag":
      return `${prefix}：未识别的前置全局参数（${describeUnrecognized(decision.detail)}），不能确认命令类型，拒绝直接放行。`;
    case "unrecognized_flag":
      return `${prefix}：未识别的子命令参数（${describeUnrecognized(decision.detail)}），不能确认是否夹带外发内容或跨仓目标，拒绝直接放行。`;
    case "unrecognized_subcommand":
      return `${prefix}：未识别的 gh 子命令（${describeUnrecognized(decision.detail)}，可能为自定义别名或扩展），不能确认是否往外写，拒绝直接放行。`;
    case "action_not_allowed":
      return `${prefix}：不在允许清单内的 gh 操作（${decision.detail}），已拒绝。`;
  }
}

/**
 * 按 gh 参数数组判断是否属于「往 GitHub 发文字」，解析并核对 -R/--repo，提取待检查的内联文字、引用文件与标准输入标记。
 * 不传 `stdinIsTTY` 就当不是终端：宁可多读一次来查，也不漏掉管道里的内容。
 */
export function analyzeGhArgs(
  rawArgs: readonly string[],
  stdinIsTTY = false,
  options?: Omit<AnalyzeGhOptions, "stdinIsTTY">,
): OutboundCommandPlan {
  const decision = analyzeGhCommand(rawArgs, { ...options, stdinIsTTY });
  if (decision.kind === "deny") {
    return {
      isOutbound: false,
      summary: decision.summary ?? "",
      inlineTexts: [],
      fileRefs: [],
      readsStdin: false,
      denied: {
        code: decision.code,
        reason: formatGhDenyReason(decision),
      },
    };
  }
  if (decision.kind === "passthrough") {
    return {
      isOutbound: false,
      summary: "",
      inlineTexts: [],
      fileRefs: [],
      readsStdin: false,
      ...(decision.targetRepo !== undefined ? { targetRepo: decision.targetRepo } : {}),
      ...(decision.targetRepoRaw !== undefined ? { targetRepoRaw: decision.targetRepoRaw } : {}),
      ...(decision.usesCwdRepo === true ? { usesCwdRepo: true } : {}),
    };
  }
  return {
    isOutbound: true,
    summary: decision.summary,
    inlineTexts: decision.inlineTexts.map((item) => ({
      label: mapInlineLabel(item),
      text: item.text,
    })),
    fileRefs: decision.fileRefs.map((item) => ({
      label: mapFileRefLabel(item),
      pathText: item.pathText,
      ...(item.longerPathTexts !== undefined ? { longerPathTexts: item.longerPathTexts } : {}),
      ...(item.expandsGlob === true ? { expandsGlob: true } : {}),
    })),
    ...(decision.sentNames !== undefined ? { sentNames: decision.sentNames } : {}),
    readsStdin: decision.readsStdin,
    ...(decision.fillsFromGit === true ? { fillsFromGit: true } : {}),
    ...(decision.baseBranch !== undefined ? { baseBranch: decision.baseBranch } : {}),
    ...(decision.headBranch !== undefined ? { headBranch: decision.headBranch } : {}),
    ...(decision.targetRepo !== undefined ? { targetRepo: decision.targetRepo } : {}),
    ...(decision.targetRepoRaw !== undefined ? { targetRepoRaw: decision.targetRepoRaw } : {}),
    ...(decision.usesCwdRepo === true ? { usesCwdRepo: true } : {}),
  };
}
