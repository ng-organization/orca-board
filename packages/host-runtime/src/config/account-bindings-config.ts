import type { AccountBindingTable } from "@orca-board/contract";
import { findTomlPathLine } from "./toml-merge.ts";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function snakeToCamelKey(key: string): string {
  return key.replace(/_([a-z])/gu, (match) => match.slice(1).toUpperCase());
}

function convertRowToCamel(row: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    out[snakeToCamelKey(key)] = value;
  }
  return out;
}

interface NormalizedAccountBindingsError {
  readonly source: string;
  readonly line: number | null;
  readonly path: string;
  readonly message: string;
  readonly hint: string;
}

export type NormalizedAccountBindingsResult =
  | { readonly ok: true; readonly items: readonly Record<string, unknown>[] }
  | { readonly ok: false; readonly issue: NormalizedAccountBindingsError };

/**
 * Normalizes an `[[account_bindings]]` TOML array-of-tables section into camelCase
 * records while preserving array positions for exact error line lookup.
 */
export function normalizeAccountBindingsSection(
  raw: unknown,
  source: string,
  tomlText: string,
): NormalizedAccountBindingsResult {
  if (raw === undefined) {
    return { ok: true, items: [] };
  }
  if (!Array.isArray(raw)) {
    return {
      ok: false,
      issue: {
        source,
        line: findTomlPathLine(tomlText, ["account_bindings"]),
        path: "account_bindings",
        message: "Invalid account_bindings section: expected an array of tables",
        hint: "Use [[account_bindings]] array-of-tables blocks.",
      },
    };
  }
  const items: Record<string, unknown>[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry: unknown = raw[i];
    if (!isPlainObject(entry)) {
      return {
        ok: false,
        issue: {
          source,
          line: findArrayTableHeaderLine(tomlText, "account_bindings", i) ?? findTomlPathLine(tomlText, ["account_bindings"]),
          path: `account_bindings.${String(i)}`,
          message: `Invalid account_bindings[${String(i)}] entry: expected a table`,
          hint: "Declare each entry as a [[account_bindings]] table block.",
        },
      };
    }
    items.push(convertRowToCamel(entry));
  }
  return { ok: true, items };
}

function findArrayTableHeaderLine(
  tomlText: string,
  sectionName: string,
  targetIndex: number,
): number | null {
  const lines = tomlText.split(/\r?\n/u);
  let seen = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = (lines[i] ?? "").trim();
    if (!trimmed.startsWith("[[")) continue;
    const closeIdx = trimmed.indexOf("]]");
    if (closeIdx < 0) continue;
    const trailing = trimmed.slice(closeIdx + 2).trim();
    if (trailing.length > 0 && !trailing.startsWith("#")) continue;
    if (trimmed.slice(2, closeIdx).trim() !== sectionName) continue;
    seen += 1;
    if (seen === targetIndex) return i + 1;
  }
  return null;
}

export interface AccountBindingSourceContext {
  readonly defaultsCount: number;
  readonly overrideSource: string | null;
  readonly overrideToml: string | null;
  readonly defaultsToml: string;
}

/**
 * Resolves the source file and 1-based TOML line for a validation error inside
 * `account_bindings.<index>[.<field>]`.
 */
export function locateAccountBindingIssueSource(
  tomlPath: readonly string[],
  ctx: AccountBindingSourceContext,
): { readonly source: string; readonly line: number | null } {
  const rawIndex = tomlPath[1];
  if (rawIndex === undefined || !/^\d+$/u.test(rawIndex)) {
    const source = ctx.overrideToml !== null && ctx.overrideSource !== null ? ctx.overrideSource : "orchestration-tables.toml";
    const text = ctx.overrideToml ?? ctx.defaultsToml;
    return { source, line: findTomlPathLine(text, tomlPath) };
  }
  const index = Number.parseInt(rawIndex, 10);
  const fromDefaults = index < ctx.defaultsCount;
  const source = fromDefaults
    ? "orchestration-tables.toml"
    : (ctx.overrideSource ?? "orchestration.toml");
  const text = fromDefaults
    ? ctx.defaultsToml
    : (ctx.overrideToml ?? ctx.defaultsToml);
  const localIndex = fromDefaults ? index : index - ctx.defaultsCount;
  const effectivePath = ["account_bindings", String(localIndex), ...tomlPath.slice(2)];
  const fieldLine = tomlPath.length > 2 ? findTomlPathLine(text, effectivePath) : null;
  const line = fieldLine ?? findArrayTableHeaderLine(text, "account_bindings", localIndex);
  return { source, line };
}

export function checkLocalMachineKeyDuplicates(
  accountBindings: AccountBindingTable,
  localCoreId: string | null | undefined,
  bindingCtx: AccountBindingSourceContext,
  isLocalKey: (machineId: string, coreId: string | null | undefined) => boolean,
): NormalizedAccountBindingsError[] {
  if (localCoreId === undefined || localCoreId === null || localCoreId.length === 0) {
    return [];
  }
  const seenLocalAliases = new Map<string, string>();
  const issues: NormalizedAccountBindingsError[] = [];
  for (let i = 0; i < accountBindings.length; i += 1) {
    const entry = accountBindings[i];
    if (entry === undefined || !isLocalKey(entry.machineId, localCoreId)) continue;
    const firstMachineId = seenLocalAliases.get(entry.accountAlias);
    if (firstMachineId !== undefined) {
      const tomlPath = ["account_bindings", String(i)];
      const { source, line } = locateAccountBindingIssueSource(tomlPath, bindingCtx);
      issues.push({
        source,
        line,
        path: tomlPath.join("."),
        message: `duplicate local account binding for accountAlias "${entry.accountAlias}" (machine_id="${firstMachineId}" and machine_id="${entry.machineId}" both refer to the local host)`,
        hint: 'Remove one of the duplicate bindings; "m1" and the local herdr-core id are equivalent on the local host.',
      });
    } else {
      seenLocalAliases.set(entry.accountAlias, entry.machineId);
    }
  }
  return issues;
}
