import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CDPSession, Page } from "playwright-core";
import { z } from "zod";
import { expandCollapsedProjects, withBoardBrowserContext } from "../board-browser-test-fixture.ts";
import { CLAUDE_AGENT_ID, PICKER_COMMANDS, fakeHcSource, freshLoginUrl, startBoardServer } from "../board-composer-slash-picker-test-fixture.ts";
import { settleFrames } from "../board-composer-test-fixture.ts";
import type { RunningServer } from "../index.ts";

// board-mobile-typing-scroll.e2e.test.ts 的底座：起后台、开窗口、重放 iOS 键盘、滑动、量位置。断言都在那份测试里。
export const MOBILE = { width: 390, height: 844 } as const, DESKTOP = { width: 1280, height: 800 } as const;
export const KEYBOARD_VISIBLE_PX = 520;
const STROKE_MAX_PX = 280;
const SESSION_ID = "sess-typing-scroll";

interface PhoneOptions { readonly standalone?: boolean; readonly innerHeightTracksVisible?: boolean }
export interface TypingBoard { readonly page: Page; readonly cdp: CDPSession }

const PositionSchema = z.object({ mark: z.number(), composerTop: z.number(), latestGap: z.number(), maxMark: z.number() });
export type Position = z.infer<typeof PositionSchema>;

let rootDir = "", conversationReadyText = "", server: RunningServer | null = null;

/** conversation 是对话记录全文，readyText 是打开对话后要等到的那句字；返回假 tailscale 的调用记录在哪。 */
export async function startTypingServer(conversation: string, readyText: string): Promise<{ readonly tailscaleCalls: string }> {
  conversationReadyText = readyText;
  rootDir = realpathSync(mkdtempSync(join(tmpdir(), "orca-board-typing-scroll-")));
  const workDir = join(rootDir, "demo-repo"), configDir = join(rootDir, "orca-home", "config");
  for (const dir of [workDir, configDir]) mkdirSync(dir, { recursive: true });
  const bornMs = Date.parse("2026-12-21T08:59:00.000Z");
  const hcBin = join(rootDir, "fake-hc-typing-scroll"), convFile = join(rootDir, `${SESSION_ID}.jsonl`), tailscaleBin = join(rootDir, "fake-tailscale"), tailscaleCalls = `${tailscaleBin}-calls.log`;
  writeFileSync(hcBin, fakeHcSource([{
    address: "t1", name: "typing-claude", labels: {}, parent: null, argv: ["claude"], cwd: workDir, state: "live",
    created_ms: bornMs, status_ms: bornMs + 1_000, title: "", turn: 1, reported: true, pid: process.pid, status: { state: "done", app: "claude-code" },
    foreground: { pid: process.pid, name: "claude", argv: ["claude"], cwd: workDir },
  }]), "utf8");
  writeFileSync(convFile, conversation, "utf8");
  // 后台启动就会去问 tailscale；给它一个只答「没在运行」、并记下每次调用的假命令，别碰这台机器上真的那份。
  writeFileSync(tailscaleBin, `#!/bin/sh\necho "$*" >> '${tailscaleCalls}'\necho '{"BackendState":"Stopped"}'\n`, { encoding: "utf8", mode: 0o755 });
  writeFileSync(join(configDir, "config.toml"), `[tailscale]\nbin = ${JSON.stringify(tailscaleBin)}\n`, "utf8");
  server = await startBoardServer(rootDir, { hcBin, convFile, sessionId: SESSION_ID, hcSession: "isolated-typing-scroll-e2e" });
  return { tailscaleCalls };
}

export async function stopTypingServer(): Promise<void> {
  if (server !== null) await server.stop();
  if (rootDir !== "") rmSync(rootDir, { recursive: true, force: true });
}

export async function withTypingBoard(viewport: typeof MOBILE | typeof DESKTOP, phone: PhoneOptions | null, run: (board: TypingBoard) => Promise<void>): Promise<void> {
  const running = server;
  if (running === null) throw new Error("board server not started");
  await withBoardBrowserContext({ viewport: { ...viewport }, locale: "zh-CN", hasTouch: phone !== null, isMobile: phone !== null }, async (context) => {
    await context.route((url) => url.pathname.endsWith("/slash-commands"), (route) => route.fulfill({ json: { supported: true, commands: PICKER_COMMANDS, fetchedAt: "2026-12-21T09:00:00.000Z" } }));
    const page = await context.newPage();
    page.setDefaultTimeout(5_000);
    const cdp = await context.newCDPSession(page);
    if (phone?.standalone === true) await applyStandaloneStyles(page);
    await page.goto(await freshLoginUrl(running));
    await expandCollapsedProjects(page);
    await page.getByTestId(`agent-open-${CLAUDE_AGENT_ID}`).filter({ visible: true }).first().click();
    await page.getByTestId("conversation-scroll").getByText(conversationReadyText).waitFor({ state: "visible" });
    if (phone !== null) await installPhoneViewport(page, phone.innerHeightTracksVisible === true);
    await settle(page);
    await run({ page, cdp });
  });
}

/** Chromium 模拟不了 display-mode：把样式表里「独立窗口」的条件换成恒真，让 100vh 那一套规则真的生效。 */
async function applyStandaloneStyles(page: Page): Promise<void> {
  await page.route((url) => url.pathname.endsWith(".css"), async (route) => {
    const response = await route.fetch(), css = await response.text();
    await route.fulfill({ response, body: css.replaceAll(/\(display-mode:\s*standalone\)/gu, "(min-width: 0px)") });
  });
}

/** 把 visualViewport、innerHeight、scrollY 换成可控的；网页调 window.scrollTo 把页面推回来时，跟 iOS 一样下一帧补发滚动事件。 */
async function installPhoneViewport(page: Page, innerHeightTracksVisible: boolean): Promise<void> {
  await page.evaluate(`(() => {
    const vv = window.visualViewport, full = window.innerHeight;
    const st = { height: full, pushed: 0, inner: full };
    const define = (target, name, get) => Object.defineProperty(target, name, { configurable: true, get });
    define(vv, "height", () => st.height); define(vv, "offsetTop", () => st.pushed); define(vv, "pageTop", () => st.pushed);
    define(window, "innerHeight", () => st.inner); define(window, "scrollY", () => st.pushed); define(window, "pageYOffset", () => st.pushed);
    const scrollEvents = () => { document.dispatchEvent(new Event("scroll", { bubbles: true })); vv.dispatchEvent(new Event("scroll")); };
    window.scrollTo = () => { if (st.pushed === 0) return; st.pushed = 0; requestAnimationFrame(scrollEvents); };
    const frames = async (n) => { for (let i = 0; i < n; i += 1) await new Promise((done) => requestAnimationFrame(done)); };
    window.__phone = {
      open: async (visible, order) => {
        st.height = visible;
        if (order === "push-with-resize") { st.pushed = full - visible; st.inner = visible; vv.dispatchEvent(new Event("resize")); }
        else { vv.dispatchEvent(new Event("resize")); await frames(4); st.pushed = full - visible; st.inner = visible; scrollEvents(); }
        await frames(5);
        if (!${String(innerHeightTracksVisible)}) st.inner = full;
      },
      resize: (visible) => { st.height = visible; if (${String(innerHeightTracksVisible)} || visible === full) st.inner = visible; vv.dispatchEvent(new Event("resize")); },
    };
  })()`);
}

async function settle(page: Page): Promise<void> {
  await settleFrames(page);
  await settleFrames(page);
}

export async function openKeyboard(page: Page, order: "push-with-resize" | "push-after-resize" = "push-with-resize"): Promise<void> {
  await page.getByTestId("composer-textarea").tap();
  await page.evaluate(`window.__phone.open(${String(KEYBOARD_VISIBLE_PX)}, ${JSON.stringify(order)})`);
  await settle(page);
}

export async function resizeVisible(page: Page, visiblePx: number): Promise<void> {
  await page.evaluate(`window.__phone.resize(${String(visiblePx)})`);
  await settle(page);
}

/** 手指滑动对话；正数往上翻（看旧的），负数往下。远的分几下滑；松手前停一停，不带惯性。GitHub 的机器上 synthesizeScrollGesture 滑不动，所以逐点派触摸事件。 */
export async function swipe({ page, cdp }: TypingBoard, distancePx: number): Promise<void> {
  const strokes = Math.ceil(Math.abs(distancePx) / STROKE_MAX_PX), fromY = distancePx > 0 ? 120 : 400;
  for (let stroke = 0; stroke < strokes; stroke += 1) {
    for (let step = 0; step <= 4; step += 1) {
      await cdp.send("Input.dispatchTouchEvent", { type: step === 0 ? "touchStart" : "touchMove", touchPoints: [{ x: 190, y: Math.round(fromY + (distancePx / strokes) * (step / 4)), id: 1 }] });
    }
    await settle(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }
  await settle(page);
}

/** remark 为真时，重新认准对话区正中的那条消息，并从头逐帧记它最低到过哪里。 */
export async function readPosition(page: Page, remark = false): Promise<Position> {
  await settle(page);
  return PositionSchema.parse(await page.evaluate(`(() => {
    const scroller = document.querySelector('[data-testid="conversation-scroll"]'), composer = document.querySelector('[data-testid="message-composer"]');
    const items = [...document.querySelector('[data-testid="conversation-blocks"]').children].filter((c) => c.getBoundingClientRect().height > 0);
    const blocks = [...scroller.querySelectorAll("[data-block-id]")], box = scroller.getBoundingClientRect();
    if (${String(remark)}) {
      const middle = (box.top + box.bottom) / 2;
      const el = blocks.find((b) => b.getBoundingClientRect().bottom >= middle);
      const track = { el, max: el.getBoundingClientRect().top };
      window.__track = track;
      const loop = () => { if (window.__track !== track) return; track.max = Math.max(track.max, el.getBoundingClientRect().top); requestAnimationFrame(loop); };
      requestAnimationFrame(loop);
    }
    const track = window.__track, composerTop = composer.getBoundingClientRect().top;
    if (!track.el.isConnected) throw new Error("tracked message was replaced");
    return { mark: track.el.getBoundingClientRect().top, composerTop, latestGap: composerTop - items[items.length - 1].getBoundingClientRect().bottom, maxMark: track.max };
  })()`));
}
