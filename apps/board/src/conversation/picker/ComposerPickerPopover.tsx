import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import {
  useLayoutEffect,
  useRef,
  type ReactElement,
} from "react";
import type { ComposerPickerStatus } from "./composer-picker-shared.ts";

export interface ComposerPickerPopoverProps<T> {
  readonly locale: Locale;
  readonly testId: string;
  readonly isOpen: boolean;
  readonly status: ComposerPickerStatus;
  readonly listboxId: string;
  readonly listboxAriaLabel: LocalizedText;
  readonly items: readonly T[];
  readonly optionIds: readonly string[];
  readonly activeIndex: number;
  readonly activeOptionId: string | null;
  readonly emptyLabel: LocalizedText;
  readonly noticeLabel?: LocalizedText | null | undefined;
  readonly errorLabel?: LocalizedText | null | undefined;
  readonly onRetry?: (() => void) | null | undefined;
  readonly header?: ReactElement | null | undefined;
  readonly renderOption: (
    item: T,
    optionId: string,
    active: boolean,
  ) => ReactElement;
}

const STATUS_ROW_CLASS =
  "flex min-w-0 items-center gap-2 rounded-lg px-2 py-2 text-caption leading-body text-text-muted";

export const PICKER_HEAD_CLASS =
  "flex shrink-0 items-center justify-between gap-2 border-b border-solid border-border-subtle px-3 py-1.5";

export const PICKER_HEAD_TITLE_CLASS =
  "min-w-0 truncate text-caption leading-tight font-semibold text-text-muted";

export const PICKER_ACTION_BTN_CLASS =
  "shrink-0 cursor-pointer appearance-none rounded-md border-0 bg-bg-subtle px-2 py-0.5 font-sans text-caption leading-tight font-medium text-text-secondary transition-colors hover:bg-bg-raised-hover hover:text-text-primary disabled:cursor-progress disabled:opacity-50";

function scrollActiveOptionIntoView(
  listbox: HTMLDivElement,
  activeOptionId: string,
): void {
  const activeEl = document.getElementById(activeOptionId);
  if (activeEl === null || !listbox.contains(activeEl)) return;
  const listRect = listbox.getBoundingClientRect();
  const itemRect = activeEl.getBoundingClientRect();
  if (itemRect.top < listRect.top) {
    listbox.scrollTop -= listRect.top - itemRect.top;
  } else if (itemRect.bottom > listRect.bottom) {
    listbox.scrollTop += itemRect.bottom - listRect.bottom;
  }
}

function ComposerPickerBody<T>(
  props: Omit<
    ComposerPickerPopoverProps<T>,
    "testId" | "isOpen" | "listboxAriaLabel" | "activeOptionId" | "header"
  >,
): ReactElement {
  const { locale, status, listboxId, items, optionIds, activeIndex } = props;
  if (status === "loading" || status === "idle") {
    return (
      <div className={STATUS_ROW_CLASS} role="status">
        <span
          aria-hidden="true"
          className="inline-block size-3 shrink-0 animate-spin rounded-full border-2 border-solid border-border-strong border-t-accent motion-reduce:animate-none"
        />
        <span>{t(locale, "conversation.composer_picker_loading")}</span>
      </div>
    );
  }
  if (status === "notice" && props.noticeLabel !== undefined && props.noticeLabel !== null) {
    return (
      <div className={STATUS_ROW_CLASS} role="status">
        <span>{props.noticeLabel}</span>
      </div>
    );
  }
  if (status === "error" && props.errorLabel !== undefined && props.errorLabel !== null) {
    return (
      <div
        className="flex min-w-0 items-center justify-between gap-2 rounded-lg px-2 py-2 text-caption leading-body text-danger-fg"
        role="alert"
      >
        <span className="min-w-0 wrap-anywhere">{props.errorLabel}</span>
        {props.onRetry !== undefined && props.onRetry !== null ? (
          <button
            type="button"
            className={PICKER_ACTION_BTN_CLASS}
            onClick={props.onRetry}
          >
            {t(locale, "conversation.composer_picker_retry")}
          </button>
        ) : null}
      </div>
    );
  }
  if (items.length === 0) {
    return (
      <div className={STATUS_ROW_CLASS} role="status">
        <span>{props.emptyLabel}</span>
      </div>
    );
  }
  return (
    <>
      {items.map((item, index) => {
        const optionId = optionIds[index] ?? `${listboxId}-opt-${String(index)}`;
        return props.renderOption(item, optionId, index === activeIndex);
      })}
    </>
  );
}

/**
 * Shared floating picker popover anchored above the composer capsule.
 * Used by both `/` slash command picker and `@` repository file picker.
 */
export function ComposerPickerPopover<T>(
  props: ComposerPickerPopoverProps<T>,
): ReactElement | null {
  const { isOpen, items, activeOptionId } = props;
  const listboxRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const listbox = listboxRef.current;
    if (!isOpen || listbox === null) return;
    listbox.scrollTop = 0;
  }, [isOpen, items]);

  useLayoutEffect(() => {
    if (!isOpen || activeOptionId === null) return;
    const listbox = listboxRef.current;
    if (listbox === null) return;
    scrollActiveOptionIntoView(listbox, activeOptionId);
  }, [isOpen, activeOptionId]);

  if (!isOpen) return null;

  return (
    <div
      className="absolute right-0 bottom-full left-0 z-20 mb-1.5 box-border flex max-w-full min-w-0 flex-col overflow-hidden rounded-xl border border-solid border-border-strong bg-bg-raised shadow-card"
      data-testid={props.testId}
      onMouseDown={(event) => {
        event.preventDefault();
      }}
    >
      {props.header !== undefined && props.header !== null ? props.header : null}
      <div
        ref={listboxRef}
        id={props.listboxId}
        role="listbox"
        aria-label={props.listboxAriaLabel}
        className="relative flex max-h-(--size-picker-list-max-height) min-w-0 flex-col gap-0.5 overflow-x-hidden overflow-y-auto overscroll-contain p-1.5"
      >
        <ComposerPickerBody
          locale={props.locale}
          status={props.status}
          listboxId={props.listboxId}
          items={props.items}
          optionIds={props.optionIds}
          activeIndex={props.activeIndex}
          emptyLabel={props.emptyLabel}
          noticeLabel={props.noticeLabel}
          errorLabel={props.errorLabel}
          onRetry={props.onRetry}
          renderOption={props.renderOption}
        />
      </div>
    </div>
  );
}
