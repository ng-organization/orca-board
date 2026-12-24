import type {
  AccountBindingTable, AiProgramTable, RoleTable, findAccountCommandProblems, resolveRoleCandidates,
} from "@orca-board/contract";
import {
  locateAccountBindingIssueSource,
  type AccountBindingSourceContext,
} from "./account-bindings-config.ts";
import { findTomlPathLine } from "./toml-merge.ts";

const LIAISON_ROLE_ID = "liaison";

export interface OrchestrationGuardIssue {
  readonly source: string;
  readonly line: number | null;
  readonly path: string;
  readonly message: string;
  readonly hint: string;
}

interface OrchestrationConfigWarning {
  readonly event: "liaison_account_alias_overlap";
  readonly accountAlias: string;
  readonly liaisonRole: string;
  readonly overlappingRole: string;
}

export interface OrchestrationConfigWarningSink {
  readonly onWarning?: (warning: OrchestrationConfigWarning) => void;
  readonly logger?: { readonly warn: (event: string, fields?: Record<string, unknown>) => void };
}

function toSnakeCase(key: string): string {
  return key.replace(/[A-Z]/gu, (ch) => `_${ch.toLowerCase()}`);
}

/**
 * The repository default table must spell out every known `[limits]` key so a limit added to the schema can
 * never silently fall back to a hidden schema default (config over memory).
 */
export function findMissingDefaultLimitKeys(
  defaultsDoc: Readonly<Record<string, unknown>>,
  defaultsText: string,
  defaultsSource: string,
  knownLimitKeys: readonly string[],
): OrchestrationGuardIssue[] {
  const table: unknown = defaultsDoc["limits"];
  const line = findTomlPathLine(defaultsText, ["limits"]) ?? 1;
  const issues: OrchestrationGuardIssue[] = [];
  for (const key of knownLimitKeys) {
    const tomlKey = toSnakeCase(key);
    if (typeof table === "object" && table !== null && Object.hasOwn(table, tomlKey)) continue;
    issues.push({
      source: defaultsSource, line, path: `limits.${tomlKey}`,
      message: `Default [limits] table is missing required key "${tomlKey}"`,
      hint: `Add "${tomlKey} = <integer>" under [limits] in the repository default table.`,
    });
  }
  return issues;
}

/** Every account a role may run on: its own plus those named by its fallbacks. */
function aliasesOf(role: RoleTable[number]): readonly string[] {
  const declared = [role.accountAlias, ...(role.fallbacks ?? []).map((fallback) => fallback.accountAlias)];
  return [...new Set(declared.flatMap((alias) => alias ?? []))];
}

/**
 * Liaison accounts must never be lendable (hard error with the binding line), and a liaison account that is
 * also written into another role's pool is allowed but reported once as a structured warning.
 */
export function checkLiaisonAccountGuards(
  roles: RoleTable,
  bindings: AccountBindingTable,
  bindingCtx: AccountBindingSourceContext,
  sink: OrchestrationConfigWarningSink,
): OrchestrationGuardIssue[] {
  const liaison = roles.find((role) => role.id === LIAISON_ROLE_ID);
  if (liaison === undefined) return [];
  const liaisonAliases = new Set(aliasesOf(liaison));
  const issues: OrchestrationGuardIssue[] = [];
  bindings.forEach((binding, index) => {
    if (binding.lendable !== true || !liaisonAliases.has(binding.accountAlias)) return;
    const { source, line } = locateAccountBindingIssueSource(["account_bindings", String(index), "lendable"], bindingCtx);
    issues.push({
      source, line, path: `account_bindings.${String(index)}.lendable`,
      message: `account "${binding.accountAlias}" is used by role "${LIAISON_ROLE_ID}" and must not declare lendable = true`,
      hint: "Remove lendable = true from this binding, or stop using the account for the liaison role.",
    });
  });
  if (issues.length > 0) return issues;
  for (const role of roles) {
    if (role.id === LIAISON_ROLE_ID) continue;
    for (const accountAlias of aliasesOf(role).filter((alias) => liaisonAliases.has(alias))) {
      const warning: OrchestrationConfigWarning = {
        event: "liaison_account_alias_overlap", accountAlias, liaisonRole: LIAISON_ROLE_ID, overlappingRole: role.id,
      };
      sink.onWarning?.(warning);
      sink.logger?.warn(warning.event, { ...warning });
    }
  }
  return issues;
}

/**
 * A role (main config or fallback) on a swap-tool account needs AI program commands that start with the program the
 * tool runs, on whichever machine the account is bound. Reported once per setting, at the line that wrote it.
 */
export function checkAccountCommandGuards(
  tables: { readonly roles: RoleTable; readonly aiPrograms: AiProgramTable; readonly accountBindings: AccountBindingTable },
  contract: { readonly resolveRoleCandidates: typeof resolveRoleCandidates; readonly findAccountCommandProblems: typeof findAccountCommandProblems },
  locate: (tomlPath: readonly string[]) => { readonly source: string; readonly line: number | null },
): OrchestrationGuardIssue[] {
  const issues = new Map<string, OrchestrationGuardIssue>();
  for (const { role } of tables.roles.flatMap((entry) => contract.resolveRoleCandidates(entry))) {
    const program = tables.aiPrograms.find((entry) => entry.id === role.aiProgram);
    if (program === undefined) continue;
    for (const { key, message, hint } of contract.findAccountCommandProblems(program, role.accountAlias, tables.accountBindings)) {
      const tomlPath = ["ai_programs", program.id, key];
      const path = tomlPath.join(".");
      const { source, line } = locate(tomlPath);
      issues.set(path, { source, line, path, message, hint });
    }
  }
  return [...issues.values()];
}
