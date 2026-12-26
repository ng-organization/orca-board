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
const ApprovalFieldsRecordSchema = z.record(z.string(), z.unknown());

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
  | { readonly kind: "raw"; readonly reason: "not_json_record" | "no_known_fields" }
  | { readonly kind: "fields"; readonly fields: readonly ParsedApprovalField[] };

function formatFieldValue(value: unknown): string {
  if (typeof value === "string") return value;
  return JSON.stringify(value, null, 2);
}

function parseApprovalFields(rawText: string): ParseApprovalFieldsOutcome {
  let parsed: Record<string, unknown>;
  try {
    parsed = parseJson(rawText, ApprovalFieldsRecordSchema);
  } catch {
    return { kind: "raw", reason: "not_json_record" };
  }

  const hasKnownKey = KNOWN_FIELD_KEYS.some((key) => Object.hasOwn(parsed, key));
  if (!hasKnownKey) {
    return { kind: "raw", reason: "no_known_fields" };
  }

  const fields: ParsedApprovalField[] = [];
  for (const key of KNOWN_FIELD_KEYS) {
    if (!Object.hasOwn(parsed, key)) continue;
    fields.push({
      key,
      labelKey: KNOWN_FIELD_LABEL_KEYS[key],
      labelText: null,
      valueText: formatFieldValue(parsed[key]),
    });
  }
  for (const [key, value] of Object.entries(parsed)) {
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
