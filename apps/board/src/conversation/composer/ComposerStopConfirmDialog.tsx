// Adapted from shadcn-ui/ui apps/v4/registry/bases/base/ui/alert-dialog.tsx@e6e247e (MIT, Copyright (c) 2023 shadcn); modified.

import { AlertDialog as AlertDialogPrimitive } from "@base-ui/react/alert-dialog";
import {
  isAgentMachineReachable,
  type AgentId,
  type AgentSummary,
  type InterruptOutcome,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { useMutation } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactElement,
  type RefObject,
} from "react";
import {
  formatBoardApiError,
  formatInterruptOutcomeLabel,
} from "../../agents/state/labels.ts";
import {
  classifyApiError,
  type BoardApiClientBundle,
  type BoardApiErrorCode,
} from "../../shared/api/api-client.ts";

export interface StopAgentController {
  readonly dialogOpen: boolean;
  readonly submitting: boolean;
  readonly returnFocusSeq: number;
  readonly outcome: InterruptOutcome | null;
  readonly errorCode: BoardApiErrorCode | null;
  readonly openConfirm: () => void;
  readonly cancelConfirm: () => void;
  readonly confirmStop: () => void;
  readonly clearFeedback: () => void;
}

interface ScopedStopFeedback {
  readonly agentId: AgentId;
  readonly outcome: InterruptOutcome | null;
  readonly errorCode: BoardApiErrorCode | null;
}

function canInterruptAgent(agent: AgentSummary | null, isLocked: boolean): boolean {
  return !isLocked && agent !== null && agent.status === "working" && isAgentMachineReachable(agent);
}

function findStopButtonElement(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-testid="stop-agent-button"]');
}

export function useStopAgentController(params: {
  readonly apiBundle: BoardApiClientBundle;
  readonly agent: AgentSummary | null;
  readonly isLocked: boolean;
  readonly sessionSwitchBus?: EventTarget;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}): StopAgentController {
  const { apiBundle, agent, isLocked, sessionSwitchBus, onUnauthorized, onVersionMismatch } = params;
  const [confirmingAgentId, setConfirmingAgentId] = useState<AgentId | null>(null);
  const [submittingAgentId, setSubmittingAgentId] = useState<AgentId | null>(null);
  const [returnFocusSeq, setReturnFocusSeq] = useState<number>(0);
  const [feedback, setFeedback] = useState<ScopedStopFeedback | null>(null);
  const interruptMutation = useMutation(apiBundle.orpc.agents.interrupt.mutationOptions());
  const submitting = submittingAgentId !== null && agent !== null && submittingAgentId === agent.id;
  const canInterrupt = canInterruptAgent(agent, isLocked);
  const dialogOpen = confirmingAgentId !== null && agent !== null && confirmingAgentId === agent.id && canInterrupt;
  if (confirmingAgentId !== null && !dialogOpen) setConfirmingAgentId(null);

  const clearFeedback = useCallback((): void => { setFeedback(null); }, []);
  useEffect(() => {
    if (sessionSwitchBus === undefined) return;
    const onSwitch = (): void => { setFeedback(null); };
    sessionSwitchBus.addEventListener("switch", onSwitch);
    return () => { sessionSwitchBus.removeEventListener("switch", onSwitch); };
  }, [sessionSwitchBus]);

  const activeFeedback = feedback !== null && agent !== null && feedback.agentId === agent.id ? feedback : null;
  const isBusy = submittingAgentId !== null || interruptMutation.isPending;

  return {
    dialogOpen, submitting, returnFocusSeq,
    outcome: activeFeedback?.outcome ?? null, errorCode: activeFeedback?.errorCode ?? null,
    openConfirm: (): void => {
      if (agent === null || !canInterrupt || isBusy) return;
      clearFeedback();
      setConfirmingAgentId(agent.id);
    },
    cancelConfirm: (): void => { setConfirmingAgentId(null); },
    confirmStop: (): void => {
      if (agent === null || !canInterrupt || isBusy) return;
      const targetAgentId = agent.id;
      clearFeedback();
      setConfirmingAgentId(null);
      setSubmittingAgentId(targetAgentId);
      interruptMutation.mutate({ agentId: targetAgentId, confirmed: true }, {
        onSuccess: (res) => { setFeedback({ agentId: targetAgentId, outcome: res.outcome, errorCode: null }); },
        onError: (err: unknown) => {
          const code = classifyApiError(err);
          if (code === "UNAUTHORIZED") onUnauthorized();
          else if (code === "CONTRACT_VERSION_MISMATCH") onVersionMismatch();
          else setFeedback({ agentId: targetAgentId, outcome: null, errorCode: code });
        },
        onSettled: () => { setSubmittingAgentId(null); setReturnFocusSeq((n) => n + 1); },
      });
    },
    clearFeedback,
  };
}

export function ComposerStopFeedback(props: {
  readonly locale: Locale;
  readonly stop: StopAgentController;
}): ReactElement | null {
  const { locale, stop } = props;
  const { outcome, errorCode, dialogOpen, clearFeedback } = stop;
  const feedbackRef = useRef<HTMLDivElement | null>(null);
  const hasFeedback = !dialogOpen && (outcome !== null || errorCode !== null);

  useEffect(() => {
    if (!hasFeedback) return;
    const isIgnored = (target: EventTarget | null): boolean =>
      target instanceof Element &&
      (target.closest('[data-testid="stop-agent-button"]') !== null ||
        feedbackRef.current?.contains(target) === true);
    const onDismiss = (event: Event): void => {
      if (!isIgnored(event.target)) clearFeedback();
    };
    document.addEventListener("pointerdown", onDismiss, true);
    document.addEventListener("focusin", onDismiss, true);
    return () => {
      document.removeEventListener("pointerdown", onDismiss, true);
      document.removeEventListener("focusin", onDismiss, true);
    };
  }, [hasFeedback, clearFeedback]);

  if (outcome === null && errorCode === null) return null;

  return (
    <div ref={feedbackRef} className="flex w-full min-w-0 items-baseline gap-1.5 px-2 text-caption leading-body">
      {outcome !== null ? (
        <span data-testid="stop-outcome" role="status" className="min-w-0 wrap-anywhere text-text-secondary">
          {formatInterruptOutcomeLabel(locale, outcome)}
        </span>
      ) : null}
      {errorCode !== null ? (
        <span data-testid="stop-error" role="alert" className="inline-flex min-w-0 items-baseline gap-1.5 wrap-anywhere text-danger-fg">
          <span aria-hidden="true" className="shrink-0 leading-tight">
            {t(locale, "conversation.error_marker")}
          </span>
          <span className="min-w-0 wrap-anywhere">{formatBoardApiError(locale, errorCode)}</span>
        </span>
      ) : null}
    </div>
  );
}

function StopDialogBody(props: {
  readonly locale: Locale;
  readonly agentName: string;
  readonly submitting: boolean;
  readonly cancelButtonRef: RefObject<HTMLButtonElement | null>;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}): ReactElement {
  const { locale, agentName, submitting, cancelButtonRef, onConfirm, onCancel } = props;
  return (
    <div className="flex flex-col gap-3 p-4">
      <div className="flex flex-col gap-1">
        <AlertDialogPrimitive.Title
          data-slot="alert-dialog-title"
          className="m-0 text-agent leading-body font-semibold wrap-anywhere text-text-primary"
        >
          {t(locale, "conversation.stop_confirm_title", { name: agentName })}
        </AlertDialogPrimitive.Title>
        <AlertDialogPrimitive.Description
          data-slot="alert-dialog-description"
          className="m-0 text-caption leading-body wrap-anywhere text-text-secondary"
        >
          {t(locale, "conversation.stop_confirm_body")}
        </AlertDialogPrimitive.Description>
      </div>
      <div className="flex items-center gap-2">
        <button
          type="button"
          data-testid="stop-confirm-button"
          disabled={submitting}
          onClick={onConfirm}
          className="inline-flex flex-1 cursor-pointer items-center justify-center rounded-lg border-0 bg-danger-solid px-3 py-2 text-caption leading-tight font-semibold whitespace-nowrap text-text-on-accent hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {submitting ? t(locale, "conversation.stop_stopping") : t(locale, "conversation.stop_confirm_action")}
        </button>
        <button
          ref={cancelButtonRef}
          type="button"
          data-testid="stop-cancel-button"
          disabled={submitting}
          onClick={onCancel}
          className="inline-flex flex-1 cursor-pointer items-center justify-center rounded-lg border border-border-subtle bg-bg-subtle px-3 py-2 text-caption leading-tight font-medium whitespace-nowrap text-text-primary hover:border-border-strong hover:bg-bg-raised-hover disabled:cursor-not-allowed disabled:opacity-50"
        >
          {t(locale, "conversation.stop_cancel_action")}
        </button>
      </div>
    </div>
  );
}

export function ComposerStopConfirmDialog(props: {
  readonly locale: Locale;
  readonly agentName: string;
  readonly stop: StopAgentController;
}): ReactElement {
  const { locale, agentName, stop } = props;
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const lastHandledFocusSeqRef = useRef<number>(stop.returnFocusSeq);

  useEffect(() => {
    if (stop.returnFocusSeq === lastHandledFocusSeqRef.current || stop.submitting) return;
    lastHandledFocusSeqRef.current = stop.returnFocusSeq;
    const active = document.activeElement;
    const inDialog =
      active instanceof HTMLElement && active.closest('[data-testid="stop-confirm-dialog"]') !== null;
    if (active === null || active === document.body || inDialog) {
      findStopButtonElement()?.focus();
    }
  }, [stop.returnFocusSeq, stop.submitting]);

  return (
    <AlertDialogPrimitive.Root
      open={stop.dialogOpen}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) stop.cancelConfirm();
      }}
    >
      <AlertDialogPrimitive.Portal>
        <AlertDialogPrimitive.Backdrop data-slot="alert-dialog-backdrop" className="fixed inset-0 z-40 bg-shadow" />
        <AlertDialogPrimitive.Viewport
          data-slot="alert-dialog-viewport"
          className="fixed inset-0 z-50 flex items-end justify-center lg:items-center lg:p-6"
        >
          <AlertDialogPrimitive.Popup
            ref={popupRef}
            data-slot="alert-dialog-popup"
            data-testid="stop-confirm-dialog"
            initialFocus={cancelButtonRef}
            finalFocus={() => {
              if (stop.submitting) return false;
              const active = document.activeElement;
              const popup = popupRef.current;
              if (active instanceof HTMLElement && active !== document.body && (popup === null || !popup.contains(active))) {
                return false;
              }
              return findStopButtonElement() ?? false;
            }}
            className="w-full max-w-full min-w-0 rounded-t-xl border-t border-border-subtle bg-bg-raised pb-(--space-safe-bottom) text-text-primary shadow-card outline-none lg:max-w-md lg:rounded-xl lg:border lg:pb-0"
          >
            <StopDialogBody
              locale={locale} agentName={agentName} submitting={stop.submitting}
              cancelButtonRef={cancelButtonRef} onConfirm={stop.confirmStop} onCancel={stop.cancelConfirm}
            />
          </AlertDialogPrimitive.Popup>
        </AlertDialogPrimitive.Viewport>
      </AlertDialogPrimitive.Portal>
    </AlertDialogPrimitive.Root>
  );
}
