// 永远成立的不变量：在手机触屏（390×844，hasTouch）真浏览器与打包后的真后台脚本下，只要后台脚本还活着且设备仍处在同一段有效配对里，
// 任何点了发送但尚未送达目标 AI 的话，整页重开前后既不凭空消失、不发成两条、不乱先后次序，也不写进四种浏览器存储；
// 一旦后台其实已收下或设备退出配对，就绝不再冒出来。
import type { Locator, Page } from "playwright-core";
import { expect, it } from "vitest";
import {
  assertMobileInputsAvoidIosAutoZoom,
  expectFourStoragesFreeOfMarkers,
  reloadMobileConversation,
  tapOpenAgentConversation,
  tapSendFromComposer,
  waitForSwDraftRestoreSettled,
  withRetryQueueReloadBoard,
} from "./retry-queue-reload-test-fixture.ts";

const INTERNAL_ERROR_RE = /内部发生未预期错误|An unexpected internal error occurred/u;
const ACTIVE_RETRYING_STATUS_RE = /未送出.*重试|重试中|retrying/iu;
const DELIVERED_OR_READ_ZH_RE = /已送达|已读/u;

function conversationView(page: Page): Locator {
  return page.getByTestId("conversation-view");
}

function messageArticles(page: Page, text: string): Locator {
  return conversationView(page).locator("article").filter({ hasText: text });
}

async function showsActiveRetrying(scope: Locator): Promise<boolean> {
  const statuses = await scope.locator('[role="status"]').allInnerTexts();
  return statuses.some((label) => ACTIVE_RETRYING_STATUS_RE.test(label));
}

async function readUnsentPlacementInView(
  page: Page,
  text: string,
): Promise<"composer" | "queue" | "missing"> {
  if ((await page.getByTestId("composer-textarea").inputValue()) === text) {
    return "composer";
  }
  const articles = messageArticles(page, text);
  if ((await articles.count()) === 1 && (await showsActiveRetrying(articles.first()))) {
    return "queue";
  }
  return "missing";
}

async function expectSingleRetryingInView(page: Page, text: string): Promise<void> {
  const articles = messageArticles(page, text);
  await expect.poll(() => articles.count(), { timeout: 6_000 }).toBe(1);
  await expect.poll(() => showsActiveRetrying(articles.first()), { timeout: 6_000 }).toBe(true);
  expect(await conversationView(page).innerText()).not.toMatch(INTERNAL_ERROR_RE);
}

async function expectSingleDeliveredInView(page: Page, text: string): Promise<void> {
  const articles = messageArticles(page, text);
  await expect.poll(() => articles.count(), { timeout: 6_000 }).toBe(1);
  await expect
    .poll(() => articles.first().innerText(), { timeout: 6_000 })
    .toMatch(DELIVERED_OR_READ_ZH_RE);
  await expect.poll(() => showsActiveRetrying(articles.first()), { timeout: 6_000 }).toBe(false);
  expect(await conversationView(page).innerText()).not.toMatch(INTERNAL_ERROR_RE);
}

async function isFirstArticleBeforeSecond(page: Page, firstText: string, secondText: string): Promise<boolean> {
  const texts = await conversationView(page).locator("article").allInnerTexts();
  const firstIdx = texts.findIndex((item) => item.includes(firstText));
  const secondIdx = texts.findIndex((item) => item.includes(secondText));
  return firstIdx >= 0 && secondIdx >= 0 && firstIdx < secondIdx;
}

it("次序 1（含四种存储不落盘与手机触屏防放大核验）：发送失败进了重试队列，真整页刷新后话还在队列里并接着重试，沿用原消息编号，重试后对话与终端都只有一条", async () => {
  const marker = "真机触屏重试队列探针_9410";
  const text = `次序一核验：${marker}，全角标点「甲乙」& <标签> 末尾`;
  const markers = [marker, "9410"];

  await withRetryQueueReloadBoard(async (board) => {
    const mobile = await board.openMobilePage();
    const { page } = mobile;
    board.sendGate.failing = true;

    await tapSendFromComposer(page, text);
    await expectSingleRetryingInView(page, text);
    expect(await page.getByTestId("composer-textarea").inputValue()).toBe("");
    await expectFourStoragesFreeOfMarkers(page, markers, "刷新前队列等待重试时");

    const preReloadRequests = mobile.sentRequestsFor(text);
    expect(preReloadRequests.length).toBeGreaterThanOrEqual(1);
    const originalMessageId = preReloadRequests[0]?.messageId;

    await reloadMobileConversation(page);
    await expectFourStoragesFreeOfMarkers(page, markers, "刷新刚落地（含启动前存储快照）");
    await tapOpenAgentConversation(page);
    await waitForSwDraftRestoreSettled(page);

    await expectSingleRetryingInView(page, text);
    expect(await page.getByTestId("composer-textarea").inputValue()).toBe("");
    await assertMobileInputsAvoidIosAutoZoom(page);
    await expectFourStoragesFreeOfMarkers(page, markers, "刷新后取回重试队列时");

    board.sendGate.failing = false;
    await expect.poll(() => board.sendGate.delivered.length, { timeout: 8_000 }).toBe(1);
    expect(board.sendGate.delivered).toEqual([text]);
    await expectSingleDeliveredInView(page, text);

    const allRequests = mobile.sentRequestsFor(text);
    expect(allRequests.length).toBeGreaterThan(preReloadRequests.length);
    expect(
      new Set(allRequests.map((entry) => entry.messageId)),
      "刷新前后重发全程沿用同一个消息编号",
    ).toEqual(new Set([originalMessageId]));
    await expectFourStoragesFreeOfMarkers(page, markers, "重发成功之后");
  });
});

it("次序 2：点了发送、结果没回来就真整页刷新，之后这次发送失败——话还在，恢复后送出仍沿用原编号且只有一条", async () => {
  const text = "次序二真刷新核验：点发送结果未回即刷新，随后后台发送失败";

  await withRetryQueueReloadBoard(async (board) => {
    const mobile = await board.openMobilePage();
    const { page } = mobile;
    board.sendGate.failing = true;
    const hold = board.sendGate.holdNext();

    await tapSendFromComposer(page, text);
    await hold.entered;

    await reloadMobileConversation(page, () => { hold.release(); });
    await tapOpenAgentConversation(page);
    await waitForSwDraftRestoreSettled(page);

    await expect
      .poll(() => readUnsentPlacementInView(page, text), {
        timeout: 8_000,
        message: "没发成功的话刷新后必须在发话框或重试队列里看得到",
      })
      .not.toBe("missing");
    const placement = await readUnsentPlacementInView(page, text);
    expect(
      placement === "composer" || placement === "queue",
      "没发成功的话刷新后必须在发话框或重试队列里看得到",
    ).toBe(true);
    expect(board.sendGate.delivered).toEqual([]);

    board.sendGate.failing = false;
    if (placement === "composer") {
      await page.getByTestId("composer-send-button").tap();
    }
    await expect.poll(() => board.sendGate.delivered.length, { timeout: 8_000 }).toBe(1);
    expect(board.sendGate.delivered).toEqual([text]);
    await expectSingleDeliveredInView(page, text);
    expect(new Set(mobile.sentRequestsFor(text).map((entry) => entry.messageId)).size).toBe(1);
  });
});

it("次序 3：点了发送、结果没回来就真整页刷新，其实后台已经发成功——不再冒出来，对话里也不多一条", async () => {
  const text = "次序三真刷新核验：点发送结果未回即刷新，其实后台已经送达";

  await withRetryQueueReloadBoard(async (board) => {
    const mobile = await board.openMobilePage();
    const { page } = mobile;
    board.sendGate.failing = false;
    const hold = board.sendGate.holdNext();

    await tapSendFromComposer(page, text);
    await hold.entered;

    await reloadMobileConversation(page, () => { hold.release(); });
    await expect.poll(() => board.sendGate.delivered.length, { timeout: 6_000 }).toBe(1);
    await tapOpenAgentConversation(page);
    await waitForSwDraftRestoreSettled(page);

    await expect.poll(() => messageArticles(page, text).count(), { timeout: 6_000 }).toBe(1);
    await expect
      .poll(() => page.getByTestId("composer-textarea").inputValue(), {
        timeout: 5_000,
        message: "已发成功的话不再填回发话框",
      })
      .toBe("");
    await expect
      .poll(() => showsActiveRetrying(conversationView(page)), {
        timeout: 5_000,
        message: "已发成功的话不再出现在重试队列",
      })
      .toBe(false);
    expect(board.sendGate.delivered).toEqual([text]);
    expect(mobile.sentRequestsFor(text)).toHaveLength(1);
  });
});

it("次序 4：重试队列里有两条话——真整页刷新后两条都还在且先后不变，恢复后按原编号各自只送一次", async () => {
  const firstText = "次序四真刷新第 1 条：先核查远程目录";
  const secondText = "次序四真刷新第 2 条：再汇总检查报告";

  await withRetryQueueReloadBoard(async (board) => {
    const mobile = await board.openMobilePage();
    const { page } = mobile;
    board.sendGate.failing = true;

    await tapSendFromComposer(page, firstText);
    await expectSingleRetryingInView(page, firstText);
    await tapSendFromComposer(page, secondText);
    await expectSingleRetryingInView(page, secondText);
    expect(await isFirstArticleBeforeSecond(page, firstText, secondText)).toBe(true);

    const firstIdBefore = mobile.sentRequestsFor(firstText)[0]?.messageId;
    const secondIdBefore = mobile.sentRequestsFor(secondText)[0]?.messageId;

    await reloadMobileConversation(page);
    await tapOpenAgentConversation(page);
    await waitForSwDraftRestoreSettled(page);

    await expectSingleRetryingInView(page, firstText);
    await expectSingleRetryingInView(page, secondText);
    expect(await isFirstArticleBeforeSecond(page, firstText, secondText), "刷新后两条队列消息先后顺序不变").toBe(true);
    expect(await page.getByTestId("composer-textarea").inputValue()).toBe("");

    board.sendGate.failing = false;
    await expect.poll(() => board.sendGate.delivered.length, { timeout: 8_000 }).toBe(2);
    expect(board.sendGate.delivered).toEqual([firstText, secondText]);
    await expectSingleDeliveredInView(page, firstText);
    await expectSingleDeliveredInView(page, secondText);
    expect(await isFirstArticleBeforeSecond(page, firstText, secondText)).toBe(true);
    expect(new Set(mobile.sentRequestsFor(firstText).map((r) => r.messageId))).toEqual(new Set([firstIdBefore]));
    expect(new Set(mobile.sentRequestsFor(secondText).map((r) => r.messageId))).toEqual(new Set([secondIdBefore]));
  });
});

it("次序 5：退出配对（设备被撤掉）后重新配对——重试队列是空的，旧消息不再重发", async () => {
  const revokedQueueText = "次序五旧配对队列话_撤掉设备后必须清空";
  const freshProbeText = "次序五重新配对后的新话_验证通道已通";

  await withRetryQueueReloadBoard(async (board) => {
    const mobile = await board.openMobilePage();
    const { page } = mobile;
    board.sendGate.failing = true;

    await tapSendFromComposer(page, revokedQueueText);
    await expectSingleRetryingInView(page, revokedQueueText);

    // 前提：未退出配对时刷新能找回队列里的话（避免未实现队列交接时本条空转假绿）
    await reloadMobileConversation(page);
    await tapOpenAgentConversation(page);
    await waitForSwDraftRestoreSettled(page);
    await expectSingleRetryingInView(page, revokedQueueText);

    await board.revokePairedDevices();
    await page.getByTestId("auth-required").waitFor({ state: "visible", timeout: 8_000 });

    await board.pairAgain(page);
    await reloadMobileConversation(page);
    board.sendGate.failing = false;
    await tapOpenAgentConversation(page);
    await waitForSwDraftRestoreSettled(page);

    expect(await page.getByTestId("composer-textarea").inputValue()).toBe("");
    expect(await messageArticles(page, revokedQueueText).count()).toBe(0);

    await tapSendFromComposer(page, freshProbeText);
    await expect.poll(() => board.sendGate.delivered, { timeout: 6_000 }).toEqual([freshProbeText]);
    expect(await messageArticles(page, revokedQueueText).count(), "重新配对后旧队列消息绝不冒出").toBe(0);
  });
});
