import type { AgentFileEntry } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { memo, type ReactElement } from "react";
import { formatBoardApiError } from "../../agents/state/labels.ts";
import { ComposerPickerPopover } from "./ComposerPickerPopover.tsx";
import { splitDisplayFilePath } from "./file-mention-match.ts";
import type {
  FileMentionError,
  FileMentionPickerState,
} from "./use-file-mention-picker.ts";

export interface FileMentionPickerProps {
  readonly locale: Locale;
  readonly picker: FileMentionPickerState;
}

function formatFileMentionError(
  locale: Locale,
  error: FileMentionError | null,
): LocalizedText | null {
  if (error === null || error.kind === "not_in_git_repo") return null;
  if (error.kind === "unavailable") {
    return t(locale, "errors.message.agent_files_unavailable", {
      reason: error.reason,
    });
  }
  return formatBoardApiError(locale, error.code);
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
      className={`composer-picker-option file-picker-option${active ? " composer-picker-option--active" : ""}`}
      title={t(locale, "conversation.raw_text", { text: entry.path })}
      onClick={() => {
        onSelect(entry);
      }}
    >
      <div className="file-picker-option-path">
        <bdi className="file-picker-option-path-inner" dir="ltr">
          {directoryPrefix.length > 0 ? (
            <span className="file-picker-option-dir">
              {t(locale, "conversation.raw_text", { text: directoryPrefix })}
            </span>
          ) : null}
          <span className="file-picker-option-name">
            {t(locale, "conversation.raw_text", { text: fileName })}
          </span>
        </bdi>
      </div>
    </div>
  );
});

export function FileMentionPicker(
  props: FileMentionPickerProps,
): ReactElement | null {
  const { locale, picker } = props;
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
      errorLabel={formatFileMentionError(locale, picker.error)}
      onRetry={picker.retry}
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
