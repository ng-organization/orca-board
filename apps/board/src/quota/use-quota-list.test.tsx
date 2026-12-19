// @vitest-environment happy-dom
import type { ListQuotaOutput } from "@orca-board/contract";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createBoardApiClient, type BoardApiClientBundle } from "../shared/api/api-client.ts";
import { useQuotaList, type QuotaListState } from "./use-quota-list.ts";

function makePayload(nowMs: number, nextManualRefreshAt: string | null = null, usedPct = 20): ListQuotaOutput {
  return {
    providers: [
      {
        provider: "claude_code",
        status: "ok",
        unavailableReason: null,
        dataUpdatedAt: new Date(nowMs).toISOString(),
        accounts: [
          {
            accountId: "1",
            slotNumber: 1,
            shortName: "main",
            active: true,
            disabled: false,
            planLabel: "Pro",
            fiveHour: { status: "measured", usedPct, resetsAt: null },
            sevenDay: { status: "measured", usedPct, resetsAt: null },
            extraPools: [],
            status: "ok",
            unavailableReason: null,
            dataUpdatedAt: new Date(nowMs).toISOString(),
            lastKnownAt: null,
            retryAt: null,
          },
        ],
      },
    ],
    fetchedAt: new Date(nowMs).toISOString(),
    cacheTtlSeconds: 180,
    nextManualRefreshAt,
  };
}

function makeApiBundle(
  impl: (input: { refresh?: boolean }, signal: AbortSignal | null) => Promise<ListQuotaOutput>,
): BoardApiClientBundle {
  return createBoardApiClient({
    baseUrl: "http://board.test",
    getToken: () => "tok-test",
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const refresh = new URL(url).searchParams.get("refresh") === "true";
      const signal = init?.signal ?? (input instanceof Request ? input.signal : null);
      try {
        const data = await impl(refresh ? { refresh: true } : {}, signal);
        return new Response(JSON.stringify(data), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      } catch (err: unknown) {
        return new Response(JSON.stringify({ code: "INTERNAL_ERROR", message: String(err) }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
    },
  });
}

function readFiveHourPct(state: QuotaListState): number | null {
  if (state.status !== "ready") return null;
  const win = state.data.providers[0]?.accounts[0]?.fiveHour;
  return win?.status === "measured" ? win.usedPct : null;
}

function dispatchVisibility(state: "visible" | "hidden"): void {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-18T10:00:00.000Z"));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("shows accurate cooldown seconds on the very first frame after staying idle on the page", async () => {
  const listSpy = vi.fn((input: { refresh?: boolean }) => {
    const now = Date.now();
    const nextAt = input.refresh === true ? new Date(now + 60_000).toISOString() : null;
    return Promise.resolve(makePayload(now, nextAt, input.refresh === true ? 35 : 20));
  });
  const apiBundle = makeApiBundle(listSpy);
  const { result } = renderHook(() =>
    useQuotaList({ apiBundle, onUnauthorized: vi.fn(), onVersionMismatch: vi.fn() }),
  );

  await flushMicrotasks();
  expect(result.current.state.status).toBe("ready");
  expect(result.current.cooldownSeconds).toBe(0);

  act(() => {
    vi.advanceTimersByTime(10 * 60_000);
    result.current.refresh();
  });
  await flushMicrotasks();

  expect(result.current.cooldownSeconds).toBe(60);

  act(() => { vi.advanceTimersByTime(1000); });
  expect(result.current.cooldownSeconds).toBe(59);

  act(() => { vi.advanceTimersByTime(59_000); });
  expect(result.current.cooldownSeconds).toBe(0);
});

it("promotes in-flight silent refresh triggered by expired cache instead of aborting into cooldown", async () => {
  const silentRefreshDeferred = Promise.withResolvers<ListQuotaOutput>();
  const capturedSignals: (AbortSignal | null)[] = [];
  let cachedSnapshot = makePayload(Date.now(), null, 10);
  let lastRefreshAttemptMs: number | null = null;
  let callCount = 0;

  const computeNextManualRefreshAt = (nowMs: number): string | null => {
    if (lastRefreshAttemptMs === null) return null;
    const unlockMs = lastRefreshAttemptMs + 60_000;
    return nowMs < unlockMs ? new Date(unlockMs).toISOString() : null;
  };

  const listSpy = vi.fn((input: { refresh?: boolean }, signal: AbortSignal | null) => {
    capturedSignals.push(signal);
    callCount += 1;
    const nowMs = Date.now();
    if (callCount === 1) return Promise.resolve(cachedSnapshot);

    const nextManualRefreshAt = computeNextManualRefreshAt(nowMs);
    if (input.refresh === true && nextManualRefreshAt !== null) {
      // Mirror quota-service.ts: manual refresh during cooldown returns old cache + 60s lock
      return Promise.resolve({ ...cachedSnapshot, nextManualRefreshAt });
    }

    // Mirror quota-service.ts: expired cache silent read starts real refresh & records attempt time
    lastRefreshAttemptMs = nowMs;
    return silentRefreshDeferred.promise.then((snapshot) => {
      cachedSnapshot = snapshot;
      return snapshot;
    });
  });

  const apiBundle = makeApiBundle(listSpy);
  const { result } = renderHook(() =>
    useQuotaList({ apiBundle, onUnauthorized: vi.fn(), onVersionMismatch: vi.fn() }),
  );

  await flushMicrotasks();
  expect(readFiveHourPct(result.current.state)).toBe(10);

  act(() => {
    vi.advanceTimersByTime(5 * 60_000);
    dispatchVisibility("hidden");
    dispatchVisibility("visible");
  });
  await flushMicrotasks();
  expect(listSpy).toHaveBeenCalledTimes(2);
  expect(capturedSignals[1]?.aborted).toBe(false);

  act(() => {
    result.current.refresh();
    result.current.refresh();
  });
  await flushMicrotasks();
  expect(capturedSignals[1]?.aborted).toBe(false);
  expect(listSpy).toHaveBeenCalledTimes(2);
  expect(result.current.state.status === "ready" && result.current.state.isRefreshing).toBe(true);

  const finishMs = Date.now();
  silentRefreshDeferred.resolve(makePayload(finishMs, computeNextManualRefreshAt(finishMs), 77));
  await flushMicrotasks();
  expect(listSpy).toHaveBeenCalledTimes(2);
  expect(readFiveHourPct(result.current.state)).toBe(77);
  expect(result.current.state.status === "ready" && result.current.state.isRefreshing).toBe(false);
  expect(result.current.cooldownSeconds).toBe(60);
});

it("follows up with manual refresh when promoted silent read returns without active cooldown", async () => {
  const silentCacheHitDeferred = Promise.withResolvers<ListQuotaOutput>();
  const manualRefreshDeferred = Promise.withResolvers<ListQuotaOutput>();
  const capturedSignals: (AbortSignal | null)[] = [];
  let callCount = 0;

  const listSpy = vi.fn((input: { refresh?: boolean }, signal: AbortSignal | null) => {
    capturedSignals.push(signal);
    callCount += 1;
    if (callCount === 1) return Promise.resolve(makePayload(Date.now(), null, 10));
    return input.refresh === true ? manualRefreshDeferred.promise : silentCacheHitDeferred.promise;
  });

  const apiBundle = makeApiBundle(listSpy);
  const { result } = renderHook(() =>
    useQuotaList({ apiBundle, onUnauthorized: vi.fn(), onVersionMismatch: vi.fn() }),
  );

  await flushMicrotasks();
  expect(readFiveHourPct(result.current.state)).toBe(10);

  act(() => {
    vi.advanceTimersByTime(5 * 60_000);
    dispatchVisibility("hidden");
    dispatchVisibility("visible");
  });
  await flushMicrotasks();
  expect(listSpy).toHaveBeenCalledTimes(2);
  expect(capturedSignals[1]?.aborted).toBe(false);

  act(() => { result.current.refresh(); });
  await flushMicrotasks();
  expect(capturedSignals[1]?.aborted).toBe(false);
  expect(listSpy).toHaveBeenCalledTimes(2);
  expect(result.current.state.status === "ready" && result.current.state.isRefreshing).toBe(true);

  silentCacheHitDeferred.resolve(makePayload(Date.now(), null, 22));
  await flushMicrotasks();
  expect(readFiveHourPct(result.current.state)).toBe(22);
  expect(result.current.state.status === "ready" && result.current.state.isRefreshing).toBe(true);
  expect(listSpy).toHaveBeenCalledTimes(3);
  expect(listSpy.mock.calls[2]?.[0]).toEqual({ refresh: true });

  const finishMs = Date.now();
  manualRefreshDeferred.resolve(makePayload(finishMs, new Date(finishMs + 60_000).toISOString(), 88));
  await flushMicrotasks();
  expect(readFiveHourPct(result.current.state)).toBe(88);
  expect(result.current.state.status === "ready" && result.current.state.isRefreshing).toBe(false);
  expect(result.current.cooldownSeconds).toBe(60);
});

it("surfaces error when a promoted silent refresh fails and aborts in-flight request on unmount", async () => {
  const silentDeferred = Promise.withResolvers<ListQuotaOutput>();
  const capturedSignals: (AbortSignal | null)[] = [];
  let callCount = 0;

  const listSpy = vi.fn((input: { refresh?: boolean }, signal: AbortSignal | null) => {
    capturedSignals.push(signal);
    callCount += 1;
    if (callCount === 1) return Promise.resolve(makePayload(Date.now(), null, 10));
    expect(input.refresh).not.toBe(true);
    return silentDeferred.promise;
  });

  const apiBundle = makeApiBundle(listSpy);
  const { result, unmount } = renderHook(() =>
    useQuotaList({ apiBundle, onUnauthorized: vi.fn(), onVersionMismatch: vi.fn() }),
  );

  await flushMicrotasks();
  act(() => {
    vi.advanceTimersByTime(5 * 60_000);
    dispatchVisibility("hidden");
    dispatchVisibility("visible");
  });
  await flushMicrotasks();
  act(() => { result.current.refresh(); });
  await flushMicrotasks();
  expect(capturedSignals[1]?.aborted).toBe(false);
  expect(listSpy).toHaveBeenCalledTimes(2);

  silentDeferred.reject(new Error("boom"));
  await flushMicrotasks();
  expect(result.current.state.status === "ready" && result.current.state.refreshError).not.toBeNull();
  expect(result.current.state.status === "ready" && result.current.state.isRefreshing).toBe(false);

  const unmountDeferred = Promise.withResolvers<ListQuotaOutput>();
  listSpy.mockImplementationOnce((input, signal) => {
    expect(input.refresh).not.toBe(true);
    capturedSignals.push(signal);
    return unmountDeferred.promise;
  });
  act(() => {
    vi.advanceTimersByTime(5 * 60_000);
    dispatchVisibility("hidden");
    dispatchVisibility("visible");
  });
  await flushMicrotasks();
  const unmountSignal = capturedSignals.at(-1);
  expect(unmountSignal?.aborted).toBe(false);
  unmount();
  expect(unmountSignal?.aborted).toBe(true);
});

it("applies serverTimeOffsetMs when computing cooldown seconds", async () => {
  const serverAheadMs = 5_000;
  const listSpy = vi.fn((input: { refresh?: boolean }) => {
    const serverNow = Date.now() + serverAheadMs;
    const nextAt = input.refresh === true ? new Date(serverNow + 60_000).toISOString() : null;
    return Promise.resolve(makePayload(serverNow, nextAt, 40));
  });
  const apiBundle = makeApiBundle(listSpy);
  const { result } = renderHook(() =>
    useQuotaList({ apiBundle, serverTimeOffsetMs: serverAheadMs, onUnauthorized: vi.fn(), onVersionMismatch: vi.fn() }),
  );

  await flushMicrotasks();
  act(() => { result.current.refresh(); });
  await flushMicrotasks();

  expect(result.current.cooldownSeconds).toBe(60);
});
