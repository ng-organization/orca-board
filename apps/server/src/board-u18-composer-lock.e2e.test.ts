import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { goOffline, goOnline } from "./board-offline-notice-test-fixture.ts";
import {
  U18_OFFLINE_APPROVAL_ID,
  U18_OFFLINE_ASK_ID,
  makeMachineLoginQuestion,
  makeOfflineApprovalQuestion,
  makeOfflineAskQuestion,
  readLockGeometry,
  withReplacedQuestions,
} from "./board-u18-inspect-test-fixture.ts";
import {
  U18_AGENTS,
  U18_DESKTOP,
  U18_MACHINE_LOGIN_REASON,
  openU18Agent,
  routeU18QuestionsAndReload,
  withU18Board,
} from "./board-u18-test-fixture.ts";

// #654 U18 验收测试（验收 1：要登录——单 AI 登录问题、AI 自己报 waiting/login、整台电脑要登录；
// 验收 2：出错、电脑连不上且覆盖批准/答题区、不报状态，以及整站断网保持 U16 规则）。

async function assertLoginLockAndTerminal(
  page: Page,
  options: {
    readonly tag: string;
    readonly expectedNotice: string;
    readonly expectedReason: string;
    readonly verifyTerminalClick: boolean;
  },
): Promise<void> {
  const view = page.getByTestId("conversation-view");
  const geo = await readLockGeometry(page, options.expectedReason);

  expect.soft(geo.composerTextareaCount, `${options.tag}: 底部不再显示输入框`).toBe(0);
  expect.soft(geo.lockBannerCount, `${options.tag}: 底部显示只读说明`).toBe(1);
  expect.soft(geo.lockBannerText, `${options.tag}: 主句使用对应 login 词条并含电脑名`).toContain(options.expectedNotice);
  expect.soft(geo.reasonFound, `${options.tag}: 原因原文显示在说明区中`).toBe(true);
  expect.soft(geo.reasonBelowNotice, `${options.tag}: 原因原文在主句下面一行且字号不大于主句`).toBe(true);
  expect.soft(geo.questionCardCount, `${options.tag}: 对话流不再放问题卡片`).toBe(0);
  expect.soft(geo.loginNoticeCardCount, `${options.tag}: 对话流不再放登录说明卡片`).toBe(0);

  const terminalBtn = view.getByRole("button", { name: "看终端画面" });
  expect.soft(await terminalBtn.isVisible(), `${options.tag}: 显示「看终端画面」按钮`).toBe(true);
  if (options.verifyTerminalClick && (await terminalBtn.isVisible())) {
    await terminalBtn.click();
    await view.getByTestId("terminal-screen-view").waitFor({ state: "visible", timeout: 5_000 });
    expect.soft(
      await view.getByTestId("terminal-live-screen").getAttribute("aria-readonly"),
      `${options.tag}: 点击「看终端画面」后进入只读终端画面`,
    ).toBe("true");
  }
}

it("#654 U18 验收 1（要登录：单 AI 登录问题、AI 自己报 waiting/login、整台电脑要登录）", async () => {
  await withU18Board(async ({ openPage, agentMachineDisplayName }) => {
    const page = await openPage({ viewport: U18_DESKTOP, locale: "zh-CN" });
    try {
      const localMachine = agentMachineDisplayName(U18_AGENTS.loginQuestion.id);
      const agentNotice = `这个 AI 正在等登录，请回到电脑 ${localMachine} 的终端完成登录。看板不会代输密码，也不转发登录链接。`;

      await openU18Agent(page, U18_AGENTS.loginQuestion);
      await assertLoginLockAndTerminal(page, {
        tag: "单 AI 登录问题",
        expectedNotice: agentNotice,
        expectedReason: U18_AGENTS.loginQuestion.reason,
        verifyTerminalClick: true,
      });

      await routeU18QuestionsAndReload(page, (base) =>
        withReplacedQuestions(
          base,
          base.questions.filter((q) => q.agentId !== U18_AGENTS.loginSelf.id),
        ),
      );
      await openU18Agent(page, U18_AGENTS.loginSelf);
      await assertLoginLockAndTerminal(page, {
        tag: "AI 自己报 waiting/login（无 login 问题）",
        expectedNotice: agentNotice,
        expectedReason: U18_AGENTS.loginSelf.reason,
        verifyTerminalClick: true,
      });

      await routeU18QuestionsAndReload(page, (base) =>
        withReplacedQuestions(base, [makeMachineLoginQuestion(1)]),
      );
      const machineNotice = "电脑 box2 需要重新登录，请直接去对应电脑完成登录。看板不会代输密码，也不转发登录链接。";
      for (const remoteAgent of [U18_AGENTS.remoteIdle, U18_AGENTS.remoteWorking]) {
        await openU18Agent(page, remoteAgent);
        await assertLoginLockAndTerminal(page, {
          tag: `整台电脑 box2 要登录（${remoteAgent.name}）`,
          expectedNotice: machineNotice,
          expectedReason: U18_MACHINE_LOGIN_REASON,
          verifyTerminalClick: remoteAgent.id === U18_AGENTS.remoteIdle.id,
        });
      }

      await openU18Agent(page, U18_AGENTS.idle);
      const otherGeo = await readLockGeometry(page);
      expect.soft(otherGeo.lockBannerCount, "另一台电脑 m1 的对话不受整机登录影响").toBe(0);
      expect.soft(otherGeo.composerTextareaCount, "另一台电脑 m1 的对话保留输入框").toBe(1);
      const textarea = page.getByTestId("composer-textarea");
      await textarea.fill("local-still-editable");
      expect.soft(await textarea.inputValue(), "另一台电脑 m1 的输入框仍可正常打字").toBe("local-still-editable");
    } finally {
      await page.context().close();
    }
  });
});

it("#654 U18 验收 2（出错、电脑连不上覆盖批准/答题区、不报状态；整站断网保持 U16 规则）", async () => {
  await withU18Board(async ({ proxy, openPage }) => {
    const page = await openPage({ viewport: U18_DESKTOP, locale: "zh-CN", useClock: true });
    try {
      await routeU18QuestionsAndReload(page, (base) =>
        withReplacedQuestions(base, [
          makeOfflineApprovalQuestion(1),
          makeOfflineAskQuestion(2),
        ]),
      );

      await openU18Agent(page, U18_AGENTS.errored);
      const errGeo = await readLockGeometry(page);
      expect.soft(errGeo.composerTextareaCount, "出错态底部无输入框").toBe(0);
      expect.soft(errGeo.lockBannerCount, "出错态底部显示只读说明").toBe(1);
      expect.soft(errGeo.lockBannerText, "出错态说明含出错文案").toMatch(/出错|退出/u);

      await openU18Agent(page, U18_AGENTS.unreported);
      const unrepGeo = await readLockGeometry(page);
      expect.soft(unrepGeo.composerTextareaCount, "不报状态底部无输入框").toBe(0);
      expect.soft(unrepGeo.lockBannerCount, "不报状态底部显示只读说明").toBe(1);
      expect.soft(unrepGeo.lockBannerText, "不报状态说明含未知文案").toContain("未知");

      await openU18Agent(page, U18_AGENTS.offlinePlain);
      const offPlain = await readLockGeometry(page);
      expect.soft(offPlain.composerTextareaCount, "电脑连不上普通对话底部无输入框").toBe(0);
      expect.soft(offPlain.lockBannerCount, "电脑连不上普通对话显示只读说明").toBe(1);
      expect.soft(offPlain.lockBannerText, "电脑连不上说明含连不上文案").toContain("连不上");

      await openU18Agent(page, U18_AGENTS.offlineApproval);
      const offApp = await readLockGeometry(page);
      expect.soft(offApp.composerTextareaCount, "电脑连不上且有待批准时底部无输入框").toBe(0);
      expect.soft(offApp.approvalDockCount, "电脑连不上时覆盖批准区、不显示可操作批准区").toBe(0);
      expect.soft(await page.getByTestId(`question-allow-once-${U18_OFFLINE_APPROVAL_ID}`).count(), "电脑连不上时不显示允许按钮").toBe(0);
      expect.soft(offApp.lockBannerCount, "电脑连不上且有待批准时显示连不上只读说明").toBe(1);
      expect.soft(offApp.lockBannerText, "电脑连不上且有待批准时说明含连不上文案").toContain("连不上");

      await openU18Agent(page, U18_AGENTS.offlineAsk);
      const offAsk = await readLockGeometry(page);
      expect.soft(offAsk.composerTextareaCount, "电脑连不上且有待回答时底部无输入框").toBe(0);
      expect.soft(offAsk.askUserDockCount, "电脑连不上时覆盖就地答题区、不显示可操作答题区").toBe(0);
      expect.soft(await page.getByTestId(`question-submit-ask-${U18_OFFLINE_ASK_ID}`).count(), "电脑连不上时不显示提交按钮").toBe(0);
      expect.soft(offAsk.lockBannerCount, "电脑连不上且有待回答时显示连不上只读说明").toBe(1);
      expect.soft(offAsk.lockBannerText, "电脑连不上且有待回答时说明含连不上文案").toContain("连不上");

      await openU18Agent(page, U18_AGENTS.idle);
      await page.getByTestId("composer-textarea").waitFor({ state: "visible", timeout: 5_000 });
      await goOffline(page, proxy, 2);
      await expect.poll(
        async () => (await page.locator('[role="status"]').filter({ hasText: "连接已断开，正在重连…" }).count()),
        { message: "整站断网显示断网横幅", timeout: 6_000 },
      ).toBeGreaterThan(0);
      const discGeo = await readLockGeometry(page);
      expect.soft(discGeo.lockBannerCount, "整站断网不显示锁住说明条（保持 U16）").toBe(0);
      expect.soft(discGeo.composerTextareaCount, "整站断网保留输入框").toBe(1);
      expect.soft(await page.getByTestId("composer-textarea").isDisabled(), "整站断网时输入框保持置灰禁用").toBe(true);
      await goOnline(page, proxy);
      await expect.poll(async () => page.getByTestId("composer-textarea").isDisabled(), {
        message: "整站恢复连网后输入框恢复可打字", timeout: 8_000,
      }).toBe(false);
    } finally {
      await page.context().close();
    }
  });
});
