// 起人以后送任务的单测（不起后台；整条路的验收在 testing/work-groups-spawn-delivery.test.ts）。
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { deliverSpawnPrompt } from "./work-group-spawn-delivery.ts";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

async function deliver(listFailures: number) {
  const core = new FakeWorkGroupCore("/srv");
  await core.addTerminal("t9");
  let failed = 0;
  const herdrClient = {
    ...core.client,
    listTerminals: (all?: boolean) => {
      if (failed >= listFailures) return core.client.listTerminals(all);
      failed += 1;
      return Promise.reject(new Error("link hiccup"));
    },
  };
  const outcome = deliverSpawnPrompt({
    herdrClient,
    herdrDispatch: core.dispatch,
    address: "t9", prompt: "go", program: { id: "agy", statusReporting: "osc7501" },
  }).then(() => "delivered", (err: unknown) => String(err));
  await vi.advanceTimersByTimeAsync(61_000);
  return { outcome: await outcome, sent: core.sends.map((send) => send.text) };
}

it("查状态偶尔失败不算程序出错，下一次查到空闲照常送到", async () => {
  expect(await deliver(2)).toEqual({ outcome: "delivered", sent: ["go"] });
});

it("一直查不到状态：到 60 秒算没送到，不发，报错带上查不到的原因", async () => {
  const { outcome, sent } = await deliver(Number.POSITIVE_INFINITY);
  expect(sent).toEqual([]);
  expect(outcome).toMatch(/not delivered.*link hiccup/su);
});
