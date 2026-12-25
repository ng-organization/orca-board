import type { Locator, Page } from "playwright-core";
import { z } from "zod";
import { mintBoardPairingCode, withBoardBrowserContext } from "../board-browser-test-fixture.ts";
import { settleFrames } from "../board-composer-test-fixture.ts";
import { openConversation, press, type BoardDevice } from "../board-observed-question-keys-page-test-fixture.ts";
import type { FakeAiSpec, SelectScreen } from "../board-observed-question-keys-test-fixture.ts";
import type { RunningServer } from "../index.ts";

// Shared browser fixture for #1862: real backend + real board bundle, measuring actual body height
// on both screen-recognized approval boxes (ApprovalScreenBox) and raw command/input-preview <pre> blocks.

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

export function buildHookApprovalPayload(opts: HookApprovalPayloadOptions): Record<string, unknown> {
  const toolName = opts.toolName ?? "Bash";
  const suggestions =
    opts.suggestionLabel !== undefined && opts.suggestionLabel !== null
      ? [
          {
            index: 0,
            label: opts.suggestionLabel,
            destination: "session",
            payload: {
              type: "addRules",
              rules: [{ toolName, ruleContent: opts.command ?? "allow-rule" }],
              behavior: "allow",
              destination: "session",
            },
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
  const st = { keyboardHeight: null, pushed: 0, innerOverride: null };
  const define = (target, name, get) => Object.defineProperty(target, name, { configurable: true, get });
  define(vv, "height", () => (st.keyboardHeight === null ? readNativeInner() : st.keyboardHeight));
  define(vv, "offsetTop", () => st.pushed);
  define(vv, "pageTop", () => st.pushed);
  define(window, "innerHeight", () => (st.innerOverride === null ? readNativeInner() : st.innerOverride));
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
        st.innerOverride = null;
        vv.dispatchEvent(new Event("resize"));
        await waitFrames(3);
        return;
      }
      st.keyboardHeight = visiblePx;
      st.pushed = Math.max(0, full - visiblePx);
      st.innerOverride = visiblePx;
      vv.dispatchEvent(new Event("resize"));
      await waitFrames(5);
      st.innerOverride = null;
    },
    notifyOrientation: () => {
      window.dispatchEvent(new Event("orientationchange"));
      window.dispatchEvent(new Event("resize"));
      vv.dispatchEvent(new Event("resize"));
    },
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

export interface OpenApprovalSession {
  readonly page: Page;
  readonly view: Locator;
  readonly card: Locator;
  readonly device: BoardDevice;
}

export async function withApprovalBoardPage(
  server: RunningServer,
  options: {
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
      await context.addInitScript(`window.localStorage.setItem("orca-board.locale", ${JSON.stringify(locale)});`);
      const page = await context.newPage();
      const code = await mintBoardPairingCode(server);
      await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(code)}`);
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
  paddingVisibleHeight: z.number(),
  contentVisibleHeight: z.number(),
  paddingVisibleLines: z.number(),
  contentVisibleLines: z.number(),
  unclippedContentSpace: z.number(),
  meetsPaddingThreshold: z.boolean(),
  meetsContentThreshold: z.boolean(),
});

const ApprovalDockInspectionSchema = z.object({
  boxKind: z.enum(["screen_box", "pre_blocks"]),
  lineHeight: z.number(),
  explanationVisualLines: z.number(),
  scrollWrapHeight: z.number(),
  blocks: z.array(BodyBlockMetricsSchema),
  minPaddingVisibleLines: z.number(),
  minContentVisibleLines: z.number(),
  meetsThreshold: z.boolean(),
  meetsStrictContentThreshold: z.boolean(),
  allowOnceCount: z.number(),
  allowSuggestionCount: z.number(),
  enabledAllowCount: z.number(),
  denyVisible: z.boolean(),
  viewTerminalVisible: z.boolean(),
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
  const norm = (s) => (s ?? "").replace(/\s+/g, " ").trim();
  const card = document.querySelector('[data-testid="approval-dock-' + questionId + '"]');
  const view = document.querySelector('[data-testid="conversation-view"]');
  const shell = document.querySelector(".board-shell");
  if (!card || !view || !shell) throw new Error("missing approval dock or shell");

  const scrollWrap = view.querySelector(".conversation-scroll-wrap");
  const scrollWrapHeight = scrollWrap ? scrollWrap.getBoundingClientRect().height : 0;
  const visualHeight = window.visualViewport ? window.visualViewport.height : window.innerHeight;

  const clipWindowFor = (boxEl) => {
    let top = 0;
    let bottom = visualHeight;
    for (let cur = boxEl; cur && cur !== document.body; cur = cur.parentElement) {
      const st = getComputedStyle(cur);
      if (["auto", "scroll", "hidden", "clip"].includes(st.overflowY)) {
        const r = cur.getBoundingClientRect();
        top = Math.max(top, r.top + cur.clientTop);
        bottom = Math.min(bottom, r.top + cur.clientTop + cur.clientHeight);
      }
      if (cur === shell) break;
    }
    const padBottom = Number.parseFloat(getComputedStyle(boxEl).paddingBottom) || 0;
    const boxRect = boxEl.getBoundingClientRect();
    const contentBottom = Math.min(bottom, boxRect.top + boxEl.clientTop + boxEl.clientHeight - padBottom);
    return { top, paddingBottomEdge: bottom, contentBottomEdge: contentBottom };
  };

  const evaluateThreshold = (totalH, visH, lh) => {
    const totalLines = totalH / lh;
    const required = totalLines < 3.5 ? totalH : 4 * lh;
    return visH >= required - 1.5;
  };

  const cmdEl = [...card.querySelectorAll('[data-testid="question-command-text"]')].find(isShown);
  if (!cmdEl) throw new Error("missing visible question-command-text");

  const blocks = [];
  let boxKind = "pre_blocks";
  let explanationVisualLines = 0;

  if (cmdEl.tagName !== "PRE") {
    boxKind = "screen_box";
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
    const subtitleRows = children.slice(1, firstSep).filter((el) => norm(el.textContent).length > 0);
    for (const sub of subtitleRows) {
      const subLh = Number.parseFloat(getComputedStyle(sub).lineHeight) || 20.8;
      explanationVisualLines += sub.getBoundingClientRect().height / subLh;
    }
    const bodyRows = children.slice(firstSep + 1, secondSep);
    if (bodyRows.length === 0) throw new Error("screen_box has empty body between separators");
    const firstRow = bodyRows[0];
    const lastRow = bodyRows[bodyRows.length - 1];
    const lh = Number.parseFloat(getComputedStyle(firstRow).lineHeight) || 20.8;
    const bodyTop = firstRow.getBoundingClientRect().top;
    const bodyBottom = lastRow.getBoundingClientRect().bottom;
    const totalH = Math.max(0, bodyBottom - bodyTop);
    const clip = clipWindowFor(cmdEl);
    const padVis = Math.max(0, Math.min(bodyBottom, clip.paddingBottomEdge) - Math.max(bodyTop, clip.top));
    const cntVis = Math.max(0, Math.min(bodyBottom, clip.contentBottomEdge) - Math.max(bodyTop, clip.top));
    blocks.push({
      testId: "question-command-text",
      lineHeight: lh,
      totalBodyHeight: totalH,
      totalBodyLines: totalH / lh,
      paddingVisibleHeight: padVis,
      contentVisibleHeight: cntVis,
      paddingVisibleLines: padVis / lh,
      contentVisibleLines: cntVis / lh,
      unclippedContentSpace: clip.contentBottomEdge - bodyTop,
      meetsPaddingThreshold: evaluateThreshold(totalH, padVis, lh),
      meetsContentThreshold: evaluateThreshold(totalH, cntVis, lh),
    });
  } else {
    const headerP = [...card.querySelectorAll("p")].find(isShown);
    if (headerP) {
      const pLh = Number.parseFloat(getComputedStyle(headerP).lineHeight) || 24;
      explanationVisualLines = headerP.getBoundingClientRect().height / pLh;
    }
    const preList = [
      ...card.querySelectorAll('pre[data-testid="question-command-text"], pre[data-testid="question-input-preview"]'),
    ].filter(isShown);
    for (const pre of preList) {
      const lh = Number.parseFloat(getComputedStyle(pre).lineHeight) || 20.8;
      const range = document.createRange();
      range.selectNodeContents(pre);
      const tr = range.getBoundingClientRect();
      const bodyTop = tr.top;
      const bodyBottom = tr.bottom;
      const totalH = Math.max(0, bodyBottom - bodyTop);
      const clip = clipWindowFor(pre);
      const padVis = Math.max(0, Math.min(bodyBottom, clip.paddingBottomEdge) - Math.max(bodyTop, clip.top));
      const cntVis = Math.max(0, Math.min(bodyBottom, clip.contentBottomEdge) - Math.max(bodyTop, clip.top));
      blocks.push({
        testId: pre.getAttribute("data-testid") || "question-command-text",
        lineHeight: lh,
        totalBodyHeight: totalH,
        totalBodyLines: totalH / lh,
        paddingVisibleHeight: padVis,
        contentVisibleHeight: cntVis,
        paddingVisibleLines: padVis / lh,
        contentVisibleLines: cntVis / lh,
        unclippedContentSpace: clip.contentBottomEdge - bodyTop,
        meetsPaddingThreshold: evaluateThreshold(totalH, padVis, lh),
        meetsContentThreshold: evaluateThreshold(totalH, cntVis, lh),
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

  const cardRect = card.getBoundingClientRect();
  const hasTopLeftAmberDot = [...card.querySelectorAll("span")].some((el) => {
    if (!isShown(el) || el.closest("button") !== null) return false;
    const r = el.getBoundingClientRect();
    return r.width >= 4 && r.width <= 16 && r.left <= cardRect.left + 48 && r.top <= cardRect.top + 48;
  });

  return {
    boxKind,
    lineHeight: blocks[0] ? blocks[0].lineHeight : 20.8,
    explanationVisualLines,
    scrollWrapHeight,
    blocks,
    minPaddingVisibleLines: Math.min(...blocks.map((b) => b.paddingVisibleLines)),
    minContentVisibleLines: Math.min(...blocks.map((b) => b.contentVisibleLines)),
    meetsThreshold: blocks.every((b) => b.meetsPaddingThreshold),
    meetsStrictContentThreshold: blocks.every((b) => b.meetsContentThreshold),
    allowOnceCount: allowOnce.length,
    allowSuggestionCount: allowSug.length,
    enabledAllowCount: enabledAllow.length,
    denyVisible: isShown(denyEl) && !denyEl.disabled,
    viewTerminalVisible: isShown(termEl) && !termEl.disabled,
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

/** Computes the exact desktop window height so the first block's content-box exposes `targetContentPx` of body. */
export function computeWindowHeightForBodyPx(
  baselineWindowHeight: number,
  baseline: ApprovalDockInspection,
  targetContentPx: number,
): number {
  const first = baseline.blocks[0];
  if (first === undefined) throw new Error("missing measured body block");
  const shrinkFromBox = first.unclippedContentSpace - targetContentPx;
  return Math.max(220, Math.round(baselineWindowHeight - baseline.scrollWrapHeight - shrinkFromBox));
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

export async function sampleAllowFlapping(
  page: Page,
  questionId: string,
  frames = 12,
): Promise<FlapSample> {
  const arg = JSON.stringify({ questionId, noticeTestId: CLIPPED_NOTICE_TEST_ID, frames });
  const raw: unknown = await page.evaluate(`(${SAMPLE_FLAP_JS})(${arg})`);
  return FlapSampleSchema.parse(raw);
}
