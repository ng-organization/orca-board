import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import react from "@vitejs/plugin-react";
import { chromium, type Browser, type Page } from "playwright-core";
import { build as viteBuild } from "vite";
import { z } from "zod";
import { CHROMIUM_LAUNCH_ARGS, resolveBoardBrowserExecutable } from "../board-browser-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import { ownerHeaders } from "./project-other-group-test-fixture.ts";

// Browser helpers for the #434 board tests: build the board once into a temporary folder, open it signed in,
// and read the left column (`aside.board-sidebar`) as "which project header each terminal row sits under".
// Rows follow the #352 selector contract: `[role="treeitem"][data-terminal-id="<terminal id>"]`.

const BOARD_DIR = resolve(import.meta.dirname, "../../../board");

interface OpenBoardOptions {
  readonly viewport?: { readonly width: number; readonly height: number };
  readonly hasTouch?: boolean;
  readonly waitForProjectList?: boolean;
}

export interface BoardTools {
  readonly distDir: string;
  /** Opens the board signed in (one-time code) with the browser language `locale`. */
  readonly openBoard: (
    server: RunningServer,
    locale: string,
    options?: OpenBoardOptions,
  ) => Promise<Page>;
}

/** Builds the board, starts one headless browser, runs `body`, then cleans both up. */
export async function withBoardTools(body: (tools: BoardTools) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "orca-other-group-board-"));
  let browser: Browser | null = null;
  try {
    const distDir = join(dir, "board-dist");
    await viteBuild({ root: BOARD_DIR, plugins: [react()], logLevel: "silent", build: { outDir: distDir, emptyOutDir: true } });
    const executablePath = resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() });
    const liveBrowser = await chromium.launch({ executablePath, headless: true, args: [...CHROMIUM_LAUNCH_ARGS] });
    browser = liveBrowser;
    await body({
      distDir,
      openBoard: async (server, locale, options) => {
        const viewport = options?.viewport ?? { width: 1280, height: 800 };
        const hasTouch = options?.hasTouch ?? false;
        const context = await liveBrowser.newContext({ viewport, hasTouch, locale });
        const page = await context.newPage();
        await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(await mintOneTimeCode(server))}`);
        if (options?.waitForProjectList !== false) {
          await page.getByTestId("project-list").waitFor({ state: "visible", timeout: 8_000 });
        } else {
          await page.locator('[data-testid="board-workspace"], .board-narrow-home').first().waitFor({ state: "visible", timeout: 8_000 });
        }
        return page;
      },
    });
  } finally {
    if (browser !== null) await browser.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function mintOneTimeCode(server: RunningServer): Promise<string> {
  const res = await fetch(`${server.baseUrl}/api/auth/one-time-code`, { method: "POST", headers: ownerHeaders(server) });
  if (res.status !== 200) throw new Error(`one-time code failed with status ${String(res.status)}`);
  return parseJson(await res.text(), z.object({ code: z.string() })).code;
}

/** A TCP port that was free a moment ago (for a backend that must come back on the same address). */
export async function pickFreePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const addr = probe.address();
  await new Promise<void>((done) => { probe.close(() => { done(); }); });
  if (addr === null || typeof addr === "string") throw new Error("no free port");
  return addr.port;
}

const SidebarReadSchema = z.object({
  headers: z.array(z.string()),
  placement: z.record(z.string(), z.string()),
});
export type SidebarRead = z.infer<typeof SidebarReadSchema>;

/**
 * Reads the left column in document order. A "header" is a visible element outside every terminal row that is a
 * heading (`h1`–`h6` or `role="heading"`), or a leaf whose whole text is one of `headerTexts`; each row is placed
 * under the text of the last header before it ("(none)" if no header).
 */
export async function readSidebarHeaders(page: Page, headerTexts: readonly string[]): Promise<SidebarRead> {
  const raw: unknown = await page.evaluate(`(() => {
    const texts = new Set(${JSON.stringify(headerTexts)});
    const sidebar = document.querySelector("aside.board-sidebar");
    if (sidebar === null) return { headers: [], placement: {} };
    const shown = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility === "visible"; };
    const headers = [];
    const placement = {};
    let current = "(none)";
    for (const el of sidebar.querySelectorAll("*")) {
      if (el.matches('[role="treeitem"][data-terminal-id]')) { placement[el.getAttribute("data-terminal-id")] = current; continue; }
      if (el.closest('[role="treeitem"]') !== null) continue;
      const text = (el.textContent ?? "").trim();
      const isHeading = el.matches('h1, h2, h3, h4, h5, h6, [role="heading"]');
      const isNamedLeaf = el.childElementCount === 0 && texts.has(text) && el.closest('h1, h2, h3, h4, h5, h6, [role="heading"]') === null;
      if ((isHeading || isNamedLeaf) && text !== "" && shown(el)) { headers.push(text); current = text; }
    }
    return { headers, placement };
  })()`);
  return SidebarReadSchema.parse(raw);
}
