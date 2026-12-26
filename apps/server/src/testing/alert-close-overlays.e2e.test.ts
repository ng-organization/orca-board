import type { Locator, Page } from "playwright-core";
import { expect, it } from "vitest";
import { holdsFor } from "../board-live-terminal-test-fixture.ts";
import type { AlertWindows, AskKind } from "./alert-question-landing-test-fixture.ts";
import {
  DESKTOP_1280,
  IPHONE,
  expectConversationOpenOn,
  withReturnBoard,
  type ReturnAi,
  type ReturnAlertBackend,
  type ReturnBoardHandle,
} from "./alert-return-to-conversation-test-fixture.ts";
import { aiSays, ownerSays, press, type BoardDevice } from "./board-wide-layout-scrollbar-test-fixture.ts";

const PROJECT_NAME = "内容排期工作台";
const FAST_WINDOWS: AlertWindows = { holdMs: 40, mergeMs: 50 };

const ASSISTANT_A: ReturnAi = {
  address: "t1",
  id: "m1:t1",
  name: "排期助理甲",
  conversation: [
    ownerSays(1, "先梳理这周的稿件排期。"),
    aiSays(2, "**已整理完成。**周三两篇、周五一篇，封面素材均已就绪。"),
  ],
};

const ASSISTANT_B: ReturnAi = {
  address: "t2",
  id: "m1:t2",
  name: "分发助理乙",
  conversation: [
    ownerSays(1, "准备发布脚本并等我确认。"),
    aiSays(2, "**脚本已就绪。**正在等待确认执行发布命令。"),
  ],
};

const ASK_TITLE = "这版标题先用短句还是长句？";
const ASK_OPTION_SHORT = "先用短句";
const ASK_OPTION_LONG = "改用长句";
const ASK_PAYLOAD = {
  source: "hook",
  kind: "ask_user",
  askUser: {
    items: [{
      question: ASK_TITLE,
      multiSelect: false,
      allowFreeText: false,
      options: [{ label: ASK_OPTION_SHORT }, { label: ASK_OPTION_LONG }],
    }],
  },
};

const APPROVAL_COMMAND = "pnpm run deploy:schedule -- --dry-run false";
const APPROVAL_PAYLOAD = {
  source: "hook",
  kind: "approval",
  approval: {
    toolName: "Bash",
    summary: "执行排期发布",
    command: APPROVAL_COMMAND,
    inputPreview: null,
    suggestions: [],
  },
};

const RENAME_HALF_DRAFT = "未保存的半截新名字";
const RENAME_SAVING_DRAFT = "正在保存的新名字";

interface Deferred {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}

function createDeferred(): Deferred {
  let resolveFn: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    resolveFn = resolve;
  });
  return { promise, resolve: resolveFn };
}

function sceneOptions(device: BoardDevice) {
  return { projectName: PROJECT_NAME, ais: [ASSISTANT_A, ASSISTANT_B], windows: FAST_WINDOWS, device };
}

function isRenamePostUrl(method: string, url: string): boolean {
  const pathname = decodeURIComponent(new URL(url).pathname);
  return method === "POST" && /\/agents\/[^/]+\/rename$/u.test(pathname);
}

function trackRenameRequests(page: Page): readonly string[] {
  const renamePaths: string[] = [];
  page.on("request", (req) => {
    if (isRenamePostUrl(req.method(), req.url())) {
      renamePaths.push(decodeURIComponent(new URL(req.url()).pathname));
    }
  });
  return renamePaths;
}

async function emitAlert(
  backend: ReturnAlertBackend,
  ai: ReturnAi,
  kind: AskKind,
  payload: unknown,
  expectedAlertCount = 1,
): Promise<{ readonly questionId: string; readonly alertText: string }> {
  const questionId = await backend.registerQuestion(ai, payload);
  await backend.block(ai, kind);
  const alertText = await backend.waitForAlert(expectedAlertCount);
  return { questionId, alertText };
}

async function openMobileDrawer(device: BoardDevice, page: Page): Promise<void> {
  await press(device, page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).first());
  await page.getByTestId("mobile-drawer-content").filter({ visible: true }).waitFor({ state: "visible", timeout: 5_000 });
}

async function openQuotaDetails(device: BoardDevice, page: Page): Promise<void> {
  const trigger = page.getByRole("button", { name: /查看模型与账号额度|账号.*额度已用/u }).filter({ visible: true }).first();
  await press(device, trigger);
  await page.getByText("模型与用量", { exact: true }).filter({ visible: true }).waitFor({ state: "visible", timeout: 5_000 });
}

async function openMoreMenu(device: BoardDevice, page: Page): Promise<void> {
  await press(device, page.getByTestId("conversation-menu-trigger").filter({ visible: true }).first());
  await page.getByTestId("conversation-menu-popup").filter({ visible: true }).waitFor({ state: "visible", timeout: 5_000 });
}

async function openRenameDialogWithDraft(device: BoardDevice, page: Page, draft: string): Promise<Locator> {
  await openMoreMenu(device, page);
  await press(device, page.getByTestId("conversation-menu-rename"));
  const input = page.getByTestId("conversation-rename-input");
  await input.waitFor({ state: "visible", timeout: 5_000 });
  await input.fill(draft);
  expect(await input.inputValue()).toBe(draft);
  return input;
}

async function expectOverlaysClosed(page: Page): Promise<void> {
  await expect
    .poll(
      async () => ({
        drawer: await page.getByTestId("mobile-drawer-content").filter({ visible: true }).count(),
        quotaSheet: await page.getByText("模型与用量", { exact: true }).filter({ visible: true }).count(),
        renameDialog: await page.getByTestId("conversation-rename-dialog").filter({ visible: true }).count(),
        moreMenu: await page.getByTestId("conversation-menu-popup").filter({ visible: true }).count(),
      }),
      { message: "手机或电脑上挡住对话区的抽屉、额度详情、改名弹窗和更多菜单都已收起", timeout: 5_000 },
    )
    .toEqual({ drawer: 0, quotaSheet: 0, renameDialog: 0, moreMenu: 0 });
}

async function expectBoxWhollyOnScreen(device: BoardDevice, target: Locator, what: string): Promise<void> {
  const viewport = device.context.viewport ?? IPHONE.context.viewport;
  await expect
    .poll(
      async () => {
        const box = (await target.count()) === 1 ? await target.boundingBox() : null;
        return (
          box !== null &&
          box.width > 0 &&
          box.height > 0 &&
          box.x >= 0 &&
          box.y >= 0 &&
          box.x + box.width <= viewport.width &&
          box.y + box.height <= viewport.height
        );
      },
      { message: `${what}完整落在屏幕可视区内`, timeout: 5_000 },
    )
    .toBe(true);
}

async function staysVisibleFor(target: Locator, ms: number): Promise<boolean> {
  try {
    await target.filter({ visible: true }).waitFor({ state: "hidden", timeout: ms });
    return false;
  } catch (err: unknown) {
    if (err instanceof Error && err.name === "TimeoutError") {
      return (await target.filter({ visible: true }).count()) === 1;
    }
    throw err;
  }
}

async function expectAskReachable(board: ReturnBoardHandle, ai: ReturnAi, questionId: string): Promise<void> {
  await expectOverlaysClosed(board.page);
  const view = await expectConversationOpenOn(board.page, ai);
  await view.getByTestId(`ask-user-dock-${questionId}`).waitFor({ state: "visible", timeout: 5_000 });
  await expectBoxWhollyOnScreen(board.device, view.getByText(ASK_TITLE), "问题标题");
  const option = view.getByText(ASK_OPTION_LONG, { exact: true });
  await expectBoxWhollyOnScreen(board.device, option, "问题选项");
  await press(board.device, option);
  await expect
    .poll(() => view.getByRole("radio", { name: ASK_OPTION_LONG }).isChecked(), { message: "能直接选中该选项" })
    .toBe(true);
}

async function expectApprovalReachable(board: ReturnBoardHandle, ai: ReturnAi, questionId: string): Promise<void> {
  await expectOverlaysClosed(board.page);
  const view = await expectConversationOpenOn(board.page, ai);
  await view.getByTestId(`approval-dock-${questionId}`).waitFor({ state: "visible", timeout: 5_000 });
  await expectBoxWhollyOnScreen(board.device, view.getByTestId("question-command-text").getByText(APPROVAL_COMMAND), "待批准命令");
  await expectBoxWhollyOnScreen(board.device, view.getByTestId(`question-allow-once-${questionId}`), "「允许」按钮");
}

it("手机 390×844 触屏：开着左侧抽屉时点当前 AI 的「等你回答」提醒，抽屉收起、看得到那道题且手指点得到", async () => {
  await withReturnBoard(sceneOptions(IPHONE), async (board, backend) => {
    await board.openConversation(ASSISTANT_A);
    await openMobileDrawer(IPHONE, board.page);
    const { questionId, alertText } = await emitAlert(backend, ASSISTANT_A, "question", ASK_PAYLOAD);

    await board.tapWhileOpen(alertText);

    await expectAskReachable(board, ASSISTANT_A, questionId);
    expect(board.pageErrors).toEqual([]);
  });
});

it("手机 390×844 触屏：开着左侧抽屉时点别的 AI 的「等你批准」提醒，抽屉收起、切到那个 AI 并看得到那道题", async () => {
  await withReturnBoard(sceneOptions(IPHONE), async (board, backend) => {
    await board.openConversation(ASSISTANT_A);
    await openMobileDrawer(IPHONE, board.page);
    const { questionId, alertText } = await emitAlert(backend, ASSISTANT_B, "permission", APPROVAL_PAYLOAD);

    await board.tapWhileOpen(alertText);

    await expectApprovalReachable(board, ASSISTANT_B, questionId);
    expect(board.pageErrors).toEqual([]);
  });
});

it("手机 390×844 触屏：当前 AI 对话页开着「额度详情」时点它的提醒，额度详情收起且看得到那道题", async () => {
  await withReturnBoard(sceneOptions(IPHONE), async (board, backend) => {
    await board.openConversation(ASSISTANT_A);
    await openQuotaDetails(IPHONE, board.page);
    const { questionId, alertText } = await emitAlert(backend, ASSISTANT_A, "question", ASK_PAYLOAD);

    await board.tapWhileOpen(alertText);

    await expectAskReachable(board, ASSISTANT_A, questionId);
    expect(board.pageErrors).toEqual([]);
  });
});

it("手机 390×844 触屏：当前 AI 对话页开着「改名弹窗」且打了半截字未点保存时点它的提醒，弹窗收起、看得到那道题且后台未收到改名请求", async () => {
  await withReturnBoard(sceneOptions(IPHONE), async (board, backend) => {
    const renamePaths = trackRenameRequests(board.page);
    await board.openConversation(ASSISTANT_A);
    await openRenameDialogWithDraft(IPHONE, board.page, RENAME_HALF_DRAFT);
    const { questionId, alertText } = await emitAlert(backend, ASSISTANT_A, "question", ASK_PAYLOAD);

    await board.tapWhileOpen(alertText);

    await expectAskReachable(board, ASSISTANT_A, questionId);
    expect(await holdsFor(() => renamePaths.length === 0, 500), "点提醒收起改名弹窗时不得悄悄提交半截名字").toBe(true);
    expect(renamePaths).toEqual([]);
    expect(board.pageErrors).toEqual([]);
  });
});

it("手机 390×844 触屏：改名弹窗正在保存时点了提醒，弹窗立刻收起、挂起请求照常走完，返回 500 时页面看得见错误提示", async () => {
  await withReturnBoard(sceneOptions(IPHONE), async (board, backend) => {
    const requestStarted = createDeferred();
    const releaseRequest = createDeferred();
    const failedUrls: string[] = [];
    const responseStatuses: number[] = [];
    board.page.on("requestfailed", (req) => {
      if (isRenamePostUrl(req.method(), req.url())) {
        failedUrls.push(req.url());
      }
    });
    board.page.on("response", (res) => {
      if (isRenamePostUrl(res.request().method(), res.url())) {
        responseStatuses.push(res.status());
      }
    });
    let routeHandled = false;
    let testFinished = false;
    await board.page.route("**/agents/*/rename", async (route) => {
      requestStarted.resolve();
      await releaseRequest.promise;
      if (routeHandled || testFinished || board.page.isClosed()) return;
      routeHandled = true;
      try {
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ code: "INTERNAL_ERROR", message: "rename failed" }),
        });
      } catch (err: unknown) {
        if (err instanceof Error && /already handled|closed/iu.test(err.message)) {
          return;
        }
        throw err;
      }
    });

    try {
      await board.openConversation(ASSISTANT_A);
      await openRenameDialogWithDraft(IPHONE, board.page, RENAME_SAVING_DRAFT);
      await press(IPHONE, board.page.getByTestId("conversation-rename-save"));
      await requestStarted.promise;

      const { questionId, alertText } = await emitAlert(backend, ASSISTANT_A, "question", ASK_PAYLOAD);
      await board.tapWhileOpen(alertText);

      await expectAskReachable(board, ASSISTANT_A, questionId);
      releaseRequest.resolve();

      await expect.poll(() => responseStatuses, { message: "挂起的改名请求照常走完", timeout: 5_000 }).toEqual([500]);
      expect(failedUrls, "挂起的改名请求未被取消或中止").toEqual([]);
      await expect
        .poll(
          async () => {
            const texts = await board.page.getByRole("alert").filter({ visible: true }).allInnerTexts();
            return texts.map((text) => text.trim()).filter((text) => text.length > 0);
          },
          { message: "改名失败后页面上有看得见的错误提示", timeout: 5_000 },
        )
        .not.toEqual([]);
      expect(board.pageErrors).toEqual([]);
    } finally {
      testFinished = true;
      releaseRequest.resolve();
      if (!board.page.isClosed()) {
        await board.page.unroute("**/agents/*/rename");
      }
    }
  });
});

it("手机 390×844 触屏：当前 AI 对话页开着「更多」菜单时点它的提醒，菜单收起且看得到那道题", async () => {
  await withReturnBoard(sceneOptions(IPHONE), async (board, backend) => {
    await board.openConversation(ASSISTANT_A);
    await openMoreMenu(IPHONE, board.page);
    const { questionId, alertText } = await emitAlert(backend, ASSISTANT_A, "question", ASK_PAYLOAD);

    await board.tapWhileOpen(alertText);

    await expectAskReachable(board, ASSISTANT_A, questionId);
    expect(board.pageErrors).toEqual([]);
  });
});

it("手机 390×844 触屏：提醒冒出来但没点的时候，抽屉、额度详情、带半截字的改名弹窗和更多菜单都保持打开", async () => {
  await withReturnBoard(sceneOptions(IPHONE), async (board, backend) => {
    await board.openConversation(ASSISTANT_A);

    await openMobileDrawer(IPHONE, board.page);
    const firstAlert = await emitAlert(backend, ASSISTANT_B, "permission", APPROVAL_PAYLOAD, 1);
    expect(firstAlert.alertText).toContain(ASSISTANT_B.name);
    expect(
      await staysVisibleFor(board.page.getByTestId("mobile-drawer-content"), 500),
      "提醒冒出来未点时左侧抽屉保持打开",
    ).toBe(true);
    await board.page.keyboard.press("Escape");
    await expect.poll(() => board.page.getByTestId("mobile-drawer-content").filter({ visible: true }).count()).toBe(0);
    await backend.resume(ASSISTANT_B);

    await openQuotaDetails(IPHONE, board.page);
    const secondAlert = await emitAlert(backend, ASSISTANT_A, "question", ASK_PAYLOAD, 2);
    expect(secondAlert.alertText).toContain(ASSISTANT_A.name);
    expect(
      await staysVisibleFor(board.page.getByText("模型与用量", { exact: true }), 500),
      "提醒冒出来未点时额度详情保持打开",
    ).toBe(true);
    await press(IPHONE, board.page.getByRole("button", { name: "关闭" }).filter({ visible: true }).first());
    await expect.poll(() => board.page.getByText("模型与用量", { exact: true }).filter({ visible: true }).count()).toBe(0);
    await backend.resume(ASSISTANT_A);

    const renameInput = await openRenameDialogWithDraft(IPHONE, board.page, RENAME_HALF_DRAFT);
    const thirdAlert = await emitAlert(backend, ASSISTANT_B, "permission", APPROVAL_PAYLOAD, 3);
    expect(thirdAlert.alertText).toContain(ASSISTANT_B.name);
    expect(
      await staysVisibleFor(board.page.getByTestId("conversation-rename-dialog"), 500),
      "提醒冒出来未点时改名弹窗保持打开",
    ).toBe(true);
    expect(await renameInput.inputValue()).toBe(RENAME_HALF_DRAFT);
    await press(IPHONE, board.page.getByTestId("conversation-rename-cancel"));
    await expect.poll(() => board.page.getByTestId("conversation-rename-dialog").filter({ visible: true }).count()).toBe(0);
    await backend.resume(ASSISTANT_B);

    await openMoreMenu(IPHONE, board.page);
    const fourthAlert = await emitAlert(backend, ASSISTANT_A, "question", ASK_PAYLOAD, 4);
    expect(fourthAlert.alertText).toContain(ASSISTANT_A.name);
    expect(
      await staysVisibleFor(board.page.getByTestId("conversation-menu-popup"), 500),
      "提醒冒出来未点时更多菜单保持打开",
    ).toBe(true);
    expect(board.pageErrors).toEqual([]);
  });
});

it("电脑 1280×800 鼠标对照：开着「额度详情」弹层时点当前 AI 的提醒，弹层收起且鼠标能选", async () => {
  await withReturnBoard(sceneOptions(DESKTOP_1280), async (board, backend) => {
    await board.openConversation(ASSISTANT_A);
    await openQuotaDetails(DESKTOP_1280, board.page);
    const { questionId, alertText } = await emitAlert(backend, ASSISTANT_A, "question", ASK_PAYLOAD);

    await board.tapWhileOpen(alertText);

    await expectAskReachable(board, ASSISTANT_A, questionId);
    expect(board.pageErrors).toEqual([]);
  });
});

it("电脑 1280×800 鼠标对照：开着「改名弹窗」且打了半截字时点当前 AI 的提醒，弹窗收起、后台未收到改名请求且看得到那道题", async () => {
  await withReturnBoard(sceneOptions(DESKTOP_1280), async (board, backend) => {
    const renamePaths = trackRenameRequests(board.page);
    await board.openConversation(ASSISTANT_A);
    await openRenameDialogWithDraft(DESKTOP_1280, board.page, RENAME_HALF_DRAFT);
    const { questionId, alertText } = await emitAlert(backend, ASSISTANT_A, "question", ASK_PAYLOAD);

    await board.tapWhileOpen(alertText);

    await expectAskReachable(board, ASSISTANT_A, questionId);
    expect(await holdsFor(() => renamePaths.length === 0, 500), "电脑上点提醒收起改名弹窗同样不得提交半截名字").toBe(true);
    expect(renamePaths).toEqual([]);
    expect(board.pageErrors).toEqual([]);
  });
});

it("电脑 1280×800 鼠标对照：开着「更多」菜单或正看着别的 AI 时点提醒，菜单收起并切到目标 AI 看得到那道题", async () => {
  await withReturnBoard(sceneOptions(DESKTOP_1280), async (board, backend) => {
    await board.openConversation(ASSISTANT_A);
    await openMoreMenu(DESKTOP_1280, board.page);
    const { questionId, alertText } = await emitAlert(backend, ASSISTANT_B, "permission", APPROVAL_PAYLOAD);

    await board.tapWhileOpen(alertText);

    await expectApprovalReachable(board, ASSISTANT_B, questionId);
    await expect
      .poll(() =>
        board.page
          .getByTestId("sidebar-project-list")
          .getByTestId(`agent-row-${ASSISTANT_B.id}`)
          .getAttribute("aria-selected"),
      )
      .toBe("true");
    expect(board.pageErrors).toEqual([]);
  });
});
