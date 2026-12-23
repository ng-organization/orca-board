import { readFileSync, statSync } from "node:fs";
import { parse as parseToml, TomlError } from "smol-toml";
import { SectionNormalizeError, mergeKeyedSection, normalizeKeyedSection } from "./orchestration-merge.ts";
import { mergeSingleTableSection } from "./orchestration-projects-config.ts";
import { findTomlPathLine, parseTomlKeyPath, parseTomlTableHeader } from "./toml-merge.ts";

const ALLOWED_TOP_LEVEL_SECTIONS: ReadonlySet<string> = new Set([
  "roles",
  "ai_programs",
  "workflow",
  "account_bindings",
  "merge",
  "projects",
  "limits",
  "main_ahead",
  "worktree",
  "model_tiers",
]);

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
    const summary = issues.map((issue) => {
      const loc = issue.line !== null ? `${issue.source}:${String(issue.line)}` : issue.source;
      const field = issue.path.length > 0 ? ` (${issue.path})` : "";
      return `${loc}${field}: ${issue.message}. Hint: ${issue.hint}`;
    }).join("\n");
    super(`Invalid orchestration configuration:\n${summary}`);
    this.name = "OrchestrationConfigError";
    this.issues = issues;
  }
}

export function readOptionalFile(filePath: string): string | null {
  const stat = statSync(filePath, { throwIfNoEntry: false });
  if (stat === undefined) return null;
  if (stat.isDirectory()) {
    throw new OrchestrationConfigError([{
      source: filePath, line: null, path: "",
      message: `Expected a TOML file, but "${filePath}" is a directory`,
      hint: "Pass the path to an orchestration TOML file instead of a directory.",
    }]);
  }
  return readFileSync(filePath, "utf8");
}

export function parseTomlOrThrow(source: string, tomlText: string): Record<string, unknown> {
  try {
    return parseToml(tomlText);
  } catch (err: unknown) {
    if (err instanceof TomlError) {
      throw new OrchestrationConfigError([{
        source, line: err.line, path: "", message: err.message,
        hint: "Fix the TOML syntax error on the indicated line.",
      }]);
    }
    throw err;
  }
}

function findTopLevelKeyLine(tomlText: string, key: string): number | null {
  const lines = tomlText.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const header = parseTomlTableHeader(line);
    if (header !== null) {
      if (header.path[0] === key) return i + 1;
      continue;
    }
    const trimmed = line.trim();
    if (trimmed.includes("=")) {
      const lhs = trimmed.slice(0, trimmed.indexOf("=")).trim();
      const firstSeg = parseTomlKeyPath(lhs)?.[0] ?? lhs;
      if (firstSeg === key) return i + 1;
    }
  }
  return findTomlPathLine(tomlText, [key]);
}

export function assertKnownTopLevelSections(doc: Readonly<Record<string, unknown>>, source: string, tomlText: string): void {
  const unknown = Object.keys(doc).filter((key) => !ALLOWED_TOP_LEVEL_SECTIONS.has(key));
  if (unknown.length === 0) return;
  throw new OrchestrationConfigError(unknown.map((key) => ({
    source, line: findTopLevelKeyLine(tomlText, key), path: key,
    message: `Unknown top-level section "${key}"`,
    hint: `Allowed sections are: ${[...ALLOWED_TOP_LEVEL_SECTIONS].join(", ")}.`,
  })));
}

export function mergeSectionOrThrow(
  sectionName: string, baseRaw: unknown, overrideRaw: unknown,
  overrideSource: string | null, overrideText: string | null, defaultsText: string,
  mergeRow?: Parameters<typeof mergeKeyedSection>[3],
): ReturnType<typeof mergeKeyedSection> {
  try {
    return mergeKeyedSection(sectionName, normalizeKeyedSection(baseRaw, sectionName), normalizeKeyedSection(overrideRaw, sectionName), mergeRow);
  } catch (err: unknown) {
    const path = err instanceof SectionNormalizeError ? err.path : [sectionName];
    const message = err instanceof Error ? err.message : String(err);
    const source = overrideSource ?? "orchestration-tables.toml";
    throw new OrchestrationConfigError([{
      source, line: findTomlPathLine(overrideText ?? defaultsText, path), path: path.join("."), message,
      hint: `Use [${sectionName}.<id>] tables (or [[${sectionName}]] with unique id = "...").`,
    }]);
  }
}

export function mergeSingleTableOrThrow(
  sectionName: string, baseRaw: unknown, overrideRaw: unknown,
  overrideSource: string | null, overrideText: string | null, defaultsText: string,
): ReturnType<typeof mergeSingleTableSection> {
  try {
    return mergeSingleTableSection(sectionName, baseRaw, overrideRaw);
  } catch (err: unknown) {
    const path = err instanceof SectionNormalizeError ? err.path : [sectionName];
    const message = err instanceof Error ? err.message : String(err);
    const source = overrideRaw !== undefined && overrideSource !== null ? overrideSource : "orchestration-tables.toml";
    const text = overrideRaw !== undefined && overrideText !== null ? overrideText : defaultsText;
    throw new OrchestrationConfigError([{
      source, line: findTomlPathLine(text, path), path: path.join("."), message,
      hint: `Declare [${sectionName}] as a TOML table.`,
    }]);
  }
}
