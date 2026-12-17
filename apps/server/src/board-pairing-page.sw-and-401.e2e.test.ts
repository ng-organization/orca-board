import { once } from "node:events";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { API_PREFIX } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import { settleRendering } from "./board-offline-notice-test-fixture.ts";
import { openDevicePage, withPairingBoard } from "./board-pairing-page-test-fixture.ts";
import {
  LEGACY_CREDENTIAL_KEY,
  readIndexedDbRecords,
  readLocalStorage,
  recordsHolding,
  storageKeysHolding,
  waitForSignedIn,
} from "./board-pwa-shell-test-fixture.ts";

// #577 验收标准第 5、7 条：
// - 第 5 条：配对成功进看板时，页面已经由 Service Worker 接管（#code= 与短码流程都卡住 SW 脚本验证等接管后再进）。
// - 第 7 条：已配对的看板，后台把凭证作废后下一次调用回 401：清掉 IndexedDB 与 localStorage 凭证、页面 AI 列表和对话内容消失、回到配对页。

const SHORT_CODE_INPUT_NAME = /短码|配对码|short code|pairing code/iu;
const SUBMIT_BUTTON_NAME = /配对|连接|提交|pair|connect|submit/iu;

interface SwGateProxy {
  readonly baseUrl: string;
  readonly holdSw: () => void;
  readonly releaseSw: () => void;
  readonly exchangeOkCount: () => number;
  readonly close: () => Promise<void>;
}

async function startSwGateProxy(targetBaseUrl: string): Promise<SwGateProxy> {
  const target = new URL(targetBaseUrl);
  let holdingSw = true;
  let exchangeOk = 0;
  const heldSw: Array<{ readonly req: IncomingMessage; readonly res: ServerResponse }> = [];

  const forward = (req: IncomingMessage, res: ServerResponse): void => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const isExchange = req.method === "POST" && pathname === `${API_PREFIX}/pairing/exchange`;
    const upstream = httpRequest(
      {
        hostname: target.hostname, port: target.port, method: req.method ?? "GET",
        path: req.url ?? "/", headers: { ...req.headers, host: target.host },
      },
      (upRes) => {
        if (isExchange && upRes.statusCode === 200) exchangeOk += 1;
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
      },
    );
    res.once("close", () => { upstream.destroy(); });
    upstream.once("error", (err) => { if (!res.destroyed) res.destroy(err); });
    req.pipe(upstream);
  };

  const server = createServer((req, res) => {
    if (req.headers["service-worker"] === "script" && holdingSw) {
      heldSw.push({ req, res });
      return;
    }
    forward(req, res);
  });
  server.listen({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const bound = server.address();
  if (bound === null || typeof bound === "string") throw new Error("SW gate proxy did not bind a port");
  return {
    baseUrl: `http://127.0.0.1:${String(bound.port)}`,
    holdSw: () => { holdingSw = true; },
    releaseSw: () => {
      holdingSw = false;
      for (const item of heldSw.splice(0)) {
        if (!item.req.destroyed && !item.res.destroyed) forward(item.req, item.res);
      }
    },
    exchangeOkCount: () => exchangeOk,
    close: async () => {
      for (const item of heldSw.splice(0)) item.res.destroy();
      server.closeAllConnections();
      await new Promise<void>((done) => { server.close(() => { done(); }); });
    },
  };
}

async function isSwControlled(page: { evaluate: (script: string) => Promise<unknown> }): Promise<boolean> {
  return z.boolean().parse(await page.evaluate("navigator.serviceWorker?.controller !== null"));
}

it("第 5 条：配对成功进看板时，页面已经由 Service Worker 接管（#code= 与短码均等 SW 接管后再进）", async () => {
  await withPairingBoard(async (env) => {
    const proxy = await startSwGateProxy(env.server.baseUrl);
    try {
      const code = await env.mintCode();
      const hashTarget = await openDevicePage(env.browser, "desktop_chrome", { locale: "zh-CN" });
      try {
        proxy.holdSw();
        await hashTarget.page.goto(`${proxy.baseUrl}/#code=${encodeURIComponent(code)}`, {
          waitUntil: "domcontentloaded",
        });
        await expect.poll(() => proxy.exchangeOkCount(), {
          message: "#code= 换码接口已返回 200",
          timeout: 5_000,
        }).toBe(1);
        await settleRendering(hashTarget.page);
        expect(await isSwControlled(hashTarget.page), "前提：SW 脚本被拦住时页面尚未被接管").toBe(false);
        expect(await hashTarget.page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().isVisible(), "SW 未接管前不进入看板").toBe(false);

        proxy.releaseSw();
        await waitForSignedIn(hashTarget.page);
        expect(await isSwControlled(hashTarget.page), "#code= 进入看板时页面已由 Service Worker 接管").toBe(true);
      } finally {
        await hashTarget.close();
      }

      const pairing = await env.mintPairing();
      const shortTarget = await openDevicePage(env.browser, "iphone_standalone", { locale: "zh-CN" });
      try {
        proxy.holdSw();
        await shortTarget.page.goto(`${proxy.baseUrl}/`, { waitUntil: "domcontentloaded" });
        const input = shortTarget.page.getByRole("textbox", { name: SHORT_CODE_INPUT_NAME });
        await input.waitFor({ state: "visible", timeout: 5_000 });
        await input.fill(pairing.shortCode);
        await shortTarget.page.getByRole("button", { name: SUBMIT_BUTTON_NAME }).click();

        await expect.poll(() => proxy.exchangeOkCount(), {
          message: "短码换码接口已返回 200",
          timeout: 5_000,
        }).toBe(2);
        await settleRendering(shortTarget.page);
        expect(await isSwControlled(shortTarget.page), "前提：短码换完后 SW 脚本仍被拦住").toBe(false);
        expect(await shortTarget.page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().isVisible(), "短码流程 SW 未接管前不进入看板").toBe(false);

        proxy.releaseSw();
        await waitForSignedIn(shortTarget.page);
        expect(await isSwControlled(shortTarget.page), "短码进入看板时页面已由 Service Worker 接管").toBe(true);
      } finally {
        await shortTarget.close();
      }
    } finally {
      await proxy.close();
    }
  });
});

it("第 7 条：已配对看板凭证被后台作废后下一次调用回 401，清掉 IndexedDB 和 localStorage 凭证及页面内容并回配对页", async () => {
  await withPairingBoard(async (env) => {
    const code = await env.mintCode();
    const target = await openDevicePage(env.browser, "desktop_chrome", { locale: "zh-CN" });
    try {
      await target.page.goto(`${env.origin}/#code=${encodeURIComponent(code)}`);
      await waitForSignedIn(target.page);
      const collapsed = target.page.locator('aside.board-sidebar [data-testid^="project-row-"] [aria-expanded="false"]');
      while ((await collapsed.count()) > 0) await collapsed.first().click();
      await target.page.getByTestId("sidebar-project-list").getByTestId("agent-open-m1:t1").click();
      await target.page.getByText("Ready for review").waitFor({ state: "visible", timeout: 5_000 });

      const token = target.bearerTokens()[0];
      expect(token, "前提：看板拿到了设备凭证").toBeDefined();
      if (token === undefined) return;

      await expect.poll(async () => recordsHolding(await readIndexedDbRecords(target.page), token), {
        message: "前提：配对后凭证已存入 IndexedDB",
        timeout: 5_000,
      }).toBeGreaterThan(0);

      // 也在 localStorage 放一份旧键，验证 401 时 IndexedDB 和 localStorage 都清干净。
      await target.page.evaluate(
        `localStorage.setItem(${JSON.stringify(LEGACY_CREDENTIAL_KEY)}, ${JSON.stringify(token)})`,
      );

      env.revokeAllPairedDevices();
      await target.page.getByTestId("sidebar-project-list").getByTestId("agent-open-m1:t2").click();

      await expect.poll(() => target.apiStatuses().some((item) => item.status === 401), {
        message: "凭证作废后的下一次接口调用收到后台 401",
        timeout: 5_000,
      }).toBe(true);

      await target.page.getByRole("textbox", { name: SHORT_CODE_INPUT_NAME }).waitFor({
        state: "visible",
        timeout: 5_000,
      });

      const bodyText = await target.page.locator("main").innerText();
      expect(bodyText, "AI 列表内容已从页面消失").not.toContain("claude-live");
      expect(bodyText, "AI 列表内容已从页面消失").not.toContain("agy-wait");
      expect(bodyText, "对话内容已从页面消失").not.toContain("Ready for review");

      await expect.poll(async () => recordsHolding(await readIndexedDbRecords(target.page), token), {
        message: "IndexedDB 里的凭证已被清掉",
        timeout: 5_000,
      }).toBe(0);
      await expect.poll(async () => storageKeysHolding(await readLocalStorage(target.page), token), {
        message: "localStorage 里的凭证已被清掉",
        timeout: 5_000,
      }).toEqual([]);

      await target.page.reload();
      await target.page.getByRole("textbox", { name: SHORT_CODE_INPUT_NAME }).waitFor({
        state: "visible",
        timeout: 5_000,
      });
    } finally {
      await target.close();
    }
  });
});
