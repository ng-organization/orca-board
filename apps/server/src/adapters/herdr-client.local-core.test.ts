import { afterEach, expect, it, vi } from "vitest";
import type { z } from "zod";
import { createHerdrClient } from "./herdr-client.ts";
import { connectFailureReason } from "./herdr-sync.ts";
import type { HerdrConnection, HerdrConnectionOptions } from "./herdr-connection.ts";
import type { HerdrSnapshotPayload } from "./herdr-types.ts";
import { createNoopLogger, type ServerLogger } from "./logger.ts";

interface ProtocolConnOpts {
  readonly label: string;
  readonly onRpcCall: (method: string, params: Record<string, unknown>) => unknown;
  readonly recordedCalls: { readonly label: string; readonly method: string }[];
}

/**
 * Simulates real herdr-core protocol behavior:
 * after `events.subscribe`, that connection switches to notification-only mode
 * and never replies to subsequent JSON-RPC requests (so calls stay pending
 * until closed or timed out).
 */
function makeProtocolConn(opts: ProtocolConnOpts): HerdrConnection {
  let closed = false;
  let subscribed = false;
  const pendingRejects: ((err: Error) => void)[] = [];
  return {
    async call<T>(
      method: string,
      params: Record<string, unknown>,
      schema: z.ZodType<T>,
    ): Promise<T> {
      opts.recordedCalls.push({ label: opts.label, method });
      if (subscribed) {
        const { promise, reject } = Promise.withResolvers<T>();
        pendingRejects.push(reject);
        return await promise;
      }
      if (method === "events.subscribe") {
        subscribed = true;
      }
      const raw = await Promise.resolve(opts.onRpcCall(method, params));
      return schema.parse(raw);
    },
    isClosed: () => closed,
    close: () => {
      closed = true;
      for (const reject of pendingRejects) {
        reject(new Error(`herdr connection (${opts.label}) closed`));
      }
      pendingRejects.length = 0;
      return Promise.resolve();
    },
  };
}

function createRecordingLogger(): { readonly logger: ServerLogger; readonly warns: string[] } {
  const warns: string[] = [];
  const base = createNoopLogger();
  return {
    warns,
    logger: {
      ...base,
      warn: (event) => {
        warns.push(event);
      },
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

it("sends hello on the rpc connection (never after events.subscribe) and excludes hello latency from listDurationMs", async () => {
  let nowMs = 1_000;
  vi.spyOn(Date, "now").mockImplementation(() => nowMs);
  const snapshots: HerdrSnapshotPayload[] = [];
  const recordedCalls: { readonly label: string; readonly method: string }[] = [];

  const client = createHerdrClient({
    bin: "fake-hc",
    reconnectInitialMs: 50,
    reconnectMaxMs: 200,
    heartbeatTimeoutMs: 60_000,
    logger: createNoopLogger(),
    openConnection: (opts: HerdrConnectionOptions) =>
      makeProtocolConn({
        label: opts.label,
        recordedCalls,
        onRpcCall: (method) => {
          if (method === "events.subscribe") return { seq: 1, terminals: [] };
          if (method === "terminal.list") {
            nowMs += 50;
            return { terminals: [], hidden_finished: 0, machines: [] };
          }
          if (method === "hello") {
            nowMs += 3_000;
            return { core: { id: "local-core-id", name: "local-host" } };
          }
          throw new Error(`Unexpected method: ${method}`);
        },
      }),
  });

  await client.start({
    onSnapshot: (s) => {
      snapshots.push(s);
    },
    onEvent: () => undefined,
  });
  await client.close();

  expect(recordedCalls.filter((c) => c.label === "events")).toEqual([
    { label: "events", method: "events.subscribe" },
  ]);
  expect(recordedCalls.some((c) => c.label === "rpc" && c.method === "hello")).toBe(true);
  expect(snapshots).toHaveLength(1);
  expect(snapshots[0]?.localCore).toEqual({ id: "local-core-id", name: "local-host" });
  expect(snapshots[0]?.listDurationMs).toBe(50);
});

it("logs a warning and omits localCore when hello RPC fails on the rpc connection", async () => {
  const snapshots: HerdrSnapshotPayload[] = [];
  const recordedCalls: { readonly label: string; readonly method: string }[] = [];
  const { logger, warns } = createRecordingLogger();

  const client = createHerdrClient({
    bin: "fake-hc",
    reconnectInitialMs: 50,
    reconnectMaxMs: 200,
    heartbeatTimeoutMs: 60_000,
    logger,
    openConnection: (opts: HerdrConnectionOptions) =>
      makeProtocolConn({
        label: opts.label,
        recordedCalls,
        onRpcCall: (method) => {
          if (method === "events.subscribe") return { seq: 1, terminals: [] };
          if (method === "terminal.list") return { terminals: [], hidden_finished: 0, machines: [] };
          if (method === "hello") throw new Error("hello unsupported");
          throw new Error(`Unexpected method: ${method}`);
        },
      }),
  });

  await client.start({
    onSnapshot: (s) => {
      snapshots.push(s);
    },
    onEvent: () => undefined,
  });
  await client.close();

  expect(recordedCalls.filter((c) => c.label === "events")).toEqual([
    { label: "events", method: "events.subscribe" },
  ]);
  expect(snapshots).toHaveLength(1);
  expect(snapshots[0]?.localCore).toBeUndefined();
  expect(warns).toContain("herdr_hello_unavailable");
});

it("connectFailureReason reports client_stopped when clientStopped is true", () => {
  const err = Object.assign(new Error("closed during stop"), { code: "ECONNRESET" });
  expect(connectFailureReason(err, true)).toBe("client_stopped");
  expect(connectFailureReason(err, false)).toBe("ECONNRESET");
});
