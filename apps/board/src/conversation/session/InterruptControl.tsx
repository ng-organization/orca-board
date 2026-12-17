import {
  isAgentMachineReachable,
  type AgentSummary,
  type InterruptOutcome,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { useMutation } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type RefObject,
} from "react";
import {
  classifyApiError,
  type BoardApiClientBundle,
  type BoardApiErrorCode,
} from "../../shared/api/api-client.ts";
import {
  formatAgentDisplayName,
  formatBoardApiError,
  formatInterruptOutcomeLabel,
} from "../../agents/state/labels.ts";
import { useClampedPopover } from "./popover-clamp.ts";

export interface InterruptControlProps {
  readonly locale: Locale;
  readonly apiBundle: BoardApiClientBundle;
  readonly agent: AgentSummary | null;
  readonly sessionSwitchBus?: EventTarget;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

function StopConfirmActions(props: {
  readonly locale: Locale;
  readonly submitting: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}): ReactElement {
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    cancelButtonRef.current?.focus();
  }, []);

  return (
    <div className="stop-confirm-actions">
      <button
        ref={cancelButtonRef}
        type="button"
        className="secondary-button stop-confirm-action-button"
        data-testid="stop-cancel-button"
        disabled={props.submitting}
        onClick={props.onCancel}
      >
        {t(props.locale, "conversation.stop_cancel_action")}
      </button>
      <button
        type="button"
        className="danger-solid-button stop-confirm-action-button"
        data-testid="stop-confirm-button"
        disabled={props.submitting}
        onClick={props.onConfirm}
      >
        {props.submitting
          ? t(props.locale, "conversation.stop_stopping")
          : t(props.locale, "conversation.stop_confirm_action")}
      </button>
    </div>
  );
}

function StopConfirmDialog(props: {
  readonly locale: Locale;
  readonly agentName: string;
  readonly submitting: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}): ReactElement {
  const bodyId = useId();
  const popoverRef = useClampedPopover<HTMLDivElement>(true, props.agentName, true);
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === "Escape" && !props.submitting) {
      event.preventDefault();
      event.stopPropagation();
      props.onCancel();
    }
  };
  const handleConfirm = (): void => {
    const popover = popoverRef.current;
    if (popover !== null && popover.contains(document.activeElement)) popover.focus();
    props.onConfirm();
  };

  return (
    <div
      ref={popoverRef}
      tabIndex={-1}
      className="stop-confirm-popover"
      role="alertdialog"
      aria-label={t(props.locale, "conversation.stop_confirm_title", { name: props.agentName })}
      aria-describedby={bodyId}
      title={t(props.locale, "conversation.stop_confirm_body")}
      data-testid="stop-confirm-dialog"
      onKeyDown={handleKeyDown}
    >
      <span id={bodyId} className="stop-confirm-sr-only">
        {t(props.locale, "conversation.stop_confirm_body")}
      </span>
      <span className="stop-confirm-hint">
        {t(props.locale, "conversation.stop_confirm_hint")}
      </span>
      <StopConfirmActions
        locale={props.locale}
        submitting={props.submitting}
        onCancel={props.onCancel}
        onConfirm={handleConfirm}
      />
    </div>
  );
}

function useInterruptFocusReturn(
  controlRef: RefObject<HTMLDivElement | null>,
  confirming: boolean,
  pending: boolean,
): RefObject<HTMLButtonElement | null> {
  const stopButtonRef = useRef<HTMLButtonElement | null>(null);
  const wasConfirmingRef = useRef<boolean>(false);
  const hadFocusInsideRef = useRef<boolean>(false);

  useEffect(() => {
    if (!confirming) return;
    hadFocusInsideRef.current = controlRef.current !== null && controlRef.current.contains(document.activeElement);
    const onFocusIn = (event: FocusEvent): void => {
      hadFocusInsideRef.current =
        event.target instanceof Node && controlRef.current?.contains(event.target) === true;
    };
    document.addEventListener("focusin", onFocusIn, true);
    return () => { document.removeEventListener("focusin", onFocusIn, true); };
  }, [controlRef, confirming]);

  useLayoutEffect(() => {
    if (confirming) {
      wasConfirmingRef.current = true;
      return;
    }
    if (!pending && wasConfirmingRef.current) {
      wasConfirmingRef.current = false;
      if (hadFocusInsideRef.current) stopButtonRef.current?.focus();
    }
  }, [confirming, pending]);

  return stopButtonRef;
}

function useFeedbackAutoDismiss(params: {
  readonly controlRef: RefObject<HTMLDivElement | null>;
  readonly sessionSwitchBus: EventTarget | undefined;
  readonly hasFeedback: boolean;
  readonly onClearAll: () => void;
}): void {
  const { controlRef, sessionSwitchBus, hasFeedback, onClearAll } = params;
  useEffect(() => {
    if (!hasFeedback) return;
    const dismissIfOutside = (target: EventTarget | null): void => {
      if (target instanceof Node && controlRef.current?.contains(target) === true) return;
      onClearAll();
    };
    const onPointerDown = (event: PointerEvent): void => { dismissIfOutside(event.target); };
    const onFocusIn = (event: FocusEvent): void => { dismissIfOutside(event.target); };
    const onSessionSwitch = (): void => { onClearAll(); };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("focusin", onFocusIn, true);
    sessionSwitchBus?.addEventListener("switch", onSessionSwitch);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("focusin", onFocusIn, true);
      sessionSwitchBus?.removeEventListener("switch", onSessionSwitch);
    };
  }, [controlRef, sessionSwitchBus, hasFeedback, onClearAll]);
}

function InterruptFeedback(props: {
  readonly locale: Locale;
  readonly outcome: InterruptOutcome | null;
  readonly errorCode: BoardApiErrorCode | null;
}): ReactElement | null {
  const feedbackKey = props.errorCode ?? props.outcome;
  const popoverRef = useClampedPopover<HTMLDivElement>(feedbackKey !== null, feedbackKey, false);
  if (feedbackKey === null) return null;
  const cardClass = props.errorCode !== null
    ? "stop-feedback-popover stop-feedback-popover--error"
    : "stop-feedback-popover";
  return (
    <div ref={popoverRef} className={cardClass}>
      {props.outcome !== null ? (
        <span className="stop-outcome-popover-text" data-testid="stop-outcome" role="status">
          {formatInterruptOutcomeLabel(props.locale, props.outcome)}
        </span>
      ) : null}
      {props.errorCode !== null ? (
        <span className="stop-error-popover-text" data-testid="stop-error" role="alert">
          <span className="stop-error-icon" aria-hidden="true" />
          <span>{formatBoardApiError(props.locale, props.errorCode)}</span>
        </span>
      ) : null}
    </div>
  );
}

export function InterruptControl(
  props: InterruptControlProps,
): ReactElement | null {
  const { locale, apiBundle, agent, sessionSwitchBus, onUnauthorized, onVersionMismatch } = props;
  const [confirming, setConfirming] = useState<boolean>(false);
  const [outcome, setOutcome] = useState<InterruptOutcome | null>(null);
  const [errorCode, setErrorCode] = useState<BoardApiErrorCode | null>(null);
  const controlRef = useRef<HTMLDivElement | null>(null);

  const interruptMutation = useMutation(
    apiBundle.orpc.agents.interrupt.mutationOptions({
      onSuccess: (res) => { setOutcome(res.outcome); setConfirming(false); },
      onError: (err: unknown) => {
        const code = classifyApiError(err);
        setConfirming(false);
        if (code === "UNAUTHORIZED") onUnauthorized();
        else if (code === "CONTRACT_VERSION_MISMATCH") onVersionMismatch();
        else setErrorCode(code);
      },
    }),
  );

  const clearFeedback = useCallback((): void => { setOutcome(null); setErrorCode(null); }, []);
  const stopButtonRef = useInterruptFocusReturn(controlRef, confirming, interruptMutation.isPending);
  useFeedbackAutoDismiss({
    controlRef, sessionSwitchBus,
    hasFeedback: !confirming && (outcome !== null || errorCode !== null),
    onClearAll: clearFeedback,
  });
  if (agent === null) return null;
  const canInterrupt = agent.status !== "error" && isAgentMachineReachable(agent);
  const confirmStop = (): void => {
    if (!canInterrupt || interruptMutation.isPending) return;
    clearFeedback();
    interruptMutation.mutate({ agentId: agent.id, confirmed: true });
  };
  return (
    <div ref={controlRef} className="interrupt-control">
      <button
        ref={stopButtonRef} type="button" data-testid="stop-agent-button"
        className={confirming ? "danger-outline-button stop-agent-button--hidden" : "danger-outline-button"}
        disabled={!canInterrupt || interruptMutation.isPending}
        tabIndex={confirming ? -1 : undefined} aria-hidden={confirming || undefined}
        onClick={() => { clearFeedback(); setConfirming(true); }}
      >
        {interruptMutation.isPending ? t(locale, "conversation.stop_stopping") : t(locale, "conversation.stop_button")}
      </button>
      {confirming ? (
        <StopConfirmDialog
          locale={locale} agentName={formatAgentDisplayName(locale, agent)} submitting={interruptMutation.isPending}
          onCancel={() => { if (!interruptMutation.isPending) setConfirming(false); }} onConfirm={confirmStop}
        />
      ) : (
        <InterruptFeedback locale={locale} outcome={outcome} errorCode={errorCode} />
      )}
    </div>
  );
}
