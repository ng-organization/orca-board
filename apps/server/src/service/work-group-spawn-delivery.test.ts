// 起人以后送任务的单测（不起后台；整条路的验收在 testing/work-groups-spawn-delivery.test.ts）。
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { deliverSpawnPrompt, deliveryNextStep } from "./work-group-spawn-delivery.ts";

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
  expect(outcome).toMatch(/not delivered.*call_failed/su);
});

it("终端撤掉了、这次建的目录也删了：说明里叫人先把目录建回来；目录还在就不这么说", () => {
  const gone = { terminalStopped: true, programId: "agy", machine: "box2", directory: "~/trees/wk" };
  const recreate = "That directory has been deleted again, so create it first.";
  expect(deliveryNextStep({ ...gone, directoryRemoved: true })).toContain(recreate);
  expect(deliveryNextStep({ ...gone, directoryRemoved: false })).not.toContain(recreate);
});

/** 一直在干、等不到空闲的终端，等到第 5 秒时出 `change` 这件事；返回第几秒判的失败。 */
async function failAfter(address: string, change: (core: FakeWorkGroupCore) => Promise<void>) {
  const core = new FakeWorkGroupCore("/srv");
  await core.addTerminal(address);
  const herdrClient = {
    ...core.client,
    listTerminals: async (all?: boolean) => {
      const listed = await core.client.listTerminals(all);
      return { ...listed, terminals: listed.terminals.map((terminal) => ({ ...terminal, reported: false, status: null })) };
    },
  };
  const startedAt = Date.now();
  const outcome = deliverSpawnPrompt({
    herdrClient, herdrDispatch: core.dispatch, address, prompt: "go", program: { id: "agy", statusReporting: "osc7501" },
  }).then(() => ({ text: "delivered", seconds: 0 }), (err: unknown) => ({ text: String(err), seconds: (Date.now() - startedAt) / 1_000 }));
  await vi.advanceTimersByTimeAsync(5_000);
  await change(core);
  await vi.advanceTimersByTimeAsync(61_000);
  expect(core.sends).toEqual([]);
  return outcome;
}

it("等待途中终端从列表里没了（比如组被解散）：当成已退出，马上判失败", async () => {
  const { text, seconds } = await failAfter("t9", (core) => core.remove("t9"));
  expect(text).toMatch(/not delivered.*state: exited/su);
  expect(seconds).toBeLessThan(7);
});

it("设备断线时它的终端不在列表里，不等于退出：接着查到 60 秒", async () => {
  const { text, seconds } = await failAfter("box2/t9", (core) => core.setRemoteState("unreachable"));
  expect(text).toMatch(/not delivered.*state: unknown/su);
  expect(seconds).toBeGreaterThan(55);
});

it("终端只有一次不在列表里（远端列表还没跟上）：不算退出，下一次查到空闲照常送到", async () => {
  const core = new FakeWorkGroupCore("/srv");
  await core.addTerminal("box2/t9");
  let looks = 0;
  const herdrClient = {
    ...core.client,
    listTerminals: async (all?: boolean) => {
      looks += 1;
      const listed = await core.client.listTerminals(all);
      return looks === 1 ? { ...listed, terminals: [] } : listed;
    },
  };
  const outcome = deliverSpawnPrompt({
    herdrClient, herdrDispatch: core.dispatch, address: "box2/t9", prompt: "go", program: { id: "agy", statusReporting: "osc7501" },
  }).then(() => "delivered", (err: unknown) => String(err));
  await vi.advanceTimersByTimeAsync(2_000);
  expect(await outcome).toBe("delivered");
  expect(core.sends.map((send) => send.text)).toEqual(["go"]);
});
