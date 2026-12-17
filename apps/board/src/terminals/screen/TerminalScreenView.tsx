import type { PlainTerminalSummary, TerminalId } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { useMemo, useRef, type ReactElement } from "react";
import type { BoardApiClientBundle } from "../../shared/api/api-client.ts";
import { TerminalLabelTags } from "../tree/TerminalTreeParts.tsx";
import {
  createOrpcTerminalScreenStreamAdapter,
  type TerminalScreenStreamAdapter,
} from "./terminal-screen-stream.ts";
import {
  useLiveTerminalStream,
  type ScreenDimensions,
} from "./use-live-terminal-stream.ts";

export interface TerminalScreenViewProps {
  readonly locale: Locale;
  readonly apiBundle: BoardApiClientBundle;
  readonly terminalScreenStreamAdapter?: TerminalScreenStreamAdapter;
  readonly terminalId: TerminalId;
  readonly titleText: LocalizedText;
  readonly roleLabel?: string | null;
  readonly groupLabel?: string | null;
  readonly subtitleCommand?: string | null;
  readonly noticeBanner?: LocalizedText | null;
  readonly exited?: boolean;
  readonly embedded?: boolean;
  readonly onBack?: () => void;
  readonly backLabel?: LocalizedText;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

function TerminalDimensionsLabel(props: {
  readonly locale: Locale;
  readonly dimensions: ScreenDimensions | null;
}): ReactElement | null {
  if (props.dimensions === null) return null;
  return (
    <span className="terminal-dimensions">
      {t(props.locale, "conversation.terminal_dimensions", {
        cols: props.dimensions.cols,
        rows: props.dimensions.rows,
      })}
    </span>
  );
}

function TerminalHeaderBar(props: {
  readonly locale: Locale;
  readonly titleText: LocalizedText;
  readonly roleLabel: string | null;
  readonly groupLabel: string | null;
  readonly subtitleCommand: string | null;
  readonly embedded: boolean;
  readonly dimensions: ScreenDimensions | null;
  readonly onBack: (() => void) | undefined;
  readonly backLabel: LocalizedText | undefined;
}): ReactElement {
  if (props.embedded) {
    return (
      <div className="terminal-embedded-bar">
        <span className="readonly-pill">
          {t(props.locale, "conversation.terminal_readonly_badge")}
        </span>
        <TerminalDimensionsLabel locale={props.locale} dimensions={props.dimensions} />
      </div>
    );
  }
  return (
    <header className="detail-header">
      <div className="detail-header-left">
        {props.onBack !== undefined ? (
          <button
            type="button" className="detail-back-button"
            data-testid="detail-back-button" onClick={props.onBack}
          >
            {props.backLabel ?? t(props.locale, "board.back_to_list")}
          </button>
        ) : null}
        <h2 className="detail-title">{props.titleText}</h2>
        <TerminalLabelTags locale={props.locale} roleLabel={props.roleLabel} groupLabel={props.groupLabel} full />
        {props.subtitleCommand !== null ? (
          <code className="plain-terminal-command">
            {t(props.locale, "board.plain_terminal_command", { command: props.subtitleCommand })}
          </code>
        ) : null}
        <span className="readonly-pill">{t(props.locale, "conversation.terminal_readonly_badge")}</span>
      </div>
      <div className="detail-header-right">
        <TerminalDimensionsLabel locale={props.locale} dimensions={props.dimensions} />
      </div>
    </header>
  );
}

function TerminalNotices(props: {
  readonly locale: Locale;
  readonly noticeBanner: LocalizedText | null;
  readonly ended: boolean;
  readonly reconnecting: boolean;
}): ReactElement {
  return (
    <>
      {props.noticeBanner !== null ? (
        <div className="detail-notice detail-notice--info" role="status">
          {props.noticeBanner}
        </div>
      ) : null}
      {props.ended ? (
        <div
          className="detail-notice detail-notice--warning"
          data-testid="terminal-ended-mark"
          role="status"
        >
          {t(props.locale, "conversation.terminal_exited")}
        </div>
      ) : null}
      {!props.ended && props.reconnecting ? (
        <div className="detail-notice detail-notice--info" role="status">
          {t(props.locale, "conversation.terminal_reconnecting")}
        </div>
      ) : null}
    </>
  );
}

export function TerminalScreenView(
  props: TerminalScreenViewProps,
): ReactElement {
  const embedded = props.embedded === true;
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const defaultAdapter = useMemo(
    () => createOrpcTerminalScreenStreamAdapter(props.apiBundle.client),
    [props.apiBundle.client],
  );
  const adapter = props.terminalScreenStreamAdapter ?? defaultAdapter;
  const streamState = useLiveTerminalStream({
    bodyRef,
    containerRef,
    terminalId: props.terminalId,
    adapter,
    onUnauthorized: props.onUnauthorized,
    onVersionMismatch: props.onVersionMismatch,
  });
  const isEnded = streamState.ended || props.exited === true;

  return (
    <section
      className={`terminal-screen-view${embedded ? " terminal-screen-view--embedded" : ""}`}
      data-testid="terminal-screen-view"
    >
      <TerminalHeaderBar
        locale={props.locale}
        titleText={props.titleText}
        roleLabel={props.roleLabel ?? null}
        groupLabel={props.groupLabel ?? null}
        subtitleCommand={props.subtitleCommand ?? null}
        embedded={embedded}
        dimensions={streamState.dimensions}
        onBack={props.onBack}
        backLabel={props.backLabel}
      />
      <TerminalNotices
        locale={props.locale}
        noticeBanner={props.noticeBanner ?? null}
        ended={isEnded}
        reconnecting={streamState.reconnecting}
      />
      <div ref={bodyRef} className="terminal-screen-body">
        {!streamState.initialized && !isEnded ? (
          <p className="detail-loading-text">
            {t(props.locale, "conversation.terminal_loading")}
          </p>
        ) : null}
        <div
          ref={containerRef}
          className="terminal-live-screen"
          data-testid="terminal-live-screen"
          aria-readonly="true"
        />
      </div>
    </section>
  );
}

export function PlainTerminalDetailView(props: {
  readonly locale: Locale;
  readonly apiBundle: BoardApiClientBundle;
  readonly terminalScreenStreamAdapter?: TerminalScreenStreamAdapter;
  readonly terminalId: TerminalId;
  readonly terminal: PlainTerminalSummary | null;
  readonly onBack: () => void;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}): ReactElement {
  return (
    <TerminalScreenView
      locale={props.locale}
      apiBundle={props.apiBundle}
      {...(props.terminalScreenStreamAdapter !== undefined
        ? { terminalScreenStreamAdapter: props.terminalScreenStreamAdapter }
        : {})}
      terminalId={props.terminalId}
      titleText={t(props.locale, "board.plain_terminal_name", {
        name: props.terminal?.name ?? props.terminalId,
      })}
      roleLabel={props.terminal?.roleLabel ?? null}
      groupLabel={props.terminal?.groupLabel ?? null}
      subtitleCommand={props.terminal?.command ?? null}
      exited={props.terminal === null}
      onBack={props.onBack}
      onUnauthorized={props.onUnauthorized}
      onVersionMismatch={props.onVersionMismatch}
    />
  );
}
