import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { COMPOSER_BROWSER_HELPERS, settleFrames, withComposerBoard } from "./board-composer-test-fixture.ts";

// #401 验收标准第 5 条（1440×900，同步 #644 U7 底部叫停确认 AlertDialog）：
// 点输入框右侧叫停键弹出底部/居中 AlertDialog（完整在视口内、不撑高详情页头），Esc 取消后弹窗消失且焦点回到叫停按钮。
const WIDE = { width: 1440, height: 900 } as const;
const HEADER_MARK = "__orcaBoard401Header";

const BoxSchema = z.object({ left: z.number(), top: z.number(), right: z.number(), bottom: z.number(), width: z.number(), height: z.number() });
type Box = z.infer<typeof BoxSchema>;

async function markHeaderAndReadStop(page: Page): Promise<{ readonly header: Box; readonly stop: Box }> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`(() => {${COMPOSER_BROWSER_HELPERS}
    const view = byTestId("conversation-view");
    const header = view === null ? null : view.querySelector("header");
    const stop = byTestId("stop-agent-button");
    if (header === null || stop === null) throw new Error("detail header or stop button missing");
    window.${HEADER_MARK} = header;
    return { header: box(header), stop: box(stop) };
  })()`);
  return z.object({ header: BoxSchema, stop: BoxSchema }).parse(raw);
}

const ConfirmingSchema = z.object({
  headerConnected: z.boolean(),
  header: BoxSchema,
  bar: BoxSchema,
  confirm: BoxSchema,
  cancel: BoxSchema,
});

async function readConfirming(page: Page): Promise<z.infer<typeof ConfirmingSchema>> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`(() => {${COMPOSER_BROWSER_HELPERS}
    const header = window.${HEADER_MARK};
    const confirm = byTestId("stop-confirm-button");
    const cancel = byTestId("stop-cancel-button");
    if (confirm === null || cancel === null) throw new Error("confirm or cancel button missing");
    const bar = confirm.closest('[role="alertdialog"], [role="dialog"], [data-testid="stop-confirm-dialog"]');
    if (bar === null) throw new Error("stop confirm dialog missing");
    return { headerConnected: header.isConnected, header: box(header), bar: box(bar), confirm: box(confirm), cancel: box(cancel) };
  })()`);
  return ConfirmingSchema.parse(raw);
}

async function focusedTestId(page: Page): Promise<string | null> {
  return z.string().nullable().parse(await page.evaluate("document.activeElement?.getAttribute('data-testid') ?? null"));
}

it("验收 5 叫停确认：点击停止键弹出 AlertDialog（完整在视口内、两键可见、详情页头高度不变），Esc 取消后消失且焦点回叫停按钮", async () => {
  await withComposerBoard({ viewport: WIDE, locales: ["zh-CN"] }, async ({ page }) => {
    const stopButton = page.getByTestId("stop-agent-button");
    const confirmButton = page.getByTestId("stop-confirm-button");
    const before = await markHeaderAndReadStop(page);

    await stopButton.click();
    await confirmButton.waitFor({ state: "visible" });
    const confirming = await readConfirming(page);
    expect.soft(confirming.bar.left >= -0.5 && confirming.bar.right <= WIDE.width + 0.5, "确认弹窗左右完整在视口内").toBe(true);
    expect.soft(confirming.bar.top >= -0.5 && confirming.bar.bottom <= WIDE.height + 0.5, "确认弹窗上下完整在视口内").toBe(true);
    expect.soft(confirming.confirm.width > 0 && confirming.cancel.width > 0, "确认与取消两键均可见").toBe(true);
    expect.soft(confirming.headerConnected, "详情页头还是原来那个").toBe(true);
    expect.soft(Math.abs(confirming.header.height - before.header.height),
      `详情页头高度跟点之前一样（前 ${before.header.height.toFixed(1)}px，后 ${confirming.header.height.toFixed(1)}px）`).toBeLessThanOrEqual(1);

    await page.keyboard.press("Escape");
    await expect.poll(() => confirmButton.isVisible(), { message: "按 Esc 后确认弹窗消失", timeout: 2_000 }).toBe(false);
    await expect.poll(() => stopButton.isVisible(), { message: "按 Esc 后叫停按钮仍在", timeout: 2_000 }).toBe(true);
    await expect.poll(() => focusedTestId(page), { message: "按 Esc 后焦点回到叫停按钮上", timeout: 2_000 }).toBe("stop-agent-button");
  });
});

it("验收 5 叫停确认：点确认照旧叫停，终端收到叫停（防改坏）", async () => {
  await withComposerBoard({ viewport: WIDE, locales: ["zh-CN"] }, async (board) => {
    await board.page.getByTestId("stop-agent-button").click();
    await board.page.getByTestId("stop-confirm-button").click();
    await expect.poll(() => board.interruptsReceived(), { message: "点确认后终端收到一次叫停", timeout: 3_000 }).toBe(1);
  });
});
