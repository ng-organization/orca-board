import type { Locator, Page } from "playwright-core";
import { z } from "zod";
import { mintBoardPairingCode, withBoardBrowserContext } from "../board-browser-test-fixture.ts";
import { PHONE, SAFE_BOTTOM_PX, press, type BoardDevice } from "../board-observed-question-keys-page-test-fixture.ts";
import type { ObservedBoard } from "../board-observed-question-keys-test-fixture.ts";
import { setU18SafeAndVisualViewport } from "../board-u18-inspect-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import { RecordedClaudeTerminal, type TakenRow } from "../service/questions/questions.claude-terminal-test-fixture.ts";

export const FAKE_HOME_DIR = "/srv/fake-home";
const SAFE_TOP_PX = 59;

const HIDE_PAGE_JS = String.raw`(() => {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("blur"));
})()`;

const SHOW_PAGE_JS = String.raw`(() => {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("focus"));
})()`;

const LineLayoutSchema = z.object({
  innerText: z.string(),
  singleBefore: z.object({ top: z.number(), bottom: z.number() }),
  singleAfter: z.object({ top: z.number(), bottom: z.number() }),
  blankBefore: z.object({ top: z.number(), bottom: z.number() }),
  blankAfter: z.object({ top: z.number(), bottom: z.number() }),
});

export type VisualLineLayout = z.infer<typeof LineLayoutSchema>;

const AnchorSummaryListSchema = z.array(
  z.object({
    text: z.string(),
    href: z.string().nullable(),
    target: z.string().nullable(),
    rel: z.string().nullable(),
  }),
);

export type AnchorSummary = z.infer<typeof AnchorSummaryListSchema>[number];

/**
 * Opens the board on a simulated phone (390x844 touch screen + iPhone safe areas) or desktop (1280x800 mouse)
 * in the requested browser locale, with `http(s)://example.invalid/**` fulfilled offline inside the browser context.
 */
export async function openLocalizedBoardPage(
  server: RunningServer,
  device: BoardDevice,
  browserLocale: "zh-CN" | "en-US",
  run: (page: Page) => Promise<void>,
): Promise<void> {
  const options =
    device === "phone"
      ? { viewport: PHONE, hasTouch: true, isMobile: true, deviceScaleFactor: 3, locale: browserLocale }
      : { viewport: { width: 1280, height: 800 }, locale: browserLocale };
  await withBoardBrowserContext(options, async (context) => {
    context.setDefaultTimeout(8_000);
    await context.route(/^https?:\/\/example\.invalid\//iu, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: "<!doctype html><title>example</title><p>offline stub</p>",
      });
    });
    const page = await context.newPage();
    const code = await mintBoardPairingCode(server);
    await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(code)}`);
    await page
      .locator('[data-testid="project-list"], [data-testid="sidebar-project-list"], [data-testid="mobile-drawer-trigger"]')
      .filter({ visible: true })
      .first()
      .waitFor({ state: "visible" });
    if (device === "phone") {
      await setU18SafeAndVisualViewport(page, { top: SAFE_TOP_PX, bottom: SAFE_BOTTOM_PX });
    }
    await run(page);
  });
}

/**
 * Taps (on phone) or clicks (on desktop) an external anchor, verifies the newly opened tab URL,
 * simulates tab backgrounding and foreground return on the board page, and closes the external tab.
 */
export async function pressLinkAndReturn(page: Page, device: BoardDevice, link: Locator): Promise<string> {
  const popupPromise = page.waitForEvent("popup");
  await press(device, link);
  const popup = await popupPromise;
  await popup.waitForLoadState("domcontentloaded");
  const openedUrl = popup.url();
  await page.evaluate(HIDE_PAGE_JS);
  await popup.close();
  await page.bringToFront();
  await page.evaluate(SHOW_PAGE_JS);
  return openedUrl;
}

/**
 * Reads all anchor elements inside `scope` using Playwright Locator calls without DOM lib globals.
 */
export async function readCardAnchors(scope: Locator): Promise<readonly AnchorSummary[]> {
  const anchors = scope.locator("a");
  const count = await anchors.count();
  const out: AnchorSummary[] = [];
  for (let idx = 0; idx < count; idx += 1) {
    const item = anchors.nth(idx);
    out.push({
      text: (await item.textContent()) ?? "",
      href: await item.getAttribute("href"),
      target: await item.getAttribute("target"),
      rel: await item.getAttribute("rel"),
    });
  }
  return AnchorSummaryListSchema.parse(out);
}

/**
 * Measures real browser `innerText` and single-character DOM Range vertical coordinates immediately
 * before and after a single newline and a collapsed blank line inside the deepest element in `scope`
 * that contains both markers. Measuring the characters adjacent to the actual `\n` / `\n\n` avoids
 * mixing soft-wrapped lines into `singleGap` on narrow phone viewports.
 */
export async function measureVisualLineLayout(
  page: Page,
  scopeTestId: string,
  startMark: string,
  singleBreakMark: string,
  blankBreakMark: string,
): Promise<VisualLineLayout> {
  const argsJson = JSON.stringify({ scopeTestId, startMark, singleBreakMark, blankBreakMark });
  const script = `(() => {
    const { scopeTestId, startMark, singleBreakMark, blankBreakMark } = ${argsJson};
    const root = document.querySelector('[data-testid="' + scopeTestId + '"]');
    if (!root) throw new Error("missing scope " + scopeTestId);
    const all = [root, ...root.querySelectorAll("*")].filter((node) => {
      const txt = node.textContent || "";
      return txt.includes(startMark) && txt.includes(blankBreakMark);
    });
    const el = all[all.length - 1] || root;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const entries = [];
    let fullText = "";
    let current = walker.nextNode();
    while (current !== null) {
      const len = current.data.length;
      if (len > 0) {
        entries.push({ node: current, start: fullText.length, end: fullText.length + len });
        fullText += current.data;
      }
      current = walker.nextNode();
    }
    const charBoxAt = (absIndex) => {
      const hit = entries.find((e) => absIndex >= e.start && absIndex < e.end);
      if (!hit) throw new Error("char offset out of range: " + absIndex);
      const local = absIndex - hit.start;
      const range = document.createRange();
      range.setStart(hit.node, local);
      range.setEnd(hit.node, local + 1);
      const rect = range.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom };
    };
    const measureBreak = (mark, newlineCount) => {
      const pos = fullText.indexOf(mark);
      if (pos < 0) throw new Error("break marker not found: " + JSON.stringify(mark));
      const nlOffset = mark.indexOf("\\n".repeat(newlineCount));
      if (nlOffset < 0) throw new Error("newline sequence missing in marker: " + JSON.stringify(mark));
      let beforeIdx = pos + nlOffset - 1;
      while (beforeIdx >= 0 && /\\s/u.test(fullText[beforeIdx])) beforeIdx -= 1;
      let afterIdx = pos + nlOffset + newlineCount;
      while (afterIdx < fullText.length && /\\s/u.test(fullText[afterIdx])) afterIdx += 1;
      if (beforeIdx < 0 || afterIdx >= fullText.length) {
        throw new Error("missing non-whitespace neighbor around marker: " + JSON.stringify(mark));
      }
      return { before: charBoxAt(beforeIdx), after: charBoxAt(afterIdx) };
    };
    const single = measureBreak(singleBreakMark, 1);
    const blank = measureBreak(blankBreakMark, 2);
    return {
      innerText: el.innerText || el.textContent || "",
      singleBefore: single.before,
      singleAfter: single.after,
      blankBefore: blank.before,
      blankAfter: blank.after,
    };
  })()`;
  return LineLayoutSchema.parse(await page.evaluate(script));
}

const RowInListSchema = z.object({ above: z.number(), below: z.number() });

/**
 * Focuses the radio of `rowTestId`, scrolls the option list so that only the top of that row shows, fires the
 * viewport resize a phone keyboard causes, and reports how far the row still sticks out of the list (px).
 */
export async function measureRowOutsideListAfterResize(page: Page, rowTestId: string): Promise<z.infer<typeof RowInListSchema>> {
  const script = `(async () => {
    const row = document.querySelector('[data-testid="' + ${JSON.stringify(rowTestId)} + '"]');
    const list = row.parentElement;
    row.querySelector("input").focus();
    list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().bottom + 30;
    window.visualViewport.dispatchEvent(new Event("resize"));
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    const [r, l] = [row.getBoundingClientRect(), list.getBoundingClientRect()];
    return { above: l.top - r.top, below: r.bottom - l.bottom };
  })()`;
  return RowInListSchema.parse(await page.evaluate(script));
}

export interface WideStepScreenSpec {
  readonly tabsLine: string;
  readonly questionLines: readonly string[];
  readonly multiSelect: boolean;
  readonly options: readonly { readonly label: string; readonly descriptionLines: readonly string[] }[];
}

export function buildWideClaudeStepScreen(spec: WideStepScreenSpec): string {
  const rule = "\u2500".repeat(120);
  const indent = spec.multiSelect ? "           " : "       ";
  const optionRows = spec.options.flatMap((opt, idx) => {
    const cursor = idx === 0 ? "\u276f" : " ";
    const box = spec.multiSelect ? "[ ] " : "";
    const head = `  ${cursor} ${String(idx + 1)}. ${box}${opt.label}`;
    return [head, ...opt.descriptionLines.map((line) => `${indent}${line}`)];
  });
  const freeNum = spec.options.length + 1;
  const freeRow = spec.multiSelect
    ? `    ${String(freeNum)}. [ ] Type something else`
    : `    ${String(freeNum)}. Type something else`;
  const nextRows = spec.multiSelect ? ["       Next"] : [];
  const footer = spec.multiSelect
    ? "  \u2191/\u2193 to navigate \u00b7 \u2190/\u2192 to switch \u00b7 space to toggle \u00b7 esc to cancel"
    : "  \u2191/\u2193 to navigate \u00b7 \u2190/\u2192 to switch \u00b7 enter to select \u00b7 esc to cancel";
  return [
    "● Rehearsal check",
    "",
    rule,
    `  Ask  ${spec.tabsLine}`,
    "",
    ...spec.questionLines.map((line) => (line.length === 0 ? "  \u2502" : `  \u2502 ${line}`)),
    ...optionRows,
    freeRow,
    ...nextRows,
    "",
    footer,
  ].join("\n");
}

export function buildWideClaudeSubmitScreen(tabsWithChecks: string, summaryLines: readonly string[]): string {
  const rule = "\u2500".repeat(120);
  return [
    "● Rehearsal check",
    "",
    rule,
    `  Ask  ${tabsWithChecks}   Submit`,
    "",
    ...summaryLines.map((line) => `  ${line}`),
    "",
    "  \u276f 1. Submit answers",
    "    2. Cancel",
    "",
    "  \u2191/\u2193 to navigate \u00b7 \u2190/\u2192 to switch \u00b7 enter to select \u00b7 esc to cancel",
  ].join("\n");
}

export interface AttachedScreenSequence {
  readonly taken: () => readonly TakenRow[];
  readonly stray: () => readonly string[];
}

function matchesTargetTerminal(rawTerminal: unknown, address: string): boolean {
  return (
    typeof rawTerminal === "string" &&
    (rawTerminal === address || rawTerminal.endsWith(`/${address}`))
  );
}

/**
 * Wires a multi-screen `RecordedClaudeTerminal` onto `board.herdr` for `address` so single-select,
 * multi-select (`space` + `Next`), and the final `Submit answers` screen advance step by step.
 */
export function attachRecordedScreenSequence(
  board: ObservedBoard,
  address: string,
  screens: readonly string[],
): AttachedScreenSequence {
  const terminal = new RecordedClaudeTerminal(screens);
  const KeysParamsSchema = z.object({ terminal: z.string(), keys: z.array(z.string()).min(1) });
  const ReadParamsSchema = z.object({ terminal: z.string() });
  board.herdr.setHandler("terminal.read", (raw) => {
    const { terminal: target } = ReadParamsSchema.parse(raw);
    const text = matchesTargetTerminal(target, address)
      ? terminal.screen()
      : board.core.screenText(target.split("/").at(-1) ?? target);
    return { text, complete: true, how: "screen", why: null };
  });
  board.herdr.setHandler("terminal.keys", (raw) => {
    const { terminal: target, keys } = KeysParamsSchema.parse(raw);
    if (!matchesTargetTerminal(target, address)) {
      throw new Error(`unexpected terminal target: ${target}`);
    }
    for (const key of keys) terminal.press(key);
    const finishedAllSteps = terminal.taken().length >= screens.length - 1;
    if (finishedAllSteps) {
      const working = { state: "working" as const, app: "claude-code", msg: "Running" };
      const nowMs = Date.parse("2026-12-25T06:30:00.000Z");
      board.herdr.patchTerminal(address, { status: working, statusMs: nowMs });
      board.herdr.emitEvent({ type: "status", terminal: address, data: { status: working, reported: true, status_ms: nowMs } });
    }
    return { status: finishedAllSteps ? "working" : "blocked", turn: 2 };
  });
  return {
    taken: () => terminal.taken(),
    stray: () => terminal.stray(),
  };
}
