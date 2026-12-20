import type { AgentFileEntry } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { memo, type ReactElement } from "react";
import { formatBoardApiError } from "../../agents/state/labels.ts";
import { useOfflineNoticeShowsTailscaleHint } from "../../shared/shell/tailscale-hint-context.ts";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import {
  ComposerPickerPopover,
  PICKER_HEAD_CLASS,
  PICKER_HEAD_TITLE_CLASS,
} from "./ComposerPickerPopover.tsx";
import { splitDisplayFilePath } from "./file-mention-match.ts";
import type {
  FileMentionError,
  FileMentionPickerState,
} from "./use-file-mention-picker.ts";

export interface FileMentionPickerProps {
  readonly locale: Locale;
  readonly picker: FileMentionPickerState;
  readonly projectName?: string | null | undefined;
}

function formatFileMentionError(
  locale: Locale,
  error: FileMentionError | null,
  suppressTailscaleHint: boolean,
): LocalizedText | null {
  if (error === null || error.kind === "not_in_git_repo") return null;
  if (error.kind === "unavailable") {
    return t(locale, "errors.message.agent_files_unavailable", {
      reason: error.reason,
    });
  }
  return formatBoardApiError(locale, error.code, { suppressTailscaleHint });
}

function extractRootDirName(root: string | null): string | null {
  if (root === null) return null;
  const trimmed = root.trim().replace(/[\\/]+$/u, "");
  if (trimmed.length === 0) return null;
  const slashIndex = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  const base = slashIndex >= 0 ? trimmed.slice(slashIndex + 1) : trimmed;
  return base.length > 0 ? base : null;
}

function resolveFilePickerProjectName(
  projectName: string | null | undefined,
  root: string | null,
): string | null {
  const trimmed = projectName?.trim() ?? "";
  if (trimmed.length > 0) return trimmed;
  return extractRootDirName(root);
}

function FileEntryIcon(): ReactElement {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      className="size-3.5 shrink-0 text-text-muted"
    >
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14 2 14 8 20 8" />
    </svg>
  );
}

interface FileMentionOptionProps {
  readonly id: string;
  readonly locale: Locale;
  readonly entry: AgentFileEntry;
  readonly active: boolean;
  readonly onSelect: (entry: AgentFileEntry) => void;
}

const FileMentionOption = memo(function FileMentionOptionItem(
  props: FileMentionOptionProps,
): ReactElement {
  const { id, locale, entry, active, onSelect } = props;
  const { directoryPrefix, fileName } = splitDisplayFilePath(entry.path);
  return (
    <div
      id={id}
      role="option"
      aria-selected={active}
      className={mergeClassNames(
        "flex min-w-0 cursor-pointer items-center gap-2 overflow-hidden rounded-lg px-2 py-2 transition-colors",
        active ? "bg-bg-raised-hover" : "hover:bg-bg-hover",
      )}
      title={t(locale, "conversation.raw_text", { text: entry.path })}
      onClick={() => {
        onSelect(entry);
      }}
    >
      <FileEntryIcon />
      <span className="flex min-w-0 flex-1 items-baseline overflow-hidden font-mono text-caption leading-tight">
        {directoryPrefix.length > 0 ? (
          <span className="min-w-0 shrink truncate text-text-muted">
            {t(locale, "conversation.raw_text", { text: directoryPrefix })}
          </span>
        ) : null}
        <span className="max-w-full shrink-0 truncate font-medium text-text-primary">
          {t(locale, "conversation.raw_text", { text: fileName })}
        </span>
      </span>
    </div>
  );
});

export function FileMentionPicker(
  props: FileMentionPickerProps,
): ReactElement | null {
  const { locale, picker } = props;
  const suppressTailscaleHint = useOfflineNoticeShowsTailscaleHint();
  const resolvedProject = resolveFilePickerProjectName(props.projectName, picker.root);
  const titleText =
    resolvedProject !== null
      ? t(locale, "conversation.file_picker_title_with_project", { project: resolvedProject })
      : t(locale, "conversation.file_picker_title");

  const header = (
    <div className={PICKER_HEAD_CLASS}>
      <span className={PICKER_HEAD_TITLE_CLASS}>{titleText}</span>
    </div>
  );

  return (
    <ComposerPickerPopover
      locale={locale}
      testId="file-mention-picker"
      isOpen={picker.isOpen}
      status={picker.status}
      listboxId={picker.listboxId}
      listboxAriaLabel={t(locale, "conversation.file_picker_listbox_aria")}
      items={picker.files}
      optionIds={picker.optionIds}
      activeIndex={picker.activeIndex}
      activeOptionId={picker.activeOptionId}
      emptyLabel={t(locale, "conversation.file_picker_empty")}
      noticeLabel={t(locale, "conversation.file_picker_not_in_git_repo")}
      errorLabel={formatFileMentionError(locale, picker.error, suppressTailscaleHint)}
      onRetry={picker.retry}
      header={header}
      renderOption={(entry, optionId, active) => (
        <FileMentionOption
          key={optionId}
          id={optionId}
          locale={locale}
          entry={entry}
          active={active}
          onSelect={picker.selectFile}
        />
      )}
    />
  );
}
