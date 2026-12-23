import { ArgvSchema } from "../../git/argv.ts";
import {
  checkRepoOrDeny,
  evaluateApiCommand,
  evaluateGistCommand,
  repoFields,
  type AnalyzeGhOptions,
  type GhCommandDecision,
  type GhDenyCode,
  type GhOutboundPlan,
} from "./command-special.ts";
import { hasNonEmptyGhRepoEnv, resolveUsesCwdRepoPart } from "../repo/cwd-remote.ts";
import {
  GH_BUILTIN_GROUPS,
  GH_NO_TEXT_WRITE_SUBCOMMANDS,
  GH_SAFE_READ_SUBCOMMANDS,
  GH_SAFE_ROOT_SUBCOMMANDS,
  isRootHelpOrVersion,
  mayTurnHelpOff,
  scanLeadingGhFlags,
} from "../rules/flags.ts";
import {
  scanGhNoTextWriteSubcommandRest,
  scanGhReadSubcommandRest,
  type GhReadRestScanResult,
} from "../rules/read-scan.ts";
import { STANDARD_GH_RULES } from "../rules/rules.ts";
import { sentNamesPart } from "./sent-names.ts";
import { scanStandardGhRule } from "./standard.ts";

export type { AnalyzeGhOptions, GhCommandDecision, GhDenyCode, GhOutboundPlan };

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
  if (scanned.unrecognizedFlag !== undefined) {
    return { kind: "deny", code: "unrecognized_flag", detail: scanned.unrecognizedFlag, summary };
  }
  const repoCheck = checkRepoOrDeny({
    rawRepos: scanned.rawRepos,
    auxiliaryRepos: scanned.auxiliaryRepos,
    options,
    summary,
  });
  if (!repoCheck.ok) return repoCheck.decision;
  const cwdPart = resolveUsesCwdRepoPart({
    group,
    action,
    hasExplicitRepo: scanned.rawRepos.length > 0 || hasNonEmptyGhRepoEnv(options?.env),
    sawHelp: sawLeadingHelp || scanned.sawHelp === true,
  });
  if (!scanned.isOutbound) {
    return { kind: "passthrough", group, action, restArgs: rest, ...repoFields(repoCheck), ...cwdPart };
  }
  return {
    kind: "outbound",
    group,
    action,
    restArgs: rest,
    summary,
    inlineTexts: scanned.inlineTexts,
    fileRefs: scanned.fileRefs,
    ...sentNamesPart(scanned.sentNames ?? []),
    readsStdin: scanned.readsStdin,
    ...(scanned.fillsFromGit ? { fillsFromGit: true } : {}),
    ...(scanned.baseBranch !== undefined ? { baseBranch: scanned.baseBranch } : {}),
    ...(scanned.headBranch !== undefined ? { headBranch: scanned.headBranch } : {}),
    ...repoFields(repoCheck),
    ...cwdPart,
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
  if (!scan.ok) {
    return { kind: "deny", code: scan.code, detail: scan.detail, summary };
  }
  const repoCheck = checkRepoOrDeny({
    rawRepos: [...leadingRepos, ...scan.rawRepos],
    auxiliaryRepos: scan.auxiliaryRepos,
    hostnames: scan.hostnames,
    options,
    summary,
  });
  if (!repoCheck.ok) return repoCheck.decision;
  const cwdPart = resolveUsesCwdRepoPart({
    group,
    action,
    hasExplicitRepo: leadingRepos.length > 0 || scan.rawRepos.length > 0 || hasNonEmptyGhRepoEnv(options?.env),
    sawHelp: sawLeadingHelp || (scan.sawHelp === true && !mayTurnHelpOff(rest)),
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
  const { group, action, rest, leadingRepos, options } = params;
  const sawLeadingHelp = params.sawLeadingHelp && !mayTurnHelpOff(rest);
  const key = `${group}:${action}`;
  if (group === "gist" && (action === "create" || action === "new" || action === "edit")) {
    return evaluateGistCommand(action, rest, leadingRepos, sawLeadingHelp, options);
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
  const showsGroupHelp = params.sawHelp && GH_BUILTIN_GROUPS.has(params.group);
  if (showsGroupHelp || GH_SAFE_ROOT_SUBCOMMANDS.has(params.group)) {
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
    return resolveMissingAction({ group, sawHelp: groupScan.sawHelp || actionScan.sawHelp, leadingRepos, options });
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
