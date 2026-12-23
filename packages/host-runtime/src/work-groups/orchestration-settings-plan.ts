import { parse as parseToml, stringify } from "smol-toml";
import { ORCHESTRATION_OVERRIDE_FILE_NAME, type OrchestrationConfigIssue } from "../config/orchestration-config.ts";
import { parseTomlOrThrow } from "../config/orchestration-source.ts";
import { findTomlPathLine } from "../config/toml-merge.ts";
import { loadSettings, overrideFileInvalid, type SettingsLoad } from "./orchestration-settings-load.ts";
import { loadPrivacyFilter } from "./orchestration-settings-private.ts";
import {
  asTable, configToToml, findWrittenPath, isSameValue, valueAt, withPathSpelling, withValueAt, withoutValueAt, type TomlTable,
} from "./orchestration-settings-tree.ts";
import type {
  AppliedSettingChange,
  EditOrchestrationSettingsOptions,
  InvalidSettings,
  OrchestrationSettingChange,
  OverrideFileInvalid,
  SettingPath,
  SettingsVersionConflict,
} from "./orchestration-settings-types.ts";

export interface SettingsEditPlan {
  readonly ok: true;
  readonly version: string;
  /** New content of the override file. Nothing needs writing when `changes` is empty. */
  readonly text: string;
  readonly changes: readonly AppliedSettingChange[];
}

type Issues = readonly OrchestrationConfigIssue[];

/** Settings the override file alone leads to. Environment overrides are left out: an edit cannot change them. */
async function loadTree(options: EditOrchestrationSettingsOptions, doc: TomlTable): Promise<TomlTable | null> {
  const loaded = await loadSettings({ ...options, env: {} }, stringify(doc));
  return loaded.ok ? configToToml(loaded.config) : null;
}

async function valueWithout(options: EditOrchestrationSettingsOptions, doc: TomlTable, path: SettingPath): Promise<unknown> {
  const tree = await loadTree(options, asTable(withoutValueAt(doc, path)));
  return tree === null ? undefined : valueAt(tree, path);
}

/** Applies the changes in order, then drops every set value that would be in effect without being written. */
async function applyChanges(options: EditOrchestrationSettingsOptions, before: TomlTable): Promise<TomlTable> {
  let doc = options.changes.reduce<TomlTable>((current, change) =>
    asTable(change.action === "set" ? withValueAt(current, change.path, change.value) : withoutValueAt(current, change.path)), before);
  for (const { path, action } of options.changes) {
    const written = valueAt(doc, path);
    if (action !== "set" || written === undefined) continue;
    const otherwise = await valueWithout(options, doc, path);
    if (otherwise !== undefined && isSameValue(otherwise, written)) doc = asTable(withoutValueAt(doc, path));
  }
  return doc;
}

function survivesToml(value: unknown): boolean {
  try {
    return value !== undefined && isSameValue(parseToml(stringify({ value })), { value });
  } catch (err: unknown) {
    if (err instanceof Error) return false;
    throw err;
  }
}

function findUnusableChanges(changes: readonly OrchestrationSettingChange[]): InvalidSettings["itemIssues"] {
  return changes.flatMap((change) => {
    if (change.path.length === 0) return [{ path: change.path, message: "the change names no setting", hint: "Give the key path of one setting." }];
    if (change.action === "reset" || survivesToml(change.value)) return [];
    return [{ path: change.path, message: "the value cannot be written as TOML", hint: "Use a string, number, boolean, list or table; to clear a setting, reset it." }];
  });
}

function changesNamedBy(issue: OrchestrationConfigIssue, changes: readonly OrchestrationSettingChange[]): readonly SettingPath[] {
  if (issue.path === "") return [];
  const named = changes.map((change) => change.path).filter((path) => {
    const text = path.join(".");
    return text === issue.path || text.startsWith(`${issue.path}.`) || issue.path.startsWith(`${text}.`);
  });
  return [...new Map(named.map((path) => [path.join("\0"), path])).values()];
}

async function invalidSettings(issues: Issues, changes: readonly OrchestrationSettingChange[]): Promise<InvalidSettings> {
  const hidePrivate = await loadPrivacyFilter();
  const located = issues.map((issue) => ({ ...hidePrivate.issue(issue), named: changesNamedBy(issue, changes).map(hidePrivate.path) }));
  return {
    ok: false, code: "INVALID_SETTINGS",
    itemIssues: located.flatMap(({ named, message, hint }) => named.map((path) => ({ path, message, hint }))),
    otherIssues: located.filter(({ named }) => named.length === 0).map(({ path, message, hint }) => ({ path, message, hint })),
  };
}

function lineInFile(text: string, path: readonly string[]): number | null {
  for (let depth = path.length; depth > 0; depth -= 1) {
    const line = findTomlPathLine(text, path.slice(0, depth));
    if (line !== null) return line;
  }
  return null;
}

/**
 * Problems of the original file that the edit did not solve. The loader checks in stages, so solving one problem can reveal
 * another that was already in the file; the loader saw that one in the rewritten text, so its line is looked up again.
 */
function unsolvedIssues(original: string, before: TomlTable, broken: Issues, after: Issues, changes: readonly OrchestrationSettingChange[]): Issues {
  const revealed = after.flatMap((issue) => {
    if (broken.some((old) => old.path === issue.path) || changesNamedBy(issue, changes).length > 0) return [];
    const written = issue.path === "" ? null : findWrittenPath(before, issue.path);
    return written === null ? [] : [{ ...issue, source: ORCHESTRATION_OVERRIDE_FILE_NAME, line: lineInFile(original, written) }];
  });
  return [...broken.filter((old) => after.some((issue) => issue.path === old.path)), ...revealed];
}

/** `written` is the file as it was, `before` the same with the spelling of the edited fields evened out. */
async function listAppliedChanges(
  options: EditOrchestrationSettingsOptions, written: TomlTable, before: TomlTable, after: TomlTable,
): Promise<readonly AppliedSettingChange[]> {
  const hidePrivate = await loadPrivacyFilter();
  const [treeBefore, treeAfter] = [await loadTree(options, written), await loadTree(options, after)];
  const applied = new Map<string, AppliedSettingChange>();
  for (const { path } of options.changes) {
    const [writtenBefore, writtenAfter] = [valueAt(before, path), valueAt(after, path)];
    // A file startup refuses has no effective values: show what it says, or what applies when it says nothing.
    const from = (treeBefore !== null ? valueAt(treeBefore, path) : undefined) ?? writtenBefore
      ?? (treeBefore === null ? await valueWithout(options, after, path) : undefined);
    const to = (treeAfter !== null ? valueAt(treeAfter, path) : undefined) ?? writtenAfter;
    if (isSameValue(from, to) && isSameValue(writtenBefore, writtenAfter)) continue;
    applied.set(path.join("\0"), hidePrivate.change({ path, from, to }));
  }
  return [...applied.values()];
}

async function checkStartingPoint(
  options: EditOrchestrationSettingsOptions, current: SettingsLoad,
): Promise<OverrideFileInvalid | SettingsVersionConflict | InvalidSettings | null> {
  const { expectedVersion, changes } = options;
  if (expectedVersion !== undefined) {
    if (!current.ok) return overrideFileInvalid(current.issues);
    if (current.config.version !== expectedVersion) return { ok: false, code: "VERSION_CONFLICT", currentVersion: current.config.version };
  }
  const hidePrivate = await loadPrivacyFilter();
  const itemIssues = findUnusableChanges(changes).map((issue) => ({ ...issue, path: hidePrivate.path(issue.path) }));
  return itemIssues.length > 0 ? { ok: false, code: "INVALID_SETTINGS", itemIssues, otherIssues: [] } : null;
}

/** Works out the new file content in memory and runs the startup checks on it. Throws when the original is not valid TOML. */
export async function planSettingsEdit(
  options: EditOrchestrationSettingsOptions, original: string | null,
): Promise<SettingsEditPlan | OverrideFileInvalid | SettingsVersionConflict | InvalidSettings> {
  const written = parseTomlOrThrow(ORCHESTRATION_OVERRIDE_FILE_NAME, original ?? "");
  const current = await loadSettings(options, original);
  const refused = await checkStartingPoint(options, current);
  if (refused !== null) return refused;
  const before = options.changes.reduce((doc, { path }) => withPathSpelling(doc, path), written);
  const after = await applyChanges(options, before);
  const text = stringify(after);
  const next = await loadSettings(options, text);
  if (!next.ok) {
    const unsolved = current.ok ? [] : unsolvedIssues(original ?? "", written, current.issues, next.issues, options.changes);
    return unsolved.length > 0 ? overrideFileInvalid(unsolved) : invalidSettings(next.issues, options.changes);
  }
  return { ok: true, version: next.config.version, text, changes: await listAppliedChanges(options, written, before, after) };
}
