import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { assertNotOwnerCopyInIsolatedRun } from "../paths/owner-copy.ts";

type ConfigPathEntryValue = string | readonly string[];

export interface ConfigPathEntry {
  readonly section: string;
  readonly key: string;
  readonly value: ConfigPathEntryValue;
}

function escapeTomlString(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\b", "\\b")
    .replaceAll("\f", "\\f")
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r")
    .replaceAll("\t", "\\t");
}

function formatTomlValue(value: ConfigPathEntryValue): string {
  if (typeof value === "string") {
    return `"${escapeTomlString(value)}"`;
  }
  return `[${value.map((item) => `"${escapeTomlString(item)}"`).join(", ")}]`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getSectionPath(section: string): readonly string[] {
  return section
    .split(".")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function normalizeSectionHeader(section: string): string {
  return getSectionPath(section).join(".");
}

function readOwnSectionTable(
  parsed: Readonly<Record<string, unknown>>,
  section: string,
): Readonly<Record<string, unknown>> | null {
  const path = getSectionPath(section);
  if (path.length === 0) return null;
  let current: unknown = parsed;
  for (const segment of path) {
    if (!isPlainRecord(current) || !Object.hasOwn(current, segment)) {
      return null;
    }
    current = Object.getOwnPropertyDescriptor(current, segment)?.value;
  }
  return isPlainRecord(current) ? current : null;
}

function hasSectionKey(parsed: Readonly<Record<string, unknown>>, section: string, key: string): boolean {
  const secVal = readOwnSectionTable(parsed, section);
  return secVal !== null && Object.hasOwn(secVal, key);
}

function isSectionHeaderLine(line: string, section: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith("[") || trimmed.startsWith("[[")) return false;
  const closeIdx = trimmed.indexOf("]");
  if (closeIdx <= 1) return false;
  const inside = trimmed.slice(1, closeIdx).trim();
  if (normalizeSectionHeader(inside) !== normalizeSectionHeader(section)) return false;
  const tail = trimmed.slice(closeIdx + 1).trim();
  return tail.length === 0 || tail.startsWith("#");
}

function hasInlineOrExistingSectionTable(parsed: Readonly<Record<string, unknown>>, section: string): boolean {
  return readOwnSectionTable(parsed, section) !== null;
}

function groupEntriesBySection(entries: readonly ConfigPathEntry[]): Map<string, ConfigPathEntry[]> {
  const grouped = new Map<string, ConfigPathEntry[]>();
  for (const entry of entries) {
    const list = grouped.get(entry.section) ?? [];
    list.push(entry);
    grouped.set(entry.section, list);
  }
  return grouped;
}

function appendMissingSections(base: string, appendedSections: readonly string[]): string {
  if (appendedSections.length === 0) {
    return base.endsWith("\n") ? base : `${base}\n`;
  }
  const sep = base.length === 0 ? "" : base.endsWith("\n\n") ? "" : base.endsWith("\n") ? "\n" : "\n\n";
  return `${base}${sep}${appendedSections.join("\n\n")}\n`;
}

/**
 * Computes updated TOML text by inserting missing `[section]` keys while
 * preserving existing comments, formatting, and hand-written values.
 * Returns `null` when no change is needed (idempotent).
 */
export function applyMissingConfigTomlEntries(
  existingText: string,
  entries: readonly ConfigPathEntry[],
): string | null {
  const parsed = existingText.trim().length > 0 ? parseToml(existingText) : {};
  const missing = entries.filter((entry) => !hasSectionKey(parsed, entry.section, entry.key));
  if (missing.length === 0) return null;

  let lines = existingText.length > 0 ? existingText.replace(/\r\n/gu, "\n").split("\n") : [];
  const appendedSections: string[] = [];

  for (const [section, sectionEntries] of groupEntriesBySection(missing)) {
    const headerIdx = lines.findIndex((line) => isSectionHeaderLine(line, section));
    const newLines = sectionEntries.map((e) => `${e.key} = ${formatTomlValue(e.value)}`);
    if (headerIdx >= 0) {
      lines = [...lines.slice(0, headerIdx + 1), ...newLines, ...lines.slice(headerIdx + 1)];
    } else if (!hasInlineOrExistingSectionTable(parsed, section)) {
      appendedSections.push(`[${section}]\n${newLines.join("\n")}`);
    }
  }

  const result = appendMissingSections(lines.join("\n"), appendedSections);
  return result === existingText ? null : result;
}

export function patchConfigTomlPaths(
  configFilePath: string,
  entries: readonly ConfigPathEntry[],
): { readonly changed: boolean; readonly updatedKeys: readonly string[] } {
  assertNotOwnerCopyInIsolatedRun({ files: [configFilePath] });
  if (entries.length === 0) return { changed: false, updatedKeys: [] };
  const existing = existsSync(configFilePath) ? readFileSync(configFilePath, "utf8") : "";
  const updated = applyMissingConfigTomlEntries(existing, entries);
  if (updated === null) return { changed: false, updatedKeys: [] };

  const parsedBefore = existing.trim().length > 0 ? parseToml(existing) : {};
  const updatedKeys = entries
    .filter((entry) => !hasSectionKey(parsedBefore, entry.section, entry.key))
    .map((entry) => `${entry.section}.${entry.key}`);

  const dirPath = dirname(configFilePath);
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const tmpPath = join(dirPath, `.config.toml.${randomBytes(6).toString("hex")}.tmp`);
  let fd: number | null = null;
  try {
    fd = openSync(tmpPath, "w", 0o600);
    writeSync(fd, updated, 0, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, configFilePath);
  } catch (err: unknown) {
    if (fd !== null) closeSync(fd);
    rmSync(tmpPath, { force: true });
    throw err;
  }
  return { changed: true, updatedKeys };
}
