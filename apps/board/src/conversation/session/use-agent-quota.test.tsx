// @vitest-environment happy-dom
import {
  ConversationEventSchema,
  GetAgentQuotaOutputSchema,
  GetConversationOutputSchema,
  type AgentId,
  type ConversationTelemetry,
  type GetAgentQuotaOutput,
} from "@orca-board/contract";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createBoardApiClient, type BoardApiClientBundle } from "../../shared/api/api-client.ts";
import { createConversationStore } from "./conversation-store.ts";
import { useAgentQuota } from "./use-agent-quota.ts";

function makeMatchedAgentQuota(
  agentId: AgentId,
  usedPct: number,
  poolKey: string | null = null,
): GetAgentQuotaOutput {
  const nowIso = "2026-12-19T08:00:00.000Z";
  return GetAgentQuotaOutputSchema.parse({
    agentId,
    provider: "claude_code",
    status: "matched",
    unavailableReason: null,
    accountId: "2",
    slotNumber: 2,
    shortName: "claude-pro",
    poolKey,
    fiveHour: { status: "measured", usedPct, resetsAt: "2026-12-19T10:00:00.000Z" },
    sevenDay: { status: "measured", usedPct: 35, resetsAt: "2026-12-22T08:00:00.000Z" },
    hasHighUsage: usedPct >= 80,
    dataUpdatedAt: nowIso,
    stale: false,
    fetchedAt: nowIso,
  });
}

function makeTelemetry(usedTokens: number | null): ConversationTelemetry {
  return {
    modelId: "claude-opus-5-5",
    modelShortName: "Opus 5.5",
    modelFullName: "Claude Opus 5.5",
    effort: "xhigh",
    contextUsage:
      usedTokens !== null
        ? { usedTokens, maxTokens: 1_000_000, usedPct: usedTokens / 10_000 }
        : null,
  };
}

function makeAgentQuotaApiBundle(
  impl: (
    params: { readonly agentId: string; readonly modelId: string | null },
    signal: AbortSignal | null,
  ) => Promise<Response>,
): BoardApiClientBundle {
  return createBoardApiClient({
    baseUrl: "http://board.test",
    getToken: () => "tok-943",
    fetch: (input, init) => {
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const parsedUrl = new URL(rawUrl);
      const agentId = decodeURIComponent(parsedUrl.pathname.split("/").at(-1) ?? "");
      const modelId = parsedUrl.searchParams.get("modelId");
      const signal = init?.signal ?? (input instanceof Request ? input.signal : null);
      return impl({ agentId, modelId }, signal);
    },
  });
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function dispatchVisibility(state: "visible" | "hidden"): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  document.dispatchEvent(new Event("visibilitychange"));
}

async function flushAsync(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
}

afterEach(() => {
  cleanup();
});

it("stores telemetry across empty/conversation pages and updates live on conversation_telemetry_updated", () => {
  const store = createConversationStore();
  store.applyInitialPage(
    GetConversationOutputSchema.parse({
      agentId: "m1:t1", serverTime: "2026-12-19T08:00:00.000Z", conversationSeq: 1,
      hasPreviousSessions: false, telemetry: makeTelemetry(null),
      mode: "empty", sessionId: null, isCurrentSession: true, blocks: [], olderCursor: null, hasMoreOlder: false,
    }),
  );
  expect(store.getSnapshot().telemetry?.modelShortName).toBe("Opus 5.5");

  store.applyInitialPage(
    GetConversationOutputSchema.parse({
      agentId: "m1:t1", serverTime: "2026-12-19T08:01:00.000Z", conversationSeq: 2,
      hasPreviousSessions: false, telemetry: makeTelemetry(930_000),
      mode: "conversation", sessionId: "sess-1", isCurrentSession: true, blocks: [], olderCursor: null, hasMoreOlder: false,
    }),
  );
  expect(store.getSnapshot().telemetry?.contextUsage?.usedPct).toBe(93);

  const status = store.applyEvent(
    ConversationEventSchema.parse({
      kind: "conversation_telemetry_updated", seq: 3, serverTime: "2026-12-19T08:02:00.000Z",
      agentId: "m1:t1", sessionId: "sess-1", telemetry: makeTelemetry(280_000),
    }),
  );
  expect(status).toBe("applied");
  expect(store.getSnapshot().telemetry?.contextUsage?.usedTokens).toBe(280_000);
  expect(store.getSnapshot().telemetry?.contextUsage?.usedPct).toBe(28);

  store.reset();
  expect(store.getSnapshot().telemetry).toBeNull();
});

interface QuotaHookProps {
  readonly agentId: AgentId;
  readonly modelId: string | null;
  readonly enabled: boolean;
}

it("fetches agent quota when enabled, refetches on modelId update, and clears immediately when switching agentId or disabling", async () => {
  const captured: { readonly agentId: string; readonly modelId: string | null; readonly signal: AbortSignal | null }[] = [];
  const firstDeferred = Promise.withResolvers<Response>();

  const apiBundle = makeAgentQuotaApiBundle((req, signal) => {
    captured.push({ ...req, signal });
    if (captured.length === 1) return firstDeferred.promise;
    const pool = req.modelId === "claude-sonnet-5-5" ? "third_party" : null;
    return Promise.resolve(jsonResponse(makeMatchedAgentQuota(req.agentId, 82, pool)));
  });

  const initialProps: QuotaHookProps = { agentId: "m1:t1", modelId: null, enabled: true };
  const { result, rerender } = renderHook(
    (props: QuotaHookProps) =>
      useAgentQuota({ ...props, apiBundle, onUnauthorized: vi.fn(), onVersionMismatch: vi.fn() }),
    { initialProps },
  );

  await flushAsync();
  expect(result.current).toBeNull();
  expect(captured).toHaveLength(1);
  expect(captured[0]?.signal?.aborted).toBe(false);

  rerender({ agentId: "m1:t1", modelId: "claude-sonnet-5-5", enabled: true });
  expect(captured[0]?.signal?.aborted).toBe(true);
  await flushAsync();
  expect(result.current?.poolKey).toBe("third_party");
  expect(result.current?.hasHighUsage).toBe(true);

  rerender({ agentId: "m1:t2", modelId: null, enabled: true });
  expect(result.current).toBeNull();
  await flushAsync();
  expect(result.current?.agentId).toBe("m1:t2");

  rerender({ agentId: "m1:t2", modelId: null, enabled: false });
  expect(result.current).toBeNull();
});

it("silently retains existing quota and never throws when foreground refresh fails offline", async () => {
  let offline = false;
  let calls = 0;
  const onUnauthorized = vi.fn();
  const onVersionMismatch = vi.fn();

  const apiBundle = makeAgentQuotaApiBundle((req) => {
    calls += 1;
    if (offline) return Promise.reject(new TypeError("Failed to fetch"));
    return Promise.resolve(jsonResponse(makeMatchedAgentQuota(req.agentId, 84)));
  });

  const { result } = renderHook(() =>
    useAgentQuota({
      agentId: "m1:t1", modelId: "claude-opus-5-5", enabled: true,
      apiBundle, onUnauthorized, onVersionMismatch,
    }),
  );

  await flushAsync();
  expect(calls).toBe(1);
  expect(result.current?.hasHighUsage).toBe(true);

  offline = true;
  act(() => {
    dispatchVisibility("hidden");
    dispatchVisibility("visible");
  });
  await flushAsync();

  expect(calls).toBe(2);
  expect(result.current?.hasHighUsage).toBe(true);
  expect(onUnauthorized).not.toHaveBeenCalled();
  expect(onVersionMismatch).not.toHaveBeenCalled();
});

it("debounces refetch on details open and telemetry update only for self-reported or unavailable quota", async () => {
  vi.useFakeTimers();
  try {
    let calls = 0;
    let source: "session_self_reported" | "account_pool" = "session_self_reported";
    const apiBundle = makeAgentQuotaApiBundle((req) => {
      calls += 1;
      const isSelf = source === "session_self_reported";
      return Promise.resolve(jsonResponse({
        ...makeMatchedAgentQuota(req.agentId, 20 + calls * 10), source,
        accountId: isSelf ? null : "2", slotNumber: isSelf ? null : 2,
        shortName: isSelf ? null : "claude-pro",
        staleAt: isSelf ? "2026-12-19T08:15:00.000Z" : null,
      }));
    });
    const renderQuota = (detailsOpenNonce: number, telemetryRefreshKey: number) => ({
      agentId: "m1:t1", modelId: "claude-opus-5-5", enabled: true, detailsOpenNonce, telemetryRefreshKey,
      apiBundle, onUnauthorized: vi.fn(), onVersionMismatch: vi.fn(),
    });
    const { rerender } = renderHook(
      (props: { readonly open: number; readonly tel: number }) => useAgentQuota(renderQuota(props.open, props.tel)),
      { initialProps: { open: 0, tel: 0 } },
    );
    await flushAsync();
    expect(calls).toBe(1);

    rerender({ open: 1, tel: 0 });
    rerender({ open: 1, tel: 1 });
    act(() => { vi.advanceTimersByTime(249); });
    expect(calls).toBe(1);
    act(() => { vi.advanceTimersByTime(10); });
    await flushAsync();
    expect(calls).toBe(2);

    source = "account_pool";
    rerender({ open: 2, tel: 1 });
    act(() => { vi.advanceTimersByTime(500); });
    await flushAsync();
    expect(calls).toBe(3);

    rerender({ open: 3, tel: 2 });
    act(() => { vi.advanceTimersByTime(500); });
    await flushAsync();
    expect(calls).toBe(3);
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  { was: "self-reported", first: { source: "session_self_reported", staleAt: "2026-12-19T08:15:00.000Z" } },
  { was: "unavailable", first: { status: "unavailable", unavailableReason: "session_quota_missing", source: null, accountId: null, slotNumber: null, shortName: null, fiveHour: null, sevenDay: null } },
])("shows the refetched numbers after opening the details of $was quota", async ({ first }) => {
  vi.useFakeTimers();
  try {
    const answers = [first, { source: "session_self_reported", staleAt: "2026-12-19T08:15:00.000Z" }];
    let calls = 0;
    const apiBundle = makeAgentQuotaApiBundle((req) => {
      const answer = answers[calls];
      calls += 1;
      return Promise.resolve(jsonResponse({ ...makeMatchedAgentQuota(req.agentId, 15 + calls * 15), ...answer }));
    });
    const onUnauthorized = vi.fn();
    const { result, rerender } = renderHook(
      (props: { readonly open: number }) => useAgentQuota({
        agentId: "m1:t1", modelId: null, enabled: true, detailsOpenNonce: props.open,
        apiBundle, onUnauthorized, onVersionMismatch: onUnauthorized,
      }),
      { initialProps: { open: 0 } },
    );
    await flushAsync();
    expect(result.current?.source).toBe(first.source);

    rerender({ open: 1 });
    act(() => { vi.advanceTimersByTime(250); });
    await flushAsync();
    expect(calls).toBe(2);
    expect(result.current?.fiveHour).toMatchObject({ status: "measured", usedPct: 45 });
  } finally {
    vi.useRealTimers();
  }
});
