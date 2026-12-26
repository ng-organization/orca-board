// #1620 手机：设备、对话、问题三处报错条上的按钮，390 和 320 两个宽度下能点的地方都到 44×44。
// 报错由浏览器拦下接口回 500 造出来（不带编号、步骤）；假 AI 停在「待查看」，点开对话会去标已查看。
import type { Locator, Page } from "playwright-core";
import { expect, it } from "vitest";
import { U5_MOBILE, openAgentConversation, withU5Board } from "../board-conversation-u5-test-fixture.ts";
import { openBoardPage } from "./board-open-page-test-fixture.ts";

const WIDTHS = [390, 320] as const;
const MIN_TAP_PX = 44;
const AGENT_ID = "m1:t1";
const FAILURE = JSON.stringify({ defined: false, status: 500, code: "INTERNAL_SERVER_ERROR", message: "Internal server error" });

async function failRequests(page: Page, path: RegExp): Promise<void> {
  await page.route((url) => path.test(decodeURIComponent(url.pathname)), (route) =>
    route.fulfill({ status: 500, contentType: "application/json", body: FAILURE }));
}

/** 报错条里短边不到 44 的按钮，写成「宽度 按钮 宽×高」。 */
async function smallButtons(page: Page, notice: Locator): Promise<string[]> {
  await notice.waitFor({ state: "visible", timeout: 8_000 });
  const small: string[] = [];
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: U5_MOBILE.height });
    const buttons = await notice.getByRole("button").all();
    expect(buttons.length, "报错条上有按钮").toBeGreaterThan(0);
    for (const button of buttons) {
      const box = await button.boundingBox();
      const [boxWidth, boxHeight] = [box?.width ?? 0, box?.height ?? 0];
      if (Math.min(boxWidth, boxHeight) < MIN_TAP_PX - 0.5) {
        small.push(`${String(width)} ${await button.innerText()} ${String(Math.round(boxWidth))}×${String(Math.round(boxHeight))}`);
      }
    }
  }
  return small;
}

it("手机 390 和 320 宽：设备、对话、问题三处报错条上的按钮都到 44×44", async () => {
  await withU5Board({ terminals: [{ address: "t1", name: "alpha-agent", project: "alpha", state: "done" }] }, async ({ openPage }) => {
    const open = (): Promise<Page> => openPage({ viewport: U5_MOBILE, locale: "zh-CN" });

    const devices = await open();
    await failRequests(devices, /^\/api\/devices$/u);
    await openBoardPage(devices, "devices");
    const devicesNotice = devices.getByTestId("devices-view").getByRole("alert").filter({ visible: true }).first();
    expect.soft(await smallButtons(devices, devicesNotice), "设备列表读取失败").toEqual([]);

    const conversation = await open();
    await failRequests(conversation, /^\/api\/agents\/[^/]+\/read$/u);
    await openAgentConversation(conversation, AGENT_ID);
    const conversationNotice = conversation.getByTestId("error-banner").filter({ visible: true }).first();
    expect.soft(await smallButtons(conversation, conversationNotice), "对话里的报错条").toEqual([]);

    const questions = await open();
    await failRequests(questions, /^\/api\/questions$/u);
    await questions.reload();
    await questions.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
    await openAgentConversation(questions, AGENT_ID);
    const questionsNotice = questions.getByTestId("questions-error-banner").filter({ visible: true }).first();
    expect.soft(await smallButtons(questions, questionsNotice), "问题列表读取失败").toEqual([]);
  });
});
