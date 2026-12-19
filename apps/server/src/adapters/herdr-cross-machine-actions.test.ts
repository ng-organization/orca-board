import { expect, it, vi } from "vitest";
import type { z } from "zod";
import { createHerdrClient } from "./herdr-client.ts";
import type { HerdrConnection, HerdrConnectionOptions } from "./herdr-connection.ts";
import { HerdrWaitResultSchema } from "./herdr-cross-machine-types.ts";
import { HerdrEventDispatcher } from "./herdr-notifications.ts";
import type { HerdrFactEvent } from "./herdr-types.ts";
import { createNoopLogger } from "./logger.ts";

interface RecordedWaitCall {
  readonly label: string;
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly timeoutMs: number | undefined;
}

function makeFakeConn(
  label: string,
  calls: RecordedWaitCall[],
  closeSpy: () => void,
  respond: (method: string, params: Record<string, unknown>) => unknown,
): HerdrConnection {
  let closed = false;
  return {
    async call<T>(
      method: string,
      params: Record<string, unknown>,
      schema: z.ZodType<T>,
      timeoutMs?: number,
    ): Promise<T> {
      calls.push({ label, method, params, timeoutMs });
      const raw = await respond(method, params);
      return schema.parse(raw);
    },
    isClosed: () => closed,
    close: () => {
      closed = true;
      closeSpy();
      return Promise.resolve();
    },
  };
}

it("waitTerminal sends explicit default timeout=180 and uses a longer local RPC deadline", async () => {
  const calls: RecordedWaitCall[] = [];
  const client = createHerdrClient({
    bin: "fake-hc",
    reconnectInitialMs: 50,
    reconnectMaxMs: 200,
    heartbeatTimeoutMs: 10_000,
    logger: createNoopLogger(),
    openConnection: (opts: HerdrConnectionOptions) =>
      makeFakeConn(opts.label, calls, vi.fn(), () => ({
        terminal: "t1",
        ended: false,
        reason: "timeout",
        from: null,
      })),
  });

  const result = await client.waitTerminal?.({ terminal: "t1" });
  expect(result).toMatchObject({ terminal: "t1", ended: false, reason: "timeout", from: null });
  expect(calls).toHaveLength(1);
  expect(calls[0]?.params["timeout"]).toBe(180);
  expect(calls[0]?.timeoutMs).toBeGreaterThan(180_000);

  await client.waitTerminal?.({ terminal: "t1", timeout: 45 });
  expect(calls[1]?.params["timeout"]).toBe(45);
  expect(calls[1]?.timeoutMs).toBeGreaterThan(45_000);
  await client.close();
});

it("waitTerminal opens a dedicated 'wait' connection and closes it on both success and failure", async () => {
  const labels: string[] = [];
  const closeSpies: ReturnType<typeof vi.fn<() => void>>[] = [];
  let attempt = 0;
  const client = createHerdrClient({
    bin: "fake-hc",
    reconnectInitialMs: 50,
    reconnectMaxMs: 200,
    heartbeatTimeoutMs: 10_000,
    logger: createNoopLogger(),
    openConnection: (opts: HerdrConnectionOptions) => {
      labels.push(opts.label);
      const closeSpy = vi.fn<() => void>();
      closeSpies.push(closeSpy);
      attempt += 1;
      const shouldFail = attempt === 2;
      return makeFakeConn(opts.label, [], closeSpy, () => {
        if (shouldFail) throw new Error("wait_failed");
        return { terminal: "t1", ended: true, reason: "exit", from: "box/t4" };
      });
    },
  });

  const ok = await client.waitTerminal?.({ terminal: "t1" });
  expect(ok).toMatchObject({ ended: true, from: "box/t4" });
  await expect(client.waitTerminal?.({ terminal: "t1" })).rejects.toThrow("wait_failed");

  expect(labels).toEqual(["wait", "wait"]);
  expect(closeSpies[0]).toHaveBeenCalledTimes(1);
  expect(closeSpies[1]).toHaveBeenCalledTimes(1);
  await client.close();
});

it("accepts optional/nullable from in HerdrWaitResultSchema and null terminal/machine in events", async () => {
  expect(HerdrWaitResultSchema.parse({ ended: true, reason: "exit" })).toEqual({
    ended: true,
    reason: "exit",
  });
  expect(HerdrWaitResultSchema.parse({ ended: true, reason: "status", from: "box/t4" }).from).toBe("box/t4");
  expect(HerdrWaitResultSchema.parse({ ended: false, reason: "timeout", from: null }).from).toBeNull();

  const events: HerdrFactEvent[] = [];
  const dispatcher = new HerdrEventDispatcher({
    logger: createNoopLogger(),
    isStale: () => false,
    getHandlers: () => ({
      onSnapshot: () => undefined,
      onEvent: (event) => {
        events.push(event);
      },
    }),
    listMachines: () => Promise.resolve([]),
    onActivity: () => undefined,
  });

  dispatcher.handleNotification(
    { method: "event", params: { seq: 1, type: "doc", terminal: null, machine: null, data: { name: "d", version: 1 } } },
    1,
  );
  dispatcher.handleNotification(
    { method: "event", params: { seq: 2, type: "doc", terminal: null, machine: "box", data: { name: "d", version: 2 } } },
    1,
  );
  await vi.waitFor(() => {
    expect(events).toHaveLength(2);
  });

  expect(events[0]).toEqual({ seq: 1, type: "doc", terminal: null, data: { name: "d", version: 1 } });
  expect("machine" in (events[0] ?? {})).toBe(false);
  expect(events[1]).toEqual({ seq: 2, type: "doc", terminal: null, machine: "box", data: { name: "d", version: 2 } });
});
