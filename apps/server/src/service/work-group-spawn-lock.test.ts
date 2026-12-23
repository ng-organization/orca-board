import { expect, it } from "vitest";
import { withGroupSpawnLock } from "./work-group-spawn-lock.ts";

it("同一工作组的任务严格一个接一个，前一个抛错不卡住后一个；不同组并行", async () => {
  const order: string[] = [];
  let releaseFirst: () => void = () => undefined;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const first = withGroupSpawnLock("wg-1-aaaaaa", async () => { order.push("first-start"); await firstGate; order.push("first-end"); throw new Error("boom"); });
  const second = withGroupSpawnLock("wg-1-aaaaaa", () => { order.push("second"); return Promise.resolve("ok"); });
  const other = await withGroupSpawnLock("wg-2-bbbbbb", () => { order.push("other"); return Promise.resolve("other"); });
  expect(other).toBe("other");
  expect(order).toEqual(["first-start", "other"]);
  releaseFirst();
  await expect(first).rejects.toThrow("boom");
  expect(await second).toBe("ok");
  expect(order).toEqual(["first-start", "other", "first-end", "second"]);
});
