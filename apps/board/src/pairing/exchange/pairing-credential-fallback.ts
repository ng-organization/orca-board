import type { BoardStore } from "../../agents/state/board-store.ts";
import {
  classifyApiError,
  extractInternalErrorDetail,
  extractRateLimitRetrySeconds,
  type BoardApiErrorCode,
  type InternalErrorDetail,
} from "../../shared/api/api-client.ts";
import type { CredentialStore } from "../shell/auth.ts";

type ExchangeErrorReporter = (
  code: BoardApiErrorCode | null,
  retryAfterSeconds?: number | null,
  internalDetail?: InternalErrorDetail | null,
) => void;

export interface ExchangeErrorFallbackParams {
  readonly credentialStore: CredentialStore;
  readonly boardStore: BoardStore;
  readonly tokenHolder: {
    get(): string | null;
    set(next: string | null): void;
  };
  readonly onTokenIssued: (token: string) => void;
  readonly onError: ExchangeErrorReporter;
  readonly onCodeSettled: () => void;
  readonly onVersionMismatch: () => void;
  readonly onUnauthenticatedFallback?: (() => void) | undefined;
}

function restoreStoredCredentialAfterFailedExchange(
  params: ExchangeErrorFallbackParams,
  isCurrent: () => boolean,
): void {
  const restoreExisting = (existingToken: string | null): void => {
    if (!isCurrent()) return;
    if (existingToken === null) {
      if (params.tokenHolder.get() === null) params.onUnauthenticatedFallback?.();
      return;
    }
    if (params.tokenHolder.get() !== null) return;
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
        if (isCurrent()) {
          if (params.tokenHolder.get() === null) params.onUnauthenticatedFallback?.();
          params.boardStore.setError(classifyApiError(hydrateErr));
        }
      });
  } else {
    restoreExisting(null);
  }
}

export function handleExchangeError(
  params: ExchangeErrorFallbackParams,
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
  params.onError(code, retrySeconds, extractInternalErrorDetail(err));
}
