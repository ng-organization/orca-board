// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import {
  HEALTH_PROBE_PATH,
  createHostReachabilityProbe,
  formatWithTailscaleHint,
  isFetchNetworkError,
  isNavigatorOffline,
} from "./host-reachability.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("classifies navigator offline state, TypeError fetch failures, and hint formatting", () => {
  expect(HEALTH_PROBE_PATH).toBe("/health");
  expect(isFetchNetworkError(new TypeError("Failed to fetch"))).toBe(true);
  expect(isFetchNetworkError({ name: "TypeError" })).toBe(true);
  expect(isFetchNetworkError(new Error("HTTP 503"))).toBe(false);
  expect(isFetchNetworkError(null)).toBe(false);
  expect(formatWithTailscaleHint("{hint}, then reload.", "Check Tailscale")).toBe(
    "Check Tailscale, then reload.",
  );

  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  expect(isNavigatorOffline()).toBe(true);
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  expect(isNavigatorOffline()).toBe(false);
});

it("distinguishes unreachable network failures, reachable HTTP responses, timeouts, and cancellations", async () => {
  vi.useFakeTimers();
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);

  const verdicts: string[] = [];
  const failProbe = createHostReachabilityProbe({
    fetchHealth: () => Promise.reject(new TypeError("Load failed")),
  });
  failProbe.start((v) => { verdicts.push(`fail:${v}`); });
  await vi.advanceTimersByTimeAsync(0);
  expect(verdicts).toEqual(["fail:unreachable"]);

  const okProbe = createHostReachabilityProbe({
    fetchHealth: () => Promise.resolve(new Response("unavailable", { status: 503 })),
  });
  okProbe.start((v) => { verdicts.push(`http:${v}`); });
  await vi.advanceTimersByTimeAsync(0);
  expect(verdicts).toEqual(["fail:unreachable", "http:reachable"]);

  const slowProbe = createHostReachabilityProbe({
    timeoutMs: 3_000,
    fetchHealth: (init) =>
      new Promise<Response>((...[, reject]) => {
        init.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      }),
  });
  slowProbe.start((v) => { verdicts.push(`slow:${v}`); });
  await vi.advanceTimersByTimeAsync(3_000);
  expect(verdicts).toEqual(["fail:unreachable", "http:reachable", "slow:indeterminate"]);

  let resolvePending: ((res: Response) => void) | undefined;
  const cancelledProbe = createHostReachabilityProbe({
    fetchHealth: () =>
      new Promise<Response>((resolve) => {
        resolvePending = resolve;
      }),
  });
  cancelledProbe.start((v) => { verdicts.push(`cancelled:${v}`); });
  cancelledProbe.cancel();
  resolvePending?.(new Response("ok", { status: 200 }));
  await vi.advanceTimersByTimeAsync(0);
  expect(verdicts).toEqual(["fail:unreachable", "http:reachable", "slow:indeterminate"]);
});
