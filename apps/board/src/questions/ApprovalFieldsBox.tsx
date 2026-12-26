import { parseJson } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { Fragment, type ReactElement } from "react";
import { z } from "zod";

const KNOWN_FIELD_KEYS = ["file_path", "old_string", "new_string", "content"] as const;
type KnownFieldKey = (typeof KNOWN_FIELD_KEYS)[number];
type KnownFieldLabelKey =
  | "approval_fields.file_path"
  | "approval_fields.old_string"
  | "approval_fields.new_string"
  | "approval_fields.content";

const KNOWN_FIELD_LABEL_KEYS: Readonly<Record<KnownFieldKey, KnownFieldLabelKey>> = {
  file_path: "approval_fields.file_path",
  old_string: "approval_fields.old_string",
  new_string: "approval_fields.new_string",
  content: "approval_fields.content",
};

const KNOWN_FIELD_SET: ReadonlySet<string> = new Set(KNOWN_FIELD_KEYS);

const WRAPPED_BOX_CLASS =
  "m-0 max-h-(--size-code-pre-max-height) min-h-0 w-full max-w-full min-w-0 overflow-x-hidden overflow-y-auto rounded-lg border border-solid border-border-subtle bg-terminal-bg px-3 py-2 font-mono text-caption leading-body text-terminal-fg";

const FIELD_DIVIDER_CLASS =
  "my-1.5 w-full border-0 border-t border-solid border-border-subtle";

interface ParsedApprovalField {
  readonly key: string;
  readonly labelKey: KnownFieldLabelKey | null;
  readonly labelText: string | null;
  readonly valueText: string;
}

type ParseApprovalFieldsOutcome =
  | { readonly kind: "raw"; readonly reason: "not_json_record" | "duplicate_key" | "no_known_fields" }
  | { readonly kind: "fields"; readonly fields: readonly ParsedApprovalField[] };

function formatFieldValue(value: unknown): string {
  if (typeof value === "string") return value;
  return JSON.stringify(value, null, 2);
}

function skipJsonWhitespace(raw: string, start: number): number {
  let idx = start;
  while (idx < raw.length) {
    const ch = raw[idx];
    if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") break;
    idx += 1;
  }
  return idx;
}

function findJsonStringEnd(raw: string, start: number): number {
  if (raw[start] !== '"') return -1;
  let idx = start + 1;
  while (idx < raw.length) {
    const ch = raw[idx];
    if (ch === "\\") {
      idx += 2;
      continue;
    }
    if (ch === '"') return idx + 1;
    idx += 1;
  }
  return -1;
}

function skipJsonCompositeValue(raw: string, start: number): number {
  let depth = 0;
  let idx = start;
  while (idx < raw.length) {
    const ch = raw[idx];
    if (ch === '"') {
      idx = findJsonStringEnd(raw, idx);
      if (idx === -1) return -1;
      continue;
    }
    if (ch === "{" || ch === "[") depth += 1;
    if (ch === "}" || ch === "]") {
      depth -= 1;
      if (depth === 0) return idx + 1;
    }
    idx += 1;
  }
  return -1;
}

function skipJsonValue(raw: string, start: number): number {
  const ch = raw[start];
  if (ch === '"') return findJsonStringEnd(raw, start);
  if (ch === "{" || ch === "[") return skipJsonCompositeValue(raw, start);
  let idx = start;
  while (idx < raw.length) {
    const cur = raw[idx];
    if (cur === "," || cur === "}" || cur === " " || cur === "\t" || cur === "\n" || cur === "\r") {
      return idx;
    }
    idx += 1;
  }
  return idx;
}

function decodeJsonKey(
  raw: string,
  start: number,
):
  | { readonly ok: true; readonly key: string; readonly end: number }
  | { readonly ok: false; readonly reason: "invalid_key" } {
  const end = findJsonStringEnd(raw, start);
  if (end === -1) return { ok: false, reason: "invalid_key" };
  try {
    return { ok: true, key: parseJson(raw.slice(start, end), z.string()), end };
  } catch {
    return { ok: false, reason: "invalid_key" };
  }
}

function readObjectEntry(
  raw: string,
  start: number,
): { readonly key: string; readonly nextIdx: number } | null {
  const decoded = decodeJsonKey(raw, start);
  if (!decoded.ok) return null;
  const colonIdx = skipJsonWhitespace(raw, decoded.end);
  if (raw[colonIdx] !== ":") return null;
  const afterVal = skipJsonValue(raw, skipJsonWhitespace(raw, colonIdx + 1));
  if (afterVal === -1) return null;
  return { key: decoded.key, nextIdx: skipJsonWhitespace(raw, afterVal) };
}

function readTopLevelObjectKeys(raw: string): readonly string[] | null {
  const openIdx = skipJsonWhitespace(raw, 0);
  if (raw[openIdx] !== "{") return null;
  let idx = skipJsonWhitespace(raw, openIdx + 1);
  if (raw[idx] === "}") {
    return skipJsonWhitespace(raw, idx + 1) === raw.length ? [] : null;
  }
  const keys: string[] = [];
  while (idx < raw.length) {
    const entry = readObjectEntry(raw, idx);
    if (entry === null) return null;
    keys.push(entry.key);
    const sep = raw[entry.nextIdx];
    if (sep === "}") {
      return skipJsonWhitespace(raw, entry.nextIdx + 1) === raw.length ? keys : null;
    }
    if (sep !== ",") return null;
    idx = skipJsonWhitespace(raw, entry.nextIdx + 1);
  }
  return null;
}

function isRepeatedObjectKey(
  raw: string,
  start: number,
  end: number,
  seen: Set<string> | null,
): boolean {
  if (seen === null || raw[skipJsonWhitespace(raw, end)] !== ":") return false;
  const decoded = decodeJsonKey(raw, start);
  if (!decoded.ok || seen.has(decoded.key)) return true;
  seen.add(decoded.key);
  return false;
}

function hasRepeatedKey(raw: string): boolean {
  const stack: (Set<string> | null)[] = [];
  let idx = 0;
  while (idx < raw.length) {
    const ch = raw[idx];
    if (ch === "{") stack.push(new Set());
    if (ch === "[") stack.push(null);
    if (ch === "}" || ch === "]") stack.pop();
    if (ch !== '"') {
      idx += 1;
      continue;
    }
    const end = findJsonStringEnd(raw, idx);
    if (end === -1) return true;
    if (isRepeatedObjectKey(raw, idx, end, stack.at(-1) ?? null)) return true;
    idx = end;
  }
  return false;
}

function isPlainJsonObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function buildFieldMap(rawText: string, parsed: object): { readonly map: ReadonlyMap<string, unknown> } | "duplicate" | "unsafe" {
  const keys = readTopLevelObjectKeys(rawText);
  if (keys === null) return "unsafe";
  if (hasRepeatedKey(rawText)) return "duplicate";
  const entries = Object.entries(parsed);
  if (entries.length !== keys.length) return "unsafe";
  const map = new Map<string, unknown>(entries);
  if (map.size !== keys.length) return "unsafe";
  for (const key of keys) {
    if (!map.has(key)) return "unsafe";
  }
  return { map };
}

function parseApprovalFields(rawText: string): ParseApprovalFieldsOutcome {
  let parsed: unknown;
  try {
    parsed = parseJson(rawText, z.unknown());
  } catch {
    return { kind: "raw", reason: "not_json_record" };
  }
  if (!isPlainJsonObject(parsed)) {
    return { kind: "raw", reason: "not_json_record" };
  }

  const built = buildFieldMap(rawText, parsed);
  if (built === "duplicate") {
    return { kind: "raw", reason: "duplicate_key" };
  }
  if (built === "unsafe") {
    return { kind: "raw", reason: "not_json_record" };
  }
  const valueMap = built.map;

  const hasKnownKey = KNOWN_FIELD_KEYS.some((key) => valueMap.has(key));
  if (!hasKnownKey) {
    return { kind: "raw", reason: "no_known_fields" };
  }

  const fields: ParsedApprovalField[] = [];
  for (const key of KNOWN_FIELD_KEYS) {
    if (!valueMap.has(key)) continue;
    fields.push({
      key,
      labelKey: KNOWN_FIELD_LABEL_KEYS[key],
      labelText: null,
      valueText: formatFieldValue(valueMap.get(key)),
    });
  }
  for (const [key, value] of valueMap.entries()) {
    if (KNOWN_FIELD_SET.has(key)) continue;
    fields.push({
      key,
      labelKey: null,
      labelText: key,
      valueText: formatFieldValue(value),
    });
  }
  return { kind: "fields", fields };
}

const WRAPPED_PRE_CLASS =
  "m-0 max-h-(--size-code-pre-max-height) min-h-0 w-full max-w-full min-w-0 overflow-x-hidden overflow-y-auto rounded-lg border border-solid border-border-subtle bg-terminal-bg px-3 py-2 font-mono text-caption leading-body whitespace-pre-wrap wrap-anywhere text-terminal-fg";

function renderMultilineValue(locale: Locale, valueText: string): readonly ReactElement[] {
  const lines = valueText.split("\n");
  return lines.map((line, idx) => (
    <Fragment key={`${String(idx)}:${String(line.length)}`}>
      {idx > 0 ? t(locale, "questions.raw_text", { text: "\n" }) : null}
      <span>{t(locale, "questions.raw_text", { text: line })}</span>
    </Fragment>
  ));
}

export function ApprovalFieldsBox(props: {
  readonly locale: Locale;
  readonly rawText: string;
  readonly testId: "question-command-text" | "question-input-preview";
}): ReactElement {
  const { locale, rawText, testId } = props;
  const outcome = parseApprovalFields(rawText);
  if (outcome.kind === "raw") {
    return (
      <pre className={WRAPPED_PRE_CLASS} data-testid={testId}>
        {t(locale, "questions.raw_text", { text: rawText })}
      </pre>
    );
  }

  return (
    <div className={WRAPPED_BOX_CLASS} data-testid={testId} data-fields-box="true">
      {outcome.fields.map((field, idx) => (
        <Fragment key={field.key}>
          {idx > 0 ? (
            <hr className={FIELD_DIVIDER_CLASS} data-testid="approval-field-divider" />
          ) : null}
          <div className="flex min-w-0 flex-col gap-0.5" data-field-key={field.key}>
            <span className="font-sans text-compact font-medium text-text-muted">
              {field.labelKey !== null
                ? t(locale, field.labelKey)
                : t(locale, "questions.raw_text", { text: field.labelText ?? field.key })}
            </span>
            <div className="min-w-0 whitespace-pre-wrap wrap-anywhere" data-field-value="true">
              {renderMultilineValue(locale, field.valueText)}
            </div>
          </div>
        </Fragment>
      ))}
    </div>
  );
}
