import type { Locator, Page } from "playwright-core";
import { z } from "zod";
import { withBoardBrowserContext } from "../board-browser-test-fixture.ts";
import { settleFrames } from "../board-composer-test-fixture.ts";
import { openConversation, press, type BoardDevice } from "../board-observed-question-keys-page-test-fixture.ts";
import type { FakeAiSpec, SelectScreen } from "../board-observed-question-keys-test-fixture.ts";
import { LEGACY_CREDENTIAL_KEY } from "../board-pwa-shell-test-fixture.ts";
import type { RunningServer } from "../index.ts";

// Shared browser fixture for #1862: real backend + real board bundle, measuring actual body line visibility
// (excluding top/bottom padding, compensated for scrollTop) on both ApprovalScreenBox and <pre> blocks.

export interface ViewportPreset {
  readonly device: BoardDevice;
  readonly touch: boolean;
  readonly width: number;
  readonly height: number;
  readonly safeTop: number;
  readonly safeBottom: number;
  readonly scaleFactor: number;
}

export const PHONE_PORTRAIT: ViewportPreset = {
  device: "phone",
  touch: true,
  width: 390,
  height: 844,
  safeTop: 59,
  safeBottom: 34,
  scaleFactor: 3,
};

export const PHONE_SE_PORTRAIT: ViewportPreset = {
  device: "phone",
  touch: true,
  width: 375,
  height: 667,
  safeTop: 20,
  safeBottom: 0,
  scaleFactor: 2,
};

export const PHONE_LANDSCAPE: ViewportPreset = {
  device: "phone",
  touch: true,
  width: 844,
  height: 390,
  safeTop: 0,
  safeBottom: 21,
  scaleFactor: 3,
};

export const TABLET_LANDSCAPE: ViewportPreset = {
  device: "phone",
  touch: true,
  width: 1180,
  height: 820,
  safeTop: 24,
  safeBottom: 20,
  scaleFactor: 2,
};

export const DESKTOP_NORMAL: ViewportPreset = {
  device: "desktop",
  touch: false,
  width: 1280,
  height: 800,
  safeTop: 0,
  safeBottom: 0,
  scaleFactor: 1,
};

export const DESKTOP_SHORT: ViewportPreset = {
  device: "desktop",
  touch: false,
  width: 1280,
  height: 320,
  safeTop: 0,
  safeBottom: 0,
  scaleFactor: 1,
};

export const PORTRAIT_KEYBOARD_VISIBLE_PX = 420;
export const SE_PORTRAIT_KEYBOARD_VISIBLE_PX = 330;
export const LANDSCAPE_KEYBOARD_VISIBLE_PX = 210;
export const CLIPPED_NOTICE_TEST_ID = "approval-clipped-notice";

export interface ScreenBashSpec {
  readonly address: string;
  readonly name: string;
  readonly pid: number;
  readonly descriptionLines: readonly string[];
  readonly commandLines: readonly string[];
}

function buildBashPermissionScreen(
  descriptionLines: readonly string[],
  commandLines: readonly string[],
): SelectScreen {
  const indentedDesc = descriptionLines.map((row) => ` ${row}`);
  const indentedBody =
    commandLines.length <= 1
      ? commandLines.map((row) => ` ${row}`)
      : commandLines.map((row) => ` \u2502 ${row}`);
  const maxContentLen = Math.max(
    120,
    ...indentedDesc.map((r) => r.length + 8),
    ...indentedBody.map((r) => r.length + 8),
  );
  const topRule = "\u2500".repeat(maxContentLen);
  const dashedRule = "\u254c".repeat(maxContentLen);
  return {
    kind: "select",
    indent: " ",
    cursor: 0,
    showCursor: true,
    above: [
      topRule,
      " Bash command",
      ...indentedDesc,
      "",
      dashedRule,
      ...indentedBody,
      dashedRule,
      "",
      " Do you want to proceed?",
    ],
    options: [{ label: "Yes" }, { label: "No" }],
    below: ["", " tab to amend \u00b7 esc to cancel"],
    after: "\u273b Running\u2026 (esc to interrupt)",
    afterCancel: "\u23bf  Interrupted by user\n\n> ",
  };
}

export function makeScreenBashAi(spec: ScreenBashSpec): FakeAiSpec {
  const statusTarget = spec.commandLines.join("\n");
  return {
    address: spec.address,
    name: spec.name,
    pid: spec.pid,
    status: {
      state: "blocked",
      kind: "permission",
      app: "claude-code",
      msg: `approve Bash: ${statusTarget}`,
    },
    statusMs: Date.parse("2026-12-24T10:02:00.000Z"),
    conversation: [],
    screen: buildBashPermissionScreen(spec.descriptionLines, spec.commandLines),
  };
}

export function makeHookWaitingAi(address: string, name: string, pid: number): FakeAiSpec {
  return {
    address,
    name,
    pid,
    status: { state: "blocked", kind: "permission", app: "claude-code", msg: "Waiting approval" },
    statusMs: Date.parse("2026-12-24T10:01:00.000Z"),
    conversation: [
      {
        type: "user",
        timestamp: "2026-12-24T10:00:00.000Z",
        message: { content: "Run the release verification suite." },
      },
    ],
    screen: { kind: "text", text: "HOOK_APPROVAL_TERMINAL_LIVE_OUTPUT" },
  };
}

export interface HookApprovalPayloadOptions {
  readonly toolName?: string;
  readonly summary: string;
  readonly command: string | null;
  readonly inputPreview?: string | null;
  readonly suggestionLabel?: string | null;
}

export function buildExpectedSessionPermissionRule(
  command: string | null,
  toolName = "Bash",
): Record<string, unknown> {
  return {
    type: "addRules",
    rules: [{ toolName, ruleContent: command ?? "allow-rule" }],
    behavior: "allow",
    destination: "session",
  };
}

export function buildHookApprovalPayload(opts: HookApprovalPayloadOptions): Record<string, unknown> {
  const toolName = opts.toolName ?? "Bash";
  const suggestions =
    opts.suggestionLabel !== undefined && opts.suggestionLabel !== null
      ? [
          {
            index: 0,
            label: opts.suggestionLabel,
            destination: "session",
            payload: buildExpectedSessionPermissionRule(opts.command, toolName),
          },
        ]
      : [];
  return {
    source: "hook",
    kind: "approval",
    approval: {
      toolName,
      summary: opts.summary,
      command: opts.command,
      inputPreview: opts.inputPreview ?? null,
      suggestions,
    },
  };
}

const INSTALL_VIEWPORT_HOOK_JS = String.raw`(() => {
  if (window.__orca1862Viewport) return;
  const vv = window.visualViewport;
  if (!vv) throw new Error("missing window.visualViewport");
  const nativeInnerHeight = Object.getOwnPropertyDescriptor(window, "innerHeight");
  const readNativeInner = () => (nativeInnerHeight && nativeInnerHeight.get ? nativeInnerHeight.get.call(window) : window.innerHeight);
  const st = { keyboardHeight: null, pushed: 0, windowEvents: 0 };
  const bumpWindowEvent = () => { st.windowEvents += 1; };
  window.addEventListener("resize", bumpWindowEvent);
  window.addEventListener("orientationchange", bumpWindowEvent);
  vv.addEventListener("resize", bumpWindowEvent);
  const define = (target, name, get) => Object.defineProperty(target, name, { configurable: true, get });
  define(vv, "height", () => (st.keyboardHeight === null ? readNativeInner() : st.keyboardHeight));
  define(vv, "offsetTop", () => st.pushed);
  define(vv, "pageTop", () => st.pushed);
  define(window, "scrollY", () => st.pushed);
  define(window, "pageYOffset", () => st.pushed);
  const emitScroll = () => {
    document.dispatchEvent(new Event("scroll", { bubbles: true }));
    vv.dispatchEvent(new Event("scroll"));
  };
  window.scrollTo = () => {
    if (st.pushed === 0) return;
    st.pushed = 0;
    requestAnimationFrame(emitScroll);
  };
  const waitFrames = async (count) => {
    for (let i = 0; i < count; i += 1) {
      await new Promise((done) => requestAnimationFrame(done));
    }
  };
  window.__orca1862Viewport = {
    setSafeAreas: (topPx, bottomPx) => {
      document.documentElement.style.setProperty("--space-safe-top", topPx + "px");
      document.documentElement.style.setProperty("--space-safe-bottom", bottomPx + "px");
    },
    setKeyboard: async (visiblePx) => {
      const full = readNativeInner();
      if (visiblePx === null) {
        st.keyboardHeight = null;
        st.pushed = 0;
        vv.dispatchEvent(new Event("resize"));
        await waitFrames(3);
        return;
      }
      st.keyboardHeight = visiblePx;
      st.pushed = Math.max(0, full - visiblePx);
      vv.dispatchEvent(new Event("resize"));
      await waitFrames(5);
    },
    notifyOrientation: () => {
      window.dispatchEvent(new Event("orientationchange"));
      window.dispatchEvent(new Event("resize"));
      vv.dispatchEvent(new Event("resize"));
    },
    readWindowEvents: () => st.windowEvents,
  };
})()`;

async function settleTwice(page: Page): Promise<void> {
  await settleFrames(page);
  await settleFrames(page);
}

export async function setSoftKeyboard(page: Page, visibleHeightPx: number | null): Promise<void> {
  await page.evaluate(`window.__orca1862Viewport.setKeyboard(${JSON.stringify(visibleHeightPx)})`);
  await settleTwice(page);
}

export async function applyViewportPreset(page: Page, preset: ViewportPreset): Promise<void> {
  await page.evaluate("window.__orca1862Viewport.setKeyboard(null)");
  await page.setViewportSize({ width: preset.width, height: preset.height });
  await page.evaluate(
    `(() => {
      window.__orca1862Viewport.setSafeAreas(${String(preset.safeTop)}, ${String(preset.safeBottom)});
      window.__orca1862Viewport.notifyOrientation();
    })()`,
  );
  await settleTwice(page);
}

export async function resizeWindowHeight(page: Page, width: number, height: number): Promise<void> {
  await page.setViewportSize({ width, height });
  await page.evaluate("window.__orca1862Viewport.notifyOrientation()");
  await settleTwice(page);
}

/** 切到后台再回来，键盘已经收了，但 iOS 报的可见高度还停在键盘弹着时的旧值（iPhone 踩坑表第 6 条）。 */
export async function resumeWithStaleViewport(page: Page): Promise<void> {
  await page.evaluate(`(() => {
    const setVisibility = (state) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
      document.dispatchEvent(new Event("visibilitychange"));
    };
    setVisibility("hidden");
    setVisibility("visible");
    delete document.visibilityState;
    window.dispatchEvent(new Event("focus"));
  })()`);
  await settleTwice(page);
}

const PageZoomSchema = z.object({ scale: z.number(), visibleHeight: z.number(), layoutHeight: z.number() });

/**
 * 把页面放大到 scaleFactor 倍：先撤掉本夹具对可见高度的替身，再让浏览器自己放大。
 * 不用合成的双指手势：Linux 上的无界面 Chromium 收到了也不放大（倍数一直是 1）。
 * iPhone 上放大时 `innerHeight`、`innerWidth` 会跟着看得见的那一小块变小，只有 `documentElement.clientHeight` 还是整页高
 * （iOS 27.3 模拟器量过：放大 3 倍，714 变 238，clientHeight 仍是 714）；Chromium 不变，所以手机要照 iPhone 的来。
 */
export async function zoomPage(
  page: Page,
  scaleFactor: number,
  innerSizeFollowsZoom: boolean,
): Promise<z.infer<typeof PageZoomSchema>> {
  await page.evaluate(`((followsZoom) => {
    for (const name of ["height", "offsetTop", "pageTop"]) delete window.visualViewport[name];
    if (!followsZoom) return;
    Object.defineProperty(window, "innerHeight", { configurable: true, get: () => Math.floor(window.visualViewport.height) });
    Object.defineProperty(window, "innerWidth", { configurable: true, get: () => Math.floor(window.visualViewport.width) });
  })(${String(innerSizeFollowsZoom)})`);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: scaleFactor });
  await settleTwice(page);
  const raw: unknown = await page.evaluate(
    "({ scale: visualViewport.scale, visibleHeight: visualViewport.height, layoutHeight: document.documentElement.clientHeight })",
  );
  return PageZoomSchema.parse(raw);
}

export async function readViewportEventCount(page: Page): Promise<number> {
  const raw: unknown = await page.evaluate("window.__orca1862Viewport.readWindowEvents()");
  return z.number().parse(raw);
}

export async function setUpperSqueezeBanner(page: Page, heightPx: number | null): Promise<void> {
  await page.evaluate(
    `((h) => {
      const view = document.querySelector('[data-testid="conversation-view"]');
      if (!view) throw new Error("missing conversation-view");
      const existing = view.querySelector('[data-testid="orca-1862-squeeze-banner"]');
      if (h === null) {
        if (existing) existing.remove();
        return;
      }
      const el = existing || document.createElement("div");
      el.setAttribute("data-testid", "orca-1862-squeeze-banner");
      el.style.flex = "0 0 auto";
      el.style.width = "100%";
      el.style.height = h + "px";
      if (!existing) {
        const scrollWrap = view.querySelector(".conversation-scroll-wrap");
        view.insertBefore(el, scrollWrap);
      }
    })(${JSON.stringify(heightPx)})`,
  );
  await settleTwice(page);
}

export interface OpenApprovalSession {
  readonly page: Page;
  readonly view: Locator;
  readonly card: Locator;
  readonly device: BoardDevice;
}

export async function withApprovalBoardPage(
  server: RunningServer,
  options: {
    readonly boardToken: string;
    readonly preset: ViewportPreset;
    readonly locale?: "zh-CN" | "en";
    readonly agentId: string;
    readonly agentName: string;
    readonly questionId: string;
  },
  run: (session: OpenApprovalSession) => Promise<void>,
): Promise<void> {
  const locale = options.locale ?? "zh-CN";
  const { preset } = options;
  await withBoardBrowserContext(
    {
      viewport: { width: preset.width, height: preset.height },
      hasTouch: preset.touch,
      isMobile: preset.touch,
      deviceScaleFactor: preset.scaleFactor,
      locale,
    },
    async (context) => {
      context.setDefaultTimeout(8_000);
      await context.addInitScript(
        `window.localStorage.setItem("orca-board.locale", ${JSON.stringify(locale)});` +
          `window.localStorage.setItem(${JSON.stringify(LEGACY_CREDENTIAL_KEY)}, ${JSON.stringify(options.boardToken)});`,
      );
      const page = await context.newPage();
      await page.goto(server.baseUrl);
      await page
        .locator('[data-testid="project-list"], [data-testid="sidebar-project-list"], [data-testid="mobile-drawer-trigger"]')
        .filter({ visible: true })
        .first()
        .waitFor({ state: "visible" });
      await page.evaluate(INSTALL_VIEWPORT_HOOK_JS);
      await page.evaluate(
        `window.__orca1862Viewport.setSafeAreas(${String(preset.safeTop)}, ${String(preset.safeBottom)})`,
      );
      await settleTwice(page);
      const view = await openConversation(page, preset.device, options.agentId, options.agentName);
      const card = view.getByTestId(`approval-dock-${options.questionId}`);
      await card.waitFor({ state: "visible" });
      await settleTwice(page);
      await run({ page, view, card, device: preset.device });
    },
  );
}

export async function pressCardTarget(device: BoardDevice, target: Locator): Promise<void> {
  await press(device, target);
}

const BodyBlockMetricsSchema = z.object({
  testId: z.string(),
  lineHeight: z.number(),
  totalBodyHeight: z.number(),
  totalBodyLines: z.number(),
  visibleHeight: z.number(),
  visibleLines: z.number(),
  unclippedContentSpace: z.number(),
  scrollWidth: z.number(),
  clientWidth: z.number(),
  meetsThreshold: z.boolean(),
});

const ApprovalDockInspectionSchema = z.object({
  boxKind: z.enum(["screen_box", "pre_blocks", "none"]),
  lineHeight: z.number(),
  explanationVisualLines: z.number(),
  scrollWrapHeight: z.number(),
  blocks: z.array(BodyBlockMetricsSchema),
  minVisibleLines: z.number(),
  meetsThreshold: z.boolean(),
  allowOnceCount: z.number(),
  allowSuggestionCount: z.number(),
  enabledAllowCount: z.number(),
  allowSuggestionVisualLines: z.number(),
  denyVisible: z.boolean(),
  viewTerminalVisible: z.boolean(),
  denyHittable: z.boolean(),
  viewTerminalHittable: z.boolean(),
  allowOnceHittable: z.boolean(),
  allowSuggestionHittable: z.boolean(),
  clippedNoticeCount: z.number(),
  clippedNoticeText: z.string().nullable(),
  visibleButtonTexts: z.array(z.string()),
  hasTopLeftAmberDot: z.boolean(),
  keyboardOpenClass: z.boolean(),
  pageScrollWidth: z.number(),
  pageClientWidth: z.number(),
});

export type ApprovalDockInspection = z.infer<typeof ApprovalDockInspectionSchema>;

const IS_SHOWN_JS = String.raw`
  const isShown = (el) => {
    if (!el || el.closest('[aria-hidden="true"], [hidden]')) return false;
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    const opacity = Number.parseFloat(st.opacity);
    return (
      r.width > 0.5 &&
      r.height > 0.5 &&
      st.visibility !== "hidden" &&
      st.display !== "none" &&
      st.pointerEvents !== "none" &&
      (Number.isNaN(opacity) || opacity > 0.01)
    );
  };
`;

const INSPECT_APPROVAL_DOCK_JS = String.raw`(({ questionId, noticeTestId }) => {
  ${IS_SHOWN_JS}
  const isDotShown = (el) => {
    if (!el || el.closest("[hidden]") || el.closest("button") !== null) return false;
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    const opacity = Number.parseFloat(st.opacity);
    return (
      r.width >= 4 &&
      r.width <= 16 &&
      r.height >= 4 &&
      r.height <= 16 &&
      st.visibility !== "hidden" &&
      st.display !== "none" &&
      (Number.isNaN(opacity) || opacity > 0.01)
    );
  };
  const norm = (s) => (s ?? "").replace(/\s+/g, " ").trim();
  const rowTextWithoutHidden = (el) => {
    const clone = el.cloneNode(true);
    for (const hidden of clone.querySelectorAll('[aria-hidden="true"]')) hidden.remove();
    return norm(clone.textContent);
  };

  const card = document.querySelector('[data-testid="approval-dock-' + questionId + '"]');
  const view = document.querySelector('[data-testid="conversation-view"]');
  const shell = document.querySelector(".board-shell");
  if (!card || !view || !shell) throw new Error("missing approval dock or shell");

  const scrollWrap = view.querySelector(".conversation-scroll-wrap");
  const scrollWrapHeight = scrollWrap ? scrollWrap.getBoundingClientRect().height : 0;
  const visualWidth = window.visualViewport ? window.visualViewport.width : window.innerWidth;
  const visualHeight = window.visualViewport ? window.visualViewport.height : window.innerHeight;

  const isCenterHittable = (el) => {
    if (!el || !isShown(el) || el.disabled) return false;
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    if (cx < 0 || cx > visualWidth || cy < 0 || cy > visualHeight) return false;
    const hit = document.elementFromPoint(cx, cy);
    return Boolean(hit && (hit === el || el.contains(hit)));
  };

  const contentClipFor = (boxEl) => {
    let outerTop = 0;
    let outerBottom = visualHeight;
    let ancScrollSum = 0;
    for (let cur = boxEl.parentElement; cur && cur !== document.body; cur = cur.parentElement) {
      const st = getComputedStyle(cur);
      if (["auto", "scroll", "hidden", "clip"].includes(st.overflowY)) {
        const r = cur.getBoundingClientRect();
        outerTop = Math.max(outerTop, r.top + cur.clientTop);
        outerBottom = Math.min(outerBottom, r.top + cur.clientTop + cur.clientHeight);
        if (card.contains(cur)) ancScrollSum += cur.scrollTop;
      }
      if (cur === shell) break;
    }
    const boxRect = boxEl.getBoundingClientRect();
    const boxSt = getComputedStyle(boxEl);
    const borderTop = Number.parseFloat(boxSt.borderTopWidth) || 0;
    const borderBottom = Number.parseFloat(boxSt.borderBottomWidth) || 0;
    const padTop = Number.parseFloat(boxSt.paddingTop) || 0;
    const padBottom = Number.parseFloat(boxSt.paddingBottom) || 0;
    const paddingBoxH = Math.max(0, boxRect.height - borderTop - borderBottom);
    const horizScrollbarH = paddingBoxH - boxEl.clientHeight > 1 ? paddingBoxH - boxEl.clientHeight : 0;
    const innerBoxH = Math.max(0, paddingBoxH - horizScrollbarH);
    const boxContentTop = boxRect.top + ancScrollSum + borderTop + padTop;
    const boxContentBottom = boxRect.top + ancScrollSum + borderTop + innerBoxH - padBottom;
    return {
      ancScrollSum,
      padTop,
      padBottom,
      boxContentTop,
      clipTop: Math.max(outerTop, boxContentTop),
      clipBottom: Math.min(outerBottom, boxContentBottom),
    };
  };

  const evaluateThreshold = (totalH, visH, lh) => {
    const required = Math.min(totalH, 4 * lh);
    return visH >= required - 0.75;
  };

  const headerP = [...card.querySelectorAll("p")].find(
    (el) => isShown(el) && el.getAttribute("data-testid") !== noticeTestId,
  );
  let explanationVisualLines = 0;
  if (headerP) {
    const pLh = Number.parseFloat(getComputedStyle(headerP).lineHeight) || 24;
    explanationVisualLines = headerP.getBoundingClientRect().height / pLh;
  }

  const cmdEl = [
    ...card.querySelectorAll('[data-testid="question-command-text"], [data-testid="question-input-preview"]'),
  ].find(isShown);
  const blocks = [];
  let boxKind = "none";

  if (cmdEl && cmdEl.tagName !== "PRE" && cmdEl.getAttribute("data-fields-box") !== "true") {
    boxKind = "screen_box";
    explanationVisualLines = 0;
    let rowContainer = cmdEl;
    while (rowContainer.children.length === 1) {
      rowContainer = rowContainer.firstElementChild;
    }
    const children = [...rowContainer.children];
    const sepIndexes = children.flatMap((c, idx) =>
      c.tagName === "HR" || c.getAttribute("role") === "separator" ? [idx] : [],
    );
    if (sepIndexes.length < 2) throw new Error("screen_box missing two dashed separators");
    const firstSep = sepIndexes[0];
    const secondSep = sepIndexes[1];
    const subtitleRows = children.slice(1, firstSep).filter((el) => rowTextWithoutHidden(el).length > 0);
    for (const sub of subtitleRows) {
      const subLh = Number.parseFloat(getComputedStyle(sub).lineHeight) || 20.8;
      explanationVisualLines += sub.getBoundingClientRect().height / subLh;
    }
    const bodyRows = children.slice(firstSep + 1, secondSep);
    if (bodyRows.length === 0) throw new Error("screen_box has empty body between separators");
    const firstRow = bodyRows[0];
    const lastRow = bodyRows[bodyRows.length - 1];
    const lh = Number.parseFloat(getComputedStyle(firstRow).lineHeight) || 20.8;
    const clip = contentClipFor(cmdEl);
    const bodyTop = firstRow.getBoundingClientRect().top + cmdEl.scrollTop + clip.ancScrollSum;
    const bodyBottom = lastRow.getBoundingClientRect().bottom + cmdEl.scrollTop + clip.ancScrollSum;
    const totalH = Math.max(0, bodyBottom - bodyTop);
    const visH = Math.max(0, Math.min(bodyBottom, clip.clipBottom) - Math.max(bodyTop, clip.clipTop));
    blocks.push({
      testId: "question-command-text",
      lineHeight: lh,
      totalBodyHeight: totalH,
      totalBodyLines: totalH / lh,
      visibleHeight: visH,
      visibleLines: visH / lh,
      unclippedContentSpace: clip.clipBottom - bodyTop,
      scrollWidth: cmdEl.scrollWidth,
      clientWidth: cmdEl.clientWidth,
      meetsThreshold: evaluateThreshold(totalH, visH, lh),
    });
  } else if (cmdEl) {
    boxKind = "pre_blocks";
    const preList = [
      ...card.querySelectorAll(
        'pre[data-testid="question-command-text"], pre[data-testid="question-input-preview"], [data-fields-box="true"][data-testid="question-command-text"], [data-fields-box="true"][data-testid="question-input-preview"]',
      ),
    ].filter(isShown);
    for (const pre of preList) {
      const clip = contentClipFor(pre);
      let lh = Number.parseFloat(getComputedStyle(pre).lineHeight) || 20.8;
      let bodyTop = clip.boxContentTop;
      let bodyBottom = bodyTop + Math.max(0, pre.scrollHeight - clip.padTop - clip.padBottom);
      if (pre.getAttribute("data-fields-box") === "true") {
        const fieldNodes = [...pre.querySelectorAll(":scope > [data-field-key]")].filter(
          (el) => el.getAttribute("data-field-key") !== "file_path",
        );
        if (fieldNodes.length > 0) {
          let totalH = 0;
          let visH = 0;
          let unclipped = 0;
          let lhVal = 20.8;
          let sawValue = false;
          let linesLeft = 4;
          let targetBottom = null;
          for (const fieldNode of fieldNodes) {
            const valNode = fieldNode.querySelector("[data-field-value='true']");
            if (!valNode) continue;
            const rect = valNode.getBoundingClientRect();
            const top = rect.top + pre.scrollTop + clip.ancScrollSum;
            const bottom = rect.bottom + pre.scrollTop + clip.ancScrollSum;
            const nodeLh = Number.parseFloat(getComputedStyle(valNode).lineHeight) || 20.8;
            if (!sawValue) {
              lhVal = nodeLh;
              sawValue = true;
            }
            const spanH = Math.max(0, bottom - top);
            totalH += spanH;
            visH += Math.max(0, Math.min(bottom, clip.clipBottom) - Math.max(top, clip.clipTop));
            unclipped += Math.max(0, Math.min(bottom, clip.clipBottom) - top);
            if (targetBottom === null) {
              const spanLines = spanH / nodeLh;
              if (spanLines >= linesLeft) {
                targetBottom = top + linesLeft * nodeLh;
              } else {
                linesLeft -= spanLines;
              }
            }
          }
          if (targetBottom === null) {
            const lastRect = fieldNodes[fieldNodes.length - 1].getBoundingClientRect();
            targetBottom = lastRect.bottom + pre.scrollTop + clip.ancScrollSum;
          }
          const meetsFieldsThreshold =
            clip.clipTop <= clip.boxContentTop + 0.75 &&
            clip.clipBottom >= Math.max(clip.boxContentTop, targetBottom) - 0.75;
          blocks.push({
            testId: pre.getAttribute("data-testid") || "question-command-text",
            lineHeight: lhVal,
            totalBodyHeight: totalH,
            totalBodyLines: totalH / lhVal,
            visibleHeight: visH,
            visibleLines: visH / lhVal,
            unclippedContentSpace: unclipped,
            scrollWidth: pre.scrollWidth,
            clientWidth: pre.clientWidth,
            meetsThreshold: meetsFieldsThreshold,
          });
          continue;
        }
      }
      const totalH = Math.max(0, bodyBottom - bodyTop);
      const visH = Math.max(0, Math.min(bodyBottom, clip.clipBottom) - Math.max(bodyTop, clip.clipTop));
      blocks.push({
        testId: pre.getAttribute("data-testid") || "question-command-text",
        lineHeight: lh,
        totalBodyHeight: totalH,
        totalBodyLines: totalH / lh,
        visibleHeight: visH,
        visibleLines: visH / lh,
        unclippedContentSpace: clip.clipBottom - bodyTop,
        scrollWidth: pre.scrollWidth,
        clientWidth: pre.clientWidth,
        meetsThreshold: evaluateThreshold(totalH, visH, lh),
      });
    }
  }

  const allowOnce = [...card.querySelectorAll('[data-testid^="question-allow-once-"]')].filter(isShown);
  const allowSug = [...card.querySelectorAll('[data-testid^="question-allow-suggestion-"]')].filter(isShown);
  const enabledAllow = [...allowOnce, ...allowSug].filter((b) => !b.disabled);
  const denyEl = card.querySelector('[data-testid="question-deny-' + questionId + '"]');
  const termEl = card.querySelector('[data-testid="approval-view-terminal-button"]');
  const notices = [...card.querySelectorAll('[data-testid="' + noticeTestId + '"]')].filter(isShown);
  const visibleBtns = [...card.querySelectorAll("button")].filter(isShown).map((b) => norm(b.textContent));

  let allowSuggestionVisualLines = 0;
  if (allowSug[0]) {
    const sugSt = getComputedStyle(allowSug[0]);
    const sugLh = Number.parseFloat(sugSt.lineHeight) || 20.8;
    const sugPadV =
      (Number.parseFloat(sugSt.paddingTop) || 0) +
      (Number.parseFloat(sugSt.paddingBottom) || 0) +
      (Number.parseFloat(sugSt.borderTopWidth) || 0) +
      (Number.parseFloat(sugSt.borderBottomWidth) || 0);
    allowSuggestionVisualLines = Math.max(0, allowSug[0].getBoundingClientRect().height - sugPadV) / sugLh;
  }

  const cardRect = card.getBoundingClientRect();
  const hasTopLeftAmberDot = [...card.querySelectorAll("span")].some((el) => {
    if (!isDotShown(el)) return false;
    const r = el.getBoundingClientRect();
    return (
      r.left >= cardRect.left &&
      r.left <= cardRect.left + 48 &&
      r.top >= cardRect.top &&
      r.top <= cardRect.top + 48
    );
  });

  return {
    boxKind,
    lineHeight: blocks[0] ? blocks[0].lineHeight : 20.8,
    explanationVisualLines,
    scrollWrapHeight,
    blocks,
    minVisibleLines: blocks.length > 0 ? Math.min(...blocks.map((b) => b.visibleLines)) : 0,
    meetsThreshold: blocks.every((b) => b.meetsThreshold),
    allowOnceCount: allowOnce.length,
    allowSuggestionCount: allowSug.length,
    enabledAllowCount: enabledAllow.length,
    allowSuggestionVisualLines,
    denyVisible: isShown(denyEl) && !denyEl.disabled,
    viewTerminalVisible: isShown(termEl) && !termEl.disabled,
    denyHittable: isCenterHittable(denyEl),
    viewTerminalHittable: isCenterHittable(termEl),
    allowOnceHittable: isCenterHittable(allowOnce[0]),
    allowSuggestionHittable: isCenterHittable(allowSug[0]),
    clippedNoticeCount: notices.length,
    clippedNoticeText: notices[0] ? norm(notices[0].textContent) : null,
    visibleButtonTexts: visibleBtns,
    hasTopLeftAmberDot,
    keyboardOpenClass: shell.classList.contains("board-shell--keyboard-open"),
    pageScrollWidth: document.documentElement.scrollWidth,
    pageClientWidth: document.documentElement.clientWidth,
  };
})`;

export async function inspectApprovalDock(page: Page, questionId: string): Promise<ApprovalDockInspection> {
  await settleTwice(page);
  const arg = JSON.stringify({ questionId, noticeTestId: CLIPPED_NOTICE_TEST_ID });
  const raw: unknown = await page.evaluate(`(${INSPECT_APPROVAL_DOCK_JS})(${arg})`);
  return ApprovalDockInspectionSchema.parse(raw);
}

const ScrollBodyResultSchema = z.object({
  scrollTop: z.number(),
  currentlyPaintedLines: z.number(),
});

export type ScrollBodyResult = z.infer<typeof ScrollBodyResultSchema>;

const SCROLL_BODY_BOX_JS = String.raw`(({ questionId, mode }) => {
  ${IS_SHOWN_JS}
  const card = document.querySelector('[data-testid="approval-dock-' + questionId + '"]');
  if (!card) throw new Error("missing approval dock for scroll");
  const boxes = [
    ...card.querySelectorAll('[data-testid="question-command-text"], [data-testid="question-input-preview"]'),
  ].filter(isShown);
  const cmdEl = boxes[0];
  if (!cmdEl) throw new Error("missing visible body box for scroll");

  if (mode === "to_body") {
    let rowContainer = cmdEl;
    while (rowContainer.children.length === 1) rowContainer = rowContainer.firstElementChild;
    const children = [...rowContainer.children];
    const sepIndexes = children.flatMap((c, idx) =>
      c.tagName === "HR" || c.getAttribute("role") === "separator" ? [idx] : [],
    );
    const firstRow = children[sepIndexes[0] + 1];
    const lastRow = children[sepIndexes[1] - 1];
    const padTop = Number.parseFloat(getComputedStyle(cmdEl).paddingTop) || 0;
    const padBottom = Number.parseFloat(getComputedStyle(cmdEl).paddingBottom) || 0;
    const cmdRect = cmdEl.getBoundingClientRect();
    const targetDelta = firstRow.getBoundingClientRect().top - (cmdRect.top + cmdEl.clientTop + padTop);
    cmdEl.scrollTop = Math.max(0, Math.round(cmdEl.scrollTop + targetDelta));
    cmdEl.dispatchEvent(new Event("scroll"));
    const lh = Number.parseFloat(getComputedStyle(firstRow).lineHeight) || 20.8;
    const paintedTop = Math.max(firstRow.getBoundingClientRect().top, cmdRect.top + cmdEl.clientTop + padTop);
    const paintedBottom = Math.min(
      lastRow.getBoundingClientRect().bottom,
      cmdRect.top + cmdEl.clientTop + cmdEl.clientHeight - padBottom,
    );
    return {
      scrollTop: cmdEl.scrollTop,
      currentlyPaintedLines: Math.max(0, paintedBottom - paintedTop) / lh,
    };
  }

  let maxScrollTop = 0;
  for (const box of boxes) {
    box.scrollTop = box.scrollHeight;
    box.dispatchEvent(new Event("scroll"));
    if (box.scrollTop > maxScrollTop) maxScrollTop = box.scrollTop;
    if (box.parentElement && card.contains(box.parentElement)) {
      box.parentElement.scrollTop = box.parentElement.scrollHeight;
      box.parentElement.dispatchEvent(new Event("scroll"));
      if (box.parentElement.scrollTop > maxScrollTop) maxScrollTop = box.parentElement.scrollTop;
    }
  }
  const convScroll = document.querySelector('[data-testid="conversation-scroll"]');
  if (convScroll) {
    convScroll.scrollTop = convScroll.scrollHeight;
    convScroll.dispatchEvent(new Event("scroll"));
  }
  return { scrollTop: maxScrollTop, currentlyPaintedLines: 0 };
})`;

export async function scrollApprovalBodyBox(
  page: Page,
  questionId: string,
  mode: "to_body" | "to_bottom",
): Promise<ScrollBodyResult> {
  const arg = JSON.stringify({ questionId, mode });
  const raw: unknown = await page.evaluate(`(${SCROLL_BODY_BOX_JS})(${arg})`);
  await settleTwice(page);
  return ScrollBodyResultSchema.parse(raw);
}

/** Computes the exact desktop window height so the first block's content-box exposes `targetContentPx` of body. */
export function computeWindowHeightForBodyPx(
  baselineWindowHeight: number,
  baseline: ApprovalDockInspection,
  targetContentPx: number,
  rounding: "ceil" | "floor" = "ceil",
): number {
  const first = baseline.blocks[0];
  if (first === undefined) throw new Error("missing measured body block");
  const shrinkFromBox = first.unclippedContentSpace - targetContentPx;
  const exact = baselineWindowHeight - baseline.scrollWrapHeight - shrinkFromBox;
  return Math.max(220, rounding === "ceil" ? Math.ceil(exact) : Math.floor(exact));
}

const FlapSampleSchema = z.object({
  framesSampled: z.number(),
  maxVisibleAllowCount: z.number(),
  mutationSawAllow: z.boolean(),
  minNoticeCount: z.number(),
  commandBoxClientHeight: z.number(),
});

export type FlapSample = z.infer<typeof FlapSampleSchema>;

const SAMPLE_FLAP_JS = String.raw`(async ({ questionId, noticeTestId, frames }) => {
  ${IS_SHOWN_JS}
  const card = document.querySelector('[data-testid="approval-dock-' + questionId + '"]');
  if (!card) throw new Error("missing approval dock for flap check");
  const countAllow = () =>
    [...card.querySelectorAll('[data-testid^="question-allow-once-"], [data-testid^="question-allow-suggestion-"]')]
      .filter(isShown).length;
  const countNotice = () =>
    [...card.querySelectorAll('[data-testid="' + noticeTestId + '"]')].filter(isShown).length;

  let mutationSawAllow = countAllow() > 0;
  let maxVisibleAllowCount = countAllow();
  let minNoticeCount = countNotice();
  const observer = new MutationObserver(() => {
    const now = countAllow();
    if (now > 0) mutationSawAllow = true;
    if (now > maxVisibleAllowCount) maxVisibleAllowCount = now;
  });
  observer.observe(card, { childList: true, subtree: true, attributes: true });
  try {
    for (let i = 0; i < frames; i += 1) {
      await new Promise((done) => requestAnimationFrame(done));
      const allowNow = countAllow();
      const noticeNow = countNotice();
      if (allowNow > maxVisibleAllowCount) maxVisibleAllowCount = allowNow;
      if (noticeNow < minNoticeCount) minNoticeCount = noticeNow;
    }
  } finally {
    observer.disconnect();
  }
  const cmdEl = [...card.querySelectorAll('[data-testid="question-command-text"]')].find(isShown);
  return {
    framesSampled: frames,
    maxVisibleAllowCount,
    mutationSawAllow,
    minNoticeCount,
    commandBoxClientHeight: cmdEl ? cmdEl.clientHeight : 0,
  };
})`;

export const FIELDS_BOX_CLIP_JS = String.raw`
  const box = document.querySelector('[data-testid^="approval-dock-"] [data-fields-box="true"]');
  if (!box) throw new Error("missing fields box");
  const visual = window.visualViewport ? window.visualViewport.height : window.innerHeight;
  const boxRect = box.getBoundingClientRect();
  const boxSt = getComputedStyle(box);
  let clipTop = Math.max(0, boxRect.top + Number.parseFloat(boxSt.borderTopWidth) + Number.parseFloat(boxSt.paddingTop));
  let clipBottom = Math.min(visual, boxRect.bottom - Number.parseFloat(boxSt.borderBottomWidth) - Number.parseFloat(boxSt.paddingBottom));
  for (let cur = box.parentElement; cur && cur !== document.body; cur = cur.parentElement) {
    if (getComputedStyle(cur).overflowY === "visible") continue;
    const r = cur.getBoundingClientRect();
    clipTop = Math.max(clipTop, r.top);
    clipBottom = Math.min(clipBottom, r.bottom);
  }
`;

export const VISIBLE_FIELD_BODY_LINES_JS = String.raw`(() => {
  ${FIELDS_BOX_CLIP_JS}
  return [...box.querySelectorAll(":scope > [data-field-key]")]
    .filter((el) => el.getAttribute("data-field-key") !== "file_path")
    .map((el) => el.querySelector('[data-field-value="true"]'))
    .reduce((sum, el) => {
      const r = el.getBoundingClientRect();
      const visible = Math.max(0, Math.min(r.bottom, clipBottom) - Math.max(r.top, clipTop));
      return sum + visible / Number.parseFloat(getComputedStyle(el).lineHeight);
    }, 0);
})()`;

export async function sampleAllowFlapping(
  page: Page,
  questionId: string,
  frames = 12,
): Promise<FlapSample> {
  const arg = JSON.stringify({ questionId, noticeTestId: CLIPPED_NOTICE_TEST_ID, frames });
  const raw: unknown = await page.evaluate(`(${SAMPLE_FLAP_JS})(${arg})`);
  return FlapSampleSchema.parse(raw);
}
