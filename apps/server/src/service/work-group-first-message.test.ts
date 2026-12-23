// 没停在框上、第一句话却没送到的单测：分清是哪一步没成，下一步怎么办，撤剩下什么。
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { HerdrRpcError } from "../adapters/herdr-rpc-protocol.ts";
import type { HerdrStatus } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { deliverFirstMessage } from "./work-group-first-message.ts";
import { reportLaunchFailure } from "./work-group-launch-failure.ts";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

interface Setup {
  readonly state: HerdrStatus["state"];
  readonly sendError?: Error;
  /** 起来几毫秒以后退出。 */
  readonly exitsAfterMs?: number;
  readonly reportsStatus?: boolean;
  /** 失败以后终端还留着。 */
  readonly staysAfter?: boolean;
  readonly leftovers?: readonly string[];
}

async function run(setup: Setup) {
  const core = new FakeWorkGroupCore("/srv");
  await core.addTerminal("t9");
  const bornAt = Date.now();
  let sends = 0;
  let removed = false;
  const logs: string[] = [];
  const log = (event: string, fields?: unknown): void => { logs.push(`${event} ${JSON.stringify(fields)}`); };
  const logger = { ...createNoopLogger(), info: log, warn: log };
  const herdrClient: typeof core.client = {
    ...core.client,
    listTerminals: async (all) => {
      const listed = await core.client.listTerminals(all);
      const exited = setup.exitsAfterMs !== undefined && Date.now() - bornAt >= setup.exitsAfterMs;
      const terminals = listed.terminals.map((terminal) => ({ ...terminal, state: exited ? "finished" as const : "live" as const, reported: true, status: { state: setup.state } }));
      return { ...listed, terminals: removed ? [] : terminals };
    },
    readTerminalScreen: () => Promise.resolve({ text: "SCREEN-MARK", complete: true, how: "plain" }),
    execOnMachine: () => Promise.resolve(fakeHcExecResult({ code: 1 })),
  };
  const outcome = deliverFirstMessage({
    herdrClient, logger, address: "t9", prompt: "go", place: { cwd: "/work/wt", machine: "m1" },
    herdrDispatch: {
      ...core.dispatch,
      sendToTerminal: () => {
        sends += 1;
        return setup.sendError !== undefined ? Promise.reject(setup.sendError) : Promise.resolve({ started: false, status: setup.state, turn: 99 });
      },
    },
    program: { id: "claude_code", adapter: "builtin:claude_code", statusReporting: setup.reportsStatus === false ? "unknown" : "osc7501" },
  }).then(() => "delivered", async (err: unknown) => {
    removed = setup.staysAfter !== true;
    return reportLaunchFailure({ herdrClient, logger, err, address: "t9", leftovers: setup.leftovers ?? [] });
  });
  await vi.advanceTimersByTimeAsync(130_000);
  return { outcome: await outcome, sends, logs: logs.join("\n") };
}

const broken = new HerdrRpcError(-32000, "link lost at /work/wt", { kind: "unreachable" });
const starting = new HerdrRpcError(-32000, "t9 is still starting: nothing was typed", { kind: "unavailable" });
const failures: readonly (readonly [string, Setup, RegExp])[] = [
  ["一直没到能收字", { state: "working" }, /^The first message was not sent: the program did not become ready for input in time\./u],
  ["一直说还在启动", { state: "idle", sendError: starting }, /^The first message was not sent: the program did not become ready for input in time\./u],
  ["没发就退出", { state: "working", exitsAfterMs: 3_000 }, /^The first message was not sent: the program exited before it could take input\. Terminal t9 state: exited\./u],
  ["发话出错", { state: "idle", sendError: broken }, /^Sending the first message failed, and whether it arrived could not be confirmed\./u],
  ["发了没开始干", { state: "idle" }, /^The first message was sent, but the program could not be confirmed to have started/u],
];
for (const [name, setup, wording] of failures) it(`${name}：报错和日志写明是这一步，下一步不提答框，不带原文`, async () => {
  const { outcome, logs } = await run(setup);
  expect(outcome).toMatch(wording);
  expect(logs).toContain(outcome);
  expect(outcome).toMatch(/The terminal was removed: start the same program by hand.*then retry\.$/u);
  expect(outcome).not.toMatch(/what it asks/u);
  expect(`${outcome}${logs}`).not.toMatch(/link lost|nothing was typed|SCREEN-MARK|\/work/u);
});

const failureCodes: readonly (readonly [string, Error, string])[] = [["连不上那台机器", broken, "unreachable"], ["一直说还在启动", starting, "unavailable"]];
for (const [name, sendError, code] of failureCodes) it(`${name}：日志里的原因码取发话那一下的原错误`, async () => {
  const { logs } = await run({ state: "idle", sendError });
  expect(logs).toMatch(new RegExp(`work_group_first_message_failed.*"reason":"${code}"`, "u"));
});

it("终端没撤成、还在的：让人到那个终端上看，看完关掉", async () => {
  const { outcome } = await run({ state: "working", staysAfter: true });
  expect(outcome).toMatch(/still running: open terminal t9, see what it is doing, close it, then retry\.$/u);
  expect(outcome).not.toMatch(/by hand/u);
});

it("有记录或目录没撤掉：报错和日志都写明还剩什么", async () => {
  const { outcome, logs } = await run({ state: "working", leftovers: ["role directory", "work group record"] });
  expect(outcome).toMatch(/left behind: role directory, work group record/u);
  expect(logs).toContain(outcome);
});

it("不报状态的程序：送出去了，没法核实这件事记进日志", async () => {
  const { outcome, sends, logs } = await run({ state: "idle", reportsStatus: false });
  expect([outcome, sends]).toEqual(["delivered", 1]);
  expect(logs).toMatch(/work_group_first_message_unconfirmed.*t9.*cannot be confirmed/u);
});
