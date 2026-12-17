import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ConversationSessionIdSchema } from "@orca-board/contract";
import type { Page } from "playwright-core";
import { z } from "zod";
import { mintBoardPairingCode } from "./board-browser-test-fixture.ts";
import { settleFrames } from "./board-composer-test-fixture.ts";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import type { RunningServer } from "./index.ts";

interface ReviewSweepTerminal {
  readonly address: string;
  readonly name: string;
  readonly labels: Readonly<Record<string, string>>;
}

const SWEEP_TERMINALS: readonly ReviewSweepTerminal[] = [
  {
    address: "t_long",
    name: "long-worker-agent-name-for-header-sweep",
    labels: { role: "worker.backend", group: "orca-board-394" },
  },
  {
    address: "t_short",
    name: "ai",
    labels: {},
  },
];

export function writeReviewSweepFakeHc(rootDir: string, workDir: string): string {
  mkdirSync(workDir, { recursive: true });
  const now = Date.parse("2026-12-10T09:00:00.000Z");
  const terminals = SWEEP_TERMINALS.map((spec, idx) => ({
    address: spec.address,
    name: spec.name,
    labels: spec.labels,
    parent: null,
    argv: ["claude"],
    cwd: workDir,
    state: "live",
    created_ms: now + idx * 1_000,
    status_ms: now + 30_000,
    title: "",
    turn: 1,
    reported: true,
    pid: process.pid + idx + 1,
    status: { state: "working", app: "claude-code" },
    foreground: { pid: process.pid + idx + 1, name: "claude", argv: ["claude"], cwd: workDir },
  }));

  const binPath = join(rootDir, "fake-hc-review-sweep");
  const source = `#!/usr/bin/env node
import { createInterface } from "node:readline";
if (process.argv[2] !== "connect") process.exit(2);
const terminals = ${JSON.stringify(terminals)};
const answers = {
  hello: () => ({ core: { id: "local-core", name: "local-host" } }),
  "events.subscribe": () => ({ seq: 1, terminals }),
  "terminal.list": () => ({ terminals, hidden_finished: 0, machines: [] }),
  "machine.list": () => ({ machines: [] }),
  "terminal.read": () => ({ text: "SWEEP_SCREEN", complete: true, how: "screen", why: null }),
  "terminal.interrupt": () => ({ outcome: "stopped", key: "ctrl-c" }),
};
createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim() === "") return;
  const req = JSON.parse(line);
  const ans = answers[req.method];
  if (ans !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: ans() }) + "\\n");
});
`;
  writeFileSync(binPath, source, { encoding: "utf8", mode: 0o755 });
  chmodSync(binPath, 0o755);
  return binPath;
}

export function createSweepSessionLocator(convFile: string): SessionLocatorPort {
  writeFileSync(
    convFile,
    `${JSON.stringify({
      type: "assistant",
      timestamp: "2026-12-10T09:00:01.000Z",
      message: { content: [{ type: "text", text: "SWEEP_READY_LINE" }] },
    })}\n`,
    "utf8",
  );
  return {
    locate: () =>
      Promise.resolve({
        kind: "located",
        session: {
          provider: "claude_code",
          sessionId: ConversationSessionIdSchema.parse("sess-review-sweep"),
          filePath: convFile,
          fullFilePath: null,
          fileExists: true,
        },
      }),
  };
}

const BoxSchema = z.object({ left: z.number(), top: z.number(), right: z.number(), bottom: z.number(), width: z.number(), height: z.number() });
const SweepMetricsSchema = z.object({
  headerHeight: z.number(),
  viewBox: BoxSchema,
  dialogBox: BoxSchema,
  cancelBox: BoxSchema,
  confirmBox: BoxSchema,
});

export interface SweepFailure {
  readonly width: number;
  readonly reason: string;
}

export async function mintBoardLoginCode(server: RunningServer): Promise<string> {
  return mintBoardPairingCode(server);
}

const BeforeStopSchema = z.object({
  headerHeight: z.number(),
  stopBtnBox: BoxSchema,
});

async function readBeforeStopMetrics(page: Page): Promise<z.infer<typeof BeforeStopSchema>> {
  const raw: unknown = await page.evaluate(`new Promise((resolve) => requestAnimationFrame(() => {
    const header = document.querySelector('[data-testid="conversation-view"] header');
    const stopBtn = document.querySelector('[data-testid="stop-agent-button"]');
    if (!header || !stopBtn) throw new Error("missing conversation header or stop-agent-button");
    const sr = stopBtn.getBoundingClientRect();
    resolve({
      headerHeight: header.getBoundingClientRect().height,
      stopBtnBox: { left: sr.left, top: sr.top, right: sr.right, bottom: sr.bottom, width: sr.width, height: sr.height },
    });
  }))`);
  return BeforeStopSchema.parse(raw);
}

async function readSweepStopMetrics(page: Page): Promise<z.infer<typeof SweepMetricsSchema>> {
  const raw: unknown = await page.evaluate(`new Promise((resolve) => requestAnimationFrame(() => {
    const header = document.querySelector('[data-testid="conversation-view"] header');
    const view = document.querySelector(".conversation-view");
    const dialog = document.querySelector('[data-testid="stop-confirm-dialog"]');
    const cancel = document.querySelector('[data-testid="stop-cancel-button"]');
    const confirm = document.querySelector('[data-testid="stop-confirm-button"]');
    if (!header || !view || !dialog || !cancel || !confirm) throw new Error("missing stop header elements");
    const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
    resolve({
      headerHeight: header.getBoundingClientRect().height,
      viewBox: box(view),
      dialogBox: box(dialog),
      cancelBox: box(cancel),
      confirmBox: box(confirm),
    });
  }))`);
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
  return SendVisualSchema.parse(await page.evaluate(`(() => {
    const btn = document.querySelector('[data-testid="composer-send-button"]');
    if (!btn) throw new Error("missing composer-send-button");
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
  rendered: z.string(),
  textBox: BoxSchema,
  errorElScrollWidth: z.number(),
  errorElClientWidth: z.number(),
  clippedAncestors: z.array(z.string()),
  outOfViewport: z.boolean(),
});

export const TerminalHeaderMetricsSchema = z.object({
  flexWrap: z.string(),
  headerScrollWidth: z.number(),
  headerClientWidth: z.number(),
  htmlScrollWidth: z.number(),
  htmlClientWidth: z.number(),
  titleBox: BoxSchema,
  readonlyBox: BoxSchema,
  dimensionsBox: BoxSchema,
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
    const gen = (el, pseudo) => {
      const m = /^"([\\s\\S]*)"$/.exec(getComputedStyle(el, pseudo).content ?? "");
      return m ? m[1] : "";
    };
    const renderedText = (el) => {
      let out = gen(el, "::before");
      for (const c of el.childNodes) out += c.nodeType === 3 ? c.data : c.nodeType === 1 ? renderedText(c) : "";
      return out + gen(el, "::after");
    };
    const er = errEl.getBoundingClientRect();
    resolve({
      rendered: renderedText(errEl),
      textBox: tr.width > 0 ? textBox : { left: er.left, top: er.top, right: er.right, bottom: er.bottom, width: er.width, height: er.height },
      errorElScrollWidth: errEl.scrollWidth,
      errorElClientWidth: errEl.clientWidth,
      clippedAncestors,
      outOfViewport: tr.left < -0.5 || tr.right > window.innerWidth + 0.5 || tr.top < -0.5 || tr.bottom > window.innerHeight + 0.5,
    });
  }))`);
  return ErrorClipMetricsSchema.parse(raw);
}

export async function readTerminalHeaderMetrics(page: Page): Promise<z.infer<typeof TerminalHeaderMetricsSchema>> {
  const raw: unknown = await page.evaluate(`new Promise((resolve) => requestAnimationFrame(() => {
    const header = document.querySelector("header.detail-header");
    const title = header?.querySelector("h2.detail-title") ?? null;
    const ro = header?.querySelector(".readonly-pill") ?? null;
    const dim = header?.querySelector(".terminal-dimensions") ?? null;
    if (!header || !title || !ro || !dim) throw new Error("missing plain terminal header elements");
    const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
    resolve({
      flexWrap: getComputedStyle(header).flexWrap,
      headerScrollWidth: header.scrollWidth,
      headerClientWidth: header.clientWidth,
      htmlScrollWidth: document.documentElement.scrollWidth,
      htmlClientWidth: document.documentElement.clientWidth,
      titleBox: box(title),
      readonlyBox: box(ro),
      dimensionsBox: box(dim),
    });
  }))`);
  return TerminalHeaderMetricsSchema.parse(raw);
}

export async function collectStopSweepFailures(
  page: Page,
  widths: readonly number[],
): Promise<readonly SweepFailure[]> {
  const failures: SweepFailure[] = [];
  const stopBtn = page.getByTestId("stop-agent-button");
  const dialog = page.getByTestId("stop-confirm-dialog");
  for (const width of widths) {
    await page.setViewportSize({ width, height: 844 });
    const before = await readBeforeStopMetrics(page);
    await stopBtn.click();
    await dialog.waitFor({ state: "visible" });
    const m = await readSweepStopMetrics(page);
    if (Math.abs(m.headerHeight - before.headerHeight) > 1) {
      failures.push({ width, reason: `header height ${before.headerHeight.toFixed(1)}->${m.headerHeight.toFixed(1)}` });
    }
    const db = m.dialogBox;
    const vb = m.viewBox;
    if (db.left < -0.5 || db.right > width + 0.5 || db.top < -0.5 || db.bottom > 844 + 0.5) {
      failures.push({ width, reason: `popover out of viewport ${JSON.stringify(db)}` });
    }
    if (db.left < vb.left - 0.5 || db.right > vb.right + 0.5) {
      failures.push({ width, reason: `popover clipped by .conversation-view ${JSON.stringify(db)} vs ${JSON.stringify(vb)}` });
    }
    const cx = before.stopBtnBox.left + before.stopBtnBox.width / 2;
    const cy = before.stopBtnBox.top + before.stopBtnBox.height / 2;
    if (cx < db.left - 0.5 || cx > db.right + 0.5 || cy < db.top - 0.5 || cy > db.bottom + 0.5) {
      failures.push({ width, reason: `popover does not cover stop center (${cx.toFixed(1)}, ${cy.toFixed(1)})` });
    }
    for (const [name, b] of [["cancel", m.cancelBox], ["confirm", m.confirmBox]] as const) {
      if (b.width <= 0 || b.height <= 0 || b.left < -0.5 || b.right > width + 0.5 || b.bottom > 844 + 0.5) {
        failures.push({ width, reason: `${name} button out of viewport ${JSON.stringify(b)}` });
      }
    }
    await page.keyboard.press("Escape");
    await stopBtn.waitFor({ state: "visible" });
  }
  return failures;
}
