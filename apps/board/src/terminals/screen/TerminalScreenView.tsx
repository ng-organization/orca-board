import type { PlainTerminalSummary, TerminalId } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { createContext, use, useCallback, useMemo, useRef, useState, type ReactElement, type RefObject } from "react";
import { MobileDrawerTrigger } from "../../agents/shell/MobileDrawerTrigger.tsx";
import type { BoardApiClientBundle } from "../../shared/api/api-client.ts";
import { TerminalInputProxy } from "../input/TerminalInputProxy.tsx";
import { TerminalKeyBar } from "../input/TerminalKeyBar.tsx";
import { useTerminalKeyboardOpen } from "../input/use-terminal-keyboard-open.ts";
import { PlainTerminalMenu } from "./PlainTerminalMenu.tsx";

import {
  createOrpcTerminalScreenStreamAdapter,
  type TerminalScreenStreamAdapter,
} from "./terminal-screen-stream.ts";
import { useLiveTerminalStream } from "./use-live-terminal-stream.ts";

export const TerminalInputPausedContext = createContext<boolean>(false);

export interface TerminalScreenViewProps {
  readonly locale: Locale;
  readonly apiBundle: BoardApiClientBundle;
  readonly terminalScreenStreamAdapter?: TerminalScreenStreamAdapter;
  readonly terminalId: TerminalId;
  readonly titleText: LocalizedText;
  readonly projectName?: string | null;
  readonly headerAction?: ReactElement | null;
  readonly alertsNode?: ReactElement | null | undefined;
  readonly noticeBanner?: LocalizedText | null;
  readonly exited?: boolean;
  readonly embedded?: boolean;
  readonly bottomSafeArea?: boolean;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

function PlainTerminalHeaderSubtitle(props: {
  readonly locale: Locale;
  readonly projectName: string | null;
}): ReactElement {
  const { locale, projectName } = props;
  const separator = t(locale, "conversation.header_meta_separator");
  return (
    <div
      data-testid="plain-terminal-header-meta"
      className="flex min-w-0 items-center gap-1.5 text-caption leading-tight text-text-muted"
    >
      {projectName !== null && projectName.length > 0 ? (
        <>
          <span className="min-w-0 truncate">{t(locale, "board.project_title", { name: projectName })}</span>
          <span className="shrink-0">{separator}</span>
        </>
      ) : null}
      <span className="shrink-0">{t(locale, "board.family_plain_terminal")}</span>
    </div>
  );
}

function TerminalHeaderBar(props: {
  readonly locale: Locale;
  readonly titleText: LocalizedText;
  readonly projectName: string | null;
  readonly headerAction: ReactElement | null;
}): ReactElement {
  return (
    <header className="relative z-10 flex w-full max-w-full min-w-0 shrink-0 items-center justify-between gap-2 border-b border-border-subtle bg-terminal-bg px-3 py-1.5">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <MobileDrawerTrigger locale={props.locale} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h2 className="m-0 min-w-0 truncate text-project leading-tight font-semibold text-text-primary">
            {props.titleText}
          </h2>
          <PlainTerminalHeaderSubtitle locale={props.locale} projectName={props.projectName} />
        </div>
      </div>
      {props.headerAction !== null ? (
        <div className="flex shrink-0 items-center">{props.headerAction}</div>
      ) : null}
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
        <div role="status" className="shrink-0 border-b border-border-subtle bg-accent-bg px-3 py-2 text-caption leading-body text-accent">
          {props.noticeBanner}
        </div>
      ) : null}
      {props.ended ? (
        <div role="status" data-testid="terminal-ended-mark" className="shrink-0 border-b border-border-subtle bg-status-waiting-bg px-3 py-2 text-caption leading-body text-status-waiting-fg">
          {t(props.locale, "conversation.terminal_exited")}
        </div>
      ) : null}
      {!props.ended && props.reconnecting ? (
        <div role="status" className="shrink-0 border-b border-border-subtle bg-accent-bg px-3 py-2 text-caption leading-body text-accent">
          {t(props.locale, "conversation.terminal_reconnecting")}
        </div>
      ) : null}
    </>
  );
}

function hasActiveSelectionInWindow(doc: Document): boolean {
  const selection = doc.defaultView?.getSelection() ?? doc.getSelection();
  return selection !== null && !selection.isCollapsed && selection.toString().length > 0;
}

function useTerminalInputControls(params: {
  readonly terminalId: TerminalId;
  readonly isEnded: boolean;
  readonly bodyRef: RefObject<HTMLDivElement | null>;
  readonly inputProxyRef: RefObject<HTMLTextAreaElement | null>;
  readonly flushHeldCompositionRef: RefObject<(() => void) | null>;
  readonly sendInput: (data: string) => void;
}) {
  const { terminalId, isEnded, bodyRef, inputProxyRef, flushHeldCompositionRef, sendInput } = params;
  const [ctrlState, setCtrlState] = useState<{ readonly terminalId: TerminalId; readonly active: boolean }>({
    terminalId,
    active: false,
  });
  const ctrlActive = !isEnded && ctrlState.terminalId === terminalId && ctrlState.active;

  const clearCtrl = useCallback((): void => {
    setCtrlState({ terminalId, active: false });
  }, [terminalId]);

  const toggleCtrl = useCallback((): void => {
    setCtrlState((prev) => ({
      terminalId,
      active: prev.terminalId === terminalId ? !prev.active : true,
    }));
  }, [terminalId]);

  const focusInputProxy = useCallback((): void => {
    if (isEnded) return;
    const proxy = inputProxyRef.current;
    if (proxy !== null && proxy.ownerDocument.activeElement !== proxy) {
      proxy.focus({ preventScroll: true });
    }
  }, [inputProxyRef, isEnded]);

  const handleBodyClick = useCallback((): void => {
    if (isEnded) return;
    const doc = bodyRef.current?.ownerDocument;
    if (doc !== undefined && hasActiveSelectionInWindow(doc)) return;
    focusInputProxy();
  }, [bodyRef, focusInputProxy, isEnded]);

  const handlePressBarKey = useCallback(
    (bytes: string): void => {
      if (isEnded) return;
      flushHeldCompositionRef.current?.();
      if (ctrlActive) clearCtrl();
      sendInput(bytes);
    },
    [clearCtrl, ctrlActive, flushHeldCompositionRef, isEnded, sendInput],
  );

  return { ctrlActive, clearCtrl, toggleCtrl, focusInputProxy, handleBodyClick, handlePressBarKey };
}

export function TerminalScreenView(props: TerminalScreenViewProps): ReactElement {
  const embedded = props.embedded === true;
  const useSafeBottom = props.bottomSafeArea ?? !embedded;
  const pauseCommitFlush = use(TerminalInputPausedContext);
  const keyboardOpen = useTerminalKeyboardOpen();
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const inputProxyRef = useRef<HTMLTextAreaElement | null>(null);
  const flushHeldCompositionRef = useRef<(() => void) | null>(null);
  const defaultAdapter = useMemo(() => createOrpcTerminalScreenStreamAdapter(props.apiBundle.client), [props.apiBundle.client]);
  const streamState = useLiveTerminalStream({
    bodyRef, containerRef, terminalId: props.terminalId,
    adapter: props.terminalScreenStreamAdapter ?? defaultAdapter,
    onUnauthorized: props.onUnauthorized, onVersionMismatch: props.onVersionMismatch,
  });
  const isEnded = streamState.ended || props.exited === true;
  const { ctrlActive, clearCtrl, toggleCtrl, focusInputProxy, handleBodyClick, handlePressBarKey } =
    useTerminalInputControls({
      terminalId: props.terminalId, isEnded, bodyRef, inputProxyRef, flushHeldCompositionRef, sendInput: streamState.sendInput,
    });
  const bodyClass = isEnded && useSafeBottom && !keyboardOpen
    ? "terminal-screen-body terminal-screen-body--safe-bottom"
    : "terminal-screen-body pb-3";

  return (
    <section
      className="relative flex min-h-0 w-full max-w-full min-w-0 flex-1 flex-col overflow-hidden bg-terminal-bg"
      data-testid="terminal-screen-view"
    >
      {embedded ? null : (
        <>
          <TerminalHeaderBar locale={props.locale} titleText={props.titleText} projectName={props.projectName ?? null} headerAction={props.headerAction ?? null} />
          {props.alertsNode ?? null}
        </>
      )}
      <TerminalNotices locale={props.locale} noticeBanner={props.noticeBanner ?? null} ended={isEnded} reconnecting={streamState.reconnecting} />
      <TerminalInputProxy
        key={props.terminalId}
        ref={inputProxyRef} flushHeldRef={flushHeldCompositionRef} locale={props.locale} disabled={isEnded}
        ctrlActive={ctrlActive} pauseCommitFlush={pauseCommitFlush} getModes={streamState.getModes}
        onConsumeCtrl={clearCtrl} onSendInput={streamState.sendInput}
      />
      <div ref={bodyRef} className={bodyClass} onClick={handleBodyClick}>
        {!streamState.initialized && !isEnded ? (
          <p className="my-6 text-center text-caption leading-body text-text-muted">{t(props.locale, "conversation.terminal_loading")}</p>
        ) : null}
        <div ref={containerRef} className="terminal-live-screen" data-testid="terminal-live-screen" />
      </div>
      {isEnded ? null : (
        <TerminalKeyBar
          locale={props.locale} ctrlActive={ctrlActive} safeBottom={useSafeBottom && !keyboardOpen}
          getModes={streamState.getModes}
          onToggleCtrl={toggleCtrl} onPressKey={handlePressBarKey} onRefocusInput={focusInputProxy}
        />
      )}
    </section>
  );
}

export function PlainTerminalDetailView(props: {
  readonly locale: Locale;
  readonly apiBundle: BoardApiClientBundle;
  readonly terminalScreenStreamAdapter?: TerminalScreenStreamAdapter;
  readonly alertsNode?: ReactElement | null | undefined;
  readonly terminalId: TerminalId;
  readonly terminal: PlainTerminalSummary | null;
  readonly projectName?: string | null;
  readonly onTogglePin?: (terminalId: TerminalId, nextPinned: boolean) => void;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}): ReactElement {
  const menuAction =
    props.onTogglePin !== undefined ? (
      <PlainTerminalMenu
        locale={props.locale} terminalId={props.terminalId}
        isPinned={props.terminal?.pinnedAt !== undefined} disabled={props.terminal === null}
        onTogglePin={props.onTogglePin}
      />
    ) : null;

  return (
    <TerminalScreenView
      locale={props.locale} apiBundle={props.apiBundle}
      {...(props.terminalScreenStreamAdapter !== undefined ? { terminalScreenStreamAdapter: props.terminalScreenStreamAdapter } : {})}
      alertsNode={props.alertsNode} terminalId={props.terminalId}
      titleText={t(props.locale, "board.plain_terminal_name", { name: props.terminal?.name ?? props.terminalId })}
      projectName={props.projectName ?? null} headerAction={menuAction} exited={props.terminal === null}
      onUnauthorized={props.onUnauthorized} onVersionMismatch={props.onVersionMismatch}
    />
  );
}
