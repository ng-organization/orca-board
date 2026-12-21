import type { ProjectId } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { useEffect, useMemo, type ReactElement } from "react";
import { formatBoardApiError } from "../../agents/state/labels.ts";
import { useOfflineNoticeShowsTailscaleHint } from "../../shared/shell/tailscale-hint-context.ts";
import type {
  BoardApiClientBundle,
  BoardApiErrorCode,
  InternalErrorDetail,
} from "../../shared/api/api-client.ts";
import { DetailedErrorAlert } from "../../shared/errors/DetailedErrorAlert.tsx";
import { CiProjectCard } from "./CiProjectCard.tsx";
import { CiRunnersSection } from "./CiRunnersSection.tsx";
import {
  GH_ACTION_BUTTON_CLASS,
  aggregateCiRunners,
  computeCiHeaderCounts,
  type CiHeaderCounts,
} from "./ci-labels.ts";
import { useCiList, type CiListState } from "./use-ci-list.ts";

export interface SidebarCiPageProps {
  readonly locale: Locale;
  readonly selectedProjectId: ProjectId | null;
  readonly projectFilter: ReactElement;
  readonly apiBundle: BoardApiClientBundle;
  readonly referenceNowMs: number;
  readonly onHeaderCountsChange?: (counts: CiHeaderCounts | null) => void;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

function SidebarCiErrorAlert(props: {
  readonly locale: Locale;
  readonly errorCode: BoardApiErrorCode;
  readonly errorDetail: InternalErrorDetail | null;
  readonly isRefreshing: boolean;
  readonly onRetry: () => void;
}): ReactElement {
  const suppressTailscaleHint = useOfflineNoticeShowsTailscaleHint();
  const retryBtn = (
    <button
      type="button"
      className={GH_ACTION_BUTTON_CLASS}
      disabled={props.isRefreshing}
      onClick={props.onRetry}
    >
      {t(props.locale, "board.ci_retry")}
    </button>
  );
  if (props.errorCode === "INTERNAL_ERROR" && props.errorDetail !== null) {
    return <DetailedErrorAlert locale={props.locale} detail={props.errorDetail} variant="card" trailingAction={retryBtn} />;
  }
  return (
    <div
      role="alert"
      className="flex w-full max-w-full min-w-0 flex-col items-start gap-2 rounded-xl border border-danger-border bg-danger-bg px-3 py-3"
    >
      <p className="m-0 min-w-0 text-agent leading-body wrap-anywhere text-danger-fg">
        {formatBoardApiError(props.locale, props.errorCode, { suppressTailscaleHint })}
      </p>
      {retryBtn}
    </div>
  );
}

function SidebarCiBody(props: {
  readonly locale: Locale;
  readonly state: CiListState;
  readonly referenceNowMs: number;
  readonly onRetry: () => void;
}): ReactElement {
  const { locale, state, referenceNowMs, onRetry } = props;

  if (state.status === "loading") {
    return (
      <p
        role="status"
        className="m-0 rounded-xl bg-bg-subtle px-3 py-3 text-agent leading-body text-text-muted"
      >
        {t(locale, "board.ci_loading")}
      </p>
    );
  }

  if (state.status === "error") {
    return (
      <SidebarCiErrorAlert
        locale={locale}
        errorCode={state.errorCode}
        errorDetail={state.errorDetail}
        isRefreshing={state.isRefreshing}
        onRetry={onRetry}
      />
    );
  }

  if (state.projects.length === 0) {
    return (
      <p className="m-0 px-1 py-3 text-body leading-body text-text-muted">
        {t(locale, "board.ci_no_github_projects")}
      </p>
    );
  }

  const aggregatedRunners = aggregateCiRunners(state.projects);

  return (
    <div className="flex w-full max-w-full min-w-0 flex-col gap-3">
      {state.projects.map((project) => (
        <CiProjectCard
          key={project.projectId}
          locale={locale}
          project={project}
          referenceNowMs={referenceNowMs}
          isRefreshing={state.isRefreshing}
          onRetry={onRetry}
        />
      ))}
      <CiRunnersSection locale={locale} runners={aggregatedRunners} />
    </div>
  );
}

/** Main-stage CI view showing GitHub Actions runs per project and aggregated self-hosted runners. */
export function SidebarCiPage(props: SidebarCiPageProps): ReactElement {
  const { state, refresh } = useCiList({
    apiBundle: props.apiBundle,
    selectedProjectId: props.selectedProjectId,
    onUnauthorized: props.onUnauthorized,
    onVersionMismatch: props.onVersionMismatch,
  });

  const counts = useMemo(
    () => (state.status === "ready" ? computeCiHeaderCounts(state.projects) : null),
    [state],
  );
  const projectCount = counts?.projectCount ?? null;
  const runnerCount = counts?.runnerCount ?? null;
  const onHeaderCountsChange = props.onHeaderCountsChange;

  useEffect(() => {
    if (onHeaderCountsChange === undefined) return;
    onHeaderCountsChange(
      projectCount !== null && runnerCount !== null
        ? { projectCount, runnerCount }
        : null,
    );
  }, [onHeaderCountsChange, projectCount, runnerCount]);

  const isBusy = state.status === "loading" || state.isRefreshing;

  return (
    <section
      data-testid="sidebar-ci-page"
      className="box-border flex w-full max-w-full min-w-0 flex-col gap-3 px-3 pt-3 pb-4"
    >
      <div className="flex w-full max-w-full min-w-0 items-center gap-2">
        <div className="min-w-0 flex-1">{props.projectFilter}</div>
        <button
          type="button"
          className={GH_ACTION_BUTTON_CLASS}
          disabled={isBusy}
          onClick={refresh}
        >
          {t(props.locale, "board.ci_refresh")}
        </button>
      </div>
      <SidebarCiBody
        locale={props.locale}
        state={state}
        referenceNowMs={props.referenceNowMs}
        onRetry={refresh}
      />
    </section>
  );
}
