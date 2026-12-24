// 验收测试：#765（#763 第 2 张）终端画面能直接输入——手机键盘与键盘上方常用键条（照 Herdr 手机版）。
// 本文件管第 1 条：手机（390×844 触屏，hasTouch）打开任意终端画面能打字，键盘上方常用键条轻触能送到终端。
// 第 2 条（电脑 1280×800）在 board-terminal-input.e2e.test.ts，第 3 条（iPhone 常见坑）在 board-terminal-input.iphone.e2e.test.ts。
// 手机上一律用手指（.tap()），不用鼠标 click() 冒充。
//
// 只测外面看得到的行为：浏览器里的输入与轻触、假 herdr-core 附着通道上实际收到的 DATA 帧（kind=0）字节、
// 页面上的 aria-pressed 和焦点位置。「送到终端」= 假 herdr-core 在该终端的附着通道上收到对应字节；
// 不许走发话/按键类 RPC（terminal.send、terminal.keys 等），也不许发自动输入帧（AUTOMATIC_INPUT，kind=6）。
// 打字前先轻触终端画面（手机上随后模拟软键盘弹起：可视高度缩到 520px），跟人在 iPhone 上的操作一样。
//
// 工人要提供的 data-testid（沿用的：terminal-screen-view、terminal-live-screen、terminal-ended-mark、project-list、
// plain-terminals-toggle-*、agent-open-*、conversation-menu-trigger、conversation-menu-terminal、mobile-drawer-*）：
//   terminal-input-proxy —— 承载键盘输入的元素（手机/电脑键盘打字、输入法选字上屏、粘贴都进它）；轻触/点终端画面后焦点在它上面
//                          （焦点可以在它本身或它里面的可输入元素上）；
//   terminal-key-bar     —— 键盘上方的常用键条容器；
//   terminal-key-esc / -tab / -ctrl / -up / -down / -left / -right / -enter，以及数字键 terminal-key-1 … terminal-key-9、terminal-key-0。
//   Ctrl 是粘滞键：轻触后 aria-pressed="true"，下一个字母按 Ctrl+字母送出后自动复原为 aria-pressed="false"。
// 字节约定：Esc=\x1b，Tab=\t，上\x1b[A 下\x1b[B 右\x1b[C 左\x1b[D，回车/Enter=\r，退格=\x7f（或 \b），Ctrl+C=\x03，数字=该数字。
import { expect, it } from "vitest";
import {
  CLAUDE, FALLBACK, SHELL, barKey, focusTerminal, inputProxyHasFocus, openClaudeScreen, openFallbackScreen, openShellScreen,
  otherInputSince, typedInto, withInputBoard, withInputMethod, type InputBoard,
} from "./board-terminal-input-test-fixture.ts";
import { holdsFor } from "./board-live-terminal-test-fixture.ts";

const BAR_KEYS: readonly (readonly [string, string])[] = [
  ["esc", "\x1b"], ["tab", "\t"], ["up", "\x1b[A"], ["down", "\x1b[B"], ["left", "\x1b[D"], ["right", "\x1b[C"], ["enter", "\r"],
  ["1", "1"], ["2", "2"], ["3", "3"], ["4", "4"], ["5", "5"], ["6", "6"], ["7", "7"], ["8", "8"], ["9", "9"], ["0", "0"],
];

/** Runs `act`, then returns what the terminal at `address` received because of it (once it matches `expected`). */
async function sent(board: InputBoard, address: string, expected: string | RegExp, act: () => Promise<void>, timeoutMs?: number): Promise<string> {
  const from = board.recorder.offset(address);
  await act();
  return typedInto(board, address, from, expected, timeoutMs);
}

/** Phone keyboard typing into the focused terminal: letters, backspace, return, committed Chinese with full-width punctuation. */
async function typeOnPhone(board: InputBoard, address: string, word: string): Promise<void> {
  const { page } = board;
  expect(await sent(board, address, word, () => page.keyboard.type(word))).toBe(word);
  expect(await sent(board, address, /^[\x7f\b]$/u, () => page.keyboard.press("Backspace"))).toMatch(/^[\x7f\b]$/u);
  expect(await sent(board, address, "\r", () => page.keyboard.press("Enter"))).toBe("\r");
  const mixed = "中文，English混排。";
  expect(await sent(board, address, mixed, () => page.keyboard.insertText(mixed))).toBe(mixed);
}

it("第 1 条：手机打开普通终端画面，轻触画面后焦点在 terminal-input-proxy；手机键盘打英文、退格、回车，中英混排带全角标点上屏、输入法选字上屏，字节都经附着通道送到终端", async () => {
  await withInputBoard("phone", async (board) => {
    await openShellScreen(board, "ti765-shell-ready");
    const mark = board.tap.mark();
    await focusTerminal(board);
    expect(await inputProxyHasFocus(board.page), "轻触终端画面后焦点在 terminal-input-proxy").toBe(true);
    await typeOnPhone(board, SHELL.address, "ls -la");

    await withInputMethod(board.page, async (ime) => {
      const from = board.recorder.offset(SHELL.address);
      await ime.compose("ni");
      await ime.compose("nihao");
      expect(await holdsFor(() => board.recorder.typedSince(SHELL.address, from) === "", 400), "选字过程中不往终端送拼音").toBe(true);
      expect(await sent(board, SHELL.address, "你好", () => ime.commit("你好"))).toBe("你好");
    });
    expect(otherInputSince(board, mark), "没有发话/按键 RPC，也没有自动输入帧").toEqual([]);
  });
});

it("第 1 条：手机打开 AI 终端的「终端画面」、以及对话读不到时的兜底终端画面，轻触后都能用手机键盘打字，字节送到对应的那个终端", async () => {
  await withInputBoard("phone", async (board) => {
    const mark = board.tap.mark();
    await openClaudeScreen(board, "ti765-claude-ready");
    await focusTerminal(board);
    expect(await inputProxyHasFocus(board.page), "AI 终端画面：轻触后焦点在 terminal-input-proxy").toBe(true);
    await typeOnPhone(board, CLAUDE.address, "claude-typed");

    await openFallbackScreen(board, "ti765-fallback-ready");
    await focusTerminal(board);
    expect(await inputProxyHasFocus(board.page), "兜底终端画面：轻触后焦点在 terminal-input-proxy").toBe(true);
    await typeOnPhone(board, FALLBACK.address, "fallback-typed");

    expect(board.recorder.typedSince(SHELL.address), "没打开的普通终端收不到字").toBe("");
    expect(otherInputSince(board, mark), "没有发话/按键 RPC，也没有自动输入帧").toEqual([]);
  });
});

const isDigitKey = ([name]: readonly [string, string]): boolean => /^\d$/u.test(name);

it.each([
  { group: "Esc、Tab、上下左右、Enter", keys: BAR_KEYS.filter((key) => !isDigitKey(key)) },
  { group: "数字 1–9 和 0", keys: BAR_KEYS.filter(isDigitKey) },
])("第 1 条：键盘上方常用键条：轻触 $group，每一下都即时把对应字节送到终端，轻触后焦点仍在 terminal-input-proxy（iOS 键盘不收起）", async ({ keys }) => {
  await withInputBoard("phone", async (board) => {
    await openShellScreen(board, "ti765-keys-ready");
    const mark = board.tap.mark();
    await focusTerminal(board);
    await board.page.getByTestId("terminal-key-bar").waitFor({ state: "visible", timeout: 3_000 });
    for (const [name, bytes] of keys) {
      const got = await sent(board, SHELL.address, bytes, () => barKey(board.page, name).tap(), 1_500);
      expect(got, `轻触 terminal-key-${name} 即时送出 ${JSON.stringify(bytes)}`).toBe(bytes);
      expect(await inputProxyHasFocus(board.page), `轻触 terminal-key-${name} 后焦点仍在 terminal-input-proxy`).toBe(true);
    }
    expect(otherInputSince(board, mark), "没有发话/按键 RPC，也没有自动输入帧").toEqual([]);
  });
});

it("第 1 条：粘滞 Ctrl：轻触 Ctrl 变成按下（aria-pressed=true），再打 c 送出 \\x03 且 Ctrl 自动复原（aria-pressed=false）；再打 c 送出普通的 c", async () => {
  await withInputBoard("phone", async (board) => {
    const { page } = board;
    await openShellScreen(board, "ti765-ctrl-ready");
    const mark = board.tap.mark();
    await focusTerminal(board);
    const ctrl = barKey(page, "ctrl");
    await ctrl.waitFor({ state: "visible", timeout: 3_000 });
    expect(await ctrl.getAttribute("aria-pressed"), "Ctrl 起初没按下").toBe("false");
    expect(await sent(board, SHELL.address, "", () => ctrl.tap(), 400), "只按 Ctrl 本身不送字节").toBe("");
    expect(await ctrl.getAttribute("aria-pressed"), "轻触后 Ctrl 显示按下").toBe("true");
    expect(await inputProxyHasFocus(page), "轻触 Ctrl 后焦点仍在 terminal-input-proxy").toBe(true);
    expect(await sent(board, SHELL.address, "\x03", () => page.keyboard.type("c")), "Ctrl 按下时打 c 送出 Ctrl+C").toBe("\x03");
    expect(await ctrl.getAttribute("aria-pressed"), "送出 Ctrl+C 后 Ctrl 自动复原").toBe("false");
    expect(await sent(board, SHELL.address, "c", () => page.keyboard.type("c")), "复原后再打 c 就是普通的 c").toBe("c");
    expect(otherInputSince(board, mark), "没有发话/按键 RPC，也没有自动输入帧").toEqual([]);
  });
});

it("第 1 条：终端结束后（画面标出已结束），再打字、回车、轻触常用键都不再往终端送字节；全程没有自动输入帧和发话/按键 RPC", async () => {
  await withInputBoard("phone", async (board) => {
    const { page } = board;
    await openShellScreen(board, "ti765-end-ready");
    const mark = board.tap.mark();
    await focusTerminal(board);
    expect(await sent(board, SHELL.address, "before-exit", () => page.keyboard.type("before-exit")), "结束前能打字").toBe("before-exit");

    board.core.exit(SHELL.address, 0);
    await page.getByTestId("terminal-ended-mark").waitFor({ state: "visible", timeout: 3_000 });
    const from = board.recorder.offset(SHELL.address);
    await page.getByTestId("terminal-screen-view").tap();
    await page.keyboard.type("after-exit");
    await page.keyboard.press("Enter");
    for (const name of ["enter", "esc", "1"]) {
      const key = barKey(page, name);
      if ((await key.isVisible()) && (await key.isEnabled())) await key.tap();
    }
    expect(await holdsFor(() => board.recorder.typedSince(SHELL.address, from) === "", 800), "已结束的终端收不到字节").toBe(true);
    expect(otherInputSince(board, mark), "没有发话/按键 RPC，也没有自动输入帧").toEqual([]);
  });
});
