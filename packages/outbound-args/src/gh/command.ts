import { ArgvSchema, type EnvRecord } from "../git/argv.ts";
import { inspectGhApiArgs } from "./api.ts";
import { hasNonEmptyGhRepoEnv, resolveUsesCwdRepoPart } from "./cwd-remote.ts";
import {
  GH_NO_TEXT_WRITE_SUBCOMMANDS,
  GH_SAFE_READ_SUBCOMMANDS,
  GH_SAFE_ROOT_SUBCOMMANDS,
  isRootHelpOrVersion,
  scanLeadingGhFlags,
} from "./flags.ts";
import { inspectGhGistArgs } from "./gist.ts";
import { scanGhNoTextWriteSubcommandRest, scanGhReadSubcommandRest, type GhReadRestScanResult } from "./read-scan.ts";
import { isApiEndpointRepoPlaceholder, verifyGhApiBoundRepo, verifyGhTargetRepo, type ParsedGhRepoRef } from "./repo.ts";
import { STANDARD_GH_RULES, type GhFileRefItem, type GhInlineTextItem } from "./rules.ts";
import { scanStandardGhRule } from "./standard.ts";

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
  readonly readsStdin: boolean;
  readonly fillsFromGit?: boolean;
  readonly baseBranch?: string;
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
  readonly stdinIsTTY?: boolean;
  readonly env?: EnvRecord;
  readonly boundRepo?: string;
  readonly mode?: "guard";
}

interface VerifiedTargetRepo {
  readonly targetRepo?: ParsedGhRepoRef;
  readonly targetRepoRaw?: string;
}

function repoFields(repo: VerifiedTargetRepo): VerifiedTargetRepo {
  return {
    ...(repo.targetRepo !== undefined ? { targetRepo: repo.targetRepo } : {}),
    ...(repo.targetRepoRaw !== undefined ? { targetRepoRaw: repo.targetRepoRaw } : {}),
  };
}

function checkRepoOrDeny(params: {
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

function evaluateApiCommand(
  rest: readonly string[],
  leadingRepos: readonly string[],
  options: AnalyzeGhOptions | undefined,
): GhCommandDecision {
  const extracted = inspectGhApiArgs(rest);
  const summary = extracted.summary.length > 0 ? extracted.summary : "gh api";
  if (extracted.unrecognizedFlag !== undefined) {
    return { kind: "deny", code: "unrecognized_flag", detail: extracted.unrecognizedFlag, summary };
  }
  const repoCheck = checkRepoOrDeny({ rawRepos: [...leadingRepos, ...extracted.rawRepos], options, summary });
  if (!repoCheck.ok) return repoCheck.decision;
  const apiBoundCheck = verifyGhApiBoundRepo({
    endpoints: extracted.endpoints ?? [],
    ...(extracted.hostname !== undefined ? { hostname: extracted.hostname } : {}),
    ...(options?.env !== undefined ? { env: options.env } : {}),
    ...(options?.boundRepo !== undefined ? { boundRepo: options.boundRepo } : {}),
  });
  if (!apiBoundCheck.ok) {
    return {
      kind: "deny", code: apiBoundCheck.code, detail: apiBoundCheck.detail, summary,
      ...(apiBoundCheck.expected !== undefined ? { expectedRepo: apiBoundCheck.expected } : {}),
      ...(apiBoundCheck.actual !== undefined ? { actualRepo: apiBoundCheck.actual } : {}),
    };
  }
  const cwdPart = resolveUsesCwdRepoPart({
    group: "api", action: "",
    hasExplicitRepo: leadingRepos.length > 0 || extracted.rawRepos.length > 0 || hasNonEmptyGhRepoEnv(options?.env),
    sawHelp: extracted.sawHelp === true || !(extracted.endpoints ?? []).some(isApiEndpointRepoPlaceholder),
  });
  if (!extracted.isOutbound) return { kind: "passthrough", group: "api", action: "", restArgs: rest, ...repoFields(repoCheck), ...cwdPart };
  return {
    kind: "outbound", group: "api", action: "", restArgs: rest, summary: extracted.summary,
    inlineTexts: extracted.inlineTexts, fileRefs: extracted.fileRefs, readsStdin: extracted.readsStdin,
    ...repoFields(repoCheck), ...cwdPart,
  };
}

function evaluateGistCommand(
  action: "create" | "new" | "edit",
  rest: readonly string[],
  leadingRepos: readonly string[],
  options: AnalyzeGhOptions | undefined,
): GhCommandDecision {
  const extracted = inspectGhGistArgs(action, rest, options?.stdinIsTTY ?? true);
  const summary = `gh gist ${action}`;
  if (extracted.unrecognizedFlag !== undefined) return { kind: "deny", code: "unrecognized_flag", detail: extracted.unrecognizedFlag, summary };
  const repoCheck = checkRepoOrDeny({ rawRepos: leadingRepos, options, summary });
  if (!repoCheck.ok) return repoCheck.decision;
  if (!extracted.isOutbound) return { kind: "passthrough", group: "gist", action, restArgs: rest, ...repoFields(repoCheck) };
  return { kind: "outbound", group: "gist", action, restArgs: rest, summary: extracted.summary, inlineTexts: extracted.inlineTexts, fileRefs: extracted.fileRefs, readsStdin: extracted.readsStdin };
}

function evaluateStandardRule(params: {
  readonly group: string;
  readonly action: string;
  readonly rest: readonly string[];
  readonly rule: NonNullable<(typeof STANDARD_GH_RULES)[string]>;
  readonly leadingRepos: readonly string[];
  readonly sawLeadingHelp: boolean;
  readonly options: AnalyzeGhOptions | undefined;
}): GhCommandDecision {
  const { group, action, rest, rule, leadingRepos, sawLeadingHelp, options } = params;
  const scanned = scanStandardGhRule(rest, rule, leadingRepos);
  const summary = `gh ${group} ${action}`;
  if (scanned.unrecognizedFlag !== undefined) return { kind: "deny", code: "unrecognized_flag", detail: scanned.unrecognizedFlag, summary };
  const repoCheck = checkRepoOrDeny({ rawRepos: scanned.rawRepos, auxiliaryRepos: scanned.auxiliaryRepos, options, summary });
  if (!repoCheck.ok) return repoCheck.decision;
  const cwdPart = resolveUsesCwdRepoPart({
    group, action,
    hasExplicitRepo: scanned.rawRepos.length > 0 || hasNonEmptyGhRepoEnv(options?.env),
    sawHelp: sawLeadingHelp || scanned.sawHelp === true,
  });
  if (!scanned.isOutbound) return { kind: "passthrough", group, action, restArgs: rest, ...repoFields(repoCheck), ...cwdPart };
  return {
    kind: "outbound", group, action, restArgs: rest, summary,
    inlineTexts: scanned.inlineTexts, fileRefs: scanned.fileRefs, readsStdin: scanned.readsStdin,
    ...(scanned.fillsFromGit ? { fillsFromGit: true } : {}),
    ...(scanned.baseBranch !== undefined ? { baseBranch: scanned.baseBranch } : {}),
    ...repoFields(repoCheck), ...cwdPart,
  };
}

function evaluatePassthroughRuleSubcommand(params: {
  readonly group: string;
  readonly action: string;
  readonly rest: readonly string[];
  readonly leadingRepos: readonly string[];
  readonly sawLeadingHelp: boolean;
  readonly options: AnalyzeGhOptions | undefined;
  readonly scan: GhReadRestScanResult;
}): GhCommandDecision {
  const { group, action, rest, leadingRepos, sawLeadingHelp, options, scan } = params;
  const summary = `gh ${group} ${action}`;
  if (!scan.ok) return { kind: "deny", code: scan.code, detail: scan.detail, summary };
  const repoCheck = checkRepoOrDeny({ rawRepos: [...leadingRepos, ...scan.rawRepos], auxiliaryRepos: scan.auxiliaryRepos, hostnames: scan.hostnames, options, summary });
  if (!repoCheck.ok) return repoCheck.decision;
  const cwdPart = resolveUsesCwdRepoPart({
    group, action,
    hasExplicitRepo: leadingRepos.length > 0 || scan.rawRepos.length > 0 || hasNonEmptyGhRepoEnv(options?.env),
    sawHelp: sawLeadingHelp || scan.sawHelp === true,
  });
  return { kind: "passthrough", group, action, restArgs: rest, ...repoFields(repoCheck), ...cwdPart };
}

function evaluateGroupAction(params: {
  readonly group: string;
  readonly action: string;
  readonly rest: readonly string[];
  readonly leadingRepos: readonly string[];
  readonly sawLeadingHelp: boolean;
  readonly options: AnalyzeGhOptions | undefined;
}): GhCommandDecision {
  const { group, action, rest, leadingRepos, sawLeadingHelp, options } = params;
  const key = `${group}:${action}`;
  if (group === "gist" && (action === "create" || action === "new" || action === "edit")) {
    return evaluateGistCommand(action, rest, leadingRepos, options);
  }
  const rule = STANDARD_GH_RULES[key];
  if (rule !== undefined) {
    return evaluateStandardRule({ group, action, rest, rule, leadingRepos, sawLeadingHelp, options });
  }
  if (GH_SAFE_READ_SUBCOMMANDS.has(key)) {
    const scan = scanGhReadSubcommandRest(key, rest);
    return evaluatePassthroughRuleSubcommand({ group, action, rest, leadingRepos, sawLeadingHelp, options, scan });
  }
  if (GH_NO_TEXT_WRITE_SUBCOMMANDS.has(key)) {
    const scan = scanGhNoTextWriteSubcommandRest(key, rest);
    return evaluatePassthroughRuleSubcommand({ group, action, rest, leadingRepos, sawLeadingHelp, options, scan });
  }
  return { kind: "deny", code: "unrecognized_subcommand", detail: `${group} ${action}` };
}

function resolveMissingAction(params: {
  readonly group: string;
  readonly sawHelp: boolean;
  readonly leadingRepos: readonly string[];
  readonly options: AnalyzeGhOptions | undefined;
}): GhCommandDecision {
  if (params.sawHelp || GH_SAFE_ROOT_SUBCOMMANDS.has(params.group)) {
    const repoCheck = checkRepoOrDeny({ rawRepos: params.leadingRepos, options: params.options });
    return repoCheck.ok ? { kind: "passthrough", group: params.group } : repoCheck.decision;
  }
  return { kind: "deny", code: "unrecognized_subcommand", detail: params.group };
}

/**
 * Analyzes `gh` CLI arguments, extracting outbound payloads, validating `-R`/`--repo`,
 * positional URLs, `gh api` endpoints, and `GH_REPO` against an optional bound
 * repository, and failing closed on unrecognized flags or subcommands.
 */
export function analyzeGhCommand(
  rawArgs: readonly string[],
  options?: AnalyzeGhOptions,
): GhCommandDecision {
  const args = ArgvSchema.parse(rawArgs);
  if (args.length === 0 || isRootHelpOrVersion(args)) {
    return { kind: "passthrough" };
  }
  const leadingRepos: string[] = [];
  const groupScan = scanLeadingGhFlags(args, 0, leadingRepos);
  if (!groupScan.ok) return { kind: "deny", code: "unrecognized_global_flag", detail: groupScan.badFlag };
  const group = args[groupScan.index];
  if (group === undefined) {
    return { kind: "passthrough" };
  }
  if (group === "api") {
    return evaluateApiCommand(args.slice(groupScan.index + 1), leadingRepos, options);
  }
  const actionScan = scanLeadingGhFlags(args, groupScan.index + 1, leadingRepos);
  if (!actionScan.ok) return { kind: "deny", code: "unrecognized_global_flag", detail: actionScan.badFlag };
  const action = args[actionScan.index];
  if (action === undefined) {
    return resolveMissingAction({ group, sawHelp: actionScan.sawHelp, leadingRepos, options });
  }
  return evaluateGroupAction({
    group,
    action,
    rest: args.slice(actionScan.index + 1),
    leadingRepos,
    sawLeadingHelp: groupScan.sawHelp || actionScan.sawHelp,
    options,
  });
}
