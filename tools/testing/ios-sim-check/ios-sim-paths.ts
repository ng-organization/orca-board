import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { pauseBriefly, pollUntil, type SafariSession } from "./appium-safari-session.ts";
import {
  RectSchema,
  evaluateLiveZoomCheck,
  evaluateQuoteMenuCheck,
  isComposerVisibleInViewport,
  type CheckVerdict,
  type PathOutcome,
  type Rect,
} from "./ios-sim-checks.ts";

const WebMetricsSchema = z.object({
  innerWidth: z.number(),
  innerHeight: z.number(),
  viewportOffsetTop: z.number(),
  viewportHeight: z.number(),
  scale: z.number(),
  fontSizePx: z.number(),
  hasComposer: z.boolean(),
  composerRect: RectSchema,
});
const TextPointSchema = z.object({ found: z.boolean(), x: z.number(), y: z.number(), paraLeft: z.number(), paraTop: z.number() });
const BooleanFlagSchema = z.boolean();
const StringValueSchema = z.string();

function saveShot(session: SafariSession, outDir: string, name: string): string {
  const path = join(outDir, name);
  session.captureScreenshot(path);
  return path;
}

function trySaveShot(session: SafariSession, outDir: string, name: string): { readonly ok: true; readonly path: string } | { readonly ok: false; readonly reason: string } {
  try {
    return { ok: true, path: saveShot(session, outDir, name) };
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[verify:ios] screenshot failed (${name}): ${reason}\n`);
    return { ok: false, reason };
  }
}

async function readWebMetrics(session: SafariSession): Promise<z.infer<typeof WebMetricsSchema>> {
  const jsonText = await session.executeWebScript(
    `return JSON.stringify((function(){
      var el = document.querySelector('[data-testid="composer-textarea"]') || document.querySelector('textarea, input[type="text"]');
      var r = el ? el.getBoundingClientRect() : { x: 0, y: 0, width: 0, height: 0 };
      var fs = el ? Number(parseFloat(getComputedStyle(el).fontSize)) : 0;
      var vv = window.visualViewport; var sc = vv ? Number(vv.scale) : 1;
      return {
        innerWidth: Number(window.innerWidth), innerHeight: Number(window.innerHeight),
        viewportOffsetTop: Number(vv && isFinite(vv.offsetTop) ? vv.offsetTop : 0),
        viewportHeight: Number(vv && isFinite(vv.height) ? vv.height : window.innerHeight),
        scale: Number(isFinite(sc) ? sc : 1), fontSizePx: Number(isFinite(fs) ? fs : 0),
        hasComposer: Boolean(el), composerRect: { x: Number(r.x), y: Number(r.y), width: Number(r.width), height: Number(r.height) }
      };
    })());`,
    StringValueSchema,
  );
  return parseJson(jsonText, WebMetricsSchema);
}

async function findKeyboardRect(session: SafariSession): Promise<Rect | null> {
  await session.switchContext("NATIVE_APP");
  return pollUntil(5_000, 150, async () => {
    const first = (await session.findNativePredicate('type == "XCUIElementTypeKeyboard"'))[0];
    return first !== undefined ? session.getElementRect(first) : null;
  });
}

async function waitForComposerVisible(session: SafariSession): Promise<boolean> {
  await session.switchToWebview();
  const found = await pollUntil(10_000, 200, async () => {
    const ready = await session.executeWebScript(
      `if (document.querySelector('[data-testid="composer-textarea"]')) return true;
       var agent = document.querySelector('[data-testid^="agent-open-"]');
       if (agent) { agent.click(); return Boolean(document.querySelector('[data-testid="composer-textarea"]')); }
       var projBtn = document.querySelector('[data-testid^="project-row-"] button');
       if (projBtn && projBtn.getAttribute('aria-expanded') !== 'true') projBtn.click();
       return Boolean(document.querySelector('[data-testid="composer-textarea"]'));`,
      BooleanFlagSchema,
    );
    return ready ? true : null;
  });
  return found === true;
}

async function runHomePath(session: SafariSession, outDir: string): Promise<PathOutcome> {
  const ready = await waitForComposerVisible(session);
  const metrics = await readWebMetrics(session);
  const screenshot = saveShot(session, outDir, "01-home-portrait.png");
  return { id: "home-portrait", title: "打开隔离看板首页（竖屏）", status: ready ? "pass" : "manual-check", detail: ready ? `已打开对话页，视口 ${String(metrics.innerWidth)}x${String(metrics.innerHeight)}，输入框字号 ${String(metrics.fontSizePx)}px` : "首页已打开，未检测到对话输入框（请核对截图）", screenshot };
}

async function runZoomPath(session: SafariSession, outDir: string): Promise<{ readonly path: PathOutcome; readonly verdict: CheckVerdict; readonly keyboardVisible: boolean }> {
  await session.switchToWebview();
  const textareaId = (await session.findElements("css selector", '[data-testid="composer-textarea"]'))[0];
  if (textareaId === undefined) {
    const screenshot = saveShot(session, outDir, "02-composer-zoom.png");
    const verdict = evaluateLiveZoomCheck({ fontSizePx: 0, visualViewportScale: 1, keyboardVisible: false, composerRect: { x: 0, y: 0, width: 0, height: 0 }, viewportOffsetTop: 0, viewportHeight: 0 });
    return { path: { id: "composer-zoom", title: "点输入框弹软键盘不整页放大", status: "fail", detail: "未找到输入框", screenshot }, verdict, keyboardVisible: false };
  }
  await session.clickElement(textareaId);
  const keyboardVisible = (await findKeyboardRect(session)) !== null;
  const screenshot = saveShot(session, outDir, "02-composer-zoom.png");
  await session.switchToWebview();
  const m = await readWebMetrics(session);
  const verdict = evaluateLiveZoomCheck({ fontSizePx: m.fontSizePx, visualViewportScale: m.scale, keyboardVisible, composerRect: m.composerRect, viewportOffsetTop: m.viewportOffsetTop, viewportHeight: m.viewportHeight });
  return { path: { id: "composer-zoom", title: "点输入框弹软键盘不整页放大", status: verdict.status, detail: verdict.detail, screenshot }, verdict, keyboardVisible };
}

async function runKeyboardLayoutChangePath(session: SafariSession, outDir: string, keyboardVisible: boolean): Promise<PathOutcome> {
  await session.switchToWebview();
  await session.executeWebScript(
    `(function(){ var sc = document.querySelector('[data-testid="conversation-scroll"]') || document.querySelector('main'); if (!sc) return false; var mk = document.createElement('div'); mk.setAttribute('data-ios-sim-marker','1'); mk.textContent = '模拟新消息到达，核对键盘打开时输入框是否仍可见。'; mk.style.padding = '12px'; sc.appendChild(mk); sc.scrollTop = sc.scrollHeight; return true; })(); return true;`,
    BooleanFlagSchema,
  );
  const m = await readWebMetrics(session);
  const screenshot = saveShot(session, outDir, "03-keyboard-layout-change.png");
  await session.executeWebScript(`var m = document.querySelector('[data-ios-sim-marker="1"]'); if (m) m.remove(); return true;`, BooleanFlagSchema);
  const verdict = evaluateLiveZoomCheck({ fontSizePx: m.fontSizePx, visualViewportScale: m.scale, keyboardVisible, composerRect: m.composerRect, viewportOffsetTop: m.viewportOffsetTop, viewportHeight: m.viewportHeight });
  return { id: "keyboard-layout-change", title: "键盘开着时界面变化输入框仍可见", status: keyboardVisible ? verdict.status : "manual-check", detail: keyboardVisible ? verdict.detail : "未检测到软键盘，请结合截图人工核对", screenshot };
}

async function dismissKeyboardIfOpen(session: SafariSession): Promise<void> {
  await session.switchContext("NATIVE_APP");
  const doneBtn = (await session.findNativePredicate('type == "XCUIElementTypeButton" AND (label == "Done" OR label == "完成")'))[0];
  if (doneBtn !== undefined) {
    await session.clickElement(doneBtn);
  } else {
    await session.switchToWebview();
    await session.executeWebScript(`if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); return true;`, BooleanFlagSchema);
    await session.switchContext("NATIVE_APP");
  }
  await pollUntil(3_000, 150, async () => {
    const kb = await session.findNativePredicate('type == "XCUIElementTypeKeyboard"');
    return kb.length === 0 ? true : null;
  });
}

async function getQuoteTargetWebPoint(session: SafariSession): Promise<z.infer<typeof TextPointSchema>> {
  const pointText = await session.executeWebScript(
    `return JSON.stringify((function(){
      var target = '16px';
      var p = Array.from(document.querySelectorAll('p')).find(function(n){ return (n.textContent || '').includes(target); });
      if (!p) return { found: false, x: 0, y: 0, paraLeft: 0, paraTop: 0 };
      p.scrollIntoView({ block: 'center' });
      var pRect = p.getBoundingClientRect();
      var tw = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
      var node;
      while ((node = tw.nextNode())) {
        var idx = (node.nodeValue || '').indexOf(target);
        if (idx >= 0) {
          var range = document.createRange();
          range.setStart(node, idx);
          range.setEnd(node, idx + target.length);
          var rect = range.getClientRects()[0] || range.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) return { found: true, x: Number(rect.left + rect.width / 2), y: Number(rect.top + rect.height / 2), paraLeft: Number(pRect.left), paraTop: Number(pRect.top) };
        }
      }
      return { found: true, x: Number(pRect.left + Math.min(60, pRect.width / 2)), y: Number(pRect.top + 12), paraLeft: Number(pRect.left), paraTop: Number(pRect.top) };
    })());`,
    StringValueSchema,
  );
  return parseJson(pointText, TextPointSchema);
}

async function resolveQuoteTapPoint(session: SafariSession, webPoint: z.infer<typeof TextPointSchema>): Promise<{ readonly x: number; readonly y: number } | null> {
  const textEl = (await session.findNativePredicate('type == "XCUIElementTypeStaticText" AND (value CONTAINS "输入框字号" OR label CONTAINS "输入框字号")'))[0];
  if (textEl !== undefined) {
    const nativeRect = await session.getElementRect(textEl);
    if (nativeRect.width > 0 && nativeRect.height > 0) {
      return {
        x: Math.round(nativeRect.x + (webPoint.x - webPoint.paraLeft)),
        y: Math.round(nativeRect.y + (webPoint.y - webPoint.paraTop)),
      };
    }
  }
  const webViewEl = (await session.findNativePredicate('type == "XCUIElementTypeWebView"'))[0];
  if (webViewEl === undefined) return null;
  const webViewRect = await session.getElementRect(webViewEl);
  return { x: Math.round(webViewRect.x + webPoint.x), y: Math.round(webViewRect.y + webPoint.y) };
}

async function runQuoteMenuPath(
  session: SafariSession,
  outDir: string,
): Promise<{ readonly path: PathOutcome; readonly verdict: CheckVerdict }> {
  await dismissKeyboardIfOpen(session);
  await session.switchToWebview();
  const point = await getQuoteTargetWebPoint(session);
  pauseBriefly(350);
  await session.switchContext("NATIVE_APP");
  const tapPoint = point.found ? await resolveQuoteTapPoint(session, point) : null;
  if (tapPoint === null) {
    const screenshot = saveShot(session, outDir, "04-quote-menu.png");
    const verdict = evaluateQuoteMenuCheck({ menuItems: [], quoteButtonRect: { x: 0, y: 0, width: 0, height: 0 }, quotePreviewVisibleAfterTap: false });
    return { path: { id: "quote-menu", title: "长按选字时系统拷贝菜单出现后引用操作仍点得到", status: "fail", detail: "未定位到目标文本或 WebView 容器", screenshot }, verdict };
  }
  await session.touchAndHold(tapPoint.x, tapPoint.y, 1.0);
  const menuElIds = (await pollUntil(3_500, 150, async () => {
    const ids = await session.findNativePredicate('type == "XCUIElementTypeMenuItem" OR (type == "XCUIElementTypeButton" AND (label == "Copy" OR label == "拷贝"))');
    return ids.length > 0 ? ids : null;
  })) ?? [];
  const menuItems: { readonly label: string; readonly rect: Rect }[] = [];
  for (const id of menuElIds) {
    menuItems.push({ label: `MenuItem-${String(menuItems.length + 1)}`, rect: await session.getElementRect(id) });
  }
  const quoteBtn = (await pollUntil(3_000, 150, async () => {
    const btns = await session.findNativePredicate('type == "XCUIElementTypeButton" AND label CONTAINS "引用所选文字"');
    return btns[0] ?? null;
  })) ?? undefined;
  const quoteRect = quoteBtn !== undefined ? await session.getElementRect(quoteBtn) : { x: 0, y: 0, width: 0, height: 0 };
  const screenshot = saveShot(session, outDir, "04-quote-menu.png");
  let previewVisible = false;
  if (quoteBtn !== undefined) {
    await session.clickElement(quoteBtn);
    await session.switchToWebview();
    previewVisible = (await pollUntil(2_500, 150, async () =>
      (await session.executeWebScript(`return Boolean(document.querySelector('[data-testid="composer-quote-strip"]'));`, BooleanFlagSchema)) ? true : null,
    )) === true;
  }
  const verdict = evaluateQuoteMenuCheck({ menuItems, quoteButtonRect: quoteRect, quotePreviewVisibleAfterTap: previewVisible });
  return { path: { id: "quote-menu", title: "长按选字时系统拷贝菜单出现后引用操作仍点得到", status: verdict.status, detail: verdict.detail, screenshot }, verdict };
}

async function runDrawerPath(session: SafariSession, outDir: string): Promise<PathOutcome> {
  await session.switchToWebview();
  const trigger = (await session.findElements("css selector", '[data-testid="mobile-drawer-trigger"]'))[0];
  if (trigger === undefined) {
    return { id: "drawer-toggle", title: "对话页侧栏抽屉开关（竖屏）", status: "manual-check", detail: "未找到侧栏抽屉按钮，请核对截图", screenshot: saveShot(session, outDir, "05-drawer-toggle.png") };
  }
  await session.clickElement(trigger);
  const opened = await pollUntil(3_000, 150, async () =>
    (await session.executeWebScript(`return Boolean(document.querySelector('[data-slot="drawer-popup"]'));`, BooleanFlagSchema)) ? true : null,
  );
  const screenshot = saveShot(session, outDir, "05-drawer-open.png");
  await session.executeWebScript(`var r = document.querySelector('[data-slot="drawer-popup"] [data-testid^="agent-open-"]'); if (r) r.click(); return true;`, BooleanFlagSchema);
  const closed = await pollUntil(3_000, 150, async () =>
    (await session.executeWebScript(`return !document.querySelector('[data-slot="drawer-popup"]');`, BooleanFlagSchema)) ? true : null,
  );
  const ok = opened === true && closed === true;
  return { id: "drawer-toggle", title: "对话页侧栏抽屉开关（竖屏）", status: ok ? "pass" : "fail", detail: ok ? "已打开侧栏抽屉并正常关闭" : `抽屉状态异常：opened=${String(opened === true)}, closed=${String(closed === true)}`, screenshot };
}

async function waitForOrientationMetrics(session: SafariSession, expectLandscape: boolean): Promise<z.infer<typeof WebMetricsSchema>> {
  const matched = await pollUntil(3_000, 150, async () => {
    const m = await readWebMetrics(session);
    const dirOk = expectLandscape ? m.innerWidth > m.innerHeight : m.innerHeight > m.innerWidth;
    return dirOk ? m : null;
  });
  return matched ?? readWebMetrics(session);
}

async function runOrientationPath(session: SafariSession, outDir: string): Promise<PathOutcome> {
  await session.switchContext("NATIVE_APP");
  await session.setOrientation("LANDSCAPE");
  await session.switchToWebview();
  const land = await waitForOrientationMetrics(session, true);
  const landVisible = land.hasComposer && isComposerVisibleInViewport(land);
  const landscapeShot = saveShot(session, outDir, "06-orientation-landscape.png");
  await session.switchContext("NATIVE_APP");
  await session.setOrientation("PORTRAIT");
  await session.switchToWebview();
  const port = await waitForOrientationMetrics(session, false);
  const portVisible = port.hasComposer && isComposerVisibleInViewport(port);
  saveShot(session, outDir, "06-orientation-portrait.png");
  const ok = land.innerWidth > land.innerHeight && landVisible && port.innerHeight > port.innerWidth && portVisible;
  return { id: "orientation-switch", title: "横竖屏切换（竖 → 横 → 竖）", status: ok ? "pass" : "fail", detail: `横屏 ${String(land.innerWidth)}x${String(land.innerHeight)}（visible=${String(landVisible)}），竖屏 ${String(port.innerWidth)}x${String(port.innerHeight)}（visible=${String(portVisible)}）`, screenshot: landscapeShot };
}

async function runBackgroundReconnectPath(session: SafariSession, outDir: string): Promise<PathOutcome> {
  await session.switchContext("NATIVE_APP");
  await session.backgroundApp(2);
  await session.switchToWebview();
  const hasBanner = await session.executeWebScript(`return Boolean(document.querySelector('[data-testid="offline-notice"], [data-testid="error-banner"], [role="alert"]'));`, BooleanFlagSchema);
  const screenshot = saveShot(session, outDir, "07-background-reconnect.png");
  return { id: "background-reconnect", title: "切后台挂起再回前台重连（无持续黄/红断开条）", status: "manual-check", detail: hasBanner ? "回前台 2 秒内检测到离线/错误提示条（本地演示 SSE 不断开，需真机核对 #720）" : "回前台 2 秒内未见黄/红条（本地演示 SSE 不断开，无法测出慢重连，需真机核对 #720）", screenshot };
}

async function runSafePath(id: string, title: string, shotName: string, session: SafariSession, outDir: string, fn: () => Promise<PathOutcome>): Promise<PathOutcome> {
  try {
    return await fn();
  } catch (err: unknown) {
    const shot = trySaveShot(session, outDir, shotName);
    return { id, title, status: "fail", detail: `执行异常：${err instanceof Error ? err.message : String(err)}`, screenshot: shot.ok ? shot.path : null };
  }
}

export async function runAllIosPaths(
  session: SafariSession,
  outDir: string,
): Promise<{ readonly paths: readonly PathOutcome[]; readonly checks: readonly CheckVerdict[] }> {
  let keyboardVisible = false;
  let zoomVerdict: CheckVerdict = { id: "composer-zoom-check", name: "zoomCheck（点输入框弹软键盘不整页放大）", status: "fail", detail: "未执行" };
  let quoteVerdict: CheckVerdict = { id: "quote-menu-check", name: "quoteMenuCheck（系统拷贝菜单出现后引用操作仍可点击）", status: "fail", detail: "未执行" };
  const paths: PathOutcome[] = [
    await runSafePath("home-portrait", "打开隔离看板首页（竖屏）", "01-home-portrait.png", session, outDir, () => runHomePath(session, outDir)),
    await runSafePath("composer-zoom", "点输入框弹软键盘不整页放大", "02-composer-zoom.png", session, outDir, async () => {
      const r = await runZoomPath(session, outDir); zoomVerdict = r.verdict; keyboardVisible = r.keyboardVisible; return r.path;
    }),
    await runSafePath("keyboard-layout-change", "键盘开着时界面变化输入框仍可见", "03-keyboard-layout-change.png", session, outDir, () => runKeyboardLayoutChangePath(session, outDir, keyboardVisible)),
    await runSafePath("quote-menu", "长按选字时系统拷贝菜单出现后引用操作仍点得到", "04-quote-menu.png", session, outDir, async () => {
      const r = await runQuoteMenuPath(session, outDir); quoteVerdict = r.verdict; return r.path;
    }),
    await runSafePath("drawer-toggle", "对话页侧栏抽屉开关（竖屏）", "05-drawer-open.png", session, outDir, () => runDrawerPath(session, outDir)),
    await runSafePath("orientation-switch", "横竖屏切换（竖 → 横 → 竖）", "06-orientation-landscape.png", session, outDir, () => runOrientationPath(session, outDir)),
    await runSafePath("background-reconnect", "切后台挂起再回前台重连（无持续黄/红断开条）", "07-background-reconnect.png", session, outDir, () => runBackgroundReconnectPath(session, outDir)),
  ];
  zoomVerdict = paths[1]?.status === "fail" && (zoomVerdict.status === "pass" || zoomVerdict.detail === "未执行")
    ? { ...zoomVerdict, status: "fail", detail: paths[1].detail }
    : zoomVerdict;
  quoteVerdict = paths[3]?.status === "fail" && (quoteVerdict.status === "pass" || quoteVerdict.detail === "未执行")
    ? { ...quoteVerdict, status: "fail", detail: paths[3].detail }
    : quoteVerdict;
  return { paths, checks: [zoomVerdict, quoteVerdict] };
}
