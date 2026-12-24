import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { expandCollapsedProjects } from "../board-browser-test-fixture.ts";
import {
  readIndexedDbRecords,
  readLocalStorage,
  waitForServiceWorkerControl,
  waitForSignedIn,
  withPwaBoard,
} from "../board-pwa-shell-test-fixture.ts";

// #1772 端到端预写测试：真 Chromium 浏览器 + 打包后的真 service-worker.js + 真 page.reload()。
// 核对：打字 → 真刷新 → 字一字不差还在；发送出去 → 再真刷新 → 发话框为空；
// 四种浏览器存储（localStorage、sessionStorage、IndexedDB、Cache Storage，含新页面脚本启动前的早期存储快照）全程搜不到草稿。

const AGENT_ID = "m1:t1";
const DRAFT_MARKER = "真浏览器整页刷新草稿探针_8842";
const DRAFT_TEXT = `**结论。**${DRAFT_MARKER}：全角标点、逗号、问号？还有 mixed 中英 text（括号）……`;

const BOOT_STORAGE_SNAPSHOT_INIT_JS = `(() => {
  const dump = (s) => Array.from({ length: s.length }, (_, i) => {
    const k = s.key(i) ?? "";
    return k + "=" + (s.getItem(k) ?? "");
  });
  window.__orcaBootStorageSnapshot = JSON.stringify({
    local: dump(localStorage),
    session: dump(sessionStorage),
  });
})()`;

const READ_SESSION_AND_CACHE_DUMP_JS = `(async () => {
  const sessionEntries = Array.from({ length: sessionStorage.length }, (_, i) => {
    const k = sessionStorage.key(i) ?? "";
    return k + "=" + (sessionStorage.getItem(k) ?? "");
  });
  const cacheEntries = [];
  for (const bucket of await caches.keys()) {
    const cache = await caches.open(bucket);
    for (const req of await cache.keys()) {
      const res = await cache.match(req);
      const headers = {};
      res?.headers.forEach((v, k) => { headers[k] = v; });
      cacheEntries.push({
        bucket,
        url: req.url,
        decodedUrl: decodeURIComponent(req.url),
        headers,
        body: res ? await res.text() : "",
      });
    }
  }
  return JSON.stringify({
    bootSnapshot: window.__orcaBootStorageSnapshot ?? "",
    sessionStorage: sessionEntries,
    cacheStorage: cacheEntries,
  });
})()`;

async function openCoderComposer(page: Page) {
  await expandCollapsedProjects(page);
  await page.getByTestId("sidebar-project-list").getByTestId(`agent-open-${AGENT_ID}`).click();
  const textarea = page.getByTestId("composer-textarea");
  await textarea.waitFor({ state: "visible" });
  return textarea;
}

async function expectFourBrowserStoragesFreeOf(page: Page, marker: string, stage: string): Promise<void> {
  const [localEntries, idbRecords, sessionAndCacheJson] = await Promise.all([
    readLocalStorage(page),
    readIndexedDbRecords(page),
    page.evaluate(READ_SESSION_AND_CACHE_DUMP_JS),
  ]);
  const combined = JSON.stringify({
    localStorage: localEntries,
    indexedDb: idbRecords,
    sessionAndCache: z.string().parse(sessionAndCacheJson),
  });
  expect(combined, `${stage}：四种浏览器存储里都搜不到草稿原文`).not.toContain(marker);
  expect(combined, `${stage}：四种浏览器存储里都搜不到 URL 编码后的草稿`).not.toContain(encodeURIComponent(marker));
}

it("真浏览器与真后台脚本整页刷新：打字刷新后字还在，发掉后再刷新是空的，四种存储里全程搜不到", async () => {
  await withPwaBoard(async (env) => {
    const target = await env.openPage();
    await target.context.addInitScript({ content: BOOT_STORAGE_SNAPSHOT_INIT_JS });
    await env.signIn(target);
    await waitForServiceWorkerControl(target.page);

    const composerBefore = await openCoderComposer(target.page);
    await composerBefore.fill(DRAFT_TEXT);
    expect(await composerBefore.inputValue()).toBe(DRAFT_TEXT);
    await expectFourBrowserStoragesFreeOf(target.page, DRAFT_MARKER, "刷新前打完字");

    await target.page.evaluate("window.__orcaBeforeReloadPage = true");
    await target.page.reload();
    await waitForSignedIn(target.page);
    expect(await target.page.evaluate("window.__orcaBeforeReloadPage === undefined"), "真执行了整页刷新").toBe(true);
    expect(await target.page.evaluate("navigator.serviceWorker.controller !== null"), "刷新后仍由真后台脚本接管").toBe(true);
    await expectFourBrowserStoragesFreeOf(target.page, DRAFT_MARKER, "刷新刚落地（含启动前存储快照）");

    const composerAfterReload = await openCoderComposer(target.page);
    expect(await composerAfterReload.inputValue(), "真刷新以后没发出去的字一字不差还在").toBe(DRAFT_TEXT);
    await expectFourBrowserStoragesFreeOf(target.page, DRAFT_MARKER, "取回草稿之后");

    await target.page.getByTestId("composer-send-button").click();
    await expect.poll(() => composerAfterReload.inputValue(), { message: "发送成功后发话框清空" }).toBe("");

    await target.page.reload();
    await waitForSignedIn(target.page);
    const composerAfterSendReload = await openCoderComposer(target.page);
    expect(await composerAfterSendReload.inputValue(), "发掉以后再真刷新，发话框保持为空").toBe("");
    await expectFourBrowserStoragesFreeOf(target.page, DRAFT_MARKER, "发掉并再次刷新之后");
  });
});
