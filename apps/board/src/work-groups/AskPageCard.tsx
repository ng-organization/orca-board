import { t, type Locale } from "@orca-board/i18n";
import { useState, type ReactElement } from "react";
import { mergeClassNames } from "../shared/shell/class-names.ts";
import { formatStatusDuration } from "../shared/store/duration.ts";
import {
  computeRemainingSeconds,
  formatDeviceLabel,
  formatOptionRisks,
  formatUnsentReason,
  optionNeedsConfirm,
  orderAskOptions,
  type AskItemView,
  type OrderedOption,
} from "./ask-page-view.ts";
import { AskPageOther } from "./AskPageOther.tsx";

export interface AskPageCardProps {
  readonly locale: Locale;
  readonly item: AskItemView;
  readonly serverNowMs: number;
  readonly isSubmitting: boolean;
  readonly onPickAnswer: (text: string, toLiaison?: boolean) => void;
  readonly onUndo: () => void;
  readonly onCheck: () => void;
}

const FOCUS_RING = "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent";

function CardMeta(props: { readonly locale: Locale; readonly item: AskItemView; readonly serverNowMs: number }): ReactElement {
  const { locale, item, serverNowMs } = props;
  const waited = formatStatusDuration(locale, item.since, serverNowMs);
  const deviceLabel = formatDeviceLabel(locale, item.device);
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-text-muted">
      <span className="truncate font-medium text-text-secondary">{t(locale, "work_overview.verbatim", { text: item.from })}</span>
      <span className="tabular-nums">{t(locale, "ask_page.waiting_duration", { v: waited })}</span>
      {deviceLabel === null ? null : (
        <span className="rounded-md bg-bg-raised px-2 py-0.5 text-compact text-text-secondary">{deviceLabel}</span>
      )}
    </div>
  );
}

function PendingRow(props: {
  readonly locale: Locale;
  readonly item: AskItemView;
  readonly serverNowMs: number;
  readonly disabled: boolean;
  readonly onUndo: () => void;
}): ReactElement {
  const { locale, item, serverNowMs, disabled, onUndo } = props;
  const pending = item.pending;
  if (pending === undefined) return <></>;
  const secondsLeft = computeRemainingSeconds(pending.sendAt, serverNowMs);
  return (
    <article
      data-testid="ask-card-pending"
      className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-border-subtle bg-bg-surface px-3 py-2"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-0.5 sm:flex-row sm:items-center sm:gap-2">
        <span className="truncate text-agent font-medium text-text-primary">{t(locale, "work_overview.verbatim", { text: item.question })}</span>
        <span className="truncate text-caption text-text-secondary">{t(locale, "work_overview.verbatim", { text: pending.text })}</span>
        <span className="shrink-0 text-caption text-status-waiting-fg tabular-nums">
          {t(locale, "ask_page.sending_in", { v: secondsLeft })}
        </span>
      </div>
      <button
        type="button"
        disabled={disabled}
        onClick={onUndo}
        className={mergeClassNames(
          "min-h-11 shrink-0 cursor-pointer rounded-lg border border-border-strong bg-bg-raised px-3 text-agent font-medium text-text-primary hover:bg-bg-raised-hover disabled:cursor-not-allowed disabled:opacity-50",
          FOCUS_RING,
        )}
      >
        {t(locale, "ask_page.undo")}
      </button>
    </article>
  );
}

function DeliveredRow(props: {
  readonly locale: Locale;
  readonly item: AskItemView;
}): ReactElement {
  const { locale, item } = props;
  const delivered = item.delivered;
  if (delivered === undefined) return <></>;
  return (
    <article
      data-testid="ask-card-delivered"
      className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-border-subtle bg-bg-surface px-3 py-2"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-0.5 sm:flex-row sm:items-center sm:gap-2">
        <span className="truncate text-agent font-medium text-text-primary">{t(locale, "work_overview.verbatim", { text: item.question })}</span>
        <span className="truncate text-caption text-text-secondary">{t(locale, "work_overview.verbatim", { text: delivered.text })}</span>
      </div>
      <span className="shrink-0 text-caption font-medium text-status-done-fg">
        {t(locale, "conversation.delivery_delivered")}
      </span>
    </article>
  );
}

function UnsentNotice(props: {
  readonly locale: Locale;
  readonly unsent: NonNullable<AskItemView["unsent"]>;
  readonly disabled: boolean;
  readonly onRetry: () => void;
  readonly onForward: () => void;
}): ReactElement {
  const { locale, unsent, disabled, onRetry, onForward } = props;
  const info = formatUnsentReason(locale, unsent);
  const canRetryOrForward = unsent.reason !== "question_changed";
  return (
    <div role="alert" className="flex min-w-0 flex-col gap-2 rounded-lg border border-danger-border bg-danger-bg px-3 py-2">
      {info.title === null ? null : <p className="m-0 text-subhead font-semibold text-danger-fg">{info.title}</p>}
      <p className="m-0 text-caption leading-compact text-text-primary">{info.body}</p>
      {canRetryOrForward ? (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={disabled}
            onClick={onRetry}
            className={mergeClassNames(
              "min-h-11 cursor-pointer rounded-lg border border-danger-border bg-bg-surface px-3 text-agent font-medium text-text-primary hover:bg-bg-raised disabled:opacity-50",
              FOCUS_RING,
            )}
          >
            {t(locale, "conversation.composer_retry_send")}
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={onForward}
            className={mergeClassNames(
              "min-h-11 cursor-pointer rounded-lg border border-border-strong bg-bg-raised px-3 text-agent font-medium text-text-primary hover:bg-bg-raised-hover disabled:opacity-50",
              FOCUS_RING,
            )}
          >
            {t(locale, "ask_page.forward_liaison")}
          </button>
        </div>
      ) : null}
    </div>
  );
}

function CheckNotice(props: { readonly locale: Locale; readonly check: NonNullable<AskItemView["check"]> }): ReactElement {
  const { locale, check } = props;
  const isChecking = check.notFoundAt === null;
  const notFoundText = check.notFoundText;
  return (
    <div role="status" className="flex min-w-0 flex-col gap-0.5 rounded-lg border border-accent-border bg-accent-bg px-3 py-2">
      <p className="m-0 text-subhead font-medium text-text-primary">
        {isChecking
          ? t(locale, "ask_page.checking_conversation")
          : notFoundText !== undefined && notFoundText !== null && notFoundText.length > 0
            ? t(locale, "work_overview.verbatim", { text: notFoundText })
            : t(locale, "ask_page.checking_not_found")}
      </p>
      {isChecking ? (
        <p className="m-0 text-caption leading-compact text-text-secondary">{t(locale, "ask_page.checking_conversation_body")}</p>
      ) : null}
    </div>
  );
}

function OptionButton(props: {
  readonly locale: Locale;
  readonly option: OrderedOption;
  readonly isConfirming: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}): ReactElement {
  const { locale, option, isConfirming, disabled, onPress, onConfirm, onCancel } = props;
  const riskLabels = formatOptionRisks(locale, option.effect);
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <button
        type="button"
        disabled={disabled}
        onClick={isConfirming ? onConfirm : onPress}
        className={mergeClassNames(
          "flex min-h-11 min-w-0 flex-1 cursor-pointer flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left text-agent transition-colors disabled:opacity-50",
          isConfirming
            ? "border-warning-border bg-status-waiting-bg font-semibold text-status-waiting-fg"
            : option.isRecommended
              ? "border-accent-border bg-accent-bg text-text-primary hover:bg-accent-bg-hover"
              : "border-border-subtle bg-bg-subtle text-text-primary hover:bg-bg-raised",
          FOCUS_RING,
        )}
      >
        <span className="min-w-0 break-words">
          {isConfirming ? <span>{t(locale, "ask_page.confirm_option")}</span> : null}
          {t(locale, "work_overview.verbatim", { text: option.text })}
        </span>
        <span className="flex shrink-0 flex-wrap items-center gap-1">
          {option.isRecommended ? (
            <span className="rounded-md bg-bg-raised px-2 py-0.5 text-compact font-medium text-accent">
              {t(locale, "questions.ask_recommended_badge")}
            </span>
          ) : null}
          {riskLabels.map((risk) => (
            <span key={risk} className="rounded-md bg-warning-badge-bg px-2 py-0.5 text-compact font-medium text-status-waiting-fg">
              {risk}
            </span>
          ))}
        </span>
      </button>
      {isConfirming ? (
        <button
          type="button"
          onClick={onCancel}
          className={mergeClassNames(
            "min-h-11 shrink-0 cursor-pointer rounded-lg border border-border-subtle bg-bg-subtle px-3 text-caption text-text-secondary hover:bg-bg-raised",
            FOCUS_RING,
          )}
        >
          {t(locale, "ask_page.cancel")}
        </button>
      ) : null}
    </div>
  );
}

export function AskPageCard(props: AskPageCardProps): ReactElement {
  const { locale, item, serverNowMs, isSubmitting, onPickAnswer, onUndo, onCheck } = props;
  const [confirmingText, setConfirmingText] = useState<string | null>(null);
  const [trackedVersion, setTrackedVersion] = useState<number>(item.version);
  const [showReport, setShowReport] = useState(false);

  if (item.version !== trackedVersion) {
    setTrackedVersion(item.version);
    setConfirmingText(null);
  }

  if (item.delivered !== undefined) {
    return <DeliveredRow locale={locale} item={item} />;
  }

  if (item.pending !== undefined) {
    return <PendingRow locale={locale} item={item} serverNowMs={serverNowMs} disabled={isSubmitting} onUndo={onUndo} />;
  }

  const orderedOptions = orderAskOptions(item);
  const impactLabel = item.needs === "act" ? t(locale, "ask_page.impact_not_done") : t(locale, "ask_page.impact_unanswered");
  const isAct = item.needs === "act";

  const handleOptionPress = (option: OrderedOption): void => {
    if (optionNeedsConfirm(option.effect)) {
      setConfirmingText(option.text);
      return;
    }
    setConfirmingText(null);
    onPickAnswer(option.text);
  };

  return (
    <article
      data-testid="ask-card"
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-border-subtle bg-bg-surface p-3"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <CardMeta locale={locale} item={item} serverNowMs={serverNowMs} />
        <p className="m-0 text-body font-medium leading-compact text-text-primary break-words">
          {t(locale, "work_overview.verbatim", { text: item.question })}
        </p>
        {item.ifUndecided === undefined || item.ifUndecided.length === 0 ? null : (
          <p className="m-0 text-caption leading-compact text-text-secondary break-words">
            <span>{impactLabel}</span>
            <span>{t(locale, "work_overview.verbatim", { text: item.ifUndecided })}</span>
          </p>
        )}
      </div>

      {item.steps === undefined || item.steps.length === 0 ? null : (
        <ol className="m-0 flex list-decimal flex-col gap-1 pl-6 text-subhead leading-compact text-text-secondary">
          {item.steps.map((step, index) => (
            <li key={`${String(index)}:${step}`} className="break-words">{t(locale, "work_overview.verbatim", { text: step })}</li>
          ))}
        </ol>
      )}

      {item.unsent === undefined ? null : (
        <UnsentNotice
          locale={locale}
          unsent={item.unsent}
          disabled={isSubmitting}
          onRetry={() => {
            setConfirmingText(null);
            onPickAnswer(item.unsent?.text ?? "");
          }}
          onForward={() => {
            setConfirmingText(null);
            onPickAnswer(item.unsent?.text ?? "", true);
          }}
        />
      )}

      {item.check === undefined ? null : <CheckNotice locale={locale} check={item.check} />}

      {isAct ? (
        <div className="flex min-w-0 flex-col gap-2">
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={isSubmitting}
              onClick={() => {
                setConfirmingText(null);
                onPickAnswer(t(locale, "ask_page.mark_done"));
              }}
              className={mergeClassNames(
                "min-h-11 flex-1 cursor-pointer rounded-lg border border-accent-border bg-accent-bg px-4 text-agent font-medium text-text-primary hover:bg-accent-bg-hover disabled:opacity-50",
                FOCUS_RING,
              )}
            >
              {t(locale, "ask_page.mark_done")}
            </button>
            <button
              type="button"
              disabled={isSubmitting}
              onClick={() => {
                setConfirmingText(null);
                setShowReport((prev) => !prev);
              }}
              className={mergeClassNames(
                "min-h-11 shrink-0 cursor-pointer rounded-lg border border-border-subtle bg-bg-subtle px-4 text-agent text-text-secondary hover:bg-bg-raised disabled:opacity-50",
                FOCUS_RING,
              )}
            >
              {t(locale, "ask_page.report")}
            </button>
          </div>
          {showReport ? (
            <AskPageOther
              locale={locale}
              placeholder={t(locale, "ask_page.report_placeholder")}
              ariaLabel={t(locale, "ask_page.report")}
              submitLabel={t(locale, "questions.ask_submit_button")}
              disabled={isSubmitting}
              onSubmit={(text) => {
                setConfirmingText(null);
                setShowReport(false);
                onPickAnswer(`${t(locale, "ask_page.report_prefix")}${text}`);
              }}
            />
          ) : null}
        </div>
      ) : (
        <div className="flex min-w-0 flex-col gap-2">
          {orderedOptions.map((option, index) => (
            <OptionButton
              key={`${String(index)}:${option.text}`}
              locale={locale}
              option={option}
              isConfirming={confirmingText === option.text}
              disabled={isSubmitting}
              onPress={() => { handleOptionPress(option); }}
              onConfirm={() => {
                setConfirmingText(null);
                onPickAnswer(option.text);
              }}
              onCancel={() => { setConfirmingText(null); }}
            />
          ))}
          <AskPageOther
            locale={locale}
            placeholder={t(locale, "questions.ask_other_placeholder")}
            ariaLabel={t(locale, "questions.ask_other_input_aria")}
            submitLabel={t(locale, "questions.ask_submit_button")}
            disabled={isSubmitting}
            onSubmit={(text) => {
              setConfirmingText(null);
              onPickAnswer(text);
            }}
          />
          <div className="flex justify-end">
            <button
              type="button"
              disabled={isSubmitting}
              onClick={() => {
                setConfirmingText(null);
                onCheck();
              }}
              className={mergeClassNames(
                "min-h-11 cursor-pointer rounded-lg border-0 bg-transparent px-3 text-caption font-medium text-text-secondary hover:bg-bg-subtle hover:text-text-primary disabled:opacity-50",
                FOCUS_RING,
              )}
            >
              {t(locale, "ask_page.mark_answered")}
            </button>
          </div>
        </div>
      )}
    </article>
  );
}
