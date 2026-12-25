import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { expandCollapsedProjects } from "./board-browser-test-fixture.ts";
import {
  BUSINESS_TEXT_MARKERS,
  describeCspProblems,
  readCacheStorageUrls,
  readControllerScriptUrl,
  readIndexedDbRecords,
  recordsHolding,
  waitForServiceWorkerControl,
  waitForSignedIn,
  withPwaBoard,
} from "./board-pwa-shell-test-fixture.ts";

// #572 验收：真浏览器（Chromium）里看 Service Worker。
// - 第 1、4 条里 Service Worker 脚本那一半：脚本地址从接管页面的 Service Worker 读，再不带凭证地向后台要。
// - 第 2 条：Service Worker 接管后拔线（浏览器离线 + 到后台的连接断掉）再刷新，外壳照常画出来。
// - 第 3 条：Service Worker 接管后打开 AI 列表和一段对话，再查 Cache Storage 和 IndexedDB。

const ShellLookSchema = z.object({ heading: z.string(), background: z.string() });

async function readShellLook(page: Page): Promise<z.infer<typeof ShellLookSchema>> {
  return ShellLookSchema.parse(await page.evaluate(`(() => {
    const header = [...document.querySelectorAll('[data-testid="sidebar-header"]')].find((el) => el.getBoundingClientRect().height > 0);
    const titleEl = header?.firstElementChild ?? header;
    return { heading: titleEl?.textContent?.trim() ?? "", background: getComputedStyle(document.body).backgroundColor };
  })()`));
}

it("第 1、4 条：Service Worker 脚本不带凭证就能取到（200），它的 CSP 里没有 unsafe-inline、unsafe-eval、* 来源", async () => {
  await withPwaBoard(async (env) => {
    const target = await env.openPage();
    await env.signIn(target);
    await waitForServiceWorkerControl(target.page);
    const scriptUrl = await readControllerScriptUrl(target.page);
    expect(new URL(scriptUrl).origin, "Service Worker 脚本和看板同源").toBe(env.origin);

    const res = await fetch(scriptUrl);
    await res.arrayBuffer();
    expect(res.status, `不带凭证取 Service Worker 脚本（${scriptUrl}）`).toBe(200);
    expect(describeCspProblems(scriptUrl, res.headers.get("content-security-policy")), "Service Worker 脚本响应的 CSP 问题").toEqual([]);
  });
});

it("第 2 条：Service Worker 接管后断网再刷新，界面外壳照常画出来，不是浏览器的报错页", async () => {
  await withPwaBoard(async (env) => {
    const target = await env.openPage();
    await env.signIn(target);
    await waitForServiceWorkerControl(target.page);
    await waitForSignedIn(target.page);
    const online = await readShellLook(target.page);
    expect(online.heading.length, "联网时页面上有看得见的标题（量得到东西）").toBeGreaterThan(0);
    expect(online.background, "联网时样式已生效（页面底色不是透明）").not.toBe("rgba(0, 0, 0, 0)");

    await env.cutNetwork(target);
    let reloadError: string | null = null;
    try {
      await target.page.reload();
    } catch (err: unknown) {
      reloadError = err instanceof Error ? err.message : String(err);
    }
    expect(reloadError, "断网后刷新没有报网络错误").toBeNull();
    expect(target.page.url(), "断网刷新后还在看板地址上，不是浏览器的报错页").toBe(`${env.origin}/`);
    await expect.poll(() => readShellLook(target.page), {
      message: "断网刷新后外壳照常画出来：同样的标题看得见，同样的样式生效",
      timeout: 5_000,
    }).toEqual(online);
  });
});

it("第 3 条：打开过 AI 列表和对话之后，Cache Storage 里没有任何 /api/ 开头的条目，IndexedDB 里只有凭证", async () => {
  await withPwaBoard(async (env) => {
    const target = await env.openPage();
    const token = await env.signIn(target);
    await waitForServiceWorkerControl(target.page);
    await waitForSignedIn(target.page);
    await expandCollapsedProjects(target.page);
    await target.page.getByTestId("sidebar-project-list").getByTestId("agent-open-m1:t1").click();
    await target.page.getByText("Ready for review").waitFor({ state: "visible", timeout: 8_000 });
    // 查的是「没有」：给 Service Worker 把手上的缓存写完留一点时间，免得赶在它写进去之前就查了。
    const cacheWaitStart = await target.page.evaluate(() => performance.now());
    await target.page.waitForFunction((start) => performance.now() - start >= 1_000, cacheWaitStart);

    const cachedUrls = await readCacheStorageUrls(target.page);
    expect(cachedUrls.length, "前提：Cache Storage 里存着外壳（至少一条）").toBeGreaterThan(0);
    expect(cachedUrls.filter((url) => new URL(url).pathname.startsWith("/api/")), "Cache Storage 里 /api/ 开头的条目").toEqual([]);

    const records = await readIndexedDbRecords(target.page);
    expect(recordsHolding(records, token), "IndexedDB 里存着凭证").toBeGreaterThan(0);
    expect(
      records.filter((record) => !record.key.includes(token) && !record.value.includes(token)).map((record) => `${record.database}/${record.store}/${record.key}`),
      "IndexedDB 里不是凭证的记录",
    ).toEqual([]);
    expect(
      records
        .filter((record) => BUSINESS_TEXT_MARKERS.some((marker) => record.key.includes(marker) || record.value.includes(marker)))
        .map((record) => `${record.database}/${record.store}/${record.key}`),
      "IndexedDB 里带着 AI 列表或对话内容的记录",
    ).toEqual([]);
  });
});
