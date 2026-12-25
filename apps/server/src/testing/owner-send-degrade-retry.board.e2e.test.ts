// #1081 验收测试（看板端到端）：看板发话时找对话文件失败照常发；送终端临时失败时留着消息、自动重发、只送一次、可手动取消。
// 真起后台和真看板，herdr-core 是假的（夹具 owner-send-retry-board-test-fixture.ts）；
// 「找对话文件失败」= 真的会话定位里本机列进程一直超时；「送终端临时失败」= 假 herdr-core 的 terminal.send 轮流报「终端尚未就绪」和连接错误。
// 只看外面看得到的：看板上显示的文字、按钮能不能点，以及终端真正收到的文字和次数（sendGate.delivered）。
// 文案按语义正则认，不认词条名，也不认具体措辞：
// - 「送达核对不了」：中文含「核对不了 / 无法核对」类说法，英文含 can't verify / unable to confirm / unverifiable 类说法；
// - 「原因」：说到对话文件（或设备忙）；
// - 「重试中」：看得见、不在按钮上（现有的「重试发送」手动按钮不算），先去掉「请稍后重试」「retry later」这类叫你自己重试的话，
//   剩下的还提到重试（如「未送出，重试中…」「正在重试」「Retrying…」都算）。
import type { Locator, Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { withSendRetryBoard, type SendGate, type SendRetryBoard } from "./owner-send-retry-board-test-fixture.ts";

type Locale = "zh-CN" | "en";

const INTERNAL_ERROR_TEXT = /内部发生未预期错误|An unexpected internal error occurred/u;
const UNVERIFIABLE: Readonly<Record<Locale, RegExp>> = {
  "zh-CN": /核对不了|无法核对|没法核对|不能核对|核对不到/u,
  en: /can(?:no|')t (?:be )?(?:verif|confirm|check)|unable to (?:verif|confirm|check)|could(?: no|n')t (?:be )?(?:verif|confirm|check)|unverifi|not verifiable/iu,
};
const DELIVERY_REASON: Readonly<Record<Locale, RegExp>> = {
  "zh-CN": /对话文件|对话记录|找不到对话|查不到对话|定位|忙/u,
  en: /conversation (?:file|log|record|transcript)|transcript|locat|busy/iu,
};
const PLAIN_TRACKED: Readonly<Record<Locale, RegExp>> = {
  "zh-CN": /已送达|排队中|已读/u,
  en: /\b(?:Delivered|Queued|Read)\b/u,
};
const DELIVERED_ZH = /已送达|已读/u;
const CANCEL_NAME = /取消|停止重试|不再重试|cancel|stop retrying/iu;
const ZH_TEXT = "#1081 找文件失败时照发：第一行「引号」& <标签> ✓ 末尾";
const EN_TEXT = "#1081 second note while lookup fails, keep every char: café & <tag> ✓ end";
const RETRY_TEXT = "#1081 重发校验：一字不差 ✓ 🚀「引号」& <tag> 末尾 42";
const CANCEL_TEXT = "#1081 取消校验：这条点了取消就不该再送到终端";

function conversationView(page: Page): Locator {
  return page.getByTestId("conversation-view");
}

/** 这条交办人消息所在的那一块；找不到就退回整个对话区。 */
async function ownerMessageScope(view: Locator, text: string): Promise<Locator> {
  const block = view.locator("article").filter({ hasText: text });
  return (await block.count()) > 0 ? block.last() : view;
}

async function ownerMessageText(view: Locator, text: string): Promise<string> {
  return (await ownerMessageScope(view, text)).innerText();
}

const MENTIONS_RETRY = /重试|retry/iu;
const ASKS_OWNER_TO_RETRY = /请稍后重试|稍后再试|retry (?:later|shortly)/giu;

/** 范围里有没有「重试中」类提示：看得见、不在按钮上（「重试发送」按钮不算），去掉叫你自己重试的话后仍提到重试。 */
async function showsRetrying(scope: Locator): Promise<boolean> {
  const hits = scope.getByText(MENTIONS_RETRY).filter({ visible: true });
  for (let i = 0; i < (await hits.count()); i += 1) {
    const hit = hits.nth(i);
    const onButton = await hit.evaluate((el: { closest: (selector: string) => unknown }) => el.closest("button, [role='button']") !== null);
    if (!onButton && MENTIONS_RETRY.test((await hit.innerText()).replace(ASKS_OWNER_TO_RETRY, ""))) return true;
  }
  return false;
}

async function sendFromComposer(page: Page, text: string, touch: boolean): Promise<void> {
  const textarea = page.getByTestId("composer-textarea");
  if (touch) await textarea.tap();
  await textarea.fill(text);
  const button = page.getByTestId("composer-send-button");
  if (touch) await button.tap();
  else await button.click();
}

async function expectUnverifiableSend(page: Page, locale: Locale, text: string, gate: SendGate): Promise<void> {
  const deliveredBefore = gate.delivered.length;
  await sendFromComposer(page, text, false);
  await expect.poll(() => gate.delivered.length, { timeout: 6_000 }).toBe(deliveredBefore + 1);
  expect(gate.delivered.at(-1)).toBe(text);
  const view = conversationView(page);
  await expect.poll(() => ownerMessageText(view, text), { timeout: 6_000 }).toMatch(UNVERIFIABLE[locale]);
  const shown = await ownerMessageText(view, text);
  expect(shown).toMatch(DELIVERY_REASON[locale]);
  expect(shown).not.toMatch(PLAIN_TRACKED[locale]);
  expect(await view.innerText()).not.toMatch(INTERNAL_ERROR_TEXT);
}

it("#1081 第 1 条（看板）：找对话文件连续失败时，中英文看板各发一条话，都照常送到终端、不报内部错误；这一条标「已送出、送达核对不了」并写明原因，不当成普通的已送达 / 排队中", async () => {
  await withSendRetryBoard(async ({ sendGate, locate, openConversation }) => {
    const zhPage = await openConversation({ locale: "zh-CN", touch: false });
    locate.failing = true;
    await expectUnverifiableSend(zhPage, "zh-CN", ZH_TEXT, sendGate);
    const enPage = await openConversation({ locale: "en", touch: false });
    await expectUnverifiableSend(enPage, "en", EN_TEXT, sendGate);
    expect(sendGate.delivered).toEqual([ZH_TEXT, EN_TEXT]);
  });
});

/** 送终端失败期间：消息文字留在对话里、显示重试中，不报内部错误。 */
async function expectRetryingNotice(view: Locator, text: string): Promise<void> {
  await expect.poll(() => showsRetrying(view), { timeout: 6_000 }).toBe(true);
  const shown = await view.innerText();
  expect(shown).toContain(text);
  expect(shown).not.toMatch(INTERNAL_ERROR_TEXT);
}

it("#1081 第 2 条（看板）：送终端临时失败 2 次后恢复——期间消息留在对话里、文字不丢、显示重试中；恢复后自动重发成功并显示已送达，终端只收到 1 次且一字不差", async () => {
  await withSendRetryBoard(async ({ sendGate, openConversation }) => {
    const page = await openConversation({ locale: "zh-CN", touch: false });
    const view = conversationView(page);
    sendGate.failing = true;
    await sendFromComposer(page, RETRY_TEXT, false);
    await expectRetryingNotice(view, RETRY_TEXT);
    await expect.poll(() => sendGate.failures, { timeout: 6_000 }).toBeGreaterThanOrEqual(2);
    await expectRetryingNotice(view, RETRY_TEXT);
    expect(sendGate.delivered).toEqual([]);
    sendGate.failing = false;
    await expect.poll(() => sendGate.delivered.length, { timeout: 6_000 }).toBe(1);
    await expect.poll(() => ownerMessageText(view, RETRY_TEXT), { timeout: 4_000 }).toMatch(DELIVERED_ZH);
    expect(await showsRetrying(await ownerMessageScope(view, RETRY_TEXT))).toBe(false);
    const dedupeWaitStart = await page.evaluate(() => performance.now());
    await page.waitForFunction((start) => performance.now() - start >= 1_500, dedupeWaitStart);
    expect(sendGate.delivered).toEqual([RETRY_TEXT]);
  });
});

async function findCancelButton(view: Locator, text: string): Promise<Locator> {
  const inMessage = view.locator("article").filter({ hasText: text }).getByRole("button", { name: CANCEL_NAME }).filter({ visible: true });
  const anywhere = view.getByRole("button", { name: CANCEL_NAME }).filter({ visible: true });
  await expect.poll(async () => (await inMessage.count()) + (await anywhere.count()), { timeout: 4_000 }).toBeGreaterThan(0);
  return (await inMessage.count()) > 0 ? inMessage.first() : anywhere.first();
}

interface AfterCancel {
  readonly delivered: readonly string[];
  readonly newAttempts: number;
}

/** 送终端一直失败、消息在等重发时点取消，等 1 秒后让终端恢复，再等 5 秒，交回这段时间终端收到的文字和新的尝试次数。 */
async function cancelWhileRetrying(board: SendRetryBoard, page: Page, touch: boolean): Promise<AfterCancel> {
  const { sendGate } = board;
  const view = conversationView(page);
  sendGate.failing = true;
  await sendFromComposer(page, CANCEL_TEXT, touch);
  await expectRetryingNotice(view, CANCEL_TEXT);
  await expect.poll(() => sendGate.failures, { timeout: 6_000 }).toBeGreaterThanOrEqual(1);
  const cancel = await findCancelButton(view, CANCEL_TEXT);
  if (touch) await cancel.tap();
  else await cancel.click();
  const cancelWaitStart = await page.evaluate(() => performance.now());
  await page.waitForFunction((start) => performance.now() - start >= 1_000, cancelWaitStart);
  const attemptsAfterCancel = sendGate.attempts;
  sendGate.failing = false;
  const recoverWaitStart = await page.evaluate(() => performance.now());
  await page.waitForFunction((start) => performance.now() - start >= 5_000, recoverWaitStart);
  return { delivered: [...sendGate.delivered], newAttempts: sendGate.attempts - attemptsAfterCancel };
}

it("#1081 第 2 条（看板，手动取消）：送终端持续临时失败、消息在等重发时点取消，之后不再自动重发，终端恢复后也不会送到终端", async () => {
  await withSendRetryBoard(async (board) => {
    const page = await board.openConversation({ locale: "zh-CN", touch: false });
    expect(await cancelWhileRetrying(board, page, false)).toEqual({ delivered: [], newAttempts: 0 });
  });
});

const MobileZoomProbeSchema = z.object({ smallInputs: z.array(z.string()), scale: z.number() });

const MOBILE_ZOOM_PROBE = `(() => {
  const els = [...document.querySelectorAll("input, textarea, select, [contenteditable='true']")];
  const small = els.filter((el) => el.getClientRects().length > 0 && parseFloat(getComputedStyle(el).fontSize) < 16);
  return { smallInputs: small.map((el) => (el.getAttribute("data-testid") || el.tagName) + ":" + getComputedStyle(el).fontSize), scale: window.visualViewport ? window.visualViewport.scale : 1 };
})()`;

it("#1081 第 3 条（手机触屏）：390×844 开 hasTouch，用手指 .tap() 发话、在重试中 .tap() 取消按钮能点中并生效，看得见的输入框字号都 ≥16px、页面没有被放大", async () => {
  await withSendRetryBoard(async (board) => {
    const page = await board.openConversation({ locale: "zh-CN", touch: true });
    expect(await cancelWhileRetrying(board, page, true)).toEqual({ delivered: [], newAttempts: 0 });
    const probe = MobileZoomProbeSchema.parse(await page.evaluate(MOBILE_ZOOM_PROBE));
    expect(probe.smallInputs).toEqual([]);
    expect(probe.scale).toBe(1);
  });
});
