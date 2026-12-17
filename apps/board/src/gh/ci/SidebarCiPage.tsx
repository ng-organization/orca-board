import type { ProjectId } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { formatBoardApiError } from "../../agents/state/labels.ts";
import type { BoardApiClientBundle } from "../../shared/api/api-client.ts";
import { CiProjectCard } from "./CiProjectCard.tsx";
import { useCiList, type CiListState } from "./use-ci-list.ts";

export interface SidebarCiPageProps {
  readonly locale: Locale;
  readonly selectedProjectId: ProjectId | null;
  readonly projectFilter: ReactElement;
  readonly apiBundle: BoardApiClientBundle;
  readonly referenceNowMs: number;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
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
      <p className="ci-state-note" role="status">
        {t(locale, "board.ci_loading")}
      </p>
    );
  }

  if (state.status === "error") {
    return (
      <div className="ci-page-error" role="alert">
        <p className="ci-inline-error">
          {formatBoardApiError(locale, state.errorCode)}
        </p>
        <button
          type="button"
          className="ci-action-button"
          disabled={state.isRefreshing}
          onClick={onRetry}
        >
          {t(locale, "board.ci_retry")}
        </button>
      </div>
    );
  }

  if (state.projects.length === 0) {
    return (
      <p className="ci-state-note">{t(locale, "board.ci_no_github_projects")}</p>
    );
  }

  return (
    <div className="ci-project-list">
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
    </div>
  );
}

/** Left-sidebar CI tab showing GitHub Actions runs and self-hosted runners. */
export function SidebarCiPage(props: SidebarCiPageProps): ReactElement {
  const { state, refresh } = useCiList({
    apiBundle: props.apiBundle,
    selectedProjectId: props.selectedProjectId,
    onUnauthorized: props.onUnauthorized,
    onVersionMismatch: props.onVersionMismatch,
  });

  const isBusy = state.status === "loading" || state.isRefreshing;

  return (
    <section
      className="sidebar-ci-page"
      data-testid="sidebar-ci-page"
    >
      <div className="ci-toolbar">
        <div className="ci-toolbar-filter">{props.projectFilter}</div>
        <button
          type="button"
          className="ci-action-button ci-refresh-button"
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
