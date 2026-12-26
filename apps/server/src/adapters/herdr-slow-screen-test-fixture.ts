import type { z } from "zod";
import type { HerdrConnection } from "./herdr-rpc-protocol.ts";
import { createHerdrScreenReader } from "./herdr-screen-connections.ts";
import type { HerdrReadParams } from "./herdr-types.ts";

export interface SlowScreenTerminal {
  readonly read: (params: Omit<HerdrReadParams, "terminal">) => Promise<string>;
  readonly show: (text: string) => void;
  readonly openNow: () => number;
}

export function startSlowScreenTerminal(answerMs: number | null, closeMs = 0): SlowScreenTerminal {
  let screen = "before";
  let open = 0;
  const connect = (): HerdrConnection => {
    open += 1;
    let closed = false;
    return {
      call<T>(method: string, params: Record<string, unknown>, schema: z.ZodType<T>, timeoutMs?: number): Promise<T> {
        const text = screen;
        return new Promise<T>((resolve, reject) => {
          if (answerMs !== null) setTimeout(() => { resolve(schema.parse({ text, complete: true, how: "screen" })); }, answerMs);
          if (timeoutMs !== undefined) setTimeout(() => { reject(new Error(`${method} ${JSON.stringify(params)} timed out after ${String(timeoutMs)}ms`)); }, timeoutMs);
        });
      },
      isClosed: () => closed,
      close: () => {
        if (!closed) open -= 1;
        closed = true;
        return closeMs === 0 ? Promise.resolve() : new Promise<void>((resolve) => { setTimeout(resolve, closeMs); });
      },
    };
  };
  const readScreen = createHerdrScreenReader(connect);
  return {
    read: (params) => readScreen({ terminal: "t2", ...params }).then(({ text }) => text),
    show: (text) => { screen = text; },
    openNow: () => open,
  };
}
