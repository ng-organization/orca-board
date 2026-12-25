import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { expandCollapsedProjects } from "../board-browser-test-fixture.ts";
import {
  readIndexedDbRecords,
  readLocalStorage,
  waitForServiceWorkerControl,
  waitForSignedIn,
} from "../board-pwa-shell-test-fixture.ts";
import {
  FIRST_AGENT_NAME,
  FIRST_AGENT_REPLY,
  PLAIN_TERMINAL_NAME,
  RELOAD_PROJECT_NAME,
  SECOND_AGENT_ID,
  SECOND_AGENT_NAME,
  SECOND_AGENT_REPLY,
  withReloadReturnBoard,
  type ReloadReturnE2eEnv,
} from "./reload-return-to-conversation-test-fixture.ts";

// 端到端预写验收测试：真 Chromium + 打包后的真看板与 service-worker.js + 真后台切换接口版本。
// 核对：选中对话 → 换成接口版本不同的新后台 → 页面自动整页刷新后回到原先选中的那个对话；
// 输入框留着没发出去的字再换一版新后台 → 页面不刷新、原字可继续选中复制、横幅写明无法发送请先复制再刷新（不写正在刷新），点刷新按钮后才刷新并回到原对话；
// 四种浏览器落盘存储里只记编号，全程不含对话正文、名字或未发草稿。

const DRAFT_PROBE = "端到端未发草稿探针_7369";
const DRAFT_TEXT = `**先别刷走。**${DRAFT_PROBE}：全角标点、逗号、问号？还有 mixed 中英 text（v2→v3）……`;

const CAPTURE_EARLY_DOM_STORAGE_JS = `window.__orcaEarlyDomStorage = JSON.stringify([
  Object.entries(localStorage),
  Object.entries(sessionStorage),
])`;

const COLLECT_SESSION_AND_CACHES_JS = `(async () => {
  const cached = [];
  for (const name of await caches.keys()) {
    const store = await caches.open(name);
    for (const request of await store.keys()) {
      const hit = await store.match(request);
      cached.push([name, decodeURIComponent(request.url), hit ? await hit.text() : ""]);
    }
  }
  return JSON.stringify({
    early: window.__orcaEarlyDomStorage ?? "",
    session: Object.entries(sessionStorage),
    cached,
  });
})()`;

const SELECT_ALL_COMPOSER_TEXT_JS = `(() => {
  const el = document.querySelector('[data-testid="composer-textarea"]');
  if (!el || typeof el.setSelectionRange !== "function" || typeof el.value !== "string") return -1;
  el.focus();
  el.setSelectionRange(0, el.value.length);
  return el.selectionEnd - el.selectionStart;
})()`;

async function selectSecondConversation(page: Page): Promise<void> {
  await expandCollapsedProjects(page);
  await page.getByTestId("sidebar-project-list").getByTestId(`agent-open-${SECOND_AGENT_ID}`).click();
  await page.getByTestId("conversation-view").getByText(SECOND_AGENT_REPLY).waitFor({ state: "visible" });
  await page.getByTestId("composer-textarea").waitFor({ state: "visible" });
}

async function expectAllBrowserStoragesOnlyKeepOpaqueIds(page: Page, stage: string): Promise<void> {
  const [localEntries, idbRecords, sessionAndCacheJson] = await Promise.all([
    readLocalStorage(page),
    readIndexedDbRecords(page),
    page.evaluate(COLLECT_SESSION_AND_CACHES_JS),
  ]);
  const combined = JSON.stringify({
    localStorage: localEntries,
    indexedDb: idbRecords,
    sessionAndCache: z.string().parse(sessionAndCacheJson),
  });
  for (const forbidden of [
    FIRST_AGENT_NAME,
    SECOND_AGENT_NAME,
    RELOAD_PROJECT_NAME,
    PLAIN_TERMINAL_NAME,
    FIRST_AGENT_REPLY,
    SECOND_AGENT_REPLY,
    DRAFT_PROBE,
    encodeURIComponent(DRAFT_PROBE),
  ]) {
    expect(combined, `${stage}：四种浏览器存储都不许落盘「${forbidden}」`).not.toContain(forbidden);
  }
}

it("接口版本变化触发整页刷新时必须自动回到原先选中的对话，遇到未发出的草稿则先拦住自动刷新保住原字——选中第二个对话后换成新接口版本后台，自动刷新后仍落回原对话；输入框留着草稿再换一版后台，页面不刷新且字还在，点横幅刷新按钮后才换新并回到原对话", async () => {
  await withReloadReturnBoard(async (env: ReloadReturnE2eEnv) => {
    const { page } = await env.openSignedInPage();
    await waitForServiceWorkerControl(page);
    await selectSecondConversation(page);

    await page.evaluate("window.__orcaPageAliveBeforeSwap1 = true");
    await env.swapToNewContractBackend();

    await expect.poll(
      () => page.evaluate("window.__orcaPageAliveBeforeSwap1 === undefined"),
      { message: "无未发草稿时检测到接口版本变化自动执行整页刷新", timeout: 12_000 },
    ).toBe(true);
    await waitForSignedIn(page);
    await page.getByTestId("conversation-view").getByText(SECOND_AGENT_REPLY).waitFor({ state: "visible", timeout: 8_000 });
    expect(await page.getByTestId("conversation-view").textContent()).toContain(SECOND_AGENT_NAME);

    const composer = page.getByTestId("composer-textarea");
    await composer.fill(DRAFT_TEXT);
    expect(await composer.inputValue()).toBe(DRAFT_TEXT);

    await page.evaluate("window.__orcaPageAliveBeforeSwap2 = true");
    await env.swapToNewContractBackend();

    const holdBanner = page.locator('[role="alert"], [role="status"]').filter({
      hasText: /复制/u,
    }).first();
    await holdBanner.waitFor({ state: "visible", timeout: 12_000 });
    const bannerText = (await holdBanner.textContent()) ?? "";
    expect(bannerText, "不自动刷新时横幅不能再写正在刷新").not.toMatch(/正在刷新/u);
    expect(bannerText, "横幅写清当前发不出去").toMatch(/无法发送|不能发送|无法送出|不能送出|发不出|送不出/u);
    expect(await page.evaluate("window.__orcaPageAliveBeforeSwap2 === true"), "有未发草稿时绝不自动整页刷新").toBe(true);
    expect(await composer.inputValue(), "输入框里的草稿一字不差留在原处").toBe(DRAFT_TEXT);

    const selectedLength = z.number().parse(await page.evaluate(SELECT_ALL_COMPOSER_TEXT_JS));
    expect(selectedLength, "留着的草稿能整段选中复制").toBe(DRAFT_TEXT.length);

    await holdBanner.getByRole("button", { name: /刷新/u }).click();
    await expect.poll(
      () => page.evaluate("window.__orcaPageAliveBeforeSwap2 === undefined"),
      { message: "点横幅里的刷新按钮后执行整页刷新换到第三版后台", timeout: 12_000 },
    ).toBe(true);
    await waitForSignedIn(page);
    await page.getByTestId("conversation-view").getByText(SECOND_AGENT_REPLY).waitFor({ state: "visible", timeout: 8_000 });
    expect(await page.getByTestId("conversation-view").textContent()).toContain(SECOND_AGENT_NAME);
  });
});

it("浏览器所有落盘存储只允许记录目标编号，绝不写入对话正文、名字或未发草稿——选中对话并输入未发草稿后手动整页刷新，回到原对话且四种浏览器存储全程搜不到名字、对话内容与草稿文字", async () => {
  await withReloadReturnBoard(async (env: ReloadReturnE2eEnv) => {
    const { page, context } = await env.openSignedInPage();
    await context.addInitScript({ content: CAPTURE_EARLY_DOM_STORAGE_JS });
    await waitForServiceWorkerControl(page);

    await selectSecondConversation(page);
    const composer = page.getByTestId("composer-textarea");
    await composer.fill(DRAFT_TEXT);
    await expectAllBrowserStoragesOnlyKeepOpaqueIds(page, "刷新前打开对话并输入草稿");

    await page.evaluate("window.__orcaBeforeManualReload = true");
    await page.reload();
    await waitForSignedIn(page);
    expect(await page.evaluate("window.__orcaBeforeManualReload === undefined")).toBe(true);

    await page.getByTestId("conversation-view").getByText(SECOND_AGENT_REPLY).waitFor({ state: "visible", timeout: 8_000 });
    expect(await page.getByTestId("conversation-view").textContent()).toContain(SECOND_AGENT_NAME);
    expect(await page.getByTestId("composer-textarea").inputValue()).toBe(DRAFT_TEXT);
    await expectAllBrowserStoragesOnlyKeepOpaqueIds(page, "手动刷新回到原对话并找回草稿后");
  });
});
