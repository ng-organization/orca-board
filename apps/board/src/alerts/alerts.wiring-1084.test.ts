// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { createBoardApiClient } from "../shared/api/api-client.ts";
import { createServiceWorkerPushHandlers, type AlertDisplayOptions } from "./service-worker-push.ts";

const API_ORIGIN = `${["http", "://"].join("")}127.0.0.1:47130`;
const SERVER_TIME = "2026-12-20T09:30:00.000Z";

it("forwards keepalive: true through BoardClientContext when reporting hidden presence", async () => {
  const seenRequests: Array<{ readonly path: string; readonly keepalive: boolean | undefined }> = [];
  const fakeFetch: typeof globalThis.fetch = (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    seenRequests.push({ path: new URL(req.url).pathname, keepalive: init?.keepalive });
    return Promise.resolve(
      new Response(JSON.stringify({ serverTime: SERVER_TIME, pushSuppressed: false, suppressUntil: null }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  };
  const bundle = createBoardApiClient({ baseUrl: API_ORIGIN, getToken: () => "tok-test", fetch: fakeFetch });

  await bundle.client.alerts.reportPresence({ visible: true }, { context: { keepalive: false } });
  await bundle.client.alerts.reportPresence({ visible: false }, { context: { keepalive: true } });

  expect(seenRequests).toEqual([
    { path: "/api/alerts/presence", keepalive: undefined },
    { path: "/api/alerts/presence", keepalive: true },
  ]);
});

it("sets renotify: true on push alerts so escalated alerts replace the same-tag alert visibly", async () => {
  const showNotification = vi.fn<(title: string, options: AlertDisplayOptions) => Promise<void>>(() =>
    Promise.resolve(),
  );
  const handlers = createServiceWorkerPushHandlers({
    origin: "https://board.example",
    showNotification,
    matchWindowClients: () => Promise.resolve([]),
    openWindow: () => Promise.resolve(null),
  });

  await handlers.handlePush(
    JSON.stringify({
      title: "Claude · orca-board",
      body: "Waiting for approval",
      tag: "agent:m1:t1",
      url: "/?agent=m1:t1&focus=waiting",
      kind: "waiting",
      merged: false,
      agentId: "m1:t1",
      questionId: null,
      unreadCounts: { total: 1, waiting: 1, error: 0, newReply: 0 },
    }),
  );

  expect(showNotification).toHaveBeenCalledTimes(1);
  expect(showNotification.mock.calls[0]?.[1]).toMatchObject({
    tag: "agent:m1:t1",
    renotify: true,
  });
});
