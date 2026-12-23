// 过启动框的单测：认框用假的，查核目录、只确认一次、失败怎么写。真画面和整条路的验收在 testing/work-groups-first-trust.test.ts。
import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { RemoteExecParams } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { deliverFirstMessage } from "./work-group-first-message.ts";
import type { StartupDialog, TrustDialogChoice } from "./work-group-startup-dialogs.ts";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const CWD = "/work/wt";
const MAIN = "/work/main";
const HOME = "/home/someone";

interface Setup {
  readonly dialog?: StartupDialog | null;
  readonly choice?: Partial<TrustDialogChoice>;
  readonly cwd?: string;
  readonly machine?: string;
  readonly keysFail?: boolean;
  /** 按了确认框也不走。 */
  readonly stuck?: boolean;
}

async function run(setup: Setup) {
  const { cwd = CWD, machine = LOCAL_MACHINE_CODE, keysFail = false, stuck = false } = setup;
  const address = machine === LOCAL_MACHINE_CODE ? "t9" : `${machine}/t9`;
  const core = new FakeWorkGroupCore("/srv");
  await core.addTerminal(address);
  let cursor = 0;
  let open = setup.dialog !== null;
  const keys: string[] = [];
  const execs: RemoteExecParams[] = [];
  const logs: string[] = [];
  const log = (event: string, fields?: unknown): void => { logs.push(`${event} ${JSON.stringify(fields)}`); };
  const outcome = deliverFirstMessage({
    herdrClient: {
      ...core.client,
      listTerminals: async (all) => {
        const listed = await core.client.listTerminals(all);
        const status = open ? { state: "blocked" as const } : { state: "idle" as const };
        return { ...listed, terminals: listed.terminals.map((terminal) => ({ ...terminal, reported: true, status })) };
      },
      readTerminalScreen: () => Promise.resolve({ text: "SCREEN-MARK", complete: true, how: "plain" }),
      execOnMachine: (params) => {
        execs.push(params);
        const text = params.argv.join(" ");
        return Promise.resolve(fakeHcExecResult({ stdout: `${text.endsWith("cd && pwd -P") ? HOME : params.argv.at(-1) ?? ""}\n` }));
      },
    },
    herdrDispatch: {
      ...core.dispatch,
      sendTerminalKeys: (params) => {
        keys.push(...params.keys);
        if (keysFail) return Promise.reject(new Error("raw key failure"));
        for (const key of params.keys) {
          if (key === "down") cursor += 1;
          if (key === "enter" && !stuck) open = false;
        }
        return Promise.resolve({ status: "blocked", turn: 0 });
      },
    },
    logger: { ...createNoopLogger(), info: log, warn: log },
    readStartupDialog: () => setup.dialog ?? {
      kind: "trust",
      choice: { consentOptionIndex: 1, cursorOptionIndex: cursor, shownDirectory: cwd, openedFromDirectory: null, ...setup.choice },
    },
    address, prompt: "go", program: { id: "claude_code", adapter: "builtin:claude_code", statusReporting: "osc7501" },
    place: { cwd, machine },
  }).then((value) => JSON.stringify(value), (err: unknown) => String(err));
  await vi.advanceTimersByTimeAsync(130_000);
  return { outcome: await outcome, keys, execs, sent: core.sends.map((send) => send.text), logs: logs.join("\n") };
}

it("目录对得上：先把光标移过去，看到移到了才确认一次，记日志，再送第一句话", async () => {
  const { outcome, keys, sent, logs } = await run({});
  expect(outcome).toBe('{"trustConfirmed":"directory"}');
  expect(keys).toEqual(["down", "enter"]);
  expect(sent).toEqual(["go"]);
  expect(logs).toMatch(/work_group_trust_confirmed.*t9/u);
  expect(logs).not.toMatch(/\/work|SCREEN-MARK/u);
});

it("起在远端设备上：核目录的命令都发到那台", async () => {
  const { outcome, execs } = await run({ machine: "box2" });
  expect(outcome).toBe('{"trustConfirmed":"directory"}');
  expect(execs.length).toBeGreaterThan(0);
  expect(execs.every((exec) => exec.machineName === "box2" && exec.onLocalCore === undefined)).toBe(true);
});

const refused: readonly (readonly [string, Setup, RegExp])[] = [
  ["屏上是另一个目录", { choice: { shownDirectory: `${CWD}-2` } }, /does not match/u],
  ["屏上是上级", { choice: { shownDirectory: "/work" } }, /parent directory.*repository root/u],
  ["屏上目录读不准", { choice: { shownDirectory: null } }, /could not be verified/u],
  ["就在主目录里起", { cwd: HOME }, /home directory/u],
  ["屏上是主目录的上级", { cwd: "/home" }, /home directory/u],
  ["在 git worktree 里起", { choice: { shownDirectory: MAIN, openedFromDirectory: CWD } }, /git worktree.*whole repository.*by hand/u],
  ["问法不认识", { dialog: { kind: "trust", choice: null } }, /something other/u],
  ["光标在哪看不出来", { choice: { cursorOptionIndex: null } }, /something other/u],
  ["加目录的框", { dialog: { kind: "add_directory" } }, /add a directory/u],
  ["不认识的框", { dialog: { kind: "unrecognized" } }, /unrecognized/u],
];
for (const [name, setup, wording] of refused) it(`${name}：一个键都不按、不发话，报错写明停在哪一类框`, async () => {
  const { outcome, keys, sent } = await run(setup);
  expect(outcome).toMatch(wording);
  expect(outcome).toMatch(/not delivered.*Terminal t9 state: blocked/u);
  expect(outcome).not.toMatch(/\/work|\/home\/|SCREEN-MARK/u);
  expect(keys).toEqual([]);
  expect(sent).toEqual([]);
});

const pressedOnce: readonly (readonly [string, Setup, RegExp])[] = [
  ["按了框不走", { stuck: true, choice: { cursorOptionIndex: 1 } }, /did not react/u],
  ["确认的键没送出去", { keysFail: true, choice: { cursorOptionIndex: 1 } }, /key could not be sent/u],
];
for (const [name, setup, wording] of pressedOnce) it(`${name}：确认只按一次，不发话`, async () => {
  const { outcome, keys, sent } = await run(setup);
  expect(outcome).toMatch(wording);
  expect(outcome).not.toContain("raw key failure");
  expect(keys).toEqual(["enter"]);
  expect(sent).toEqual([]);
});
