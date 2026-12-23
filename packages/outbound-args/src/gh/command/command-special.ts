import { verifyGhApiBoundRepo } from "../repo/api-bound-repo.ts";
import {
  verifyGhTargetRepo,
  type BoundRepoAliasesInput,
} from "../repo/bound-repo.ts";
import type { EnvRecord } from "../../git/argv.ts";
import { inspectGhApiArgs } from "./api.ts";
import { hasNonEmptyGhRepoEnv, resolveUsesCwdRepoPart } from "../repo/cwd-remote.ts";
import { inspectGhGistArgs } from "./gist.ts";
import { isApiEndpointRepoPlaceholder, type ParsedGhRepoRef } from "../repo/repo-ref.ts";
import type { GhFileRefItem, GhInlineTextItem, GhSentNameItem } from "../rules/rules.ts";
import { sentNamesPart } from "./sent-names.ts";

export type GhDenyCode =
  | "unrecognized_global_flag"
  | "unrecognized_flag"
  | "unrecognized_subcommand"
  | "invalid_target_repo"
  | "conflicting_target_repo"
  | "repo_mismatch"
  | "action_not_allowed";

export interface GhOutboundPlan {
  readonly group: string;
  readonly action: string;
  readonly restArgs: readonly string[];
  readonly summary: string;
  readonly inlineTexts: readonly GhInlineTextItem[];
  readonly fileRefs: readonly GhFileRefItem[];
  readonly sentNames?: readonly GhSentNameItem[];
  readonly readsStdin: boolean;
  readonly fillsFromGit?: boolean;
  readonly baseBranch?: string;
  readonly headBranch?: string;
  readonly targetRepo?: ParsedGhRepoRef;
  readonly targetRepoRaw?: string;
  readonly usesCwdRepo?: boolean;
}

export type GhCommandDecision =
  | {
      readonly kind: "passthrough";
      readonly group?: string;
      readonly action?: string;
      readonly restArgs?: readonly string[];
      readonly targetRepo?: ParsedGhRepoRef;
      readonly targetRepoRaw?: string;
      readonly usesCwdRepo?: boolean;
    }
  | ({ readonly kind: "outbound" } & GhOutboundPlan)
  | {
      readonly kind: "deny";
      readonly code: GhDenyCode;
      readonly detail: string;
      readonly summary?: string;
      readonly expectedRepo?: string;
      readonly actualRepo?: string;
    };

export interface AnalyzeGhOptions {
  /** 只有明确是 `true` 才算终端；不传就当不是，管道里的内容要读进来查。 */
  readonly stdinIsTTY?: boolean;
  readonly env?: EnvRecord;
  readonly boundRepo?: string;
  readonly boundRepoAliases?: BoundRepoAliasesInput;
  readonly mode?: "guard";
}

export interface VerifiedTargetRepo {
  readonly targetRepo?: ParsedGhRepoRef;
  readonly targetRepoRaw?: string;
}

export function repoFields(repo: VerifiedTargetRepo): VerifiedTargetRepo {
  return {
    ...(repo.targetRepo !== undefined ? { targetRepo: repo.targetRepo } : {}),
    ...(repo.targetRepoRaw !== undefined ? { targetRepoRaw: repo.targetRepoRaw } : {}),
  };
}

export function checkRepoOrDeny(params: {
  readonly rawRepos: readonly string[];
  readonly auxiliaryRepos?: readonly string[];
  readonly hostnames?: readonly string[];
  readonly options: AnalyzeGhOptions | undefined;
  readonly summary?: string;
}):
  | ({ readonly ok: true } & VerifiedTargetRepo)
  | { readonly ok: false; readonly decision: GhCommandDecision } {
  const checked = verifyGhTargetRepo({
    rawRepos: params.rawRepos,
    ...(params.auxiliaryRepos !== undefined ? { auxiliaryRepos: params.auxiliaryRepos } : {}),
    ...(params.hostnames !== undefined ? { hostnames: params.hostnames } : {}),
    ...(params.options?.env !== undefined ? { env: params.options.env } : {}),
    ...(params.options?.boundRepo !== undefined ? { boundRepo: params.options.boundRepo } : {}),
    ...(params.options?.boundRepoAliases !== undefined
      ? { boundRepoAliases: params.options.boundRepoAliases }
      : {}),
  });
  if (!checked.ok) {
    return {
      ok: false,
      decision: {
        kind: "deny",
        code: checked.code,
        detail: checked.detail,
        ...(params.summary !== undefined ? { summary: params.summary } : {}),
        ...(checked.expected !== undefined ? { expectedRepo: checked.expected } : {}),
        ...(checked.actual !== undefined ? { actualRepo: checked.actual } : {}),
      },
    };
  }
  const lastRaw = params.rawRepos[params.rawRepos.length - 1] ?? params.options?.env?.["GH_REPO"]?.trim();
  return {
    ok: true,
    ...(checked.targetRepo !== undefined ? { targetRepo: checked.targetRepo } : {}),
    ...(lastRaw !== undefined && lastRaw.length > 0 ? { targetRepoRaw: lastRaw } : {}),
  };
}

export function evaluateApiCommand(
  rest: readonly string[],
  leadingRepos: readonly string[],
  options: AnalyzeGhOptions | undefined,
): GhCommandDecision {
  const extracted = inspectGhApiArgs(rest);
  const summary = extracted.summary.length > 0 ? extracted.summary : "gh api";
  if (extracted.unrecognizedFlag !== undefined) {
    return { kind: "deny", code: "unrecognized_flag", detail: extracted.unrecognizedFlag, summary };
  }
  const repoCheck = checkRepoOrDeny({
    rawRepos: [...leadingRepos, ...extracted.rawRepos],
    ...(extracted.hostnames !== undefined ? { hostnames: extracted.hostnames } : {}),
    options,
    summary,
  });
  if (!repoCheck.ok) return repoCheck.decision;

  const apiBoundCheck = verifyGhApiBoundRepo({
    endpoints: extracted.endpoints ?? [],
    ...(extracted.hostname !== undefined ? { hostname: extracted.hostname } : {}),
    ...(extracted.hostnames !== undefined ? { hostnames: extracted.hostnames } : {}),
    ...(options?.env !== undefined ? { env: options.env } : {}),
    ...(options?.boundRepo !== undefined ? { boundRepo: options.boundRepo } : {}),
    ...(options?.boundRepoAliases !== undefined
      ? { boundRepoAliases: options.boundRepoAliases }
      : {}),
  });
  if (!apiBoundCheck.ok) {
    return {
      kind: "deny",
      code: apiBoundCheck.code,
      detail: apiBoundCheck.detail,
      summary,
      ...(apiBoundCheck.expected !== undefined ? { expectedRepo: apiBoundCheck.expected } : {}),
      ...(apiBoundCheck.actual !== undefined ? { actualRepo: apiBoundCheck.actual } : {}),
    };
  }
  const cwdPart = resolveUsesCwdRepoPart({
    group: "api",
    action: "",
    hasExplicitRepo: leadingRepos.length > 0 || extracted.rawRepos.length > 0 || hasNonEmptyGhRepoEnv(options?.env),
    sawHelp: extracted.sawHelp === true,
    requiresRepoContext: (extracted.endpoints ?? []).some(isApiEndpointRepoPlaceholder),
  });
  if (!extracted.isOutbound) {
    return { kind: "passthrough", group: "api", action: "", restArgs: rest, ...repoFields(repoCheck), ...cwdPart };
  }
  return {
    kind: "outbound",
    group: "api",
    action: "",
    restArgs: rest,
    summary: extracted.summary,
    inlineTexts: extracted.inlineTexts,
    fileRefs: extracted.fileRefs,
    readsStdin: extracted.readsStdin,
    ...repoFields(repoCheck),
    ...cwdPart,
  };
}

export function evaluateGistCommand(
  action: "create" | "new" | "edit",
  rest: readonly string[],
  leadingRepos: readonly string[],
  sawLeadingHelp: boolean,
  options: AnalyzeGhOptions | undefined,
): GhCommandDecision {
  const extracted = inspectGhGistArgs(action, rest, {
    stdinIsTTY: options?.stdinIsTTY ?? false,
    sawLeadingHelp,
  });
  const summary = `gh gist ${action}`;
  if (extracted.unrecognizedFlag !== undefined) {
    return { kind: "deny", code: "unrecognized_flag", detail: extracted.unrecognizedFlag, summary };
  }
  const repoCheck = checkRepoOrDeny({ rawRepos: leadingRepos, options, summary });
  if (!repoCheck.ok) return repoCheck.decision;
  if (!extracted.isOutbound) {
    return { kind: "passthrough", group: "gist", action, restArgs: rest, ...repoFields(repoCheck) };
  }
  return {
    kind: "outbound",
    group: "gist",
    action,
    restArgs: rest,
    summary: extracted.summary,
    inlineTexts: extracted.inlineTexts,
    fileRefs: extracted.fileRefs,
    ...sentNamesPart(extracted.sentNames ?? []),
    readsStdin: extracted.readsStdin,
  };
}
