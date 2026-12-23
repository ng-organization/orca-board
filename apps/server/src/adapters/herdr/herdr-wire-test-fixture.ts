// 夹具：真的 createHerdrDispatch，只把连接换成记账的假连接，量的是真正交给 hc 的参数。
// 想看「发出去的话有没有外壳」就看这里的 terminal.send，不要在 sendToTerminal 那层看：那一层看不出来。
import type { z } from "zod";
import { createHerdrDispatch, type HerdrDispatchPort } from "../herdr-dispatch.ts";
import type { HerdrConnection } from "../herdr-connection.ts";
import { createNoopLogger } from "../logger.ts";

/** 产品自己发的话要带的外壳，写法跟 `hc send` 自己加的一样。 */
const PRODUCT_OPEN_TAG = '<hc from="orca-board">';
const PRODUCT_CLOSE_TAG = "</hc>";

interface WireCall {
  readonly method: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly timeoutMs: number | undefined;
}

type WireAnswer = (method: string, params: Readonly<Record<string, unknown>>) => unknown;

export interface HerdrWire {
  readonly dispatch: HerdrDispatchPort;
  readonly calls: readonly WireCall[];
  /** 开了还没关的连接数。 */
  readonly openConnections: () => number;
  /** 真正交给 hc 的 terminal.send 文字；给了 `terminal` 就只看发到那个终端的。 */
  readonly sentTexts: (terminal?: string) => readonly string[];
}

export function productEnvelope(body: string): string {
  return `${PRODUCT_OPEN_TAG}${body}${PRODUCT_CLOSE_TAG}`;
}

function defaultAnswer(method: string): unknown {
  if (method === "terminal.send") return { started: true, status: "working", turn: 2 };
  if (method === "terminal.keys") return { status: "idle", turn: 1 };
  throw new Error(`herdr wire fixture has no default answer for ${method}`);
}

export function createHerdrWire(answer: WireAnswer = defaultAnswer): HerdrWire {
  const calls: WireCall[] = [];
  let open = 0;
  const openConnection = (): HerdrConnection => {
    let closed = false;
    open += 1;
    return {
      async call<T>(method: string, params: Record<string, unknown>, resultSchema: z.ZodType<T>, timeoutMs?: number): Promise<T> {
        calls.push({ method, params, timeoutMs });
        return resultSchema.parse(await answer(method, params));
      },
      isClosed: () => closed,
      close: () => {
        if (!closed) open -= 1;
        closed = true;
        return Promise.resolve();
      },
    };
  };
  return {
    dispatch: createHerdrDispatch({ bin: "fake-hc", logger: createNoopLogger(), openConnection }),
    calls,
    openConnections: () => open,
    sentTexts: (terminal) =>
      calls
        .filter((call) => call.method === "terminal.send" && (terminal === undefined || call.params["terminal"] === terminal))
        .map((call) => String(call.params["text"])),
  };
}

/** 发一条、取回真正交给 hc 的那段文字。只传终端和文字，跟忘了写来源的新调用一样。 */
export async function sendAndCapture(text: string): Promise<string> {
  const wire = createHerdrWire();
  await wire.dispatch.sendToTerminal({ terminal: "t1", text });
  const sent = wire.sentTexts("t1");
  if (sent.length !== 1 || sent[0] === undefined) throw new Error(`expected exactly one terminal.send, got ${String(sent.length)}`);
  return sent[0];
}
