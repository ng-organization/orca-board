import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserContext, FileChooser, Page } from "playwright-core";
import { z } from "zod";
import { ConversationSessionIdSchema } from "@orca-board/contract";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import {
  bootWithBoardClock,
  bootWithDistCleanup,
  expandCollapsedProjects,
  mintBoardPairingCode,
  resolvePrebuiltBoardDist,
  withBoardBrowserContext,
} from "./board-browser-test-fixture.ts";
import { colorDistance, decodePng } from "./board-live-terminal-pixels-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";
import { startFakeHerdrServer, type FakeHerdrServerHandle } from "./testing/fake-herdr-server.ts";

// #401 acceptance fixture: one working AI (`composer-ai`, terminal m1:t1) with a short located conversation,
// the board opened in a real browser on that AI's conversation. Everything is read from outside:
// - the composer's controls are the existing `composer-add-image-button` / `composer-textarea` / `composer-send-button`;
// - "the capsule" is the nearest box that is drawn (background, border or shadow) around all three controls,
//   or, if none is drawn, the smallest element holding all three; "the main area" is `conversation-view`;
// - what reached the terminal is what the fake herdr-core got through `terminal.send` / `terminal.interrupt`.
const COMPOSER_AGENT_NAME = "composer-ai";
const COMPOSER_TERMINAL_ID = "m1:t1";
const SEPARATOR_SCAN_PX = 80;
const SEPARATOR_NEIGHBOUR_PX = 3;
const SEPARATOR_MIN_COLOR_GAP = 10;
const SEPARATOR_MIN_COVERAGE = 0.9;

export type ComposerLocale = "zh-CN" | "en";

export interface ComposerBoard {
  readonly page: Page;
  /** Texts the terminal received through `terminal.send`, in order. */
  readonly sentToTerminal: () => readonly string[];
  /** How many `terminal.interrupt` calls reached the terminal. */
  readonly interruptsReceived: () => number;
}

interface ComposerBoardOptions {
  readonly viewport: { readonly width: number; readonly height: number };
  readonly locales: readonly ComposerLocale[];
}

const SendParamsSchema = z.object({ text: z.string().optional() });

function conversationLines(): string {
  const at = (sec: number): string => `2026-12-10T09:00:${String(sec).padStart(2, "0")}.000Z`;
  return [
    { type: "user", timestamp: at(1), message: { content: "COMPOSER_401_OWNER_LINE" } },
    { type: "assistant", timestamp: at(2), message: { content: [{ type: "text", text: "COMPOSER_401_AI_LINE" }] } },
  ].map((line) => `${JSON.stringify(line)}\n`).join("");
}

async function startComposerFakeHerdr(workDir: string): Promise<FakeHerdrServerHandle> {
  const now = Date.parse("2026-12-10T09:00:00.000Z");
  return startFakeHerdrServer({
    coreInfo: { id: "local-core", name: "local-host" },
    terminals: [{
      address: "t1",
      name: COMPOSER_AGENT_NAME,
      argv: ["claude"],
      cwd: workDir,
      createdMs: now,
      statusMs: now + 1_000,
      turn: 1,
      reported: true,
      pid: process.pid,
      status: { state: "working", app: "claude-code" },
      foreground: { pid: process.pid, name: "claude", argv: ["claude"], cwd: workDir },
      screen: "COMPOSER_401_SCREEN",
    }],
    handlers: {
      "terminal.send": () => ({ started: true, status: "working", turn: 2 }),
      "terminal.interrupt": () => ({ outcome: "stopped", key: "ctrl-c" }),
    },
  });
}

async function startComposerServer(rootDir: string, hcBin: string): Promise<RunningServer> {
  const convFile = join(rootDir, "sess-composer-401.jsonl");
  writeFileSync(convFile, conversationLines(), "utf8");
  const sessionLocator: SessionLocatorPort = {
    locate: () => Promise.resolve({
      kind: "located",
      session: {
        provider: "claude_code", sessionId: ConversationSessionIdSchema.parse("sess-composer-401"),
        filePath: convFile, fullFilePath: null, fileExists: true,
      },
    }),
  };
  return bootWithDistCleanup(await resolvePrebuiltBoardDist(), (boardDistDir) => bootWithBoardClock((now) => startServer({
    boardDistDir, now,
    sessionLocator,
    configOptions: {
      env: {
        ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: hcBin,
        HC_SESSION: "isolated-board-composer-e2e-401", XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data"),
      },
    },
  })));
}

async function openConversation(context: BrowserContext, server: RunningServer): Promise<Page> {
  const page = await context.newPage();
  page.setDefaultTimeout(5_000);
  await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(await mintBoardPairingCode(server))}`);
  const list = page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first();
  await list.waitFor({ state: "visible" });
  await expandCollapsedProjects(list);
  await list.getByTestId(`agent-open-${COMPOSER_TERMINAL_ID}`).click();
  await page.getByText("COMPOSER_401_AI_LINE").waitFor({ state: "visible" });
  await page.getByTestId("composer-textarea").waitFor({ state: "visible" });
  return page;
}

function boardOverFakeHerdr(page: Page, fakeHerdr: FakeHerdrServerHandle): ComposerBoard {
  return {
    page,
    sentToTerminal: () => fakeHerdr.getCalls()
      .filter((c) => c.method === "terminal.send")
      .map((c) => {
        const parsed = SendParamsSchema.safeParse(c.params);
        return parsed.success ? (parsed.data.text ?? "") : "";
      }),
    interruptsReceived: () => fakeHerdr.getCalls().filter((c) => c.method === "terminal.interrupt").length,
  };
}

/** Starts the server once, then for each locale opens `composer-ai`'s conversation in a fresh browser context. */
export async function withComposerBoard(
  options: ComposerBoardOptions,
  run: (board: ComposerBoard, locale: ComposerLocale) => Promise<void>,
): Promise<void> {
  const rootDir = mkdtempSync(join(tmpdir(), "orca-board-composer-401-"));
  const workDir = join(rootDir, "demo-repo");
  mkdirSync(workDir, { recursive: true });
  let fakeHerdr: FakeHerdrServerHandle | null = null;
  let server: RunningServer | null = null;
  try {
    fakeHerdr = await startComposerFakeHerdr(workDir);
    const activeHerdr = fakeHerdr;
    server = await startComposerServer(rootDir, activeHerdr.hcBin);
    const running = server;
    for (const locale of options.locales) {
      await withBoardBrowserContext({ viewport: { ...options.viewport }, locale }, async (context) => {
        const page = await openConversation(context, running);
        await run(boardOverFakeHerdr(page, activeHerdr), locale);
      });
    }
  } finally {
    if (server !== null) await server.stop();
    await fakeHerdr?.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
}

/** Waits two animation frames so layout and any resize-on-input work have landed (no fixed sleep). */
export async function settleFrames(page: Page): Promise<void> {
  await page.evaluate("new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(null))))");
}

/**
 * Runs `trigger` and returns the file chooser it opens. `waitForEvent("filechooser")` switches the browser's interception on
 * without waiting for it, and key presses travel on a separate path that can overtake it: the chooser then opens and closes
 * unseen (#1237). The evaluate goes down the same ordered channel as the switch, so once it answers interception is on.
 */
export async function openFileChooser(page: Page, trigger: () => Promise<void>, options: { readonly timeout?: number } = {}): Promise<FileChooser> {
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser", options),
    page.evaluate("null").then(trigger),
  ]);
  return chooser;
}

// Shared in-page helpers: element boxes, the capsule lookup, and how "drawn" a box is.
export const COMPOSER_BROWSER_HELPERS = `
  const byTestId = (id) => document.querySelector('[data-testid="' + id + '"]');
  const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
  const alphaOf = (c) => {
    if (c === "transparent" || c === "") return 0;
    const slash = /\\/\\s*([\\d.]+%?)\\s*\\)$/.exec(c);
    if (slash) return slash[1].endsWith("%") ? parseFloat(slash[1]) / 100 : parseFloat(slash[1]);
    const rgba = /^rgba\\(([^)]*)\\)$/.exec(c);
    return rgba ? parseFloat(rgba[1].split(",")[3]) : 1;
  };
  const isDrawn = (el) => {
    const s = getComputedStyle(el);
    const bordered = ["Top", "Right", "Bottom", "Left"].some((side) =>
      parseFloat(s["border" + side + "Width"]) > 0 && s["border" + side + "Style"] !== "none" && alphaOf(s["border" + side + "Color"]) > 0);
    return alphaOf(s.backgroundColor) > 0 || s.backgroundImage !== "none" || bordered || s.boxShadow !== "none";
  };
  const commonAncestor = (els) => {
    let a = els[0];
    while (a !== null && !els.every((e) => a.contains(e))) a = a.parentElement;
    return a;
  };
  const composerRightButton = () => byTestId("composer-send-button") ?? byTestId("stop-agent-button");
  const composerControls = () => {
    const right = composerRightButton();
    const capsule = byTestId("message-composer")?.querySelector(".composer-capsule") ?? null;
    const leftBtns = capsule ? Array.from(capsule.querySelectorAll("button")).filter((b) => b !== right) : [];
    const attach = leftBtns[1] ?? null;
    const els = [attach, byTestId("composer-textarea"), right];
    if (leftBtns.length < 2 || els.some((e) => e === null)) throw new Error("composer controls missing");
    return els;
  };
  const capsuleOf = () => {
    const main = byTestId("conversation-view");
    const start = commonAncestor(composerControls());
    for (let el = start; el !== null && el !== main && el !== document.body; el = el.parentElement) if (isDrawn(el)) return el;
    return start;
  };
`;

const BoxSchema = z.object({ left: z.number(), top: z.number(), right: z.number(), bottom: z.number(), width: z.number(), height: z.number() });
export type Box = z.infer<typeof BoxSchema>;
const ComposerGeometrySchema = z.object({ main: BoxSchema, capsule: BoxSchema, addImage: BoxSchema, textarea: BoxSchema, send: BoxSchema });
export type ComposerGeometry = z.infer<typeof ComposerGeometrySchema>;

/** Boxes of the main area, the capsule and the three composer controls. */
export async function readComposerGeometry(page: Page): Promise<ComposerGeometry> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`(() => {${COMPOSER_BROWSER_HELPERS}
    const conv = byTestId("conversation-view");
    const main = conv?.closest(".board-detail-stage") ?? conv;
    if (main === null) throw new Error("conversation-view missing");
    const [addImage, textarea, send] = composerControls();
    return { main: box(main), capsule: box(capsuleOf()), addImage: box(addImage), textarea: box(textarea), send: box(send) };
  })()`);
  return ComposerGeometrySchema.parse(raw);
}

export interface SeparatorRow {
  /** Distance in px from the line up to the capsule's top edge. */
  readonly pxAboveCapsule: number;
  /** Share of the main area's width the line covers. */
  readonly coverage: number;
}

/**
 * Looks, in the picture, for a thin horizontal line across the main area from 80px above the capsule to 2px
 * above its top edge (a box drawn across the whole main area has its top border there): a pixel row that differs
 * from the rows 3px above and 3px below it over at least 90% of the main area's width. A change of background
 * colour (an edge, not a line) does not count, and stopping 2px above the capsule avoids mistaking a wide
 * capsule's own top border (#1122) for a separator.
 */
export async function findSeparatorsAboveCapsule(page: Page, geometry: ComposerGeometry): Promise<readonly SeparatorRow[]> {
  const capsuleTop = Math.floor(geometry.capsule.top);
  const top = Math.max(0, capsuleTop - SEPARATOR_SCAN_PX);
  const left = Math.max(0, Math.floor(geometry.main.left));
  const lastRow = capsuleTop - 2;
  const clip = { x: left, y: top, width: Math.floor(geometry.main.right) - left, height: lastRow + SEPARATOR_NEIGHBOUR_PX + 1 - top };
  const img = decodePng(await page.screenshot({ clip, animations: "disabled" }));
  const found: SeparatorRow[] = [];
  for (let y = SEPARATOR_NEIGHBOUR_PX; y <= lastRow - top; y += 1) {
    let differing = 0;
    for (let x = 0; x < img.width; x += 1) {
      const here = img.pixel(x, y);
      if (colorDistance(here, img.pixel(x, y - SEPARATOR_NEIGHBOUR_PX)) > SEPARATOR_MIN_COLOR_GAP
        && colorDistance(here, img.pixel(x, y + SEPARATOR_NEIGHBOUR_PX)) > SEPARATOR_MIN_COLOR_GAP) differing += 1;
    }
    const coverage = differing / geometry.main.width;
    if (coverage >= SEPARATOR_MIN_COVERAGE) found.push({ pxAboveCapsule: capsuleTop - (top + y), coverage });
  }
  return found;
}

/** True when the two boxes share more than a hairline of area. */
export function boxesOverlap(a: Box, b: Box): boolean {
  const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  return w > 0.5 && h > 0.5;
}
