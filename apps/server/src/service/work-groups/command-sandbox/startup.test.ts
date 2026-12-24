// 带沙箱起的终端算不算「起来就退出」（#1505）：只看终端列表。
import { describe, expect, it, vi } from "vitest";
import type { HerdrListResult, HerdrTerminal } from "../../../adapters/herdr-types.ts";
import { FakeWorkGroupCore } from "../../../testing/work-groups-805-core-test-fixture.ts";
import { watchSandboxedStartup } from "./startup.ts";

async function terminalAt(address: string): Promise<{ readonly terminal: HerdrTerminal; readonly list: HerdrListResult }> {
  const core = new FakeWorkGroupCore("/srv/work");
  await core.addTerminal(address);
  const list = await core.client.listTerminals(true);
  const terminal = list.terminals.find((item) => item.address === address);
  if (terminal === undefined) throw new Error("fake terminal is missing");
  return { terminal, list };
}

/** 按顺序应答；用完了一直给最后一个。 */
function answering(...lists: readonly HerdrListResult[]) {
  let calls = 0;
  return {
    calls: () => calls,
    listTerminals: () => {
      const next = lists[Math.min(calls, lists.length - 1)];
      calls += 1;
      return next === undefined ? Promise.reject(new Error("link lost")) : Promise.resolve(next);
    },
  };
}

const withTerminals = (list: HerdrListResult, ...terminals: readonly HerdrTerminal[]): HerdrListResult => ({ ...list, terminals: [...terminals] });

describe("起来没有", () => {
  it("还没上报状态就接着等，之后退出了算退出，带退出码", async () => {
    const { terminal, list } = await terminalAt("t2");
    const silent: HerdrTerminal = { ...terminal, reported: false };
    const client = answering(withTerminals(list, silent), withTerminals(list, { ...silent, state: "finished", exit_code: 3 }));
    expect(await watchSandboxedStartup(client, silent, true)).toEqual({ exited: true, exitCode: 3 });
  });

  it("从不上报状态的程序看一眼就算起来了", async () => {
    const { terminal, list } = await terminalAt("t2");
    const client = answering(withTerminals(list, { ...terminal, reported: false }));
    expect(await watchSandboxedStartup(client, terminal, false)).toEqual({ exited: false });
    expect(client.calls()).toBe(1);
  });

  it("机器还连着、连着两次没列出来：算退出", async () => {
    const { terminal, list } = await terminalAt("t2");
    const client = answering(withTerminals(list), withTerminals(list));
    expect(await watchSandboxedStartup(client, terminal, true)).toEqual({ exited: true });
    expect(client.calls()).toBe(2);
  });

  it("机器断开时没列出来不算退出；一直看不到就照起来了办", async () => {
    const { terminal, list } = await terminalAt("t2");
    const away: HerdrTerminal = { ...terminal, address: "box/t2" };
    vi.useFakeTimers();
    try {
      const outcome = watchSandboxedStartup(answering({ ...withTerminals(list), machines: [] }), away, true);
      await vi.advanceTimersByTimeAsync(31_000);
      expect(await outcome).toEqual({ exited: false });
    } finally {
      vi.useRealTimers();
    }
  });
});
