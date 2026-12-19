import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { ConversationSessionIdSchema } from "@orca-board/contract";
import type { Page } from "playwright-core";
import { afterAll, afterEach } from "vitest";
import { z } from "zod";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import { mintBoardPairingCode } from "./board-browser-test-fixture.ts";
import { settleFrames } from "./board-composer-test-fixture.ts";
import type { RunningServer } from "./index.ts";
import {
  startFakeHerdrServer, writeDeferredFakeHcRelay, type FakeHerdrServerHandle, type FakeHerdrTerminalSpec,
} from "./testing/fake-herdr-server.ts";

const SWEEP_TERMINALS = [
  { address: "t_long", name: "long-worker-agent-name-for-header-sweep", labels: { role: "worker.backend", group: "orca-board-394" } },
  { address: "t_short", name: "ai", labels: {} },
] as const;

type DeferredSweepResult = { readonly ok: true; readonly handle: FakeHerdrServerHandle } | { readonly ok: false; readonly reason: string };
const sweepServers = new Map<string, Promise<DeferredSweepResult>>();

async function closeSweepEntries(onlyRemovedDirs: boolean): Promise<void> {
  for (const [dir, pending] of [...sweepServers]) {
    if (onlyRemovedDirs && existsSync(dir)) continue;
    sweepServers.delete(dir);
    const outcome = await pending;
    if (outcome.ok) await outcome.handle.close();
  }
}

try {
  afterEach(() => closeSweepEntries(true));
  afterAll(() => closeSweepEntries(false));
} catch (err: unknown) {
  if (!(err instanceof Error) || !/Suite|hook|runner|collect/iu.test(err.message)) throw err;
}

function buildSweepTerminalSpecs(workDir: string): readonly FakeHerdrTerminalSpec[] {
  const now = Date.parse("2026-12-10T09:00:00.000Z");
  return SWEEP_TERMINALS.map((spec, idx) => {
    const pid = process.pid + idx + 1;
    return {
      address: spec.address, name: spec.name, labels: spec.labels, argv: ["claude"], cwd: workDir,
      createdMs: now + idx * 1_000, statusMs: now + 30_000, turn: 1, reported: true, pid,
      status: { state: "working", app: "claude-code" },
      foreground: { pid, name: "claude", argv: ["claude"], cwd: workDir },
      screen: "SWEEP_SCREEN",
    };
  });
}

export function writeReviewSweepFakeHc(rootDir: string, workDir: string): string {
  mkdirSync(workDir, { recursive: true });
  const deferred = writeDeferredFakeHcRelay(rootDir, "fake-hc-review-sweep");
  const pending = startFakeHerdrServer({
    portFile: deferred.portFile, unrefServer: true,
    coreInfo: { id: "local-core", name: "local-host" },
    terminals: buildSweepTerminalSpecs(workDir),
    handlers: { "terminal.interrupt": () => ({ outcome: "stopped", key: "ctrl-c" }) },
  }).then(
    (handle): DeferredSweepResult => ({ ok: true, handle }),
    (err: unknown): DeferredSweepResult => {
      const reason = err instanceof Error ? err.message : String(err);
      process.stderr.write(`fake sweep herdr-core failed to start: ${reason}\n`);
      return { ok: false, reason };
    },
  );
  sweepServers.set(rootDir, pending);
  return deferred.bin;
}

export function createSweepSessionLocator(convFile: string): SessionLocatorPort {
  const readyLine = { type: "assistant", timestamp: "2026-12-10T09:00:01.000Z", message: { content: [{ type: "text", text: "SWEEP_READY_LINE" }] } };
  writeFileSync(convFile, `${JSON.stringify(readyLine)}\n`, "utf8");
  const session = {
    provider: "claude_code" as const, sessionId: ConversationSessionIdSchema.parse("sess-review-sweep"),
    filePath: convFile, fullFilePath: null, fileExists: true,
  };
  return { locate: () => Promise.resolve({ kind: "located", session }) };
}

const SWEEP_VIEWPORT_HEIGHT = 844;
const INTERACTIVE_SWEEP_WIDTHS: readonly number[] = [320, 360, 390, 767, 768, 1023, 1024, 1600];

const BoxSchema = z.object({ left: z.number(), top: z.number(), right: z.number(), bottom: z.number(), width: z.number(), height: z.number() });
const BeforeStopSchema = z.object({ headerHeight: z.number(), stopBtnBox: BoxSchema });
const SweepMetricsSchema = z.object({
  headerHeight: z.number(), viewBox: BoxSchema, dialogBox: BoxSchema,
  cancelBox: BoxSchema, confirmBox: BoxSchema, cancelClickable: z.boolean(), confirmClickable: z.boolean(),
});
type SweepMetrics = z.infer<typeof SweepMetricsSchema>;

export interface SweepFailure { readonly width: number; readonly reason: string; }

export async function mintBoardLoginCode(server: RunningServer): Promise<string> {
  return mintBoardPairingCode(server);
}

const SWEEP_VIEWPORT_SYNC_HELPERS = `
  const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
  const withSyncedViewport = (expectedWidth, expectedHeight, measure) => {
    const wantWide = expectedWidth >= 1024;
    const isSynced = () => window.innerWidth === expectedWidth && window.innerHeight === expectedHeight
      && (document.querySelector(".board-sidebar") !== null) === wantWide
      && (document.querySelector('[data-testid="mobile-drawer-trigger"]') !== null) === !wantWide;
    if (isSynced()) return measure();
    return new Promise((resolve, reject) => {
      let remaining = 24;
      const tick = () => {
        if (isSynced()) { try { resolve(measure()); } catch (err) { reject(err); } return; }
        if ((remaining -= 1) <= 0) { reject(new Error("viewport mode did not sync for width " + String(expectedWidth))); return; }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
  };
`;

async function readBeforeStopMetrics(page: Page, expectedWidth: number): Promise<z.infer<typeof BeforeStopSchema>> {
  const raw: unknown = await page.evaluate(`(() => {${SWEEP_VIEWPORT_SYNC_HELPERS}
    return withSyncedViewport(${String(expectedWidth)}, ${String(SWEEP_VIEWPORT_HEIGHT)}, () => {
      const header = document.querySelector('[data-testid="conversation-view"] header');
      const stopBtn = document.querySelector('[data-testid="stop-agent-button"]');
      if (!header || !stopBtn) throw new Error("missing conversation header or stop-agent-button");
      return { headerHeight: header.getBoundingClientRect().height, stopBtnBox: box(stopBtn) };
    });
  })()`);
  return BeforeStopSchema.parse(raw);
}

async function readSweepStopMetrics(page: Page, expectedWidth: number): Promise<SweepMetrics> {
  const raw: unknown = await page.evaluate(`(() => {${SWEEP_VIEWPORT_SYNC_HELPERS}
    return withSyncedViewport(${String(expectedWidth)}, ${String(SWEEP_VIEWPORT_HEIGHT)}, () => {
      const header = document.querySelector('[data-testid="conversation-view"] header');
      const view = document.querySelector(".conversation-view");
      const dialog = document.querySelector('[data-testid="stop-confirm-dialog"]');
      const cancel = document.querySelector('[data-testid="stop-cancel-button"]');
      const confirm = document.querySelector('[data-testid="stop-confirm-button"]');
      if (!header || !view || !dialog || !cancel || !confirm) throw new Error("missing stop header elements");
      const isClickable = (btn, b) => {
        if (btn.disabled || b.width <= 0 || b.height <= 0) return false;
        const [cx, cy] = [b.left + b.width / 2, b.top + b.height / 2];
        if (cx < 0 || cx > window.innerWidth || cy < 0 || cy > window.innerHeight) return false;
        const hit = document.elementFromPoint(cx, cy);
        return hit !== null && btn.contains(hit);
      };
      const [cancelBox, confirmBox] = [box(cancel), box(confirm)];
      return {
        headerHeight: header.getBoundingClientRect().height, viewBox: box(view), dialogBox: box(dialog),
        cancelBox, confirmBox, cancelClickable: isClickable(cancel, cancelBox), confirmClickable: isClickable(confirm, confirmBox),
      };
    });
  })()`);
  return SweepMetricsSchema.parse(raw);
}

const ScrollBoxSchema = z.object({ scrollHeight: z.number(), scrollTop: z.number(), clientHeight: z.number() });
const SendVisualSchema = z.object({ backgroundColor: z.string(), color: z.string(), cursor: z.string(), svgHtml: z.string() });

export async function readScrollBox(page: Page): Promise<z.infer<typeof ScrollBoxSchema>> {
  await settleFrames(page);
  return ScrollBoxSchema.parse(await page.evaluate(`(() => {
    const el = document.querySelector('[data-testid="conversation-scroll"]');
    if (!el) throw new Error("missing conversation-scroll");
    return { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop, clientHeight: el.clientHeight };
  })()`));
}

export async function readSendVisual(page: Page): Promise<z.infer<typeof SendVisualSchema>> {
  await settleFrames(page);
  return SendVisualSchema.parse(await page.evaluate(`(async () => {
    const active = (el) => el.getAnimations().filter((a) => a instanceof CSSTransition && a.playState !== "finished" && a.playState !== "idle");
    const flush = (el) => { const st = getComputedStyle(el); void st.backgroundColor; void st.color; };
    const getBtn = () => { const el = document.querySelector('[data-testid="composer-send-button"]'); if (!el) throw new Error("missing composer-send-button"); return el; };
    let btn = getBtn();
    flush(btn);
    for (let ts = active(btn); ts.length > 0; ts = active(btn)) { await Promise.allSettled(ts.map((a) => a.finished)); btn = getBtn(); flush(btn); }
    const s = getComputedStyle(btn);
    return { backgroundColor: s.backgroundColor, color: s.color, cursor: s.cursor, svgHtml: btn.querySelector("svg")?.innerHTML ?? "" };
  })()`));
}

export async function readDetailHeaderHeight(page: Page): Promise<number> {
  await settleFrames(page);
  return z.number().parse(await page.evaluate(`(() => {
    const header = document.querySelector('[data-testid="conversation-view"] header');
    if (!header) throw new Error("missing conversation header");
    return header.getBoundingClientRect().height;
  })()`));
}

export const ErrorClipMetricsSchema = z.object({
  rendered: z.string(), textBox: BoxSchema, errorElScrollWidth: z.number(), errorElClientWidth: z.number(),
  clippedAncestors: z.array(z.string()), outOfViewport: z.boolean(),
});

export const TerminalHeaderMetricsSchema = z.object({
  headerScrollWidth: z.number(), headerClientWidth: z.number(), htmlScrollWidth: z.number(), htmlClientWidth: z.number(),
  titleBox: BoxSchema, metaBox: BoxSchema, buttonBoxes: z.array(BoxSchema),
});

export async function readStopErrorClipMetrics(page: Page): Promise<z.infer<typeof ErrorClipMetricsSchema>> {
  const raw: unknown = await page.evaluate(`new Promise((resolve) => requestAnimationFrame(() => {
    const errEl = document.querySelector('[data-testid="stop-error"]');
    if (!errEl) throw new Error("missing stop-error");
    const range = document.createRange();
    range.selectNodeContents(errEl);
    const tr = range.getBoundingClientRect();
    const textBox = { left: tr.left, top: tr.top, right: tr.right, bottom: tr.bottom, width: tr.width, height: tr.height };
    const clippedAncestors = [];
    for (let el = errEl.parentElement; el && el !== document.documentElement; el = el.parentElement) {
      const st = getComputedStyle(el);
      if (st.overflowX === "visible" && st.overflowY === "visible") continue;
      const ar = el.getBoundingClientRect();
      if (tr.left < ar.left - 0.5 || tr.right > ar.right + 0.5 || tr.top < ar.top - 0.5 || tr.bottom > ar.bottom + 0.5) {
        clippedAncestors.push(el.className || el.tagName);
      }
    }
    const gen = (el, pseudo) => { const m = /^"([\\s\\S]*)"$/.exec(getComputedStyle(el, pseudo).content ?? ""); return m ? m[1] : ""; };
    const renderedText = (el) => {
      let out = gen(el, "::before");
      for (const c of el.childNodes) out += c.nodeType === 3 ? c.data : c.nodeType === 1 ? renderedText(c) : "";
      return out + gen(el, "::after");
    };
    const er = errEl.getBoundingClientRect();
    resolve({
      rendered: renderedText(errEl),
      textBox: tr.width > 0 ? textBox : { left: er.left, top: er.top, right: er.right, bottom: er.bottom, width: er.width, height: er.height },
      errorElScrollWidth: errEl.scrollWidth, errorElClientWidth: errEl.clientWidth, clippedAncestors,
      outOfViewport: tr.left < -0.5 || tr.right > window.innerWidth + 0.5 || tr.top < -0.5 || tr.bottom > window.innerHeight + 0.5,
    });
  }))`);
  return ErrorClipMetricsSchema.parse(raw);
}

export async function readTerminalHeaderMetrics(page: Page): Promise<z.infer<typeof TerminalHeaderMetricsSchema>> {
  const raw: unknown = await page.evaluate(`new Promise((resolve) => requestAnimationFrame(() => {
    const header = document.querySelector('[data-testid="terminal-screen-view"] header');
    const title = header?.querySelector("h2") ?? null;
    const meta = header?.querySelector('[data-testid="plain-terminal-header-meta"]') ?? null;
    if (!header || !title || !meta) throw new Error("missing plain terminal header elements");
    const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
    const buttons = [...header.querySelectorAll("button")].filter((btn) => {
      const r = btn.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(btn).visibility !== "hidden";
    });
    resolve({
      headerScrollWidth: header.scrollWidth, headerClientWidth: header.clientWidth,
      htmlScrollWidth: document.documentElement.scrollWidth, htmlClientWidth: document.documentElement.clientWidth,
      titleBox: box(title), metaBox: box(meta), buttonBoxes: buttons.map((btn) => box(btn)),
    });
  }))`);
  return TerminalHeaderMetricsSchema.parse(raw);
}

function pushUniqueFailure(failures: SweepFailure[], seen: Set<string>, width: number, reason: string): void {
  const key = `${String(width)}:${reason}`;
  if (!seen.has(key)) { seen.add(key); failures.push({ width, reason }); }
}

function recordOpenStopDialogFailures(
  failures: SweepFailure[], seen: Set<string>, width: number, beforeHeaderHeight: number, m: SweepMetrics,
): void {
  if (Math.abs(m.headerHeight - beforeHeaderHeight) > 1) {
    pushUniqueFailure(failures, seen, width, `header height ${beforeHeaderHeight.toFixed(1)}->${m.headerHeight.toFixed(1)}`);
  }
  const db = m.dialogBox;
  if (db.left < -0.5 || db.right > width + 0.5 || db.top < -0.5 || db.bottom > SWEEP_VIEWPORT_HEIGHT + 0.5) {
    pushUniqueFailure(failures, seen, width, `dialog out of viewport ${JSON.stringify(db)}`);
  }
  for (const [name, b, clickable] of [["cancel", m.cancelBox, m.cancelClickable], ["confirm", m.confirmBox, m.confirmClickable]] as const) {
    if (b.width <= 0 || b.height <= 0 || b.left < -0.5 || b.right > width + 0.5 || b.top < -0.5 || b.bottom > SWEEP_VIEWPORT_HEIGHT + 0.5) {
      pushUniqueFailure(failures, seen, width, `${name} button out of viewport ${JSON.stringify(b)}`);
    } else if (!clickable) {
      pushUniqueFailure(failures, seen, width, `${name} button obscured at center ${JSON.stringify(b)}`);
    }
    if (b.left < db.left - 0.5 || b.right > db.right + 0.5 || b.top < db.top - 0.5 || b.bottom > db.bottom + 0.5) {
      pushUniqueFailure(failures, seen, width, `${name} button outside dialog ${JSON.stringify(b)} vs ${JSON.stringify(db)}`);
    }
  }
}

async function runInteractiveStopCycle(page: Page, width: number, failures: SweepFailure[], seen: Set<string>): Promise<void> {
  const [stopBtn, dialog] = [page.getByTestId("stop-agent-button"), page.getByTestId("stop-confirm-dialog")];
  await page.setViewportSize({ width, height: SWEEP_VIEWPORT_HEIGHT });
  const before = await readBeforeStopMetrics(page, width);
  await stopBtn.click();
  await dialog.waitFor({ state: "visible" });
  const m = await readSweepStopMetrics(page, width);
  recordOpenStopDialogFailures(failures, seen, width, before.headerHeight, m);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await stopBtn.waitFor({ state: "visible" });
}

export async function collectStopSweepFailures(page: Page, widths: readonly number[]): Promise<readonly SweepFailure[]> {
  const failures: SweepFailure[] = [];
  const seen = new Set<string>();
  const beforeHeightByWidth = new Map<number, number>();
  const [stopBtn, dialog] = [page.getByTestId("stop-agent-button"), page.getByTestId("stop-confirm-dialog")];

  for (const width of widths) {
    await page.setViewportSize({ width, height: SWEEP_VIEWPORT_HEIGHT });
    const before = await readBeforeStopMetrics(page, width);
    beforeHeightByWidth.set(width, before.headerHeight);
    if (before.stopBtnBox.width <= 0 || before.stopBtnBox.height <= 0) {
      pushUniqueFailure(failures, seen, width, `stop button collapsed ${JSON.stringify(before.stopBtnBox)}`);
    }
  }

  await stopBtn.click();
  await dialog.waitFor({ state: "visible" });
  for (const width of widths) {
    await page.setViewportSize({ width, height: SWEEP_VIEWPORT_HEIGHT });
    const m = await readSweepStopMetrics(page, width);
    const beforeHeight = beforeHeightByWidth.get(width);
    if (beforeHeight === undefined) { pushUniqueFailure(failures, seen, width, "missing before-stop header height baseline"); continue; }
    recordOpenStopDialogFailures(failures, seen, width, beforeHeight, m);
  }
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await stopBtn.waitFor({ state: "visible" });

  for (const width of INTERACTIVE_SWEEP_WIDTHS) await runInteractiveStopCycle(page, width, failures, seen);
  return failures;
}
