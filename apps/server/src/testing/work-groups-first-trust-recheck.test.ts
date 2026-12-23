// 验收测试：按键之前框还是不是刚才那个、屏读全了没有。
// 从「把第一句话送到」这一步（deliverFirstMessage）进，画面用真起一次抓下来的样子，认框的规矩由测试给（后台自己那份还没接上）。
import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { deliverFirstMessage } from "../service/work-group-first-message.ts";
import { apiKeyDialog, renderDialog, trustDialog, type Dialog } from "./claude-startup-dialogs-test-fixture.ts";
import { FakeWorkGroupCore } from "./work-group-core-test-fixture.ts";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const CWD = "/srv/orca/worktrees/wk-recheck";
const HOME = "/home/someone";
const ADDRESS = "t9";
const TITLE = " Trust this folder?";
const NO = 0;
const YES = 1;

/** 终端眼下的样子；`dialog` 是 null 就是没有框、在等人说话。 */
interface Terminal {
  dialog: Dialog | null;
  cursor: number;
  /** 读屏有没有读全。 */
  complete: boolean;
}

interface Scene {
  readonly cursor?: number;
  readonly complete?: boolean;
  /** 头一次去那台机器上核目录的时候，终端变成什么样。 */
  readonly whileChecking?: (terminal: Terminal) => void;
  /** 过这么久以后屏能读全。 */
  readonly completeAfterMs?: number;
}

async function launch(scene: Scene) {
  const terminal: Terminal = { dialog: trustDialog({ directory: CWD }), cursor: scene.cursor ?? YES, complete: scene.complete ?? true };
  const { completeAfterMs = Number.POSITIVE_INFINITY } = scene;
  const startedAt = Date.now();
  const core = new FakeWorkGroupCore("/srv");
  await core.addTerminal(ADDRESS);
  const presses: { readonly key: string; readonly atMs: number }[] = [];
  let checks = 0;
  const outcome = deliverFirstMessage({
    herdrClient: {
      ...core.client,
      listTerminals: async (all) => {
        const listed = await core.client.listTerminals(all);
        const status = terminal.dialog === null ? { state: "idle" as const } : terminal.dialog.status;
        return { ...listed, terminals: listed.terminals.map((item) => ({ ...item, reported: true, status })) };
      },
      readTerminalScreen: () => Promise.resolve({
        text: terminal.dialog === null ? "" : renderDialog(terminal.dialog, terminal.cursor), how: "plain",
        complete: terminal.complete || Date.now() - startedAt >= completeAfterMs,
      }),
      execOnMachine: ({ argv }) => {
        checks += 1;
        if (checks === 1) scene.whileChecking?.(terminal);
        const asksHome = /printenv HOME|\$\{?HOME\b|\bcd\s*(?:&&|;)\s*pwd\b/u.test(argv.join(" "));
        return Promise.resolve(fakeHcExecResult({ stdout: `${asksHome ? HOME : argv.at(-1) ?? ""}\n` }));
      },
    },
    herdrDispatch: {
      ...core.dispatch,
      sendTerminalKeys: ({ keys }) => {
        for (const key of keys) {
          presses.push({ key, atMs: Date.now() - startedAt });
          if (key === "down") terminal.cursor = YES;
          if (key === "up") terminal.cursor = NO;
          if (key === "enter") terminal.dialog = null;
        }
        return Promise.resolve({ status: "blocked", turn: 0 });
      },
    },
    logger: createNoopLogger(),
    readStartupDialog: ({ screenLines }) => {
      const title = screenLines.indexOf(TITLE);
      if (title < 0) return screenLines.some((line) => line.includes("❯")) ? { kind: "unrecognized" } : null;
      const options = screenLines.filter((line) => /^ [❯ ] (?:No|Yes),/u.test(line));
      return {
        kind: "trust",
        choice: {
          consentOptionIndex: options.findIndex((line) => line.includes("Yes,")), cursorOptionIndex: options.findIndex((line) => line.includes("❯")),
          shownDirectory: screenLines[title + 2]?.trim() ?? null, openedFromDirectory: null,
        },
      };
    },
    address: ADDRESS, prompt: "go", program: { id: "claude_code", adapter: "builtin:claude_code", statusReporting: "osc7501" },
    place: { cwd: CWD, machine: LOCAL_MACHINE_CODE },
  }).then((value) => value.trustConfirmed ?? "delivered", (err: unknown) => String(err));
  await vi.advanceTimersByTimeAsync(130_000);
  return { outcome: await outcome, checks, presses, keys: presses.map((press) => press.key), sent: core.sends.map((send) => send.text) };
}

describe("核目录那会儿框换成了别的", () => {
  const OTHERS = [
    ["不认识的框", apiKeyDialog("...789")],
    ["另一个目录的信任框", trustDialog({ directory: `${CWD}-2` })],
  ] as const;
  const CURSORS = [["光标已经在同意上，本来该按回车", YES], ["光标还在不同意上，本来该先移光标", NO]] as const;
  for (const [what, dialog] of OTHERS) for (const [where, cursor] of CURSORS) it(`换成${what}（${where}）：一个键都不按，不发话，如实报没送到`, async () => {
    const { outcome, checks, keys, sent } = await launch({ cursor, whileChecking: (terminal) => { terminal.dialog = dialog; } });
    expect(checks, "先前那个框核过目录").toBeGreaterThan(0);
    expect(keys, "一个键都不按").toEqual([]);
    expect(sent).toEqual([]);
    expect(outcome).toMatch(/not delivered/u);
  });

  it("还是那个框，光标却挪到了不同意上：不在那儿按回车，移回同意再确认一次", async () => {
    const { outcome, keys, sent } = await launch({ cursor: YES, whileChecking: (terminal) => { terminal.cursor = NO; } });
    expect(keys).toEqual(["down", "enter"]);
    expect(sent).toEqual(["go"]);
    expect(outcome).toBe("directory");
  });

  it("框自己走了：一个键都不按，第一句话照样送到一次", async () => {
    const { outcome, keys, sent } = await launch({ whileChecking: (terminal) => { terminal.dialog = null; } });
    expect(keys, "一个键都不按").toEqual([]);
    expect(sent).toEqual(["go"]);
    expect(outcome, "没确认过就不说确认过").toBe("delivered");
  });
});

describe("读屏标着没读全", () => {
  for (const cursor of [YES, NO]) it(`一直没读全（光标在${cursor === YES ? "同意" : "不同意"}上）：看着再像也一个键都不按，不发话，如实报没送到`, async () => {
    const { outcome, keys, sent } = await launch({ cursor, complete: false });
    expect(keys, "一个键都不按").toEqual([]);
    expect(sent).toEqual([]);
    expect(outcome).toMatch(/not delivered/u);
  });

  const LATER_MS = 3_000;
  const LATE: readonly (readonly [string, Scene])[] = [
    ["头几眼没读全", { complete: false }],
    ["头一眼读全了，核完目录再看又没读全", { whileChecking: (terminal) => { terminal.complete = false; } }],
  ];
  for (const [name, scene] of LATE) it(`${name}：接着等，3 秒后读全了才确认一次，第一句话送到一次`, async () => {
    const { outcome, presses, keys, sent } = await launch({ ...scene, completeAfterMs: LATER_MS });
    expect(keys, "只确认一次").toEqual(["enter"]);
    expect(presses[0]?.atMs ?? -1, "读全之前不按").toBeGreaterThanOrEqual(LATER_MS);
    expect(sent).toEqual(["go"]);
    expect(outcome).toBe("directory");
  });
});
