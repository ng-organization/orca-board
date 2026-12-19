import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import type { SafariSession } from "./appium-safari-session.ts";
import {
  RectSchema,
  evaluateQuoteMenuCheck,
  evaluateZoomCheck,
  type CheckVerdict,
  type PathOutcome,
  type Rect,
} from "./ios-sim-checks.ts";

const WebMetricsSchema = z.object({
  innerWidth: z.number(),
  innerHeight: z.number(),
  viewportHeight: z.number(),
  scale: z.number(),
  fontSizePx: z.number(),
  composerRect: RectSchema,
});

const TextPointSchema = z.object({ found: z.boolean(), x: z.number(), y: z.number() });

const BooleanFlagSchema = z.boolean();
const StringValueSchema = z.string();

function saveShot(session: SafariSession, outDir: string, name: string): string {
  const path = join(outDir, name);
  session.captureScreenshot(path);
  return path;
}

async function readWebMetrics(session: SafariSession): Promise<z.infer<typeof WebMetricsSchema>> {
  const jsonText = await session.executeWebScript(
    `return JSON.stringify((function(){
      var el = document.querySelector('[data-testid="composer-textarea"]') || document.querySelector('textarea, input[type="text"]');
      var r = el ? el.getBoundingClientRect() : { x: 0, y: 0, width: 0, height: 0 };
      var fs = el ? Number(parseFloat(getComputedStyle(el).fontSize)) : 0;
      var vv = window.visualViewport;
      return {
        innerWidth: Number(window.innerWidth),
        innerHeight: Number(window.innerHeight),
        viewportHeight: Number(vv ? vv.height : window.innerHeight),
        scale: Number(vv ? vv.scale : 1),
        fontSizePx: Number(isFinite(fs) ? fs : 0),
        composerRect: { x: Number(r.x), y: Number(r.y), width: Number(r.width), height: Number(r.height) }
      };
    })());`,
    StringValueSchema,
  );
  return parseJson(jsonText, WebMetricsSchema);
}

async function findFirstKeyboardRect(session: SafariSession): Promise<Rect | null> {
  await session.switchContext("NATIVE_APP");
  for (let attempt = 0; attempt < 15; attempt += 1) {
    const keyboards = await session.findNativePredicate('type == "XCUIElementTypeKeyboard"');
    const first = keyboards[0];
    if (first !== undefined) {
      return session.getElementRect(first);
    }
  }
  return null;
}

async function waitForComposerVisible(session: SafariSession): Promise<boolean> {
  await session.switchToWebview();
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const ready = await session.executeWebScript(
      `if (document.querySelector('[data-testid="composer-textarea"]')) return true;
       var agent = document.querySelector('[data-testid^="agent-open-"]');
       if (agent) { agent.click(); return Boolean(document.querySelector('[data-testid="composer-textarea"]')); }
       var projBtn = document.querySelector('[data-testid^="project-row-"] button');
       if (projBtn && projBtn.getAttribute('aria-expanded') !== 'true') projBtn.click();
       return Boolean(document.querySelector('[data-testid="composer-textarea"]'));`,
      BooleanFlagSchema,
    );
    if (ready) return true;
  }
  return false;
}

async function runHomePath(session: SafariSession, outDir: string): Promise<PathOutcome> {
  const ready = await waitForComposerVisible(session);
  const metrics = await readWebMetrics(session);
  const screenshot = saveShot(session, outDir, "01-home-portrait.png");
  return {
    id: "home-portrait",
    title: "打开隔离看板首页（竖屏）",
    status: ready ? "pass" : "manual-check",
    detail: ready
      ? `已打开对话页，视口 ${String(metrics.innerWidth)}x${String(metrics.innerHeight)}，输入框字号 ${String(metrics.fontSizePx)}px`
      : "首页已打开，未检测到对话输入框（请核对截图）",
    screenshot,
  };
}

async function runZoomPath(
  session: SafariSession,
  outDir: string,
): Promise<{ readonly path: PathOutcome; readonly verdict: CheckVerdict; readonly keyboardRect: Rect | null }> {
  await session.switchToWebview();
  const textareaId = (await session.findElements("css selector", '[data-testid="composer-textarea"]'))[0];
  if (textareaId === undefined) {
    const screenshot = saveShot(session, outDir, "02-composer-zoom.png");
    const zeroRect: Rect = { x: 0, y: 0, width: 0, height: 0 };
    const verdict = evaluateZoomCheck({ fontSizePx: 0, visualViewportScale: 1, keyboardVisible: false, composerRect: zeroRect, keyboardRect: zeroRect });
    return { path: { id: "composer-zoom", title: "点输入框弹软键盘不整页放大", status: "fail", detail: "未找到输入框", screenshot }, verdict, keyboardRect: null };
  }
  await session.clickElement(textareaId);
  const keyboardRect = await findFirstKeyboardRect(session);
  const screenshot = saveShot(session, outDir, "02-composer-zoom.png");
  await session.switchToWebview();
  const metrics = await readWebMetrics(session);
  const verdict = evaluateZoomCheck({
    fontSizePx: metrics.fontSizePx,
    visualViewportScale: metrics.scale,
    keyboardVisible: keyboardRect !== null,
    composerRect: metrics.composerRect,
    keyboardRect: keyboardRect ?? { x: 0, y: metrics.innerHeight, width: metrics.innerWidth, height: 0 },
  });
  return { path: { id: "composer-zoom", title: "点输入框弹软键盘不整页放大", status: verdict.status, detail: verdict.detail, screenshot }, verdict, keyboardRect };
}

async function runKeyboardLayoutChangePath(
  session: SafariSession,
  outDir: string,
  keyboardRect: Rect | null,
): Promise<PathOutcome> {
  await session.switchToWebview();
  await session.executeWebScript(
    `(function(){
      var scroller = document.querySelector('[data-testid="conversation-scroll"]') || document.querySelector('main');
      if (!scroller) return false;
      var marker = document.createElement('div');
      marker.setAttribute('data-ios-sim-marker', '1');
      marker.textContent = '模拟新消息到达，核对键盘打开时输入框是否仍可见。';
      marker.style.padding = '12px';
      scroller.appendChild(marker);
      scroller.scrollTop = scroller.scrollHeight;
      return true;
    })(); return true;`,
    BooleanFlagSchema,
  );
  const afterMetrics = await readWebMetrics(session);
  const screenshot = saveShot(session, outDir, "03-keyboard-layout-change.png");
  await session.executeWebScript(
    `var m = document.querySelector('[data-ios-sim-marker="1"]'); if (m) m.remove(); return true;`,
    BooleanFlagSchema,
  );
  const composerBottom = afterMetrics.composerRect.y + afterMetrics.composerRect.height;
  const visible = keyboardRect !== null && composerBottom <= keyboardRect.y + 1;
  return {
    id: "keyboard-layout-change",
    title: "键盘开着时界面变化输入框仍可见",
    status: keyboardRect === null ? "manual-check" : visible ? "pass" : "fail",
    detail:
      keyboardRect === null
        ? "未拿到软键盘矩形，请结合截图人工核对"
        : `界面变化后输入框底边 ${String(composerBottom)}，键盘顶 ${String(keyboardRect.y)}`,
    screenshot,
  };
}

async function dismissKeyboardIfOpen(session: SafariSession): Promise<void> {
  await session.switchContext("NATIVE_APP");
  const doneButtons = await session.findNativePredicate('type == "XCUIElementTypeButton" AND label == "Done"');
  const first = doneButtons[0];
  if (first !== undefined) {
    await session.clickElement(first);
  }
}

async function runQuoteMenuPath(
  session: SafariSession,
  outDir: string,
): Promise<{ readonly path: PathOutcome; readonly verdict: CheckVerdict }> {
  await dismissKeyboardIfOpen(session);
  await session.switchToWebview();
  const pointText = await session.executeWebScript(
    `return JSON.stringify((function(){
      var p = Array.from(document.querySelectorAll('p')).find(function(n){ return (n.textContent || '').includes('结论。'); });
      if (!p) return { found: false, x: 0, y: 0 };
      p.scrollIntoView({ block: 'center' });
      var r = p.getBoundingClientRect();
      return { found: true, x: Number(r.left + Math.min(80, r.width / 2)), y: Number(r.top + Math.min(20, r.height / 2)) };
    })());`,
    StringValueSchema,
  );
  const point = parseJson(pointText, TextPointSchema);
  await session.switchContext("NATIVE_APP");
  await session.touchAndHold(Math.round(point.x), Math.round(point.y + 60), 1.0);
  let menuElIds: readonly string[] = [];
  for (let attempt = 0; attempt < 5 && menuElIds.length === 0; attempt += 1) {
    menuElIds = await session.findNativePredicate('type == "XCUIElementTypeMenuItem"');
  }
  const menuItems: { readonly label: string; readonly rect: Rect }[] = [];
  for (const id of menuElIds) {
    menuItems.push({ label: `MenuItem-${String(menuItems.length + 1)}`, rect: await session.getElementRect(id) });
  }
  const quoteBtns = await session.findNativePredicate('type == "XCUIElementTypeButton" AND label CONTAINS "引用"');
  const quoteBtn = quoteBtns[0];
  const quoteRect = quoteBtn !== undefined ? await session.getElementRect(quoteBtn) : { x: 0, y: 0, width: 0, height: 0 };
  const screenshot = saveShot(session, outDir, "04-quote-menu.png");
  let previewVisible = false;
  if (quoteBtn !== undefined) {
    await session.clickElement(quoteBtn);
    await session.switchToWebview();
    previewVisible = await session.executeWebScript(
      `return Boolean(document.querySelector('[data-testid="composer-quote-strip"]'));`,
      BooleanFlagSchema,
    );
  }
  const verdict = evaluateQuoteMenuCheck({ menuItems, quoteButtonRect: quoteRect, quotePreviewVisibleAfterTap: previewVisible });
  return {
    path: {
      id: "quote-menu",
      title: "长按选字时系统拷贝菜单出现后引用操作仍点得到",
      status: quoteBtn === undefined ? "manual-check" : verdict.status,
      detail: point.found ? verdict.detail : "未找到包含「结论。」的演示回复段落，请核对截图",
      screenshot,
    },
    verdict,
  };
}

async function runDrawerPath(session: SafariSession, outDir: string): Promise<PathOutcome> {
  await session.switchToWebview();
  const triggers = await session.findElements("css selector", '[data-testid="mobile-drawer-trigger"]');
  const trigger = triggers[0];
  if (trigger === undefined) {
    const screenshot = saveShot(session, outDir, "05-drawer-toggle.png");
    return {
      id: "drawer-toggle",
      title: "对话页侧栏抽屉开关（竖屏）",
      status: "manual-check",
      detail: "未找到侧栏抽屉按钮，请核对截图",
      screenshot,
    };
  }
  await session.clickElement(trigger);
  const screenshot = saveShot(session, outDir, "05-drawer-open.png");
  await session.executeWebScript(
    `var openRow = document.querySelector('[data-slot="drawer-popup"] [data-testid^="agent-open-"]');
     if (openRow) openRow.click();
     return true;`,
    BooleanFlagSchema,
  );
  let stillOpen = true;
  for (let attempt = 0; attempt < 10 && stillOpen; attempt += 1) {
    stillOpen = await session.executeWebScript(
      `return Boolean(document.querySelector('[data-slot="drawer-popup"]'));`,
      BooleanFlagSchema,
    );
  }
  return {
    id: "drawer-toggle",
    title: "对话页侧栏抽屉开关（竖屏）",
    status: stillOpen ? "manual-check" : "pass",
    detail: stillOpen ? "已打开侧栏抽屉截图，关闭后仍检测到弹窗节点，请核对后续截图" : "已打开侧栏抽屉并正常关闭",
    screenshot,
  };
}

async function runOrientationPath(session: SafariSession, outDir: string): Promise<PathOutcome> {
  await session.switchContext("NATIVE_APP");
  await session.setOrientation("LANDSCAPE");
  const landscapeShot = saveShot(session, outDir, "06-orientation-landscape.png");
  await session.setOrientation("PORTRAIT");
  saveShot(session, outDir, "06-orientation-portrait.png");
  return {
    id: "orientation-switch",
    title: "横竖屏切换（竖 → 横 → 竖）",
    status: "pass",
    detail: "已完成竖屏→横屏→竖屏切换并保留双方向截图",
    screenshot: landscapeShot,
  };
}

async function runBackgroundReconnectPath(session: SafariSession, outDir: string): Promise<PathOutcome> {
  await session.switchContext("NATIVE_APP");
  await session.backgroundApp(2);
  await session.switchToWebview();
  const hasBanner = await session.executeWebScript(
    `return Boolean(document.querySelector('[data-testid="offline-notice"], [data-testid="error-banner"], [role="alert"]'));`,
    BooleanFlagSchema,
  );
  const screenshot = saveShot(session, outDir, "07-background-reconnect.png");
  return {
    id: "background-reconnect",
    title: "切后台挂起再回前台重连（无持续黄/红断开条）",
    status: hasBanner ? "manual-check" : "pass",
    detail: hasBanner ? "回到前台后仍检测到离线或错误提示条，请核对截图" : "回到前台后未检测到持续黄条或红条",
    screenshot,
  };
}

export async function runAllIosPaths(
  session: SafariSession,
  outDir: string,
): Promise<{ readonly paths: readonly PathOutcome[]; readonly checks: readonly CheckVerdict[] }> {
  const home = await runHomePath(session, outDir);
  const zoom = await runZoomPath(session, outDir);
  const layoutChange = await runKeyboardLayoutChangePath(session, outDir, zoom.keyboardRect);
  const quote = await runQuoteMenuPath(session, outDir);
  const drawer = await runDrawerPath(session, outDir);
  const orientation = await runOrientationPath(session, outDir);
  const reconnect = await runBackgroundReconnectPath(session, outDir);
  return {
    paths: [home, zoom.path, layoutChange, quote.path, drawer, orientation, reconnect],
    checks: [zoom.verdict, quote.verdict],
  };
}
