import { SEND_CALL_TIMEOUT_MS } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";

const tailsByClient = new WeakMap<HerdrClientPort, Map<string, Promise<void>>>();

/**
 * 同一个「要你定」一次只办一件：答它和用新问法顶掉它都从这里排队，所以两个人同时答只送一遍，
 * 送到一半也不会被换掉。只在这一个后台里排，够用；前一件失败也放行后一件。
 * `task` 里不要再为同一条排队，会自己等自己。
 */
export function runInAskLane<T>(herdrClient: HerdrClientPort, groupId: string, entryId: string, task: () => Promise<T>): Promise<T> {
  let tails = tailsByClient.get(herdrClient);
  if (tails === undefined) tailsByClient.set(herdrClient, tails = new Map<string, Promise<void>>());
  const lane = tails;
  const key = `${groupId} ${entryId}`;
  const run = (lane.get(key) ?? Promise.resolve()).then(task);
  const leave = (): void => { if (lane.get(key) === tail) lane.delete(key); };
  const tail = run.then(leave, leave);
  lane.set(key, tail);
  return run;
}

const RECORD_MARGIN_MS = 5_000;
/** 换负责人最多等这么久：发话自己到点会放弃，再留一点给发完以后记进收件箱。 */
export const ASK_LANES_WAIT_MS = SEND_CALL_TIMEOUT_MS + RECORD_MARGIN_MS;

/**
 * 等这个组眼下排着的都办完；到了上限还没办完返回 `false`，那几件照旧往下办。只等叫的时候已经在排的，后来的不管。
 * 队里的活不许反过来等叫这个函数的人，不然每次都等到上限。
 */
export async function waitForAskLanes(herdrClient: HerdrClientPort, groupId: string): Promise<boolean> {
  const busy = [...(tailsByClient.get(herdrClient) ?? [])].flatMap(([key, tail]) => (key.startsWith(`${groupId} `) ? [tail] : []));
  if (busy.length === 0) return true;
  let timer: NodeJS.Timeout | undefined;
  const timeUp = new Promise<boolean>((resolve) => { timer = setTimeout(() => { resolve(false); }, ASK_LANES_WAIT_MS); });
  try {
    return await Promise.race([Promise.all(busy).then(() => true), timeUp]);
  } finally {
    clearTimeout(timer);
  }
}
