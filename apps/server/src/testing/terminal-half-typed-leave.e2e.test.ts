import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { holdsFor } from "../board-live-terminal-test-fixture.ts";
import {
  DESKTOP_1280,
  IPHONE,
  expectConversationOpenOn,
  focusTerminalInputOnPage,
  withReturnBoard,
  withUncommittedImeComposition,
  type ReturnAi,
  type ReturnAlertBackend,
  type ReturnBoardHandle,
} from "./alert-return-to-conversation-test-fixture.ts";
import { aiSays, ownerSays, press, type BoardDevice } from "./board-wide-layout-scrollbar-test-fixture.ts";

// 终端画面里拼字拼到一半：离开这个终端（返回对话、换到别的对话），半截字不许送进去；
// 人还在这个终端（收起键盘、点按键条、抽屉拉开又合上），字一个不丢、不重、次序不乱。
// 用真手指、真鼠标点：点下去时浏览器先结束拼字、再失焦，两步之间页面代码有机会先跑，脚本里连着发假事件看不出来。

const SHELL: ReturnAi = { address: "t1", id: "m1:t1", name: "核对脚本终端", conversation: [], plainShell: true };
const WRITER: ReturnAi = {
  address: "t2",
  id: "m1:t2",
  name: "文案工人",
  conversation: [ownerSays(1, "把标题改短。"), aiSays(2, "**改好了。**一共 6 条，都在 20 字以内。")],
};
const PUBLISHER: ReturnAi = {
  address: "t3",
  id: "m1:t3",
  name: "发布工人",
  conversation: [ownerSays(1, "文案好了就发。"), aiSays(2, "**在核对链接。**核完就发。")],
};

/** 失焦以后扣着的字最晚也该送出去了：没收到才算真的丢掉。 */
const WATCH_MS = 900;

function scene(device: BoardDevice) {
  return { projectName: "社交内容工厂", ais: [SHELL, WRITER, PUBLISHER], windows: { holdMs: 40, mergeMs: 50 }, device };
}

/** 先敲「ok」确认打的字到得了这个终端，返回「从现在起它又收到了什么」。 */
async function watchTerminalInput(board: ReturnBoardHandle, backend: ReturnAlertBackend, ai: ReturnAi): Promise<() => string> {
  await focusTerminalInputOnPage(board.device, board.page);
  await board.page.keyboard.type("ok");
  await expect.poll(() => backend.attachTextOf(ai), { message: "打的字到得了这个终端", timeout: 3_000 }).toBe("ok");
  const mark = backend.markInput(ai);
  return () => backend.inputSince(mark).attachBytes;
}

async function openAiTerminal(board: ReturnBoardHandle, backend: ReturnAlertBackend): Promise<() => string> {
  await board.openConversation(PUBLISHER);
  await board.openSurface(PUBLISHER, "terminal");
  return watchTerminalInput(board, backend, PUBLISHER);
}

async function openDrawer(page: Page): Promise<void> {
  await page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).first().tap();
  await page.getByTestId("mobile-drawer-content").waitFor({ state: "visible" });
}

async function openPlainShell(board: ReturnBoardHandle, backend: ReturnAlertBackend): Promise<() => string> {
  const { page } = board;
  await board.openConversation(WRITER);
  await openDrawer(page);
  const drawer = page.getByTestId("mobile-drawer-content");
  const toggle = drawer.locator('[data-testid^="plain-terminals-toggle-"]').first();
  if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.tap();
  await drawer.getByTestId(`plain-terminal-row-${SHELL.id}`).getByRole("button").first().tap();
  await page.getByTestId("mobile-drawer-content").waitFor({ state: "hidden" });
  await page.getByTestId("terminal-live-screen").filter({ hasText: `TERM_READY_${SHELL.address}` }).waitFor({ state: "visible" });
  return watchTerminalInput(board, backend, SHELL);
}

async function dismissKeyboard(page: Page): Promise<void> {
  await page.evaluate("document.activeElement.blur()");
}

it("手机 390×844 触屏：拼字拼到一半点「返回」回到对话，半截字不送进终端", async () => {
  await withReturnBoard(scene(IPHONE), async (board, backend) => {
    const received = await openAiTerminal(board, backend);
    await withUncommittedImeComposition(board.page, "nihao", async () => {
      await board.page.getByTestId("conversation-subpage-back").filter({ visible: true }).first().tap();
      await board.page.getByTestId("terminal-screen-view").waitFor({ state: "detached" });
      await holdsFor(() => received() === "", WATCH_MS);
    });
    expect(received(), "离开以后终端收到的字").toBe("");
  });
});

it("电脑 1280×800 鼠标：拼字拼到一半点左栏换到别的 AI，半截字不送进原来的终端", async () => {
  await withReturnBoard(scene(DESKTOP_1280), async (board, backend) => {
    const received = await openAiTerminal(board, backend);
    await withUncommittedImeComposition(board.page, "nihao", async () => {
      await press(board.device, board.page.getByTestId("sidebar-project-list").getByTestId(`agent-open-${WRITER.id}`).first());
      await expectConversationOpenOn(board.page, WRITER);
      await holdsFor(() => received() === "", WATCH_MS);
    });
    expect(received(), "换走以后原来的终端收到的字").toBe("");
  });
});

it("手机 390×844 触屏：拼字拼到一半拉开抽屉、看一会儿再换到别的 AI，半截字不送进原来的终端", async () => {
  await withReturnBoard(scene(IPHONE), async (board, backend) => {
    const { page } = board;
    const received = await openPlainShell(board, backend);
    await withUncommittedImeComposition(page, "nihao", async () => {
      await openDrawer(page);
      await holdsFor(() => received() === "", WATCH_MS);
      await page.getByTestId("mobile-drawer-content").getByTestId(`agent-open-${WRITER.id}`).first().tap();
      await expectConversationOpenOn(page, WRITER);
      await holdsFor(() => received() === "", WATCH_MS);
    });
    expect(received(), "换走以后原来的终端收到的字").toBe("");
  });
});

it("手机 390×844 触屏：拼字拼到一半拉开抽屉又合上，人还在这个终端，字送进去一次", async () => {
  await withReturnBoard(scene(IPHONE), async (board, backend) => {
    const { page } = board;
    const received = await openPlainShell(board, backend);
    await withUncommittedImeComposition(page, "nihao", async () => {
      await openDrawer(page);
      await page.keyboard.press("Escape");
      await page.getByTestId("mobile-drawer-content").waitFor({ state: "hidden" });
      await expect.poll(received, { message: "合上抽屉以后字送到", timeout: 3_000 }).toBe("nihao");
      expect(await holdsFor(() => received() === "nihao", WATCH_MS), "只送一次").toBe(true);
    });
  });
});

it("手机 390×844 触屏：收起键盘后字照样送到；马上点按键条，先送字、再送键，点 Ctrl 不把字变成控制键", async () => {
  await withReturnBoard(scene(IPHONE), async (board, backend) => {
    const { page } = board;
    const received = await openAiTerminal(board, backend);
    await withUncommittedImeComposition(page, "nihao", async () => {
      await dismissKeyboard(page);
      await expect.poll(received, { message: "收起键盘以后字送到", timeout: 3_000 }).toBe("nihao");
    });
    await focusTerminalInputOnPage(IPHONE, page);
    await withUncommittedImeComposition(page, "c", async () => {
      await dismissKeyboard(page);
      await page.getByTestId("terminal-key-ctrl").tap();
      await expect.poll(received, { message: "点 Ctrl 之前拼的字照原样送", timeout: 3_000 }).toBe("nihaoc");
    });
    await page.getByTestId("terminal-key-ctrl").tap();
    await withUncommittedImeComposition(page, "ls", async () => {
      await dismissKeyboard(page);
      await page.getByTestId("terminal-key-enter").tap();
      await expect.poll(received, { message: "先送字、再送回车", timeout: 3_000 }).toBe("nihaocls\r");
    });
    expect(await holdsFor(() => received() === "nihaocls\r", WATCH_MS), "没有重送").toBe(true);
    expect(board.pageErrors).toEqual([]);
  });
});
