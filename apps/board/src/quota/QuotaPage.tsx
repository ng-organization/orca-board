import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { formatBoardApiError } from "../agents/state/labels.ts";
import type { InternalErrorDetail } from "../shared/api/api-client.ts";
import { DetailedErrorAlert } from "../shared/errors/DetailedErrorAlert.tsx";
import { useOfflineNoticeShowsTailscaleHint } from "../shared/shell/tailscale-hint-context.ts";
import { QuotaProviderCard } from "./QuotaProviderCard.tsx";
import { formatQuotaStaleBanner } from "./quota-labels.ts";
import type { QuotaListState } from "./use-quota-list.ts";

export interface QuotaPageProps {
  readonly locale: Locale;
  readonly state: QuotaListState;
  readonly referenceNowMs: number;
  readonly onRetry: () => void;
}

function QuotaLoadingSkeleton(props: { readonly locale: Locale }): ReactElement {
  return (
    <div role="status" aria-label={t(props.locale, "quota.loading")} className="flex flex-col gap-3">
      {[0, 1].map((idx) => (
        <div key={idx} className="flex animate-pulse flex-col gap-3 rounded-xl bg-bg-surface p-3">
          <div className="h-4 w-28 rounded-md bg-bg-raised" />
          <div className="flex flex-col gap-2">
            <div className="h-3 w-2/3 rounded-md bg-bg-raised" />
            <div className="grid grid-cols-2 gap-3">
              <div className="h-2 w-full rounded-full bg-bg-raised" />
              <div className="h-2 w-full rounded-full bg-bg-raised" />
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

function QuotaErrorAlert(props: {
  readonly locale: Locale;
  readonly errorCode: Parameters<typeof formatBoardApiError>[1];
  readonly errorDetail?: InternalErrorDetail | null | undefined;
  readonly isRefreshing: boolean;
  readonly onRetry: () => void;
}): ReactElement {
  const suppressTailscaleHint = useOfflineNoticeShowsTailscaleHint();
  const retryBtn = (
    <button
      type="button"
      disabled={props.isRefreshing}
      onClick={props.onRetry}
      className="inline-flex min-h-9 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-border-strong bg-bg-raised px-3 text-caption leading-tight font-medium whitespace-nowrap text-text-primary hover:bg-bg-raised-hover disabled:cursor-not-allowed disabled:opacity-50"
    >
      {t(props.locale, "quota.retry")}
    </button>
  );
  if (props.errorCode === "INTERNAL_ERROR" && props.errorDetail !== undefined && props.errorDetail !== null) {
    return <DetailedErrorAlert locale={props.locale} detail={props.errorDetail} variant="card" trailingAction={retryBtn} />;
  }
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-danger-border bg-danger-bg px-3 py-2"
    >
      <p className="m-0 min-w-0 flex-1 text-caption leading-body wrap-anywhere text-danger-fg">
        {formatBoardApiError(props.locale, props.errorCode, { suppressTailscaleHint })}
      </p>
      {retryBtn}
    </div>
  );
}

function QuotaReadyBody(props: {
  readonly locale: Locale;
  readonly state: Extract<QuotaListState, { readonly status: "ready" }>;
  readonly referenceNowMs: number;
}): ReactElement {
  const { locale, state, referenceNowMs } = props;
  const suppressTailscaleHint = useOfflineNoticeShowsTailscaleHint();
  const staleGroups = state.data.providers.filter((group) => group.stale === true);

  return (
    <>
      {staleGroups.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          {staleGroups.map((group) => (
            <div
              key={group.provider}
              role="status"
              data-testid={`quota-stale-banner-${group.provider}`}
              className="rounded-lg border border-warning-border bg-status-waiting-bg px-3 py-2 text-caption leading-body text-status-waiting-fg"
            >
              {formatQuotaStaleBanner(locale, group)}
            </div>
          ))}
        </div>
      ) : null}

      {state.refreshError !== null ? (
        state.refreshError === "INTERNAL_ERROR" && state.refreshErrorDetail !== undefined && state.refreshErrorDetail !== null ? (
          <DetailedErrorAlert locale={locale} detail={state.refreshErrorDetail} variant="inline" />
        ) : (
          <div
            role="status"
            className="rounded-lg border border-warning-border bg-status-waiting-bg px-3 py-2 text-caption leading-body text-status-waiting-fg"
          >
            {formatBoardApiError(locale, state.refreshError, { suppressTailscaleHint })}
          </div>
        )
      ) : null}

      {state.data.providers.length === 0 ? (
        <p className="m-0 px-1 py-3 text-body leading-body text-text-muted">
          {t(locale, "quota.empty")}
        </p>
      ) : (
        <div className="flex w-full min-w-0 flex-col gap-3">
          {state.data.providers.map((group) => (
            <QuotaProviderCard
              key={group.provider}
              locale={locale}
              group={group}
              referenceNowMs={referenceNowMs}
            />
          ))}
        </div>
      )}
    </>
  );
}

export function QuotaPage(props: QuotaPageProps): ReactElement {
  const { locale, state, referenceNowMs, onRetry } = props;

  return (
    <div
      data-testid="quota-page"
      className="box-border flex w-full max-w-full min-w-0 flex-col gap-3 px-3 pt-3 pb-4"
    >
      {state.status === "loading" ? <QuotaLoadingSkeleton locale={locale} /> : null}
      {state.status === "error" ? (
        <QuotaErrorAlert
          locale={locale}
          errorCode={state.errorCode}
          errorDetail={state.errorDetail}
          isRefreshing={state.isRefreshing}
          onRetry={onRetry}
        />
      ) : null}
      {state.status === "ready" ? (
        <QuotaReadyBody locale={locale} state={state} referenceNowMs={referenceNowMs} />
      ) : null}
    </div>
  );
}
