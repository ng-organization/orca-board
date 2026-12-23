// 验收测试：#328（#313 第 2 步之二）看板的终端画面换成实时的 xterm.js（订阅 terminals.watchScreen）。
// 只测外面看得到的行为：浏览器里画面上的字、假 herdr-core 收到的请求和帧、herdr-core 记的终端尺寸。
// 每个用例名标明对应小单验收标准第几条。第 2 条在 board-live-terminal.colors.e2e.test.ts，
// 第 5 条在 board-live-terminal.reconnect.e2e.test.ts，第 6 条和第 7 条的词典部分在 board-live-terminal.ended.e2e.test.ts。
//
// 工人要提供的 data-testid 只有两个：
//   terminal-live-screen —— 实时终端画面所在的元素，里面只放终端画面本身；
//   terminal-ended-mark  —— 终端结束后画面上的「已结束」标记。
// 画面上的字从 terminal-live-screen 的可见文字（innerText）读，xterm.js 默认的 DOM 渲染就满足（换成 canvas/WebGL 渲染时，
// 要开 screenReaderMode 让字留在页面里）；颜色从截图像素读，不管怎么画。
// 测试用的终端、后台、herdr-core 都是单独起的（假 herdr-core，单独的 HC_SESSION 和 ORCA_HOME），不碰交办人在用的那份。
// 进入画面照现在的走法：左栏展开「普通终端」后点终端；AI 终端点开后按「看终端画面」；对话读不到时直接是兜底画面。
// 沿用看板现有的 project-list、plain-terminals-toggle-*、agent-open-*、toggle-terminal-screen-button、detail-back-button、locale-toggle。
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { expandCollapsedProjects } from "./board-browser-test-fixture.ts";
import { HerdrCoreTap } from "./board-live-terminal-tap-test-fixture.ts";
import {
  CLAUDE, FALLBACK, SHELL, eventually, holdsFor, liveScreen, openPlainTerminal, screenHasGeometry, waitScreenShows, withLiveBoard,
  type LiveBoard,
} from "./board-live-terminal-test-fixture.ts";
import { FakeHerdrCore } from "./terminal-screen-stream-core-test-fixture.ts";
import { openBoardPage } from "./testing/board-open-page-test-fixture.ts";

const OPEN_SHELL = `查看终端 ${SHELL.name} 的画面`;

// 只读一次的旧画面走的是 GET /api/terminals/{id}/screen（terminals.readScreen）；实时画面是 …/screen/stream。
const OLD_SCREEN_READ = /^\/api\/terminals\/[^/]+\/screen$/u;
const PASTE_SCRIPT = `(() => {
  const target = document.activeElement ?? document.body;
  const data = new DataTransfer();
  data.setData("text/plain", "vt328-pasted\\n");
  target.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
})()`;

async function openShellLive(board: LiveBoard, ready: string): Promise<void> {
  board.core.write(SHELL.address, `${ready}\r\n`);
  await openPlainTerminal(board.page, OPEN_SHELL);
  await waitScreenShows(board.page, ready, 5000);
}

/** Milliseconds from the terminal printing `marker` until the live screen shows it. */
async function lineLatency(board: LiveBoard, address: string, marker: string): Promise<number> {
  const startedAt = performance.now();
  board.core.write(address, `${marker}\r\n`);
  await waitScreenShows(board.page, marker, 2000);
  return Math.round(performance.now() - startedAt);
}

async function oldScreenLeftovers(board: LiveBoard): Promise<string[]> {
  const found = board.requests.filter((path) => OLD_SCREEN_READ.test(path)).map((path) => `GET ${path}`);
  if ((await board.page.getByTestId("terminal-refresh-button").count()) > 0) found.push("terminal-refresh-button");
  if ((await board.page.getByRole("button", { name: "刷新画面" }).count()) > 0) found.push("「刷新画面」按钮");
  return found;
}

function attachesClosed(board: LiveBoard, address: string): boolean {
  return board.core.attaches(address).every((a) => a.closedBy !== null);
}

it("第 1、7 条：打开普通终端的画面，终端里打出一行字 1 秒内画面里看得到（连测 5 次，打印实测数）；没有「刷新画面」按钮，看板没读过只读一次的旧画面", async () => {
  await withLiveBoard("zh-CN", async (board) => {
    await openShellLive(board, "vt328-ready");
    const samples: number[] = [];
    for (let i = 0; i < 5; i += 1) samples.push(await lineLatency(board, SHELL.address, `vt328-line-${String(i)}`));
    process.stdout.write(`#328 第 1 条实测（终端打出到画面看得到，毫秒）：${samples.join(", ")}\n`);
    expect(Math.max(...samples)).toBeLessThan(1000);
    expect(await oldScreenLeftovers(board)).toEqual([]);
  });
});

it("第 1、7 条：AI 终端切到终端画面、对话读不到时的兜底画面也是实时的：新打的一行 1 秒内看得到；没有「刷新画面」按钮，看板没读过只读一次的旧画面", async () => {
  await withLiveBoard("zh-CN", async (board) => {
    const { page, core } = board;
    core.write(CLAUDE.address, "vt328-claude-ready\r\n");
    await expandCollapsedProjects(page);
    await page.getByTestId("sidebar-project-list").getByTestId(`agent-open-m1:${CLAUDE.address}`).click();
    await page.getByTestId("conversation-menu-trigger").click();
    await page.getByTestId("conversation-menu-terminal").click();
    await waitScreenShows(page, "vt328-claude-ready", 5000);
    expect(await lineLatency(board, CLAUDE.address, "vt328-claude-live")).toBeLessThan(1000);
    expect(await oldScreenLeftovers(board)).toEqual([]);

    core.write(FALLBACK.address, "vt328-fallback-ready\r\n");
    await page.getByTestId("sidebar-project-list").getByTestId(`agent-open-m1:${FALLBACK.address}`).click();
    await waitScreenShows(page, "vt328-fallback-ready", 5000);
    expect(await lineLatency(board, FALLBACK.address, "vt328-fallback-live")).toBeLessThan(1000);
    expect(await oldScreenLeftovers(board)).toEqual([]);
  });
});

it("第 3 条：打开画面后终端按浏览器视口自动改尺寸并按新尺寸画，浏览器从 1200×700 拉宽到 1900×1150 时列数跟着增大，关掉画面恢复无观看方默认尺寸 200×120", async () => {
  await withLiveBoard("zh-CN", async (board) => {
    const { page, core, tap } = board;
    const original = { cols: SHELL.cols, rows: SHELL.rows };
    expect(core.size(SHELL.address)).toEqual(original);
    const mark = tap.mark();
    await openShellLive(board, "vt328-size-ready");
    expect(await eventually(() => core.size(SHELL.address).cols !== original.cols || core.size(SHELL.address).rows !== original.rows, 2000)).toBe(true);
    const opened = core.size(SHELL.address);
    expect(await screenHasGeometry(board, SHELL.address, opened.cols, opened.rows, 3000)).toBe("ok");

    await page.setViewportSize({ width: 1200, height: 700 });
    expect(await eventually(() => core.size(SHELL.address).cols < opened.cols, 2000)).toBe(true);
    const narrow = core.size(SHELL.address);
    expect(await screenHasGeometry(board, SHELL.address, narrow.cols, narrow.rows, 3000)).toBe("ok");

    await page.setViewportSize({ width: 1900, height: 1150 });
    expect(await eventually(() => core.size(SHELL.address).cols > narrow.cols, 2000)).toBe(true);
    const wide = core.size(SHELL.address);
    expect(await screenHasGeometry(board, SHELL.address, wide.cols, wide.rows, 3000)).toBe("ok");

    await openBoardPage(page, "devices", { entryMs: null, pageMs: null });
    await page.getByTestId("terminal-screen-view").waitFor({ state: "hidden" });
    expect(await eventually(() => attachesClosed(board, SHELL.address), 1500)).toBe(true);
    expect(core.size(SHELL.address)).toEqual({ cols: 200, rows: 120 });
    expect(tap.inputSince(mark)).toEqual([]);
  });
});

it("第 3 条：herdr-core 那边把尺寸改成 140×45、再改成 90×30，画面跟着按新尺寸画", async () => {
  await withLiveBoard("zh-CN", async (board) => {
    await openShellLive(board, "vt328-resize-ready");
    board.core.resize(SHELL.address, 140, 45);
    expect(await screenHasGeometry(board, SHELL.address, 140, 45, 3000)).toBe("ok");
    board.core.resize(SHELL.address, 90, 30);
    expect(await screenHasGeometry(board, SHELL.address, 90, 30, 3000)).toBe("ok");
  });
});

it("第 4 条（随 #765 同步）：在画面里点一下再打字、回车、Ctrl+C、方向键、输入法上屏、粘贴，字节经附着通道 DATA 帧（kind=0）发出，绝不发发话/按键类 RPC 或自动输入帧（AUTOMATIC_INPUT，kind=6）", async () => {
  await withLiveBoard("zh-CN", async (board) => {
    const { page, tap } = board;
    await openShellLive(board, "vt328-input-ready");
    const mark = tap.mark();
    await liveScreen(page).click();
    await page.keyboard.type("echo vt328-typed");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Control+c");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.insertText("vt328-inserted");
    await page.evaluate(PASTE_SCRIPT);
    expect(await eventually(() => tap.inputSince(mark).some((e) => e.startsWith("frame kind=0 ")), 2000)).toBe(true);
    expect(await holdsFor(() => tap.inputSince(mark).every((e) => e.startsWith("frame kind=0 ")), 400)).toBe(true);
    await openBoardPage(page, "devices", { entryMs: null, pageMs: null });
    await page.getByTestId("terminal-screen-view").waitFor({ state: "hidden" });
    await eventually(() => attachesClosed(board, SHELL.address), 1500);
    expect(tap.inputSince(mark).filter((e) => !e.startsWith("frame kind=0 "))).toEqual([]);
  });
});

function frame(channel: number, kind: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(9);
  header.writeUInt32LE(channel, 0);
  header.writeUInt8(kind, 4);
  header.writeUInt32LE(payload.length, 5);
  return Buffer.concat([header, payload]);
}

it("第 4 条（夹具自检）：假 herdr-core 前的记录器认得出发话请求、往终端写数据（kind=0）和自动输入（kind=6）的帧，同时放行合法改尺寸（kind=3）的帧", async () => {
  const core = await FakeHerdrCore.start(tmpdir(), [SHELL]);
  const tap = await HerdrCoreTap.start(core.port, new Map());
  try {
    const mark = tap.mark();
    const socket = connect(tap.port, "127.0.0.1");
    socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "hello", params: { framed: true } })}\n`);
    socket.write(frame(0, 0, Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "terminal.send", params: { terminal: "t1", text: "x" } }))));
    socket.write(frame(5, 0, Buffer.from("typed")));
    socket.write(frame(5, 6, Buffer.from("auto")));
    socket.write(frame(5, 3, Buffer.from([90, 0, 30, 0])));
    expect(await eventually(() => tap.inputSince(mark).length >= 3, 2000)).toBe(true);
    expect(tap.inputSince(mark)).toEqual(["rpc terminal.send", "frame kind=0 channel=5", "frame kind=6 channel=5"]);
    socket.destroy();
  } finally {
    await tap.close();
    await core.close();
  }
});
