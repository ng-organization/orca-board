import { t, type Locale } from "@orca-board/i18n";
import { useMemo, type ReactElement } from "react";
import type { BoardConnectionState } from "../agents/state/board-store.ts";
import { getErrorMessageKey, type BoardApiClientBundle } from "../shared/api/api-client.ts";
import { AskPage } from "./AskPage.tsx";
import { createAskPageApiFromBundle, useAskPage, type AskPageApi } from "./use-ask-page.ts";

export interface AskPageConnectedProps {
  readonly locale: Locale;
  readonly apiBundle?: BoardApiClientBundle;
  readonly api?: AskPageApi;
  readonly inboxSyncTrigger?: number | undefined;
  readonly connectionState?: BoardConnectionState | undefined;
  readonly approvalsCount: number;
  readonly agentNames?: Readonly<Record<string, string>> | undefined;
  readonly onOpenApprovals: () => void;
  readonly onUnauthorized?: () => void;
  readonly onVersionMismatch?: () => void;
  readonly subscribeInboxChanged?: (listener: () => void) => () => void;
}

export function AskPageConnected(props: AskPageConnectedProps): ReactElement {
  const {
    locale,
    apiBundle,
    api,
    inboxSyncTrigger,
    connectionState,
    approvalsCount,
    agentNames,
    onOpenApprovals,
    onUnauthorized,
    onVersionMismatch,
    subscribeInboxChanged,
  } = props;
  const resolvedApi = useMemo<AskPageApi>(() => {
    if (api !== undefined) return api;
    if (apiBundle !== undefined) return createAskPageApiFromBundle(apiBundle);
    throw new Error("AskPageConnected requires either api or apiBundle");
  }, [api, apiBundle]);

  const controller = useAskPage({
    api: resolvedApi,
    ...(inboxSyncTrigger !== undefined ? { inboxSyncTrigger } : {}),
    ...(connectionState !== undefined ? { connectionState } : {}),
    ...(subscribeInboxChanged !== undefined ? { subscribeInboxChanged } : {}),
    ...(onUnauthorized !== undefined ? { onUnauthorized } : {}),
    ...(onVersionMismatch !== undefined ? { onVersionMismatch } : {}),
  });

  if (controller.loadStatus === "loading") {
    return (
      <div className="box-border flex w-full max-w-full min-w-0 flex-col gap-3 p-2 pb-6 md:p-3">
        <h1 className="m-0 px-1 text-project font-semibold text-text-primary">
          {t(locale, "board.issues_group_waiting_on_owner")}
        </h1>
        <p role="status" className="m-0 rounded-xl border border-border-subtle bg-bg-surface px-4 py-6 text-center text-body text-text-secondary">
          {t(locale, "conversation.loading_full_content")}
        </p>
      </div>
    );
  }

  if (controller.loadStatus === "error") {
    const errorKey = getErrorMessageKey(controller.loadError ?? "INTERNAL_ERROR");
    return (
      <div className="box-border flex w-full max-w-full min-w-0 flex-col gap-3 p-2 pb-6 md:p-3">
        <h1 className="m-0 px-1 text-project font-semibold text-text-primary">
          {t(locale, "board.issues_group_waiting_on_owner")}
        </h1>
        <div role="alert" className="flex flex-col items-start gap-3 rounded-xl border border-danger-border bg-danger-bg px-4 py-4">
          <p className="m-0 text-body text-danger-fg">{t(locale, errorKey)}</p>
          <button
            type="button"
            onClick={controller.refresh}
            className="min-h-11 cursor-pointer rounded-lg border border-danger-border bg-bg-surface px-4 text-agent font-medium text-text-primary hover:bg-bg-raised focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
          >
            {t(locale, "work_overview.retry")}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex w-full max-w-full min-w-0 flex-col">
      {controller.loadError !== null ? (
        <div role="alert" className="mx-2 mt-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-danger-border bg-danger-bg px-3 py-2 md:mx-3 md:mt-3">
          <span className="text-subhead text-danger-fg">{t(locale, getErrorMessageKey(controller.loadError))}</span>
          <button
            type="button"
            onClick={controller.refresh}
            className="min-h-11 shrink-0 cursor-pointer rounded-lg border border-danger-border bg-bg-surface px-3 text-agent font-medium text-text-primary hover:bg-bg-raised focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
          >
            {t(locale, "work_overview.retry")}
          </button>
        </div>
      ) : null}
      <AskPage
        locale={locale}
        serverNow={controller.serverNow}
        items={controller.items}
        unreadable={controller.unreadable}
        approvalsCount={approvalsCount}
        agentNames={agentNames}
        onAnswer={controller.answer}
        onUndo={controller.undo}
        onCheck={controller.check}
        onOpenApprovals={onOpenApprovals}
      />
    </div>
  );
}
