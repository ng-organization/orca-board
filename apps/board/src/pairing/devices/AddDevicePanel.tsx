import { formatPairingShortCode, type CreatePairingOutput } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { useCallback, useEffect, useId, useRef, useState, type ReactElement } from "react";
import { formatBoardApiError } from "../../agents/state/labels.ts";
import { useOfflineNoticeShowsTailscaleHint } from "../../shared/shell/tailscale-hint-context.ts";
import {
  classifyApiError,
  extractInternalErrorDetail,
  extractRateLimitRetrySeconds,
  type BoardApiClientBundle,
  type BoardApiErrorCode,
  type InternalErrorDetail,
} from "../../shared/api/api-client.ts";
import { DetailedErrorAlert } from "../../shared/errors/DetailedErrorAlert.tsx";
import { QrCodeSvg, buildPairingQrUrl } from "./QrCodeSvg.tsx";
import { formatPairingCountdownLabel } from "./device-time.ts";

const COUNTDOWN_TICK_MS = 1_000;

interface ActivePairingSession {
  readonly payload: CreatePairingOutput;
  readonly deadlineClientMs: number;
}

type AddDeviceState =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly session: ActivePairingSession; readonly remainingSeconds: number }
  | {
      readonly kind: "error";
      readonly code: BoardApiErrorCode;
      readonly detail: InternalErrorDetail | null;
      readonly retryAfterSeconds: number | null;
    };

export interface AddDevicePanelProps {
  readonly locale: Locale;
  readonly apiBundle: BoardApiClientBundle;
  readonly now: () => number;
  readonly onClose: () => void;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

function computeRemainingSeconds(deadlineClientMs: number, currentClientMs: number): number {
  return Math.max(0, Math.ceil((deadlineClientMs - currentClientMs) / COUNTDOWN_TICK_MS));
}

function handleCreatePairingFailure(params: {
  readonly err: unknown;
  readonly canUpdateLocalState: boolean;
  readonly currentProps: AddDevicePanelProps;
  readonly setState: (next: AddDeviceState) => void;
}): void {
  const code = classifyApiError(params.err);
  if (code === "UNAUTHORIZED") {
    params.currentProps.onUnauthorized();
    return;
  }
  if (code === "CONTRACT_VERSION_MISMATCH") {
    params.currentProps.onVersionMismatch();
    return;
  }
  if (params.canUpdateLocalState) {
    params.setState({
      kind: "error",
      code,
      detail: extractInternalErrorDetail(params.err),
      retryAfterSeconds: extractRateLimitRetrySeconds(params.err),
    });
  }
}

function useCountdownTickEffect(
  activeDeadlineMs: number | null,
  getNow: () => number,
  setState: React.Dispatch<React.SetStateAction<AddDeviceState>>,
): void {
  const nowRef = useRef(getNow);
  useEffect(() => {
    nowRef.current = getNow;
  });
  useEffect(() => {
    if (activeDeadlineMs === null) return undefined;
    const syncRemaining = (): void => {
      const nextRemaining = computeRemainingSeconds(activeDeadlineMs, nowRef.current());
      setState((prev) =>
        prev.kind === "ready"
        && prev.session.deadlineClientMs === activeDeadlineMs
        && prev.remainingSeconds !== nextRemaining
          ? { ...prev, remainingSeconds: nextRemaining }
          : prev,
      );
    };
    const timer = globalThis.setInterval(syncRemaining, COUNTDOWN_TICK_MS);
    return () => {
      globalThis.clearInterval(timer);
    };
  }, [activeDeadlineMs, setState]);
}

function useAddDeviceSession(props: AddDevicePanelProps) {
  const [state, setState] = useState<AddDeviceState>({ kind: "loading" });
  const mountedRef = useRef<boolean>(true);
  const initialStartedRef = useRef<boolean>(false);
  const requestGenRef = useRef<number>(0);
  const callbacksRef = useRef(props);

  useEffect(() => {
    callbacksRef.current = props;
  });

  const requestNewCode = useCallback((): void => {
    requestGenRef.current += 1;
    const gen = requestGenRef.current;
    setState({ kind: "loading" });
    callbacksRef.current.apiBundle.client.pairing
      .create({})
      .then((payload) => {
        if (mountedRef.current && requestGenRef.current === gen) {
          const deadlineClientMs = callbacksRef.current.now() + payload.ttlSeconds * COUNTDOWN_TICK_MS;
          setState({ kind: "ready", session: { payload, deadlineClientMs }, remainingSeconds: payload.ttlSeconds });
        }
      })
      .catch((err: unknown) => {
        handleCreatePairingFailure({
          err,
          canUpdateLocalState: mountedRef.current && requestGenRef.current === gen,
          currentProps: callbacksRef.current,
          setState,
        });
      });
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    if (!initialStartedRef.current) {
      initialStartedRef.current = true;
      requestNewCode();
    }
    return () => {
      mountedRef.current = false;
    };
  }, [requestNewCode]);

  const activeDeadlineMs =
    state.kind === "ready" && state.remainingSeconds > 0 ? state.session.deadlineClientMs : null;
  useCountdownTickEffect(activeDeadlineMs, () => callbacksRef.current.now(), setState);

  return { state, regenerate: requestNewCode };
}

function AddDeviceExpiredBody(props: {
  readonly locale: Locale;
  readonly onRegenerate: () => void;
}): ReactElement {
  return (
    <div className="flex min-w-0 flex-col items-center gap-2 p-3 text-center" data-testid="pairing-expired">
      <p className="m-0 text-agent leading-tight font-semibold text-status-waiting-fg">
        {t(props.locale, "board.devices_add_expired")}
      </p>
      <button
        type="button"
        onClick={props.onRegenerate}
        className="inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center rounded-lg border-0 bg-text-primary px-3 py-1.5 text-caption leading-body font-semibold whitespace-nowrap text-bg-page hover:opacity-90 lg:min-h-0 lg:min-w-0"
      >
        {t(props.locale, "board.devices_add_regenerate")}
      </button>
    </div>
  );
}

function AddDeviceReadyBody(props: {
  readonly locale: Locale;
  readonly session: ActivePairingSession;
  readonly remainingSeconds: number;
  readonly onRegenerate: () => void;
}): ReactElement {
  const { locale, session, remainingSeconds, onRegenerate } = props;
  if (remainingSeconds <= 0) {
    return <AddDeviceExpiredBody locale={locale} onRegenerate={onRegenerate} />;
  }
  const { boardUrl, code, shortCode } = session.payload;
  const qrUrl = boardUrl !== null ? buildPairingQrUrl(boardUrl, code) : null;
  const formattedShortCode = formatPairingShortCode(shortCode);
  return (
    <div className="flex w-full min-w-0 flex-col items-center gap-3 text-center">
      {qrUrl !== null ? (
        <>
          <p className="m-0 max-w-(--size-note-max-width) text-caption leading-body wrap-anywhere text-text-secondary">
            {t(locale, "board.devices_add_hint")}
          </p>
          <div className="flex max-w-full items-center justify-center">
            <QrCodeSvg content={qrUrl} ariaLabel={t(locale, "board.devices_add_qr_aria")} />
          </div>
        </>
      ) : (
        <p
          className="m-0 max-w-(--size-note-max-width) text-caption leading-body wrap-anywhere text-text-secondary"
          data-testid="pairing-qr-unavailable"
        >
          {t(locale, "board.devices_add_qr_unavailable")}
        </p>
      )}
      <div className="flex max-w-full min-w-0 flex-col items-center gap-1 rounded-lg bg-bg-subtle px-4 py-2">
        <span className="text-caption leading-tight text-text-muted">
          {t(locale, "board.devices_add_short_code_label")}
        </span>
        <code
          className="font-mono text-project leading-tight font-bold tracking-widest wrap-anywhere text-text-primary"
          data-testid="pairing-short-code"
        >
          {t(locale, "board.devices_add_short_code_value", { code: formattedShortCode })}
        </code>
      </div>
      <p
        className="m-0 font-mono text-caption leading-tight text-text-muted"
        role="timer"
        aria-live="off"
        data-testid="pairing-countdown"
      >
        {formatPairingCountdownLabel(locale, remainingSeconds)}
      </p>
    </div>
  );
}

function AddDeviceErrorAlert(props: {
  readonly locale: Locale;
  readonly code: BoardApiErrorCode;
  readonly detail: InternalErrorDetail | null;
  readonly retryAfterSeconds: number | null;
  readonly onRegenerate: () => void;
}): ReactElement {
  const suppressTailscaleHint = useOfflineNoticeShowsTailscaleHint();
  const regenerateBtn = (
    <button
      type="button"
      onClick={props.onRegenerate}
      className="inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center rounded-md border border-border-subtle bg-bg-raised px-3 py-1 text-caption leading-body font-medium whitespace-nowrap text-text-primary hover:border-border-strong hover:bg-bg-raised-hover lg:min-h-0 lg:min-w-0"
    >
      {t(props.locale, "board.devices_add_regenerate")}
    </button>
  );
  if (props.code === "INTERNAL_ERROR" && props.detail !== null) {
    return (
      <DetailedErrorAlert
        locale={props.locale}
        detail={props.detail}
        variant="inline"
        trailingAction={regenerateBtn}
      />
    );
  }
  return (
    <div
      className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-danger-border bg-danger-bg px-3 py-2 text-caption leading-body text-danger-fg"
      role="alert"
    >
      <p className="m-0 min-w-0 wrap-anywhere">
        {formatBoardApiError(props.locale, props.code, {
          retryAfterSeconds: props.retryAfterSeconds,
          suppressTailscaleHint,
        })}
      </p>
      {regenerateBtn}
    </div>
  );
}

export function AddDevicePanel(props: AddDevicePanelProps): ReactElement {
  const headingId = useId();
  const { state, regenerate } = useAddDeviceSession(props);
  const { locale, onClose } = props;

  return (
    <div
      className="flex w-full min-w-0 flex-col gap-3 rounded-xl bg-bg-surface p-4"
      role="dialog"
      aria-labelledby={headingId}
      data-testid="add-device-panel"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <h3 id={headingId} className="m-0 text-agent leading-tight font-semibold text-text-primary">
          {t(locale, "board.devices_add_title")}
        </h3>
        <button
          type="button"
          onClick={onClose}
          className="inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center rounded-md border-0 bg-bg-raised px-3 py-1 text-caption leading-body font-medium whitespace-nowrap text-text-secondary hover:bg-bg-raised-hover hover:text-text-primary lg:min-h-0 lg:min-w-0"
        >
          {t(locale, "board.devices_add_close")}
        </button>
      </div>
      {state.kind === "loading" ? (
        <p className="m-0 text-caption leading-body text-text-muted" role="status">
          {t(locale, "board.devices_add_loading")}
        </p>
      ) : null}
      {state.kind === "error" ? (
        <AddDeviceErrorAlert
          locale={locale}
          code={state.code}
          detail={state.detail}
          retryAfterSeconds={state.retryAfterSeconds}
          onRegenerate={regenerate}
        />
      ) : null}
      {state.kind === "ready" ? (
        <AddDeviceReadyBody
          locale={locale}
          session={state.session}
          remainingSeconds={state.remainingSeconds}
          onRegenerate={regenerate}
        />
      ) : null}
    </div>
  );
}
