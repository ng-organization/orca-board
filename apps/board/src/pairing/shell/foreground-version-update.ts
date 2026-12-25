import { useCallback, useEffect, useRef, useState } from "react";
import {
  postUnsentDraftFlagToServiceWorker,
  subscribeServiceWorkerControllerChange,
  syncStandaloneModeToServiceWorker,
} from "../../alerts/service-worker-bridge.ts";
import { subscribeUnsentDraftChanges } from "../../conversation/delivery/unsent-drafts.ts";
import { subscribeForegroundReturn } from "../../shared/api/foreground-wake.ts";
import { reportBackgroundFailure } from "../../shared/errors/report-background-failure.ts";
import {
  tryGetBrowserStorage,
  tryReadStorageItem,
  tryWriteStorageItem,
  type StorageOpResult,
} from "../../shared/shell/safe-storage.ts";
import { SHELL_CACHE_PREFIX } from "./shell-assets.ts";

const AUTO_RELOAD_BUILD_ID_KEY = "orca-board.auto-reload-build-id";

const BUILD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.-]{0,127}$/u;

type OpResult<T> = StorageOpResult<T>;

function toErrorReason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parseValidBuildId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  return BUILD_ID_PATTERN.test(raw) ? raw : null;
}

function readBuildIdFromBody(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  if (!("buildId" in body)) return null;
  return parseValidBuildId(body.buildId);
}

async function fetchHealthBuildId(fetchHealth: () => Promise<Response>): Promise<OpResult<string | null>> {
  try {
    const response = await fetchHealth();
    if (!response.ok) {
      return { ok: false, reason: `health_status_${String(response.status)}` };
    }
    const body: unknown = await response.json();
    return { ok: true, value: readBuildIdFromBody(body) };
  } catch (err: unknown) {
    return { ok: false, reason: toErrorReason(err) };
  }
}

async function deleteSingleCache(cacheStorage: CacheStorage, name: string): Promise<OpResult<boolean>> {
  try {
    const deleted = await cacheStorage.delete(name);
    return { ok: true, value: deleted };
  } catch (err: unknown) {
    return { ok: false, reason: toErrorReason(err) };
  }
}

async function clearShellCaches(): Promise<OpResult<number>> {
  if (typeof globalThis.caches === "undefined") {
    return { ok: false, reason: "caches_unavailable" };
  }
  const cacheStorage = globalThis.caches;
  if (typeof cacheStorage.keys !== "function" || typeof cacheStorage.delete !== "function") {
    return { ok: false, reason: "caches_incomplete" };
  }
  try {
    const names = await cacheStorage.keys();
    const targets = names.filter((name) => name.startsWith(SHELL_CACHE_PREFIX));
    let deletedCount = 0;
    for (const name of targets) {
      const outcome = await deleteSingleCache(cacheStorage, name);
      if (!outcome.ok) {
        reportBackgroundFailure("shell_cache_clear", null, "cache_error");
      } else if (outcome.value) {
        deletedCount += 1;
      }
    }
    return { ok: true, value: deletedCount };
  } catch (err: unknown) {
    return { ok: false, reason: toErrorReason(err) };
  }
}

function readAutoReloadedBuildId(): OpResult<string | null> {
  const storageRes = tryGetBrowserStorage("session");
  if (!storageRes.ok) return storageRes;
  return tryReadStorageItem(storageRes.value, AUTO_RELOAD_BUILD_ID_KEY);
}

function writeAutoReloadedBuildId(buildId: string): OpResult<true> {
  const storageRes = tryGetBrowserStorage("session");
  if (!storageRes.ok || storageRes.value === null) {
    return { ok: false, reason: storageRes.ok ? "session_storage_unavailable" : storageRes.reason };
  }
  return tryWriteStorageItem(storageRes.value, AUTO_RELOAD_BUILD_ID_KEY, buildId);
}

function triggerPageReload(onReload?: () => void): void {
  if (onReload !== undefined) {
    onReload();
    return;
  }
  if (typeof window !== "undefined") {
    window.location.reload();
  }
}

export interface UseForegroundVersionUpdateParams {
  readonly disabled: boolean;
  readonly hasUnsentDraft: () => boolean;
  readonly fetchHealth: () => Promise<Response>;
  readonly onReload?: (() => void) | undefined;
}

export interface ForegroundVersionUpdateState {
  readonly updateAvailable: boolean;
  readonly reloadNow: () => void;
}

interface UpdateRuntimeState {
  disabled: boolean;
  hasUnsentDraft: () => boolean;
  fetchHealth: () => Promise<Response>;
  onReload: (() => void) | undefined;
  baseline: string | null;
  inFlightAutoReload: string | null;
  manualReloading: boolean;
  mounted: boolean;
}

function isCheckActive(state: UpdateRuntimeState): boolean {
  return state.mounted && !state.disabled;
}

async function runVersionCheck(
  state: UpdateRuntimeState,
  isReturnCheck: boolean,
  onUpdateAvailable: () => void,
): Promise<void> {
  const result = await fetchHealthBuildId(state.fetchHealth);
  if (!isCheckActive(state)) return;
  if (!result.ok) {
    reportBackgroundFailure("version_check", null, "network_error");
    return;
  }
  if (result.value === null) return;
  const nextBuildId = result.value;
  if (state.baseline === null) {
    state.baseline = nextBuildId;
    return;
  }
  if (!isReturnCheck || nextBuildId === state.baseline) return;
  if (state.hasUnsentDraft()) {
    onUpdateAvailable();
    return;
  }
  const previous = readAutoReloadedBuildId();
  const alreadyReloaded = previous.ok && previous.value === nextBuildId;
  if (state.inFlightAutoReload === nextBuildId || alreadyReloaded) {
    return;
  }
  state.inFlightAutoReload = nextBuildId;
  writeAutoReloadedBuildId(nextBuildId);
  const clearOutcome = await clearShellCaches();
  if (!clearOutcome.ok && clearOutcome.reason !== "caches_unavailable" && clearOutcome.reason !== "caches_incomplete") {
    reportBackgroundFailure("shell_cache_clear", null, "cache_error");
  }
  if (!isCheckActive(state)) return;
  triggerPageReload(state.onReload);
}

function schedulePostEffectCheck(onCheck: () => void): () => void {
  if (typeof MessageChannel === "undefined") return () => undefined;
  const channel = new MessageChannel();
  let canceled = false;
  const closeAll = (): void => {
    canceled = true;
    channel.port1.close();
    channel.port2.close();
  };
  channel.port1.addEventListener(
    "message",
    () => {
      const shouldRun = !canceled;
      closeAll();
      if (shouldRun) onCheck();
    },
    { once: true },
  );
  channel.port1.start();
  channel.port2.postMessage(0);
  return closeAll;
}

function useServiceWorkerAlertStateSync(
  stateRef: { readonly current: UpdateRuntimeState },
): void {
  const lastReportedDraftRef = useRef<boolean | null>(null);
  const cancelPostCheckRef = useRef<() => void>(() => undefined);

  const syncDraftFlag = useCallback(
    (force: boolean): void => {
      if (!stateRef.current.mounted) return;
      const next = stateRef.current.hasUnsentDraft();
      if (!force && lastReportedDraftRef.current === next) return;
      lastReportedDraftRef.current = next;
      postUnsentDraftFlagToServiceWorker(next);
    },
    [stateRef],
  );

  useEffect(() => {
    syncStandaloneModeToServiceWorker();
    syncDraftFlag(true);
    const unsubDrafts = subscribeUnsentDraftChanges(() => {
      syncDraftFlag(false);
      Promise.resolve()
        .then(() => {
          syncDraftFlag(false);
          if (lastReportedDraftRef.current === true) {
            cancelPostCheckRef.current();
            cancelPostCheckRef.current = schedulePostEffectCheck(() => {
              syncDraftFlag(false);
            });
          }
        })
        .catch((err: unknown) => {
          reportBackgroundFailure("draft_flag_sync", err);
        });
    });
    const unsubController = subscribeServiceWorkerControllerChange(() => {
      syncStandaloneModeToServiceWorker();
      syncDraftFlag(true);
    });
    return () => {
      cancelPostCheckRef.current();
      unsubDrafts();
      unsubController();
    };
  }, [syncDraftFlag]);

  useEffect(() => {
    syncDraftFlag(false);
  });
}

export function useForegroundVersionUpdate(
  params: UseForegroundVersionUpdateParams,
): ForegroundVersionUpdateState {
  const [updateAvailable, setUpdateAvailable] = useState<boolean>(false);
  const stateRef = useRef<UpdateRuntimeState>({
    disabled: params.disabled,
    hasUnsentDraft: params.hasUnsentDraft,
    fetchHealth: params.fetchHealth,
    onReload: params.onReload,
    baseline: null,
    inFlightAutoReload: null,
    manualReloading: false,
    mounted: true,
  });

  useEffect(() => {
    stateRef.current.disabled = params.disabled;
    stateRef.current.hasUnsentDraft = params.hasUnsentDraft;
    stateRef.current.fetchHealth = params.fetchHealth;
    stateRef.current.onReload = params.onReload;
  });

  useEffect(() => {
    const state = stateRef.current;
    state.mounted = true;
    const markAvailable = (): void => { setUpdateAvailable(true); };
    const reportFailure = (err: unknown): void => {
      reportBackgroundFailure("version_check", err, "network_error");
    };
    if (!state.disabled) {
      runVersionCheck(state, false, markAvailable).catch(reportFailure);
    }
    const unsubscribe = subscribeForegroundReturn(() => {
      if (!state.disabled) {
        runVersionCheck(state, true, markAvailable).catch(reportFailure);
      }
    });
    return () => {
      state.mounted = false;
      unsubscribe();
    };
  }, []);

  useServiceWorkerAlertStateSync(stateRef);

  const reloadNow = useCallback((): void => {
    const state = stateRef.current;
    if (state.manualReloading) return;
    state.manualReloading = true;
    clearShellCaches()
      .then((outcome) => {
        if (!outcome.ok && outcome.reason !== "caches_unavailable" && outcome.reason !== "caches_incomplete") {
          reportBackgroundFailure("shell_cache_clear", null, "cache_error");
        }
      })
      .catch((err: unknown) => {
        reportBackgroundFailure("shell_cache_clear", err, "cache_error");
      })
      .finally(() => {
        state.manualReloading = false;
        if (state.mounted) {
          triggerPageReload(state.onReload);
        }
      });
  }, []);

  return { updateAvailable: !params.disabled && updateAvailable, reloadNow };
}
