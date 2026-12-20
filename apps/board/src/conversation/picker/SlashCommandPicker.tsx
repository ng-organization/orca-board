import type { SlashCommand } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { memo, type ReactElement } from "react";
import { formatBoardApiError } from "../../agents/state/labels.ts";
import { useOfflineNoticeShowsTailscaleHint } from "../../shared/shell/tailscale-hint-context.ts";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import {
  ComposerPickerPopover,
  PICKER_ACTION_BTN_CLASS,
  PICKER_HEAD_CLASS,
  PICKER_HEAD_TITLE_CLASS,
} from "./ComposerPickerPopover.tsx";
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
  suppressTailscaleHint: boolean,
): LocalizedText | null {
  if (error === null) return null;
  if (error.kind === "unavailable") {
    return t(locale, "errors.message.slash_commands_unavailable", {
      reason: error.reason,
    });
  }
  return formatBoardApiError(locale, error.code, { suppressTailscaleHint });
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
      className={mergeClassNames(
        "flex min-w-0 cursor-pointer flex-col gap-0.5 rounded-lg px-2 py-1.5 transition-colors",
        active ? "bg-bg-raised-hover" : "hover:bg-bg-hover",
      )}
      onClick={() => {
        onSelect(command);
      }}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <span className="min-w-0 shrink truncate font-mono text-agent leading-tight font-semibold text-text-primary">
          {t(locale, "conversation.slash_command_name", { name: command.name })}
        </span>
        {command.argumentHint !== null && command.argumentHint.length > 0 ? (
          <span className="min-w-0 truncate font-mono text-caption leading-tight text-text-muted">
            {t(locale, "conversation.raw_text", { text: command.argumentHint })}
          </span>
        ) : null}
        {command.builtin ? (
          <span className="shrink-0 rounded-full bg-bg-subtle px-2 py-0.5 text-caption leading-tight font-medium whitespace-nowrap text-text-muted">
            {t(locale, "conversation.slash_picker_builtin_badge")}
          </span>
        ) : null}
      </div>
      {command.description.length > 0 ? (
        <span className="min-w-0 truncate text-caption leading-body text-text-secondary">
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
  const suppressTailscaleHint = useOfflineNoticeShowsTailscaleHint();
  const header = (
    <div className={PICKER_HEAD_CLASS}>
      <span className={PICKER_HEAD_TITLE_CLASS}>
        {t(locale, "conversation.slash_picker_title")}
      </span>
      {picker.status === "ready" ? (
        <button
          type="button"
          className={PICKER_ACTION_BTN_CLASS}
          disabled={picker.refreshing}
          onClick={picker.refresh}
        >
          {t(locale, "conversation.slash_picker_refresh")}
        </button>
      ) : null}
    </div>
  );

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
      errorLabel={formatSlashCommandsError(locale, picker.error, suppressTailscaleHint)}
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
