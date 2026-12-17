import type { SlashCommand } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { memo, type ReactElement } from "react";
import { formatBoardApiError } from "../../agents/state/labels.ts";
import { ComposerPickerPopover } from "./ComposerPickerPopover.tsx";
import type {
  SlashCommandPickerState,
  SlashCommandsError,
} from "./use-slash-command-picker.ts";

export interface SlashCommandPickerProps {
  readonly locale: Locale;
  readonly picker: SlashCommandPickerState;
}

function formatSlashCommandsError(
  locale: Locale,
  error: SlashCommandsError | null,
): LocalizedText | null {
  if (error === null) return null;
  if (error.kind === "unavailable") {
    return t(locale, "errors.message.slash_commands_unavailable", {
      reason: error.reason,
    });
  }
  return formatBoardApiError(locale, error.code);
}

interface SlashCommandOptionProps {
  readonly id: string;
  readonly locale: Locale;
  readonly command: SlashCommand;
  readonly active: boolean;
  readonly onSelect: (command: SlashCommand) => void;
}

const SlashCommandOption = memo(function SlashCommandOptionItem(
  props: SlashCommandOptionProps,
): ReactElement {
  const { id, locale, command, active, onSelect } = props;
  return (
    <div
      id={id}
      role="option"
      aria-selected={active}
      className={`composer-picker-option${active ? " composer-picker-option--active" : ""}`}
      onClick={() => {
        onSelect(command);
      }}
    >
      <div className="slash-picker-option-head">
        <span className="slash-picker-option-name">
          {t(locale, "conversation.slash_command_name", { name: command.name })}
        </span>
        {command.argumentHint !== null && command.argumentHint.length > 0 ? (
          <span className="slash-picker-option-args">
            {t(locale, "conversation.raw_text", { text: command.argumentHint })}
          </span>
        ) : null}
        {command.builtin ? (
          <span className="slash-picker-builtin-badge">
            {t(locale, "conversation.slash_picker_builtin_badge")}
          </span>
        ) : null}
      </div>
      {command.description.length > 0 ? (
        <span className="slash-picker-option-desc">
          {t(locale, "conversation.raw_text", { text: command.description })}
        </span>
      ) : null}
    </div>
  );
});

export function SlashCommandPicker(
  props: SlashCommandPickerProps,
): ReactElement | null {
  const { locale, picker } = props;
  const header =
    picker.status === "ready" ? (
      <div className="composer-picker-header">
        <button
          type="button"
          className="composer-picker-action-button"
          disabled={picker.refreshing}
          onClick={picker.refresh}
        >
          {t(locale, "conversation.slash_picker_refresh")}
        </button>
      </div>
    ) : null;

  return (
    <ComposerPickerPopover
      locale={locale}
      testId="slash-command-picker"
      isOpen={picker.isOpen}
      status={picker.status}
      listboxId={picker.listboxId}
      listboxAriaLabel={t(locale, "conversation.slash_picker_listbox_aria")}
      items={picker.commands}
      optionIds={picker.optionIds}
      activeIndex={picker.activeIndex}
      activeOptionId={picker.activeOptionId}
      emptyLabel={t(locale, "conversation.slash_picker_empty")}
      errorLabel={formatSlashCommandsError(locale, picker.error)}
      onRetry={picker.retry}
      header={header}
      renderOption={(command, optionId, active) => (
        <SlashCommandOption
          key={optionId}
          id={optionId}
          locale={locale}
          command={command}
          active={active}
          onSelect={picker.selectCommand}
        />
      )}
    />
  );
}
