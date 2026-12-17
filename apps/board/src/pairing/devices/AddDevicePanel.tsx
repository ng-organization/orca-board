import { formatPairingShortCode, type CreatePairingOutput } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { useCallback, useEffect, useId, useRef, useState, type ReactElement } from "react";
import { formatBoardApiError } from "../../agents/state/labels.ts";
import {
  classifyApiError,
  extractRateLimitRetrySeconds,
  type BoardApiClientBundle,
  type BoardApiErrorCode,
} from "../../shared/api/api-client.ts";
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
  | { readonly kind: "error"; readonly code: BoardApiErrorCode; readonly retryAfterSeconds: number | null };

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

function AddDeviceReadyBody(props: {
  readonly locale: Locale;
  readonly session: ActivePairingSession;
  readonly remainingSeconds: number;
  readonly onRegenerate: () => void;
}): ReactElement {
  const { locale, session, remainingSeconds, onRegenerate } = props;
  if (remainingSeconds <= 0) {
    return (
      <div className="devices-add-expired" data-testid="pairing-expired">
        <p className="devices-add-expired-text">{t(locale, "board.devices_add_expired")}</p>
        <button type="button" className="primary-button" onClick={onRegenerate}>
          {t(locale, "board.devices_add_regenerate")}
        </button>
      </div>
    );
  }
  const { boardUrl, code, shortCode } = session.payload;
  const qrUrl = boardUrl !== null ? buildPairingQrUrl(boardUrl, code) : null;
  const formattedShortCode = formatPairingShortCode(shortCode);
  return (
    <div className="devices-add-body">
      {qrUrl !== null ? (
        <>
          <p className="devices-add-hint">{t(locale, "board.devices_add_hint")}</p>
          <div className="devices-add-qr-wrap">
            <QrCodeSvg content={qrUrl} ariaLabel={t(locale, "board.devices_add_qr_aria")} />
          </div>
        </>
      ) : (
        <p className="devices-add-hint" data-testid="pairing-qr-unavailable">
          {t(locale, "board.devices_add_qr_unavailable")}
        </p>
      )}
      <div className="devices-add-code-box">
        <span className="devices-add-code-label">{t(locale, "board.devices_add_short_code_label")}</span>
        <code className="devices-add-short-code" data-testid="pairing-short-code">
          {t(locale, "board.devices_add_short_code_value", { code: formattedShortCode })}
        </code>
      </div>
      <p className="devices-add-countdown" role="timer" aria-live="off" data-testid="pairing-countdown">
        {formatPairingCountdownLabel(locale, remainingSeconds)}
      </p>
    </div>
  );
}

export function AddDevicePanel(props: AddDevicePanelProps): ReactElement {
  const headingId = useId();
  const { state, regenerate } = useAddDeviceSession(props);
  const { locale, onClose } = props;

  return (
    <div className="devices-add-panel" role="dialog" aria-labelledby={headingId} data-testid="add-device-panel">
      <div className="devices-add-header">
        <h3 id={headingId} className="devices-add-title">{t(locale, "board.devices_add_title")}</h3>
        <button type="button" className="secondary-button" onClick={onClose}>
          {t(locale, "board.devices_add_close")}
        </button>
      </div>
      {state.kind === "loading" ? (
        <p className="devices-state-note" role="status">{t(locale, "board.devices_add_loading")}</p>
      ) : null}
      {state.kind === "error" ? (
        <div className="devices-inline-error" role="alert">
          <p className="devices-inline-error-text">
            {formatBoardApiError(locale, state.code, { retryAfterSeconds: state.retryAfterSeconds })}
          </p>
          <button type="button" className="secondary-button" onClick={regenerate}>
            {t(locale, "board.devices_add_regenerate")}
          </button>
        </div>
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
