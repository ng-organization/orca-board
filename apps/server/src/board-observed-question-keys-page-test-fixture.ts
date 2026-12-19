import { chromium, type Browser, type Locator, type Page, type Response } from "playwright-core";
import { z } from "zod";
import { CHROMIUM_LAUNCH_ARGS, mintBoardPairingCode, resolveBoardBrowserExecutable } from "./board-browser-test-fixture.ts";
import { setU18SafeAndVisualViewport } from "./board-u18-inspect-test-fixture.ts";
import type { RunningServer } from "./index.ts";

// #764 the board in a real browser, used the way a person does: on a phone (390x844, touch screen, iPhone safe
// areas injected, fingers only: every press is a `.tap()`), or on a desktop (1280x800, mouse clicks).

export type BoardDevice = "phone" | "desktop";

export const PHONE = { width: 390, height: 844 } as const;
const SAFE_TOP_PX = 59;
export const SAFE_BOTTOM_PX = 34;
/** Height left on screen while the soft keyboard is up, the way the other dock tests measure it. */
export const KEYBOARD_VISIBLE_PX = 520;

export function launchBoardBrowser(): Promise<Browser> {
  return chromium.launch({
    executablePath: resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() }),
    headless: true, args: [...CHROMIUM_LAUNCH_ARGS],
  });
}

/** A press the way this device makes it: a finger tap on the phone, a mouse click on the desktop. */
export async function press(device: BoardDevice, target: Locator): Promise<void> {
  if (device === "phone") await target.tap();
  else await target.click();
}

/**
 * Opens the board (Chinese) on this device, signed in by a fresh pairing code, hands the page over and closes
 * it afterwards. On the phone the safe areas are injected before anything is measured.
 */
export async function withBoardPage(
  browser: Browser,
  server: RunningServer,
  device: BoardDevice,
  run: (page: Page) => Promise<void>,
): Promise<void> {
  const context = await browser.newContext(device === "phone"
    ? { viewport: PHONE, hasTouch: true, isMobile: true, deviceScaleFactor: 3, locale: "zh-CN" }
    : { viewport: { width: 1280, height: 800 }, locale: "zh-CN" });
  context.setDefaultTimeout(8_000);
  try {
    const page = await context.newPage();
    await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(await mintBoardPairingCode(server))}`);
    await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"], [data-testid="mobile-drawer-trigger"]')
      .filter({ visible: true }).first().waitFor({ state: "visible" });
    if (device === "phone") await setU18SafeAndVisualViewport(page, { top: SAFE_TOP_PX, bottom: SAFE_BOTTOM_PX });
    await run(page);
  } finally {
    await context.close();
  }
}

/** Opens this AI's conversation from the project list (through the drawer when the list is not on screen). */
export async function openConversation(page: Page, device: BoardDevice, agentId: string, name: string): Promise<Locator> {
  let scope: Locator = page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first();
  if ((await scope.count()) === 0) {
    await press(device, page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).first());
    scope = page.locator('[role="dialog"]').filter({ visible: true }).first();
  }
  const collapsed = scope.locator('[data-testid^="project-row-"] [aria-expanded="false"]').filter({ visible: true });
  for (let round = 0; round < 8 && (await collapsed.count()) > 0; round += 1) await press(device, collapsed.first());
  await press(device, scope.getByTestId(`agent-open-${agentId}`).filter({ visible: true }).first());
  const view = page.getByTestId("conversation-view");
  await view.getByRole("heading", { name, exact: true }).waitFor({ state: "visible" });
  return view;
}

/** True for the board's answer request (`POST /api/questions/{id}/answer`). */
export function isAnswerPost(response: Response): boolean {
  return response.request().method() === "POST" && /\/api\/questions\/[^/]+\/answer$/u.test(new URL(response.url()).pathname);
}

const PageMetricsSchema = z.object({
  scrollWidth: z.number(), clientWidth: z.number(), visibleHeight: z.number(), smallTextInputs: z.array(z.string()),
});

const PAGE_METRICS_JS = String.raw`(() => {
  const noText = new Set(["radio", "checkbox", "button", "submit", "reset", "hidden", "range", "color", "file", "image"]);
  const fields = [...document.querySelectorAll("input, textarea, select, [contenteditable='true']")].filter((field) => {
    const rect = field.getBoundingClientRect();
    const shown = rect.width >= 2 && rect.height >= 2 && getComputedStyle(field).visibility !== "hidden";
    return shown && !(field.tagName === "INPUT" && noText.has(field.type));
  });
  return {
    scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth,
    visibleHeight: window.visualViewport ? window.visualViewport.height : window.innerHeight,
    smallTextInputs: fields.filter((field) => (Number.parseFloat(getComputedStyle(field).fontSize) || 0) < 16)
      .map((field) => field.tagName.toLowerCase() + " " + (field.getAttribute("data-testid") || "")),
  };
})()`;

export interface BoardLayout extends z.infer<typeof PageMetricsSchema> {
  readonly box: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number };
}

/**
 * The page's horizontal overflow, the visible height (visual viewport), the box of `target`, and every shown
 * text-entry field on the page whose font is under 16px (iOS zooms the page into those).
 */
export async function readLayout(target: Locator): Promise<BoardLayout> {
  const box = await target.boundingBox();
  if (box === null) throw new Error("the measured element has no box on screen");
  const metrics = PageMetricsSchema.parse(await target.page().evaluate(PAGE_METRICS_JS));
  return { ...metrics, box: { left: box.x, top: box.y, right: box.x + box.width, bottom: box.y + box.height } };
}

/** Lifts or drops the simulated soft keyboard: the visible height becomes `visibleHeight`. */
export async function setVisibleHeight(page: Page, visibleHeight: number): Promise<void> {
  await setU18SafeAndVisualViewport(page, { vvHeight: visibleHeight });
}

/** Non-empty text lines a person sees inside `scope`. */
export async function shownLines(scope: Locator): Promise<readonly string[]> {
  return (await scope.innerText()).split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
}
