import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { useEffect, useRef, useState, type ReactElement } from "react";
import {
  COLLAPSE_GUARD_MS,
  askItemKey,
  type AskAnswerInput,
  type AskItemView,
  type AskPageProps,
} from "./ask-page-view.ts";
import { AskPageCard } from "./AskPageCard.tsx";

export type { AskAnswerInput, AskEntryRef, AskItemView, AskPageProps, OptionEffect } from "./ask-page-view.ts";

function useServerNowMs(serverNow: string): number {
  const baseMs = Date.parse(serverNow);
  const [elapsedState, setElapsedState] = useState<{ readonly serverNow: string; readonly elapsedMs: number }>({
    serverNow,
    elapsedMs: 0,
  });

  useEffect(() => {
    const timer = setInterval(() => {
      setElapsedState((previous) =>
        previous.serverNow === serverNow
          ? { serverNow, elapsedMs: previous.elapsedMs + 1_000 }
          : { serverNow, elapsedMs: 1_000 },
      );
    }, 1_000);
    return () => { clearInterval(timer); };
  }, [serverNow]);

  const elapsedMs = elapsedState.serverNow === serverNow ? elapsedState.elapsedMs : 0;
  return baseMs + elapsedMs;
}

function AskSection(props: {
  readonly locale: Locale;
  readonly heading: LocalizedText;
  readonly items: readonly AskItemView[];
  readonly serverNowMs: number;
  readonly inFlightKeys: ReadonlySet<string>;
  readonly onPickAnswer: (item: AskItemView, text: string, toLiaison?: boolean) => void;
  readonly onUndo: (item: AskItemView) => void;
  readonly onCheck: (item: AskItemView) => void;
}): ReactElement {
  const { locale, heading, items, serverNowMs, inFlightKeys, onPickAnswer, onUndo, onCheck } = props;
  return (
    <section className="flex min-w-0 flex-col gap-2">
      <h2 className="m-0 flex items-center gap-2 px-1 text-project font-semibold text-text-primary">
        <span>{heading}</span>
        <span className="text-caption font-medium text-text-muted tabular-nums">
          {t(locale, "work_overview.count", { count: items.length })}
        </span>
      </h2>
      {items.map((item) => {
        const key = askItemKey(item);
        return (
          <AskPageCard
            key={key}
            locale={locale}
            item={item}
            serverNowMs={serverNowMs}
            isSubmitting={inFlightKeys.has(key)}
            onPickAnswer={(text, toLiaison) => { onPickAnswer(item, text, toLiaison); }}
            onUndo={() => { onUndo(item); }}
            onCheck={() => { onCheck(item); }}
          />
        );
      })}
    </section>
  );
}

/** 「等你定」页组件：靠传入的数据渲染「要回答」「要操作」两段并处理点击防连点与倒计时。 */
export function AskPage(props: AskPageProps): ReactElement {
  const { locale, serverNow, items, unreadable, approvalsCount, onAnswer, onUndo, onCheck, onOpenApprovals } = props;
  const serverNowMs = useServerNowMs(serverNow);
  const guardUntilRef = useRef(0);
  const inFlightRef = useRef<Set<string>>(new Set());
  const [inFlightKeys, setInFlightKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [actionFailed, setActionFailed] = useState(false);

  const decideItems = items.filter((item) => item.needs === "decide");
  const actItems = items.filter((item) => item.needs === "act");
  const isEmpty = items.length === 0 && unreadable.length === 0;

  const updateInFlight = (key: string, active: boolean): void => {
    if (active) inFlightRef.current.add(key);
    else inFlightRef.current.delete(key);
    setInFlightKeys(new Set(inFlightRef.current));
  };

  const handleActionFailure = (action: "answer" | "undo" | "check", entryId: string, error: unknown): void => {
    setActionFailed(true);
    console.warn("ask_page_action_failed", { action, entryId, error });
  };

  const handlePickAnswer = (item: AskItemView, text: string, toLiaison?: boolean): void => {
    const key = askItemKey(item);
    const now = Date.now();
    if (now < guardUntilRef.current || inFlightRef.current.has(key)) return;
    guardUntilRef.current = now + COLLAPSE_GUARD_MS;
    updateInFlight(key, true);
    setActionFailed(false);

    const payload: AskAnswerInput = toLiaison === true
      ? { groupId: item.groupId, entryId: item.entryId, version: item.version, text, toLiaison: true }
      : { groupId: item.groupId, entryId: item.entryId, version: item.version, text };

    onAnswer(payload)
      .catch((error: unknown) => { handleActionFailure("answer", item.entryId, error); })
      .finally(() => { updateInFlight(key, false); });
  };

  const handleUndo = (item: AskItemView): void => {
    setActionFailed(false);
    onUndo({ groupId: item.groupId, entryId: item.entryId })
      .catch((error: unknown) => { handleActionFailure("undo", item.entryId, error); });
  };

  const handleCheck = (item: AskItemView): void => {
    setActionFailed(false);
    onCheck({ groupId: item.groupId, entryId: item.entryId })
      .catch((error: unknown) => { handleActionFailure("check", item.entryId, error); });
  };

  return (
    <div className="box-border flex w-full max-w-full min-w-0 flex-col gap-3 p-2 pb-6 md:p-3">
      <h1 className="m-0 px-1 text-project font-semibold text-text-primary">
        {t(locale, "board.issues_group_waiting_on_owner")}
      </h1>

      {actionFailed ? (
        <p role="alert" className="m-0 rounded-xl border border-danger-border bg-danger-bg px-3 py-2 text-subhead text-danger-fg">
          {t(locale, "conversation.delivery_failed")}
        </p>
      ) : null}

      {unreadable.length > 0 ? (
        <p
          role="alert"
          className="m-0 rounded-xl border border-danger-border bg-danger-bg px-3 py-2 text-subhead text-danger-fg"
        >
          {t(locale, "ask_page.unreadable_notice", { count: unreadable.length })}
        </p>
      ) : null}

      {isEmpty ? (
        <div className="flex flex-col gap-1 rounded-xl border border-border-subtle bg-bg-surface px-4 py-6 text-center">
          <p className="m-0 text-body font-medium text-text-primary">{t(locale, "ask_page.empty_title")}</p>
          <p className="m-0 text-caption text-text-muted">{t(locale, "ask_page.empty_body")}</p>
        </div>
      ) : (
        <div className="flex min-w-0 flex-col gap-4 lg:grid lg:grid-cols-2 lg:items-start lg:gap-4">
          <AskSection
            locale={locale}
            heading={t(locale, "ask_page.tab_answer")}
            items={decideItems}
            serverNowMs={serverNowMs}
            inFlightKeys={inFlightKeys}
            onPickAnswer={handlePickAnswer}
            onUndo={handleUndo}
            onCheck={handleCheck}
          />
          <AskSection
            locale={locale}
            heading={t(locale, "ask_page.tab_action")}
            items={actItems}
            serverNowMs={serverNowMs}
            inFlightKeys={inFlightKeys}
            onPickAnswer={handlePickAnswer}
            onUndo={handleUndo}
            onCheck={handleCheck}
          />
        </div>
      )}

      {approvalsCount > 0 ? (
        <footer className="pt-1">
          <button
            type="button"
            onClick={onOpenApprovals}
            className="min-h-11 w-full cursor-pointer rounded-xl border border-border-subtle bg-bg-surface px-4 text-left text-agent font-medium text-status-waiting-fg hover:bg-bg-raised focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
          >
            {t(locale, "ask_page.approvals_elsewhere", { count: approvalsCount })}
          </button>
        </footer>
      ) : null}
    </div>
  );
}
