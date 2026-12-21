import { expect, it, vi } from "vitest";
import type { z } from "zod";
import type { HerdrConnection, HerdrConnectionOptions } from "./herdr-connection.ts";
import { HerdrDispatchDeniedError } from "./herdr-connection.ts";
import { HerdrUnsafeKeyError, createDeniedHerdrDispatch, createHerdrDispatch } from "./herdr-dispatch.ts";
import { createNoopLogger } from "./logger.ts";

function makeFakeConnection(
  onCall: (method: string, params: Record<string, unknown>) => unknown,
): HerdrConnection {
  return {
    call<T>(method: string, params: Record<string, unknown>, resultSchema: z.ZodType<T>): Promise<T> {
      return Promise.resolve(resultSchema.parse(onCall(method, params)));
    },
    isClosed: () => false,
    close: vi.fn(() => Promise.resolve()),
  };
}

it("createHerdrDispatch routes typeSlashCommand and clearTypedSlashCommand on dedicated keys connection with strict validation", async () => {
  const calls: { readonly label: string; readonly method: string; readonly params: Record<string, unknown> }[] = [];
  const dispatch = createHerdrDispatch({
    bin: "fake-hc",
    logger: createNoopLogger(),
    openConnection(opts: HerdrConnectionOptions): HerdrConnection {
      return makeFakeConnection((method, params) => {
        calls.push({ label: opts.label, method, params });
        return { status: "idle", turn: 1 };
      });
    },
  });

  await dispatch.typeSlashCommand?.({ terminal: "t1", command: "compact", trailingSpace: true, submit: false });
  await dispatch.typeSlashCommand?.({ terminal: "t1", command: "clear", trailingSpace: false, submit: true });
  await dispatch.typeSlashCommand?.({ terminal: "t1", command: "plugin:cmd_1.2-x", trailingSpace: true, submit: true });
  await dispatch.clearTypedSlashCommand?.({ terminal: "t1", count: 3 });

  expect(calls.map((c) => c.params)).toEqual([
    { terminal: "t1", keys: ["/", "c", "o", "m", "p", "a", "c", "t", "space"] },
    { terminal: "t1", keys: ["/", "c", "l", "e", "a", "r", "enter"] },
    { terminal: "t1", keys: ["/", "p", "l", "u", "g", "i", "n", ":", "c", "m", "d", "_", "1", ".", "2", "-", "x", "space", "enter"] },
    { terminal: "t1", keys: ["backspace", "backspace", "backspace"] },
  ]);
  expect(calls.every((c) => c.label === "keys" && c.method === "terminal.keys")).toBe(true);

  for (const bad of ["", "/compact", "compact/sub", "ctrl+c", "alt+x", "compact arg", "紧凑", "a".repeat(161), "../x"]) {
    await expect(dispatch.typeSlashCommand?.({ terminal: "t1", command: bad }), bad).rejects.toThrow(HerdrUnsafeKeyError);
  }
  for (const badCount of [0, -1, 1.5, 163, Number.NaN]) {
    await expect(dispatch.clearTypedSlashCommand?.({ terminal: "t1", count: badCount }), String(badCount)).rejects.toThrow(HerdrUnsafeKeyError);
  }
  expect(calls).toHaveLength(4);

  const denied = createDeniedHerdrDispatch("stub_only");
  await expect(denied.typeSlashCommand?.({ terminal: "t1", command: "clear", submit: true })).rejects.toThrow(HerdrDispatchDeniedError);
  await expect(denied.clearTypedSlashCommand?.({ terminal: "t1", count: 6 })).rejects.toThrow(HerdrDispatchDeniedError);
});
