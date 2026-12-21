import { formatPairingShortCode, type ExchangePairingInput, type ExchangePairingOutput } from "@orca-board/contract";
import { useMutation } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import type { BoardStore } from "../../agents/state/board-store.ts";
import {
  classifyApiError, extractInternalErrorDetail, extractRateLimitRetrySeconds,
  type BoardApiClientBundle, type BoardApiErrorCode, type InternalErrorDetail,
} from "../../shared/api/api-client.ts";
import type { CredentialStore } from "../shell/auth.ts";
import { waitForServiceWorkerTakeover, type ServiceWorkerContainerLike } from "../shell/register-service-worker.ts";

const DEFAULT_PAIRING_SUCCESS_DELAY_MS = 1_200;

export interface PairingTokenHolder {
  get(): string | null;
  set(next: string | null): void;
}

type PairingTransitionState =
  | { readonly phase: "idle" }
  | { readonly phase: "exchanging"; readonly deviceName: string; readonly formattedShortCode: string | null }
  | { readonly phase: "succeeded"; readonly token: string; readonly deviceName: string };

export interface UsePairingExchangeParams {
  readonly apiBundle: BoardApiClientBundle;
  readonly credentialStore: CredentialStore;
  readonly boardStore: BoardStore;
  readonly tokenHolder: PairingTokenHolder;
  readonly serviceWorkerContainer: ServiceWorkerContainerLike | null | undefined;
  readonly pairingSuccessDelayMs?: number | undefined;
  readonly onPairingStarted?: () => void;
  readonly onTokenIssued: (token: string) => void;
  readonly onCodeSettled: () => void;
  readonly onVersionMismatch: () => void;
  readonly onError: (
    code: BoardApiErrorCode | null,
    retryAfterSeconds?: number | null,
    internalDetail?: InternalErrorDetail | null,
  ) => void;
}

export interface ExchangePairingController {
  readonly exchangeInput: (input: ExchangePairingInput) => void;
  readonly transition: PairingTransitionState;
  readonly isSubmittingShortCode: boolean;
  readonly isAwaitingTakeover: boolean;
  readonly enterBoardNow: () => void;
  readonly cancelPendingTakeover: () => void;
}

interface PendingSuccessEntry {
  readonly token: string;
  readonly isCurrent: () => boolean;
}

function restoreStoredCredentialAfterFailedExchange(
  params: UsePairingExchangeParams,
  isCurrent: () => boolean,
): void {
  const restoreExisting = (existingToken: string | null): void => {
    if (!isCurrent() || existingToken === null || params.tokenHolder.get() !== null) return;
    params.tokenHolder.set(existingToken);
    params.onTokenIssued(existingToken);
  };
  const existingToken = params.credentialStore.read();
  if (existingToken !== null) {
    restoreExisting(existingToken);
  } else if (params.credentialStore.hydrate !== undefined) {
    params.credentialStore
      .hydrate()
      .then(restoreExisting)
      .catch((hydrateErr: unknown) => {
        if (isCurrent()) params.boardStore.setError(classifyApiError(hydrateErr));
      });
  }
}

function handleExchangeError(params: UsePairingExchangeParams, err: unknown, isCurrent: () => boolean): void {
  const code = classifyApiError(err);
  const retrySeconds = extractRateLimitRetrySeconds(err);
  params.onCodeSettled();
  if (code === "CONTRACT_VERSION_MISMATCH") {
    params.onVersionMismatch();
    return;
  }
  restoreStoredCredentialAfterFailedExchange(params, isCurrent);
  params.onError(code, retrySeconds, extractInternalErrorDetail(err));
}

function activateIssuedToken(
  latest: UsePairingExchangeParams,
  token: string,
  swErrorCode: BoardApiErrorCode | null,
): void {
  latest.tokenHolder.set(token);
  latest.onTokenIssued(token);
  latest.onCodeSettled();
  if (swErrorCode !== null) {
    latest.boardStore.setError(swErrorCode);
    latest.onError(swErrorCode, null);
  } else {
    latest.onError(null, null);
  }
}

function awaitSwTakeover(params: {
  readonly container: ServiceWorkerContainerLike | null | undefined;
  readonly signal: AbortSignal;
  readonly onResolved: () => void;
  readonly onRejected: (err: unknown) => void;
}): void {
  const swOpts = params.container !== undefined
    ? { container: params.container, signal: params.signal }
    : { signal: params.signal };
  Promise.resolve()
    .then(() => waitForServiceWorkerTakeover(swOpts))
    .then(params.onResolved)
    .catch(params.onRejected);
}

function useSuccessTimerController() {
  const timerRef = useRef<ReturnType<typeof globalThis.setTimeout> | null>(null);
  const entryRef = useRef<PendingSuccessEntry | null>(null);

  const clearTimer = useCallback((): void => {
    if (timerRef.current !== null) {
      globalThis.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    entryRef.current = null;
  }, []);

  const scheduleTimer = useCallback(
    (entry: PendingSuccessEntry, delayMs: number, onFire: (token: string) => void): void => {
      clearTimer();
      entryRef.current = entry;
      timerRef.current = globalThis.setTimeout(() => {
        timerRef.current = null;
        const current = entryRef.current;
        entryRef.current = null;
        if (current !== null && current.isCurrent()) onFire(current.token);
      }, delayMs);
    },
    [clearTimer],
  );

  const consumePending = useCallback((): string | null => {
    const current = entryRef.current;
    clearTimer();
    return current !== null && current.isCurrent() ? current.token : null;
  }, [clearTimer]);

  return { clearTimer, scheduleTimer, consumePending };
}

function useTakeoverLifecycle() {
  const mountedRef = useRef<boolean>(true);
  const activeGenRef = useRef<number>(0);
  const takeoverAbortRef = useRef<AbortController | null>(null);
  const {
    clearTimer: clearSuccessTimer,
    scheduleTimer: scheduleSuccessTimer,
    consumePending: consumePendingSuccess,
  } = useSuccessTimerController();

  const abortActiveTakeover = useCallback((): void => {
    if (takeoverAbortRef.current !== null) {
      takeoverAbortRef.current.abort();
      takeoverAbortRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortActiveTakeover();
      clearSuccessTimer();
    };
  }, [abortActiveTakeover, clearSuccessTimer]);

  const nextGeneration = useCallback((): (() => boolean) => {
    activeGenRef.current += 1;
    const gen = activeGenRef.current;
    abortActiveTakeover();
    clearSuccessTimer();
    return () => mountedRef.current && activeGenRef.current === gen;
  }, [abortActiveTakeover, clearSuccessTimer]);

  const beginTakeoverSignal = useCallback((): {
    readonly controller: AbortController;
    readonly releaseIfCurrent: () => void;
  } => {
    abortActiveTakeover();
    const controller = new AbortController();
    takeoverAbortRef.current = controller;
    return {
      controller,
      releaseIfCurrent: () => {
        if (takeoverAbortRef.current === controller) takeoverAbortRef.current = null;
      },
    };
  }, [abortActiveTakeover]);

  return {
    nextGeneration,
    beginTakeoverSignal,
    scheduleSuccessTimer,
    consumePendingSuccess,
  };
}

function useTakeoverCompletionHandler(params: {
  readonly callbacksRef: React.RefObject<UsePairingExchangeParams>;
  readonly lifecycle: ReturnType<typeof useTakeoverLifecycle>;
  readonly setTransition: (next: PairingTransitionState) => void;
  readonly setIsSubmittingShortCode: (next: boolean) => void;
  readonly setIsAwaitingTakeover: (next: boolean) => void;
}) {
  const { callbacksRef, lifecycle, setTransition, setIsSubmittingShortCode, setIsAwaitingTakeover } = params;
  return useCallback(
    (data: ExchangePairingOutput, formattedShortCode: string | null, isCurrent: () => boolean): void => {
      if (!isCurrent()) return;
      callbacksRef.current.credentialStore.write(data.token);
      setIsSubmittingShortCode(false);
      setIsAwaitingTakeover(true);
      setTransition({ phase: "exchanging", deviceName: data.device.name, formattedShortCode });
      const { controller, releaseIfCurrent } = lifecycle.beginTakeoverSignal();
      awaitSwTakeover({
        container: callbacksRef.current.serviceWorkerContainer,
        signal: controller.signal,
        onResolved: () => {
          releaseIfCurrent();
          if (!isCurrent() || controller.signal.aborted) return;
          setIsAwaitingTakeover(false);
          const latest = callbacksRef.current;
          const delayMs = latest.pairingSuccessDelayMs ?? DEFAULT_PAIRING_SUCCESS_DELAY_MS;
          if (latest.tokenHolder.get() !== null || delayMs <= 0) {
            setTransition({ phase: "idle" });
            activateIssuedToken(latest, data.token, null);
            return;
          }
          setTransition({ phase: "succeeded", token: data.token, deviceName: data.device.name });
          lifecycle.scheduleSuccessTimer({ token: data.token, isCurrent }, delayMs, (readyToken) => {
            setTransition({ phase: "idle" });
            activateIssuedToken(callbacksRef.current, readyToken, null);
          });
        },
        onRejected: (swErr: unknown) => {
          releaseIfCurrent();
          if (!isCurrent() || controller.signal.aborted) return;
          setIsAwaitingTakeover(false);
          setTransition({ phase: "idle" });
          activateIssuedToken(callbacksRef.current, data.token, classifyApiError(swErr));
        },
      });
    },
    [callbacksRef, lifecycle, setIsAwaitingTakeover, setIsSubmittingShortCode, setTransition],
  );
}

export function useExchangePairingAction(params: UsePairingExchangeParams): ExchangePairingController {
  const [transition, setTransition] = useState<PairingTransitionState>({ phase: "idle" });
  const [isSubmittingShortCode, setIsSubmittingShortCode] = useState(false);
  const [isAwaitingTakeover, setIsAwaitingTakeover] = useState(false);
  const callbacksRef = useRef<UsePairingExchangeParams>(params);
  useEffect(() => { callbacksRef.current = params; });
  const lifecycle = useTakeoverLifecycle();
  const { mutate } = useMutation({
    ...params.apiBundle.orpc.pairing.exchange.mutationOptions(),
    networkMode: "always",
  });
  const handleExchangeSuccess = useTakeoverCompletionHandler({
    callbacksRef, lifecycle, setTransition, setIsSubmittingShortCode, setIsAwaitingTakeover,
  });

  const enterBoardNow = useCallback((): void => {
    const token = lifecycle.consumePendingSuccess();
    if (token === null) return;
    setTransition({ phase: "idle" });
    activateIssuedToken(callbacksRef.current, token, null);
  }, [lifecycle]);

  const cancelPendingTakeover = useCallback((): void => {
    lifecycle.nextGeneration();
    setIsSubmittingShortCode(false);
    setIsAwaitingTakeover(false);
    setTransition({ phase: "idle" });
  }, [lifecycle]);

  const exchangeInput = useCallback(
    (input: ExchangePairingInput): void => {
      const isCurrent = lifecycle.nextGeneration();
      const formattedShortCode = input.kind === "short_code" ? formatPairingShortCode(input.shortCode) : null;
      setIsAwaitingTakeover(false);
      setIsSubmittingShortCode(input.kind === "short_code");
      setTransition({ phase: "exchanging", deviceName: input.deviceName ?? "", formattedShortCode });
      callbacksRef.current.onPairingStarted?.();
      mutate(input, {
        onSuccess: (data: ExchangePairingOutput) => { handleExchangeSuccess(data, formattedShortCode, isCurrent); },
        onError: (err: unknown) => {
          if (!isCurrent()) return;
          setIsSubmittingShortCode(false);
          setIsAwaitingTakeover(false);
          setTransition({ phase: "idle" });
          handleExchangeError(callbacksRef.current, err, isCurrent);
        },
      });
    },
    [handleExchangeSuccess, lifecycle, mutate],
  );

  return {
    exchangeInput, transition, isSubmittingShortCode,
    isAwaitingTakeover, enterBoardNow, cancelPendingTakeover,
  };
}
