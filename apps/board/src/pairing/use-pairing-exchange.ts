import type { ExchangePairingInput, ExchangePairingOutput } from "@orca-board/contract";
import { useMutation } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  classifyApiError,
  extractRateLimitRetrySeconds,
  type BoardApiClientBundle,
  type BoardApiErrorCode,
} from "../shared/api-client.ts";
import type { BoardStore } from "../agents/board-store.ts";
import type { CredentialStore } from "./auth.ts";
import {
  waitForServiceWorkerTakeover,
  type ServiceWorkerContainerLike,
} from "./register-service-worker.ts";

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
  readonly isCurrent: () => boolean;
  readonly getCallbacks: () => UsePairingExchangeParams;
  readonly onClearAwaiting: () => void;
}): void {
  const current = params.getCallbacks();
  const swOptions =
    current.serviceWorkerContainer !== undefined
      ? { container: current.serviceWorkerContainer }
      : undefined;
  waitForServiceWorkerTakeover(swOptions)
    .then(() => {
      if (!params.isCurrent()) return;
      const latest = params.getCallbacks();
      params.onClearAwaiting();
      latest.tokenHolder.set(params.token);
      latest.onTokenIssued(params.token);
      latest.onCodeSettled();
      latest.onError(null, null);
    })
    .catch((swErr: unknown) => {
      if (params.isCurrent()) {
        params.getCallbacks().boardStore.setError(classifyApiError(swErr));
      }
    });
}

export function useExchangePairingAction(
  params: UsePairingExchangeParams,
): ExchangePairingController {
  const [isSubmittingShortCode, setIsSubmittingShortCode] = useState(false);
  const [isAwaitingTakeover, setIsAwaitingTakeover] = useState(false);
  const mountedRef = useRef<boolean>(true);
  const activeGenRef = useRef<number>(0);
  const callbacksRef = useRef<UsePairingExchangeParams>(params);
  useEffect(() => { callbacksRef.current = params; });
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const { mutate } = useMutation({
    ...params.apiBundle.orpc.pairing.exchange.mutationOptions(),
    networkMode: "always",
  });

  const cancelPendingTakeover = useCallback((): void => {
    activeGenRef.current += 1;
    setIsSubmittingShortCode(false);
    setIsAwaitingTakeover(false);
  }, []);

  const exchangeInput = useCallback(
    (input: ExchangePairingInput): void => {
      activeGenRef.current += 1;
      const gen = activeGenRef.current;
      const isCurrent = (): boolean => mountedRef.current && activeGenRef.current === gen;
      if (input.kind === "short_code") setIsSubmittingShortCode(true);
      mutate(input, {
        onSuccess: (data: ExchangePairingOutput) => {
          if (!isCurrent()) return;
          callbacksRef.current.credentialStore.write(data.token);
          setIsSubmittingShortCode(false);
          setIsAwaitingTakeover(true);
          awaitTakeoverAndActivate({
            token: data.token,
            isCurrent,
            getCallbacks: () => callbacksRef.current,
            onClearAwaiting: () => { setIsAwaitingTakeover(false); },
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
    [mutate],
  );

  return { exchangeInput, isSubmittingShortCode, isAwaitingTakeover, cancelPendingTakeover };
}
