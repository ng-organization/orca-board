// 一个读屏答得慢（或一直不答）的终端，接在真的读屏排队逻辑后面；配 `vi.useFakeTimers()` 用。
import type { z } from "zod";
import type { HerdrConnection } from "./herdr-rpc-protocol.ts";
import { createHerdrScreenReader } from "./herdr-screen-connections.ts";
import type { HerdrReadParams } from "./herdr-types.ts";

export interface SlowScreenTerminal {
  /** 读到的画面；读不到就抛错。 */
  readonly read: (params: Omit<HerdrReadParams, "terminal">) => Promise<string>;
  readonly show: (text: string) => void;
  readonly openNow: () => number;
}

/** 一个 `answerMs` 毫秒才答的终端（null = 永远不答），答的是读屏命令送到那一刻的画面；关一条连接要 `closeMs` 毫秒。 */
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
