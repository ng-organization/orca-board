import { expect, it } from "vitest";
import {
  LEGACY_CREDENTIAL_KEY,
  readIndexedDbOpenAttempts,
  readIndexedDbRecords,
  readLocalStorage,
  recordsHolding,
  storageKeysHolding,
  waitForSignedIn,
  withPwaBoard,
  type IndexedDbMode,
} from "./board-pwa-shell-test-fixture.ts";

// #572 验收第 5 条：凭证存在哪儿。真浏览器（Chromium）里配对或打开看板，从外面读 IndexedDB 和 localStorage
// 里有没有这份凭证（凭证原文从看板发出的请求的 Authorization 头里读）。
// 「IndexedDB 打不开」由测试在页面脚本跑之前把 indexedDB.open 弄坏来模拟，两种样子都测：
// 打开请求以 error 事件失败（open-request-fails），或者一调用就抛错（open-throws）。

it("第 5 条：拿到凭证后它在 IndexedDB 里，localStorage 里没有", async () => {
  await withPwaBoard(async (env) => {
    const target = await env.openPage();
    const token = await env.signIn(target);
    await expect.poll(async () => recordsHolding(await readIndexedDbRecords(target.page), token), {
      message: "配对后 IndexedDB 里有这份凭证",
      timeout: 5_000,
    }).toBeGreaterThan(0);
    await expect.poll(async () => storageKeysHolding(await readLocalStorage(target.page), token), {
      message: "配对后 localStorage 里没有这份凭证",
      timeout: 5_000,
    }).toEqual([]);
  });
});

const BROKEN_MODES: readonly Exclude<IndexedDbMode, "works">[] = ["open-request-fails", "open-throws"];

for (const mode of BROKEN_MODES) {
  it(`第 5 条：IndexedDB 打不开（${mode}）时退到 localStorage，照样能用：配对后能进，刷新后不用重新配对`, async () => {
    await withPwaBoard(async (env) => {
      const target = await env.openPage({ indexedDb: mode });
      const token = await env.signIn(target);
      expect(await readIndexedDbOpenAttempts(target.page), "前提：看板试过打开 IndexedDB（打不开才退到 localStorage）").toBeGreaterThan(0);
      await expect.poll(async () => storageKeysHolding(await readLocalStorage(target.page), token).length, {
        message: "IndexedDB 打不开时凭证存进 localStorage",
        timeout: 5_000,
      }).toBeGreaterThan(0);

      await target.page.reload();
      await waitForSignedIn(target.page);
      expect(target.page.url(), "刷新后地址里没有一次性码（是靠存下的凭证进来的）").toBe(`${env.origin}/`);
      expect(target.bearerTokens(), "刷新后看板用的还是这份凭证").toEqual([token]);
    });
  });
}

it("第 5 条：原来 localStorage 里有凭证的浏览器打开新版看板，不用重新配对就能进，之后 localStorage 里那份没了、挪进 IndexedDB", async () => {
  await withPwaBoard(async (env) => {
    const legacy = await env.issueBoardToken();
    const target = await env.openPage({ legacyToken: legacy });
    const before = (await target.context.storageState()).origins.find((entry) => entry.origin === env.origin);
    expect(
      (before?.localStorage ?? []).filter((entry) => entry.value === legacy).map((entry) => entry.name),
      "前提：打开前这个浏览器的 localStorage 里存着旧凭证",
    ).toEqual([LEGACY_CREDENTIAL_KEY]);

    await target.page.goto(`${env.origin}/`);
    await waitForSignedIn(target.page);
    expect(target.bearerTokens(), "没配对，看板用原来那份凭证进来").toEqual([legacy]);
    await expect.poll(async () => storageKeysHolding(await readLocalStorage(target.page), legacy), {
      message: "打开新版看板之后 localStorage 里那份凭证没了",
      timeout: 5_000,
    }).toEqual([]);
    expect(recordsHolding(await readIndexedDbRecords(target.page), legacy), "那份凭证挪进了 IndexedDB").toBeGreaterThan(0);
  });
});
