// 验收测试：#328 第 6 条（终端结束了，画面上标出已结束，不报错）和第 7 条里「界面文字只在两份词典里」能在浏览器里看到的部分。
// 工人要提供的 data-testid 见 board-live-terminal.e2e.test.ts 开头。
// 「不报错」按页面上看得到的算：没有 role=alert 的提示，页面里没有未捕获的异常。
// 「界面文字在词典里」：英文界面下整页（终端画面里只有英文）没有中文；切到中文界面，已结束标记跟着换成中文。
import { expect, it } from "vitest";
import { SHELL, eventually, openPlainTerminal, waitScreenShows, withLiveBoard, type BoardLocale, type LiveBoard } from "./board-live-terminal-test-fixture.ts";
import { switchBoardLocale } from "./testing/board-open-page-test-fixture.ts";

const CJK = /[\p{Script=Han}\u3001-\u303f\uff01-\uff5e]+/gu;

const OPEN_SHELL: Readonly<Record<BoardLocale, string>> = {
  "zh-CN": `查看终端 ${SHELL.name} 的画面`,
  "en-US": `View screen of terminal ${SHELL.name}`,
};

async function openShellLive(board: LiveBoard, locale: BoardLocale, ready: string): Promise<void> {
  board.core.write(SHELL.address, `${ready}\r\n`);
  await openPlainTerminal(board.page, OPEN_SHELL[locale]);
  await waitScreenShows(board.page, ready, 5000);
}

it("第 6 条：终端结束后 2 秒内画面上标出已结束；没有报错（页面上没有 role=alert 的提示，页面里没有未捕获的异常）", async () => {
  await withLiveBoard("zh-CN", async (board) => {
    await openShellLive(board, "zh-CN", "vt328-end-ready");
    expect(await board.page.getByTestId("terminal-ended-mark").count()).toBe(0);
    board.core.exit(SHELL.address, 0);
    await board.page.getByTestId("terminal-ended-mark").waitFor({ state: "visible", timeout: 2000 });
    expect(await board.page.getByRole("alert").count()).toBe(0);
    expect(board.pageErrors).toEqual([]);
  });
});

it("第 7 条：界面文字在词典里：英文界面下打开终端画面、终端结束后，整页没有中文；切到中文界面，已结束标记跟着换成中文", async () => {
  await withLiveBoard("en-US", async (board) => {
    const { page } = board;
    await openShellLive(board, "en-US", "vt328-en-ready");
    board.core.exit(SHELL.address, 0);
    const mark = page.getByTestId("terminal-ended-mark");
    await mark.waitFor({ state: "visible", timeout: 2000 });
    expect((await page.locator("body").innerText()).match(CJK) ?? []).toEqual([]);
    const english = await mark.innerText();
    await switchBoardLocale(page);
    expect(await eventually(async () => (await mark.innerText()).match(CJK) !== null, 2000)).toBe(true);
    expect(await mark.innerText()).not.toBe(english);
  });
});
