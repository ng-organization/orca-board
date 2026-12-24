import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { findQuotaLeakViolations } from "@orca-board/contract";
import { expect, it } from "vitest";
import { readSheetLayout, readSheetText, readTextCollisions } from "./board-header-measure-test-fixture.ts";
import { DESKTOP, IPHONE_375, type HeaderViewport, type HeaderWindow, type WindowOptions } from "./board-header-page-test-fixture.ts";
import {
  OWNER_STATUS, POOL_ACCOUNT, SIM_EMAIL, SIM_HOME_PATH, ratesOf, useStatuslineBoard, type StatuslineAgent,
} from "./board-header-statusline-test-fixture.ts";
import { scanPrivateText } from "./board-quota-measure-test-fixture.ts";
import { placePidIndex } from "./session-self-reported-quota-test-fixture.ts";

// 状态栏桥接整条链不拆开：假 Claude Code → 真包装脚本 → 真转存与 by-pid 索引 → 真后台 → 真看板页头。整份只起一次后台。
// 只留接起来才看得出的：额度真能走到页面、/clear 后跟着换、进程对应写错就对不上、重复喂不会假装刷新、模拟邮箱到不了页面。
// 包装脚本的逐字节透传、安装与卸载、转存白名单在 apps/cli/src/claude-statusline/ 的接口测试里；打包产物里的桥接在
// tools/release/packaging/staged-tree.bridge-runtime.e2e.test.ts；详情的字样与分档在看板单测里；圆圈、抽屉的位置与字号在 board-header-usage.e2e.test.ts。
//
// iPhone 常见坑：第 7 条（手指）本份手机用例全程 hasTouch + tap；第 1 条（字号）、第 3 条（安全区）、第 6 条（切后台）在 board-header-usage.e2e.test.ts 测，
// 其余几条不涉及。真机核对项也列在那份的文件头，其中第 3 项「对话自报」徽标与「截至 …」一行不折行，就是看本份喂出来的这种内容。

const SID = {
  desk: "0195c8b4-0001-7000-8000-0000000000d1", deskCleared: "0195c8b4-0001-7000-8000-0000000000d2",
  deskPrivate: "0195c8b4-0001-7000-8000-0000000000d3", phone: "0195c8b4-0001-7000-8000-0000000000a1",
  pool: "0195c8b4-0001-7000-8000-0000000000b1", mapped: "0195c8b4-0001-7000-8000-0000000000e1", other: "0195c8b4-0001-7000-8000-0000000000e2",
  repeat: "0195c8b4-0001-7000-8000-0000000000f1", missing: "0195c8b4-0001-7000-8000-00000000dead",
} as const;
const AGENTS: readonly StatuslineAgent[] = [
  { address: "desk", name: "cswap-desktop", sessionId: SID.desk },
  { address: "phone", name: "cswap-phone", sessionId: SID.phone },
  { address: "pool", name: "pool-worker", sessionId: SID.pool, labels: { "orca.account": POOL_ACCOUNT.shortName } },
  // 后台能读 CLAUDE_CONFIG_DIR/sessions/<pid>.json 当兜底；这条不写它，索引弄错之后才不会被兜底救回来，测的只是 by-pid 索引。
  { address: "mapped", name: "mapping-target", sessionId: SID.mapped, skipSessionFile: true },
  { address: "other", name: "mapping-other", sessionId: SID.other },
  { address: "repeat", name: "refresh-interval", sessionId: SID.repeat },
];

const liveBoard = useStatuslineBoard(AGENTS);

async function withWindow(vp: HeaderViewport, options: WindowOptions, body: (win: HeaderWindow) => Promise<void>): Promise<void> {
  const win = await liveBoard().open(vp, "zh-CN", options);
  try {
    await body(win);
  } finally {
    await win.close();
  }
}

const windows = (fivePct: number, sevenPct: number): RegExp => new RegExp(`5\\s*小时\\s*${String(fivePct)}%.*7\\s*天\\s*${String(sevenPct)}%`, "u");
const NO_QUOTA = /账号额度\s*查不到\s*·\s*没有收到这段对话自报的额度/u;

/** 点开详情，等里面的字满足 want；返回那时的字。账号池的额度打开详情时不重拉，所以只等字、不等请求。 */
async function openSheet(win: HeaderWindow, want: RegExp, message: string): Promise<string> {
  await win.press(win.trigger);
  await expect.poll(() => readSheetText(win.sheet), { message, timeout: 8_000 }).toMatch(want);
  return readSheetText(win.sheet);
}

/** 收起再打开详情（来源是对话自报或认不出时，看板打开详情会重拉一次额度），等那次请求回来再读字，直到满足 want；返回那时详情里的字。 */
async function sheetUntil(win: HeaderWindow, want: RegExp, message: string): Promise<string> {
  let text = "";
  await expect.poll(async () => {
    if (await win.sheet.isVisible()) {
      await win.page.keyboard.press("Escape");
      await win.sheet.waitFor({ state: "hidden" });
    }
    const answered = win.page.waitForResponse((res) => res.url().includes("/quota/agents/"), { timeout: 4_000 });
    await win.press(win.trigger);
    await Promise.all([answered, win.sheet.waitFor({ state: "visible" })]);
    text = await readSheetText(win.sheet);
    return text;
  }, { message, timeout: 10_000 }).toMatch(want);
  return text;
}

it("电脑：配置目录不在 ~/.claude 的 Claude 喂一次状态栏，页头详情就显示对话自报额度；同一进程 /clear 换会话后沿用旧的收到时间，额度变了页头跟着变", async () => {
  const board = liveBoard();
  const first = ratesOf(17, 29);
  expect(await board.feed("desk", SID.desk, first), "使用者原来的状态栏照样输出").toEqual(OWNER_STATUS);
  expect.soft(readdirSync(board.dirs.ownerClaudeDir), "~/.claude 替身里什么都没写").toEqual([]);
  await withWindow(DESKTOP, {}, async (win) => {
    await win.openAgent("desk");
    const text = await sheetUntil(win, windows(17, 29), "喂进来的 5 小时 17%、7 天 29%");
    expect.soft(text, "标着来源与刚收到").toMatch(/对话自报.*截至刚刚/u);
    expect.soft(text.match(/\d{1,2}:\d{2}\s*重置/gu), "两条窗口都带重置时间").toHaveLength(2);

    const before = board.record(SID.desk);
    await board.claude("desk").useSession(SID.deskCleared);
    await board.feed("desk", SID.deskCleared, first);
    expect.soft(board.record(SID.deskCleared), "/clear 后额度没变：新会话沿用旧的收到时间").toEqual({ ...before, sessionId: SID.deskCleared });
    await board.feed("desk", SID.deskCleared, ratesOf(64, 33));
    expect.soft(board.record(SID.desk), "旧会话的转存原样不动").toEqual(before);
    await sheetUntil(win, windows(64, 33), "页头跟着显示新会话的 5 小时 64%、7 天 33%");
  });
});

it("手机 375×812 手指 tap：同一条链喂进来的额度在底部抽屉里不横滚、不互相压住、不被裁", async () => {
  await liveBoard().feed("phone", SID.phone, ratesOf(37, 52));
  await withWindow(IPHONE_375, {}, async (win) => {
    await win.openAgent("phone");
    await openSheet(win, windows(37, 52), "抽屉里有自报额度");
    const layout = await readSheetLayout(win.sheet);
    expect.soft(layout.scrollWidth, "抽屉内没有横向溢出").toBeLessThanOrEqual(layout.clientWidth + 1);
    expect.soft(layout.docScroll, "整页没有横向溢出").toBeLessThanOrEqual(layout.docClient);
    const seen = await readTextCollisions(win.sheet);
    expect.soft(seen.overlaps, "没有两段字互相压住").toEqual([]);
    expect(seen.clipped.filter((text) => /账号额度|对话自报|截至|小时|天|%|重置/u.test(text)), "额度一栏的字没有被裁").toEqual([]);
  });
});

/** 这段文字里不该有的东西：邮箱、模拟与临时的家目录和账号目录路径，以及状态栏 stdin 里别的字段。 */
function leaksIn(text: string): readonly string[] {
  const { root, dirs } = liveBoard();
  const tokens = [SIM_EMAIL, "sim-owner", "Sim Org", root, "transcript", "Opus 5.5", "total_cost_usd"];
  const kinds = findQuotaLeakViolations(text, [dirs.homeDir, dirs.accountDir, SIM_HOME_PATH]).map((violation) => violation.kind);
  return [...kinds, ...tokens.filter((token) => text.includes(token))];
}

/** 换一个没写过的会话再喂，转存和索引只能是这次写的；喂完马上扫，不等页面。 */
async function expectCleanDumps(): Promise<void> {
  const board = liveBoard();
  const { pid, useSession } = board.claude("desk");
  const rates = ratesOf(58, 71);
  await useSession(SID.deskPrivate);
  await board.feed("desk", SID.deskPrivate, rates);
  const dumps = board.dumps();
  for (const [name, text] of dumps) expect.soft(leaksIn(text), `落盘文件 ${name}`).toEqual([]);
  expect([...dumps.keys()], "这次喂入真写下了转存和 by-pid 索引").toEqual(expect.arrayContaining([`${SID.deskPrivate}.json`, `by-pid/${String(pid)}.json`]));
  expect.soft(board.record(SID.deskPrivate), "转存是这次的 58% / 71%").toMatchObject({ fiveHour: { usedPct: rates.fivePct }, sevenDay: { usedPct: rates.sevenPct } });
  expect.soft(dumps.get(`by-pid/${String(pid)}.json`), "索引指向这次的会话").toContain(SID.deskPrivate);
}

it("模拟邮箱从状态栏和额度命令两头进来，都到不了落盘文件、页面和接口", async () => {
  await expectCleanDumps();
  await withWindow(DESKTOP, {}, async (win) => {
    const { shortName, fiveHourPct, sevenDayPct } = POOL_ACCOUNT;
    for (const [address, five, seven, tag] of [["pool", fiveHourPct, sevenDayPct, shortName], ["desk", 58, 71, "对话自报"]] as const) {
      await win.openAgent(address);
      const text = await openSheet(win, windows(five, seven), `${address} 的额度`);
      expect.soft(await scanPrivateText(win.page, [SIM_EMAIL, SIM_HOME_PATH]), `${address}：整个页面（文字与属性）没有邮箱与家目录路径`).toEqual([]);
      expect.soft(text, `${address}：来源那一格的字`).toContain(tag);
      await win.page.keyboard.press("Escape");
      await win.sheet.waitFor({ state: "hidden" });
    }
  });
  for (const { address } of AGENTS) {
    const reply = await liveBoard().quota(address);
    expect.soft(reply.status, `接口 ${address}`).toBe(200);
    expect.soft(leaksIn(reply.text), `接口 ${address}`).toEqual([]);
  }
});

it("by-pid 索引写错就对不上：指向没有转存的会话、挪到终端以外的进程号都显示「查不到 · 没有收到这段对话自报的额度」，指到别人的会话就显示别人的额度；再喂一次又对上", async () => {
  const board = liveBoard();
  const target = ratesOf(61, 72);
  const { pid } = board.claude("mapped");
  const matched = async (win: HeaderWindow, when: string): Promise<void> => {
    await board.feed("mapped", SID.mapped, target);
    await sheetUntil(win, windows(61, 72), `${when}：对上 5 小时 61%、7 天 72%`);
  };
  await board.feed("other", SID.other, ratesOf(9, 15));
  await withWindow(DESKTOP, {}, async (win) => {
    await board.feed("mapped", SID.mapped, target);
    await win.openAgent("mapped");
    await matched(win, "索引正确");

    placePidIndex(board.stateDir, pid, SID.missing, Date.now());
    await sheetUntil(win, NO_QUOTA, "指向没有转存的会话");
    await matched(win, "再喂一次");

    placePidIndex(board.stateDir, spawnSync("/usr/bin/true").pid, SID.mapped, Date.now());
    rmSync(board.pidIndexFile(pid));
    await sheetUntil(win, NO_QUOTA, "挪到终端以外的进程号");
    await matched(win, "再喂一次");
    expect.soft(existsSync(board.pidIndexFile(pid)), "Claude 自己的进程号下又有了索引").toBe(true);

    placePidIndex(board.stateDir, pid, SID.other, Date.now());
    await sheetUntil(win, windows(9, 15), "指到别人的会话");
  });
});

// ───────── 拨钟（后台的钟拨过去就不回头，放在最后） ─────────
it("状态栏定时重复喂同一份额度：收到时间不刷新，越过 60 秒过期线后页头标「已过期」", async () => {
  const board = liveBoard();
  const rates = ratesOf(12, 88);
  await board.feed("repeat", SID.repeat, rates);
  const file = `${SID.repeat}.json`;
  const before = board.dumps().get(file);
  await withWindow(DESKTOP, { clock: true }, async (win) => {
    await win.openAgent("repeat");
    expect.soft(await sheetUntil(win, /截至刚刚/u, "刚喂入"), "刚喂入：不标已过期").not.toContain("已过期");
    for (let tick = 0; tick < 5; tick += 1) {
      await board.advance(win, 15_000);
      expect.soft(await board.feed("repeat", SID.repeat, rates), "重复喂时原来的状态栏照样输出").toEqual(OWNER_STATUS);
    }
    expect.soft(board.dumps().get(file), "转存一字不改").toBe(before);
    const expired = await sheetUntil(win, /已过期\s*·\s*截至\s*1\s*分钟前/u, "越过过期线");
    expect(expired, "旧的百分比照样显示").toMatch(windows(12, 88));
  });
});
