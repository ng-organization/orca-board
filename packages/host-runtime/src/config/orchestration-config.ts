import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type {
  AiProgramTable,
  RoleTable,
  WorkflowTable,
} from "@orca-board/contract";
import { parse as parseToml, TomlError } from "smol-toml";
import type { z } from "zod";
import {
  applyRoleEnvOverrides,
  canonicalJson,
  convertRowKeysToCamel,
  locateIssueSource,
  mapIssuePathToTomlPath,
  mergeKeyedSection,
  normalizeKeyedSection,
  type OrchestrationPathLookup,
} from "./orchestration-merge.ts";

export const ORCHESTRATION_DEFAULTS_TOML_PATH = resolve(
  import.meta.dirname,
  "orchestration-tables.toml",
);

export interface OrchestrationConfigIssue {
  readonly source: string;
  readonly line: number | null;
  readonly path: string;
  readonly message: string;
  readonly hint: string;
}

export class OrchestrationConfigError extends Error {
  readonly issues: readonly OrchestrationConfigIssue[];

  constructor(issues: readonly OrchestrationConfigIssue[]) {
    const summary = issues
      .map((issue) => {
        const loc =
          issue.line !== null
            ? `${issue.source}:${String(issue.line)}`
            : issue.source;
        const field = issue.path.length > 0 ? ` (${issue.path})` : "";
        return `${loc}${field}: ${issue.message}. Hint: ${issue.hint}`;
      })
      .join("\n");
    super(`Invalid orchestration configuration:\n${summary}`);
    this.name = "OrchestrationConfigError";
    this.issues = issues;
  }
}

export interface LoadOrchestrationConfigOptions {
  readonly localOverrideToml?: string;
  readonly localOverridePath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface LoadedOrchestrationConfig {
  readonly version: string;
  readonly roles: RoleTable;
  readonly aiPrograms: AiProgramTable;
  readonly workflow: WorkflowTable;
  readonly reportKinds: readonly ["done", "decide", "stuck"];
}

function readOptionalFile(filePath: string): string | null {
  const stat = statSync(filePath, { throwIfNoEntry: false });
  return stat === undefined ? null : readFileSync(filePath, "utf8");
}

function parseTomlOrThrow(
  source: string,
  tomlText: string,
): Record<string, unknown> {
  try {
    return parseToml(tomlText);
  } catch (err: unknown) {
    if (err instanceof TomlError) {
      throw new OrchestrationConfigError([
        {
          source,
          line: err.line,
          path: "",
          message: err.message,
          hint: "Fix the TOML syntax error on the indicated line.",
        },
      ]);
    }
    throw err;
  }
}

function hintForIssue(issue: z.core.$ZodIssue, pathText: string): string {
  if (pathText.endsWith(".machine")) {
    return 'Keep liaison and roles with can_spawn_children = true pinned to machine = "m1".';
  }
  if (pathText.endsWith(".model")) {
    return "Specify a fixed model id instead of an empty string or alias like latest/auto/default.";
  }
  if (pathText.endsWith(".account_alias")) {
    return "Use a semantic account alias starting with a letter instead of a numeric account index.";
  }
  if (pathText.endsWith(".ai_program")) {
    return "Ensure ai_program matches an id defined under [ai_programs.<id>].";
  }
  if (issue.code === "unrecognized_keys") {
    return `Remove unknown keys (${issue.keys.join(", ")}) or check field spelling.`;
  }
  return "Check the expected field type and constraints against orchestration-tables.toml.";
}

function buildZodIssues(
  issues: readonly z.core.$ZodIssue[],
  lookup: OrchestrationPathLookup,
): OrchestrationConfigIssue[] {
  return issues.map((issue) => {
    const rawPath =
      issue.code === "unrecognized_keys" && issue.keys[0] !== undefined
        ? [...issue.path, issue.keys[0]]
        : issue.path;
    const tomlPath = mapIssuePathToTomlPath(rawPath, lookup.idsBySection);
    const pathText = tomlPath.join(".");
    const { source, line } = locateIssueSource(tomlPath, lookup);
    return {
      source,
      line,
      path: pathText,
      message: issue.message,
      hint: hintForIssue(issue, pathText),
    };
  });
}

function resolveOverrideInput(options?: LoadOrchestrationConfigOptions): {
  readonly source: string | null;
  readonly text: string | null;
} {
  if (options?.localOverrideToml !== undefined) {
    return {
      source: options.localOverridePath ?? "orchestration.toml",
      text: options.localOverrideToml,
    };
  }
  if (options?.localOverridePath !== undefined) {
    const text = readOptionalFile(options.localOverridePath);
    return {
      source: text !== null ? options.localOverridePath : null,
      text,
    };
  }
  return { source: null, text: null };
}

function buildSectionRows(
  baseRaw: unknown,
  overrideRaw: unknown,
  sectionName: string,
): Record<string, Record<string, unknown>> {
  try {
    const base = normalizeKeyedSection(baseRaw, sectionName);
    const override = normalizeKeyedSection(overrideRaw, sectionName);
    return mergeKeyedSection(base, override);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    throw new OrchestrationConfigError([
      {
        source: "orchestration.toml",
        line: null,
        path: sectionName,
        message,
        hint: `Use [${sectionName}.<id>] tables (or [[${sectionName}]] with id = "...").`,
      },
    ]);
  }
}

function rowsToArray(
  rows: Readonly<Record<string, Record<string, unknown>>>,
): { readonly ids: readonly string[]; readonly items: Record<string, unknown>[] } {
  const entries = Object.entries(rows);
  return {
    ids: entries.map(([id]) => id),
    items: entries.map(([id, row]) => convertRowKeysToCamel(id, row)),
  };
}

/**
 * Loads and validates the three-layer orchestration tables:
 * 1. Bundled `orchestration-tables.toml`
 * 2. Optional local override TOML (`localOverrideToml` or `localOverridePath`)
 * 3. Environment variable single-field overrides (`ORCA_ROLE_<ROLE>_*`)
 */
export async function loadOrchestrationConfig(
  options?: LoadOrchestrationConfigOptions,
): Promise<LoadedOrchestrationConfig> {
  const { OrchestrationTablesSchema, REPORT_KINDS, sha256Hex } = await import(
    "@orca-board/contract"
  );
  const defaultsText = readFileSync(ORCHESTRATION_DEFAULTS_TOML_PATH, "utf8");
  const defaultsDoc = parseTomlOrThrow("orchestration-tables.toml", defaultsText);
  const override = resolveOverrideInput(options);
  const overrideDoc =
    override.text !== null && override.text.trim().length > 0
      ? parseTomlOrThrow(override.source ?? "orchestration.toml", override.text)
      : {};

  const roleRows = buildSectionRows(defaultsDoc["roles"], overrideDoc["roles"], "roles");
  const programRows = buildSectionRows(
    defaultsDoc["ai_programs"],
    overrideDoc["ai_programs"],
    "ai_programs",
  );
  const workflowRows = buildSectionRows(
    defaultsDoc["workflow"],
    overrideDoc["workflow"],
    "workflow",
  );
  const envOverrides = applyRoleEnvOverrides(roleRows, options?.env ?? {});

  const rolesList = rowsToArray(roleRows);
  const programsList = rowsToArray(programRows);
  const workflowList = rowsToArray(workflowRows);
  const candidate = {
    roles: rolesList.items,
    aiPrograms: programsList.items,
    workflow: workflowList.items,
    reportKinds: [...REPORT_KINDS],
  };

  const parsed = OrchestrationTablesSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new OrchestrationConfigError(
      buildZodIssues(parsed.error.issues, {
        idsBySection: {
          roles: rolesList.ids,
          aiPrograms: programsList.ids,
          workflow: workflowList.ids,
        },
        envOverrides,
        overrideSource: override.source,
        overrideToml: override.text,
        defaultsToml: defaultsText,
      }),
    );
  }

  const version = sha256Hex(canonicalJson(parsed.data));
  return {
    version,
    ...parsed.data,
  };
}
