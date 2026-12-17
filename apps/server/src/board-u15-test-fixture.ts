import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { API_PREFIX, parseJson } from "@orca-board/contract";
import type { Locator, Page } from "playwright-core";
import { expect } from "vitest";
import { z } from "zod";
import { settleFrames } from "./board-composer-test-fixture.ts";

export const U15_MOBILE = { width: 390, height: 844 } as const;
export const U15_DESKTOP = { width: 1280, height: 800 } as const;
export const U15_SAFE_TOP_PX = 59;
export const U15_SAFE_BOTTOM_PX = 34;

const TAILWIND_MANIFEST_PATH = resolve(import.meta.dirname, "../../board/tailwind-checked-dirs.json");
const ViewportMetaSchema = z.array(z.string());

interface BrowserStyle {
  readonly fontSize: string;
  readonly backgroundColor: string;
  readonly borderTopWidth: string;
  readonly borderTopStyle: string;
  readonly borderTopColor: string;
  readonly borderRightWidth: string;
  readonly borderRightStyle: string;
  readonly borderRightColor: string;
  readonly borderBottomWidth: string;
  readonly borderBottomStyle: string;
  readonly borderBottomColor: string;
  readonly borderLeftWidth: string;
  readonly borderLeftStyle: string;
  readonly borderLeftColor: string;
}

interface BrowserNode {
  readonly ownerDocument: {
    readonly activeElement: unknown;
    readonly defaultView: { readonly getComputedStyle: (node: BrowserNode) => BrowserStyle } | null;
  };
}

export function readBoardTailwindCheckedDirs(): readonly string[] {
  return parseJson(readFileSync(TAILWIND_MANIFEST_PATH, "utf8"), z.array(z.string()));
}

export async function setSafeAreaInsets(page: Page, topPx: number, bottomPx: number): Promise<void> {
  await page.evaluate(`(() => {
    const s = document.documentElement.style;
    s.setProperty("--space-safe-top", "${String(topPx)}px");
    s.setProperty("--space-safe-bottom", "${String(bottomPx)}px");
  })()`);
  await settleFrames(page);
}

export async function setMockVisualViewportHeight(page: Page, height: number): Promise<void> {
  await page.evaluate(`(() => {
    const vv = window.visualViewport;
    if (vv === null || vv === undefined) throw new Error("missing window.visualViewport");
    let st = window.__orcaU15VvState;
    if (st === undefined) {
      st = { height: window.innerHeight, offsetTop: 0 };
      window.__orcaU15VvState = st;
      Object.defineProperty(vv, "height", { configurable: true, get: () => st.height });
      Object.defineProperty(vv, "offsetTop", { configurable: true, get: () => st.offsetTop });
      Object.defineProperty(vv, "pageTop", { configurable: true, get: () => st.offsetTop });
    }
    st.height = ${String(height)};
    vv.dispatchEvent(new Event("resize"));
    vv.dispatchEvent(new Event("scroll"));
  })()`);
  await settleFrames(page);
}

export async function assertViewportMetaUnlocked(page: Page): Promise<void> {
  const metas = ViewportMetaSchema.parse(
    await page.evaluate(`(() => [...document.querySelectorAll('meta[name="viewport" i]')].map((el) => el.getAttribute("content") ?? ""))()`),
  );
  expect.soft(metas.length, "meta viewport exists").toBeGreaterThanOrEqual(1);
  for (const content of metas) {
    expect.soft(content, "meta viewport keeps viewport-fit=cover").toMatch(/\bviewport-fit\s*=\s*cover\b/iu);
    expect.soft(content, "meta viewport omits maximum-scale").not.toMatch(/maximum-scale/iu);
    expect.soft(content, "meta viewport omits user-scalable=no/0").not.toMatch(/user-scalable\s*=\s*(?:no|0)\b/iu);
  }
}

export async function readFontSizePx(locator: Locator): Promise<number> {
  return z.number().parse(
    await locator.evaluate((el: BrowserNode) => {
      const cs = el.ownerDocument.defaultView?.getComputedStyle(el);
      if (cs === undefined) throw new Error("missing defaultView");
      return Number.parseFloat(cs.fontSize);
    }),
  );
}

export async function isLocatorFocused(locator: Locator): Promise<boolean> {
  return z.boolean().parse(await locator.evaluate((el: BrowserNode) => el.ownerDocument.activeElement === el));
}

const QuietStyleSchema = z.object({ backgroundTransparent: z.boolean(), hasVisibleBorder: z.boolean() });

export async function inspectQuietButtonStyle(button: Locator): Promise<z.infer<typeof QuietStyleSchema>> {
  return QuietStyleSchema.parse(await button.evaluate((el: BrowserNode) => {
    const isClear = (color: string): boolean => {
      const norm = color.trim().toLowerCase();
      if (norm === "transparent" || norm === "") return true;
      const rgba = /^rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*([0-9.]+)\s*\)$/u.exec(norm);
      return rgba !== null && Number.parseFloat(rgba[1] ?? "1") === 0;
    };
    const cs = el.ownerDocument.defaultView?.getComputedStyle(el);
    if (cs === undefined) throw new Error("missing defaultView");
    const sides = [
      [cs.borderTopWidth, cs.borderTopStyle, cs.borderTopColor],
      [cs.borderRightWidth, cs.borderRightStyle, cs.borderRightColor],
      [cs.borderBottomWidth, cs.borderBottomStyle, cs.borderBottomColor],
      [cs.borderLeftWidth, cs.borderLeftStyle, cs.borderLeftColor],
    ];
    const hasVisibleBorder = sides.some(([w, st, c]) =>
      Number.parseFloat(w ?? "0") > 0 && st !== "none" && !isClear(c ?? ""),
    );
    return { backgroundTransparent: isClear(cs.backgroundColor), hasVisibleBorder };
  }));
}

interface PendingReq { readonly req: IncomingMessage; readonly res: ServerResponse }

export interface PairingGateProxy {
  readonly baseUrl: string;
  readonly holdExchange: () => void;
  readonly releaseExchange: () => void;
  readonly holdSw: () => void;
  readonly releaseSw: () => void;
  readonly exchangePendingCount: () => number;
  readonly exchangeOkCount: () => number;
  readonly close: () => Promise<void>;
}

function forwardProxyRequest(
  target: URL,
  req: IncomingMessage,
  res: ServerResponse,
  onExchangeOk: () => void,
): void {
  const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
  const isExchange = req.method === "POST" && pathname === `${API_PREFIX}/pairing/exchange`;
  const upstream = httpRequest(
    {
      hostname: target.hostname, port: target.port, method: req.method ?? "GET",
      path: req.url ?? "/", headers: { ...req.headers, host: target.host },
    },
    (upRes) => {
      if (isExchange && upRes.statusCode === 200) onExchangeOk();
      res.writeHead(upRes.statusCode ?? 502, upRes.headers);
      upRes.pipe(res);
    },
  );
  res.once("close", () => { upstream.destroy(); });
  upstream.once("error", (err) => { if (!res.destroyed) res.destroy(err); });
  req.pipe(upstream);
}

export async function startPairingGateProxy(targetBaseUrl: string): Promise<PairingGateProxy> {
  const target = new URL(targetBaseUrl);
  let holdingExchange = false;
  let holdingSw = false;
  let exchangeOk = 0;
  const heldExchange: PendingReq[] = [];
  const heldSw: PendingReq[] = [];
  const forward = (req: IncomingMessage, res: ServerResponse): void => {
    forwardProxyRequest(target, req, res, () => { exchangeOk += 1; });
  };
  const flush = (queue: PendingReq[]): void => {
    for (const item of queue.splice(0)) {
      if (!item.req.destroyed && !item.res.destroyed) forward(item.req, item.res);
    }
  };
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (req.headers["service-worker"] === "script" && holdingSw) { heldSw.push({ req, res }); return; }
    if (req.method === "POST" && pathname === `${API_PREFIX}/pairing/exchange` && holdingExchange) {
      heldExchange.push({ req, res });
      return;
    }
    forward(req, res);
  });
  server.listen({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const bound = server.address();
  if (bound === null || typeof bound === "string") throw new Error("Pairing gate proxy did not bind");
  return {
    baseUrl: `http://127.0.0.1:${String(bound.port)}`,
    holdExchange: () => { holdingExchange = true; },
    releaseExchange: () => { holdingExchange = false; flush(heldExchange); },
    holdSw: () => { holdingSw = true; },
    releaseSw: () => { holdingSw = false; flush(heldSw); },
    exchangePendingCount: () => heldExchange.length,
    exchangeOkCount: () => exchangeOk,
    close: async () => {
      for (const item of [...heldExchange.splice(0), ...heldSw.splice(0)]) item.res.destroy();
      server.closeAllConnections();
      await new Promise<void>((done) => { server.close(() => { done(); }); });
    },
  };
}
