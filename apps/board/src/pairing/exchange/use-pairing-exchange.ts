import type { ExchangePairingInput, ExchangePairingOutput } from "@orca-board/contract";
import { useMutation } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  classifyApiError,
  extractRateLimitRetrySeconds,
  type BoardApiClientBundle,
  type BoardApiErrorCode,
} from "../../shared/api/api-client.ts";
import type { BoardStore } from "../../agents/state/board-store.ts";
import type { CredentialStore } from "../shell/auth.ts";
import {
  waitForServiceWorkerTakeover,
  type ServiceWorkerContainerLike,
} from "../shell/register-service-worker.ts";

export interface PairingTokenHolder {
  get(): string | null;
  set(next: string | null): void;
}

export interface UsePairingExchangeParams {
  readonly apiBundle: BoardApiClientBundle;
  readonly credentialStore: CredentialStore;
  readonly boardStore: BoardStore;
  readonly tokenHolder: PairingTokenHolder;
  readonly serviceWorkerContainer: ServiceWorkerContainerLike | null | undefined;
  readonly onPairingStarted?: () => void;
  readonly onTokenIssued: (token: string) => void;
  readonly onCodeSettled: () => void;
  readonly onVersionMismatch: () => void;
  readonly onError: (
    code: BoardApiErrorCode | null,
    retryAfterSeconds?: number | null,
  ) => void;
}

export interface ExchangePairingController {
  readonly exchangeInput: (input: ExchangePairingInput) => void;
  readonly isSubmittingShortCode: boolean;
  readonly isAwaitingTakeover: boolean;
  readonly cancelPendingTakeover: () => void;
}

function restoreStoredCredentialAfterFailedExchange(
  params: UsePairingExchangeParams,
  isCurrent: () => boolean,
): void {
  const restoreExisting = (existingToken: string | null): void => {
    if (!isCurrent()) return;
    if (existingToken !== null && params.tokenHolder.get() === null) {
      params.tokenHolder.set(existingToken);
      params.onTokenIssued(existingToken);
    }
  };
  const existingToken = params.credentialStore.read();
  if (existingToken !== null) {
    restoreExisting(existingToken);
  } else if (params.credentialStore.hydrate !== undefined) {
    params.credentialStore
      .hydrate()
      .then(restoreExisting)
      .catch((hydrateErr: unknown) => {
        if (isCurrent()) {
          params.boardStore.setError(classifyApiError(hydrateErr));
        }
      });
  }
}

function handleExchangeError(
  params: UsePairingExchangeParams,
  err: unknown,
  isCurrent: () => boolean,
): void {
  const code = classifyApiError(err);
  const retrySeconds = extractRateLimitRetrySeconds(err);
  params.onCodeSettled();
  if (code === "CONTRACT_VERSION_MISMATCH") {
    params.onVersionMismatch();
    return;
  }
  restoreStoredCredentialAfterFailedExchange(params, isCurrent);
  params.onError(code, retrySeconds);
}

function awaitTakeoverAndActivate(params: {
  readonly token: string;
  readonly signal: AbortSignal;
  readonly isCurrent: () => boolean;
  readonly getCallbacks: () => UsePairingExchangeParams;
  readonly onSettledController: () => void;
}): void {
  const current = params.getCallbacks();
  const swOptions =
    current.serviceWorkerContainer !== undefined
      ? { container: current.serviceWorkerContainer, signal: params.signal }
      : { signal: params.signal };
  Promise.resolve()
    .then(() => waitForServiceWorkerTakeover(swOptions))
    .then(() => {
      params.onSettledController();
      if (!params.isCurrent() || params.signal.aborted) return;
      const latest = params.getCallbacks();
      latest.tokenHolder.set(params.token);
      latest.onTokenIssued(params.token);
      latest.onCodeSettled();
      latest.onError(null, null);
    })
    .catch((swErr: unknown) => {
      params.onSettledController();
      if (params.isCurrent() && !params.signal.aborted) {
        const latest = params.getCallbacks();
        const errCode = classifyApiError(swErr);
        latest.tokenHolder.set(params.token);
        latest.onTokenIssued(params.token);
        latest.onCodeSettled();
        latest.boardStore.setError(errCode);
        latest.onError(errCode, null);
      }
    });
}

function useTakeoverLifecycle() {
  const mountedRef = useRef<boolean>(true);
  const activeGenRef = useRef<number>(0);
  const takeoverAbortRef = useRef<AbortController | null>(null);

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
    };
  }, [abortActiveTakeover]);

  const nextGeneration = useCallback((): (() => boolean) => {
    activeGenRef.current += 1;
    const gen = activeGenRef.current;
    abortActiveTakeover();
    return () => mountedRef.current && activeGenRef.current === gen;
  }, [abortActiveTakeover]);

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
        if (takeoverAbortRef.current === controller) {
          takeoverAbortRef.current = null;
        }
      },
    };
  }, [abortActiveTakeover]);

  return { nextGeneration, beginTakeoverSignal };
}

export function useExchangePairingAction(
  params: UsePairingExchangeParams,
): ExchangePairingController {
  const [isSubmittingShortCode, setIsSubmittingShortCode] = useState(false);
  const [isAwaitingTakeover, setIsAwaitingTakeover] = useState(false);
  const callbacksRef = useRef<UsePairingExchangeParams>(params);
  useEffect(() => { callbacksRef.current = params; });
  const lifecycle = useTakeoverLifecycle();

  const { mutate } = useMutation({
    ...params.apiBundle.orpc.pairing.exchange.mutationOptions(),
    networkMode: "always",
  });

  const cancelPendingTakeover = useCallback((): void => {
    lifecycle.nextGeneration();
    setIsSubmittingShortCode(false);
    setIsAwaitingTakeover(false);
  }, [lifecycle]);

  const exchangeInput = useCallback(
    (input: ExchangePairingInput): void => {
      const isCurrent = lifecycle.nextGeneration();
      setIsAwaitingTakeover(false);
      setIsSubmittingShortCode(input.kind === "short_code");
      callbacksRef.current.onPairingStarted?.();
      mutate(input, {
        onSuccess: (data: ExchangePairingOutput) => {
          if (!isCurrent()) return;
          callbacksRef.current.credentialStore.write(data.token);
          setIsSubmittingShortCode(false);
          setIsAwaitingTakeover(true);
          const { controller, releaseIfCurrent } = lifecycle.beginTakeoverSignal();
          awaitTakeoverAndActivate({
            token: data.token,
            signal: controller.signal,
            isCurrent,
            getCallbacks: () => callbacksRef.current,
            onSettledController: () => {
              releaseIfCurrent();
              if (isCurrent() && !controller.signal.aborted) setIsAwaitingTakeover(false);
            },
          });
        },
        onError: (err: unknown) => {
          if (!isCurrent()) return;
          setIsSubmittingShortCode(false);
          setIsAwaitingTakeover(false);
          handleExchangeError(callbacksRef.current, err, isCurrent);
        },
      });
    },
    [lifecycle, mutate],
  );

  return { exchangeInput, isSubmittingShortCode, isAwaitingTakeover, cancelPendingTakeover };
}
