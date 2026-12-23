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
