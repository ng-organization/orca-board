import { CHROMIUM_LAUNCH_ARGS, bootWithBoardClock, mintBoardPairingCode, resolveBoardBrowserExecutable } from "./board-browser-test-fixture.ts";
import { expandAllCollapsed } from "./board-terminal-tree-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import { z } from "zod";
import { chromium, type Browser, type Locator, type Page } from "playwright-core";
import react from "@vitejs/plugin-react";
import { build as viteBuild } from "vite";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

// #472 browser fixture: #461's "standard set" (liaison Q, dispatcher S, base B, groups g1/g2 with lead, worker,
// reviewer, verifier, and an unlabelled AI X under W1) built from herdr-core records in project alpha-repo, plus
// two more top-level AIs (claude, agy), one top-level plain terminal and a second project beta-repo with one AI.
// The board is opened by clicking `opener-ai` in the overview; then every collapsed place of the left column is
// opened and the mouse is parked. Everything is read from outside:
// - left column `aside.board-sidebar`, project block `[data-project-name]`, project row `[data-testid^="project-row-"]`;
// - a row is a `[role="treeitem"]` (terminal rows carry `data-terminal-id`); its own box stops at a nested treeitem;
// - a row's "name" is its own visible text node equal to the terminal name / project name, or holding the group
//   name (g1, g2) as a word; else its first own visible text (the "plain terminals (N)" toggle);
// - tree lines are drawn in #461's `.tree-guide` slots (the element and its ::before / ::after, or svg strokes inside).
export const ALPHA = "alpha-repo";
export const BETA = "beta-repo";
const OPENER = "opener-ai";
const BOARD_DIR = resolve(import.meta.dirname, "../../board");
const TOKENS_CSS = resolve(BOARD_DIR, "src/shared/tokens.css");
const PARKED_MOUSE = { x: 1_279, y: 799 } as const;
const NO_SESSIONS: SessionLocatorPort = { locate: () => Promise.resolve({ kind: "empty" }) };

interface LookTerminal {
  readonly address: string;
  readonly name: string;
  readonly kind: "claude" | "agy" | "shell";
  readonly project: typeof ALPHA | typeof BETA;
  readonly parent: string | null;
  readonly labels?: Readonly<Record<string, string>>;
}

const claude = (address: string, name: string, parent: string | null, labels: Readonly<Record<string, string>>): LookTerminal =>
  ({ address, name, kind: "claude", project: ALPHA, parent, labels });

const LOOK_TERMINALS: readonly LookTerminal[] = [
  claude("t2", "liaison-q", null, { role: "liaison" }),
  claude("t1", "dispatch-s", "t2", { role: "dispatcher", group: "dispatch" }),
  { address: "t20", name: "pipe-base", kind: "shell", project: ALPHA, parent: null, labels: { role: "base" } },
  claude("t11", "lead-1", "t20", { role: "lead", group: "g1" }),
  claude("t12", "worker-1", "t11", { role: "worker.simple", group: "g1" }),
  claude("t13", "review-1", "t11", { role: "reviewer", group: "g1" }),
  claude("t14", "verify-1", "t11", { role: "verifier", group: "g1" }),
  claude("t15", "lead-2", "t20", { role: "lead", group: "g2" }),
  claude("t16", "worker-2", "t15", { role: "worker.simple", group: "g2" }),
  claude("t17", "review-2", "t15", { role: "reviewer", group: "g2" }),
  claude("t18", "verify-2", "t15", { role: "verifier", group: "g2" }),
  claude("t19", "helper-x", "t12", {}),
  claude("t30", OPENER, null, {}),
  { address: "t31", name: "agy-solo", kind: "agy", project: ALPHA, parent: null },
  { address: "t32", name: "loose-tty", kind: "shell", project: ALPHA, parent: null },
  { address: "t40", name: "beta-ai", kind: "claude", project: BETA, parent: null },
];

/** Terminal id on the board (`m1:<address>`) -> name; base B is left out (it must not show). */
const NAMES_BY_ID: Readonly<Record<string, string>> = Object.fromEntries(
  LOOK_TERMINALS.filter((s) => s.labels?.["role"] !== "base").map((s) => [`m1:${s.address}`, s.name]),
);
export const AI_NAMES: ReadonlySet<string> = new Set(LOOK_TERMINALS.filter((s) => s.kind !== "shell").map((s) => s.name));
export const PLAIN_NAMES: ReadonlySet<string> = new Set(["loose-tty"]);
export const GROUP_NAMES = ["g1", "g2"] as const;

/** #461 issue, acceptance 1: layer of each row of the standard set (group rows by group name). */
export const STANDARD_LAYERS: Readonly<Record<string, number>> = {
  "liaison-q": 1, "dispatch-s": 2, g1: 3, g2: 3, "lead-1": 4, "lead-2": 4,
  "worker-1": 5, "review-1": 5, "verify-1": 5, "worker-2": 5, "review-2": 5, "verify-2": 5, "helper-x": 6,
};

function hcRecord(rootDir: string, spec: LookTerminal, index: number): Record<string, unknown> {
  const cwd = join(rootDir, spec.project);
  const created = Date.parse("2026-12-10T09:00:00.000Z") + index * 1_000;
  const program = { claude: "claude", agy: "antigravity", shell: "bash" }[spec.kind];
  const ai = spec.kind !== "shell";
  return {
    address: spec.address, name: spec.name, labels: spec.labels ?? {}, parent: spec.parent, cwd, state: "live", title: "",
    created_ms: created, status_ms: ai ? created + 60_000 : null, pid: 6_000 + index, argv: [program], turn: ai ? 1 : 0, reported: ai,
    status: ai ? { state: "idle", app: spec.kind === "agy" ? "antigravity" : "claude-code" } : null,
    foreground: { pid: 6_500 + index, name: program, argv: [program], cwd },
  };
}

// The fake core answers `hello` too, so the server does not wait out the handshake timeout.
const fakeHcSource = (records: readonly Record<string, unknown>[]): string => `#!/usr/bin/env node
import { createInterface } from "node:readline";
const terminals = ${JSON.stringify(records)};
const results = {
  hello: { core: { id: "tree-look-472-core", name: "tree-look-472-host" } },
  "events.subscribe": { seq: 1, terminals },
  "terminal.list": { terminals, hidden_finished: 0, machines: [] },
  "machine.list": { machines: [] },
  "terminal.read": { text: "TREE_LOOK_472_SCREEN", complete: true, how: "screen", why: null },
};
createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim() === "") return;
  const request = JSON.parse(line);
  if (request.method in results) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: results[request.method] }) + "\\n");
});
`;

async function startLookServer(rootDir: string): Promise<RunningServer> {
  for (const project of [ALPHA, BETA]) {
    mkdirSync(join(rootDir, project));
    execFileSync("git", ["init", "-q", join(rootDir, project)], { stdio: "ignore" });
  }
  const hcBin = join(rootDir, "fake-hc-tree-look-472");
  writeFileSync(hcBin, fakeHcSource(LOOK_TERMINALS.map((spec, index) => hcRecord(rootDir, spec, index))), "utf8");
  chmodSync(hcBin, 0o755);
  const distDir = join(rootDir, "dist");
  await viteBuild({ root: BOARD_DIR, plugins: [react()], logLevel: "silent", build: { outDir: distDir, emptyOutDir: true } });
  const env = {
    ORCA_HOME: join(rootDir, "home"), ORCA_PORT: "0", ORCA_HC_BIN: hcBin, HC_SESSION: "isolated-board-tree-look-e2e-472",
    XDG_RUNTIME_DIR: join(rootDir, "runtime"), XDG_DATA_HOME: join(rootDir, "data"),
  };
  return bootWithBoardClock((now) => startServer({ boardDistDir: distDir, configOptions: { env }, sessionLocator: NO_SESSIONS, now }));
}

async function openLookPage(browser: Browser, server: RunningServer): Promise<{ readonly page: Page; readonly sidebar: Locator }> {
  const code = await mintBoardPairingCode(server);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "zh-CN", colorScheme: "dark" });
  const page = await context.newPage();
  await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(code)}`);
  await page.getByTestId("project-list").first().waitFor({ state: "visible", timeout: 8_000 });
  await page.getByText(OPENER, { exact: true }).first().click();
  const sidebar = page.locator("aside.board-sidebar");
  await sidebar.waitFor({ state: "visible", timeout: 8_000 });
  await expandAllCollapsed(sidebar);
  for (const name of ["helper-x", "verify-2", "loose-tty", "beta-ai"]) {
    await sidebar.getByText(name, { exact: true }).first().waitFor({ state: "visible", timeout: 8_000 });
  }
  await page.mouse.move(PARKED_MOUSE.x, PARKED_MOUSE.y);
  return { page, sidebar };
}

/** Opens the board on the #472 scenario (zh-CN, dark color scheme, 1280x800), opens every collapsed place, parks the mouse. */
export async function withLookBoard(run: (board: { readonly page: Page; readonly sidebar: Locator }) => Promise<void>): Promise<void> {
  const rootDir = mkdtempSync(join(tmpdir(), "orca-board-tree-look-472-"));
  let server: RunningServer | null = null;
  let browser: Browser | null = null;
  try {
    server = await startLookServer(rootDir);
    browser = await chromium.launch({
      executablePath: resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() }), headless: true, args: [...CHROMIUM_LAUNCH_ARGS],
    });
    await run(await openLookPage(browser, server));
  } finally {
    if (browser !== null) await browser.close();
    if (server !== null) await server.stop();
    rmSync(rootDir, { recursive: true, force: true });
  }
}

/** Custom property names declared in apps/board/src/shared/tokens.css, and that file's text. */
export function readTokensCss(): { readonly text: string; readonly names: readonly string[] } {
  const text = readFileSync(TOKENS_CSS, "utf8");
  return { text, names: [...new Set([...text.matchAll(/(--[\w-]+)\s*:/gu)].map((m) => m[1] ?? ""))].filter((n) => n.length > 0) };
}

const NameSchema = z.object({ text: z.string(), left: z.number(), fontSize: z.number() });
const BoxSchema = z.object({ top: z.number(), bottom: z.number(), height: z.number() });
const LookRowSchema = BoxSchema.extend({
  id: z.string().nullable(), group: z.string().nullable(), level: z.number().nullable(), expandable: z.boolean(), name: NameSchema.nullable(),
});
const LookBlockSchema = z.object({ project: z.string(), head: BoxSchema.extend({ name: NameSchema.nullable() }).nullable(), rows: z.array(LookRowSchema) });
export type LookRow = z.infer<typeof LookRowSchema>;
export type LookBlock = z.infer<typeof LookBlockSchema>;

const READ_LOOK = `(arg) => {
  const aside = document.querySelector("aside.board-sidebar");
  if (aside === null) throw new Error("no left column");
  const rowOf = (el) => el.closest('[role="treeitem"]');
  const words = (text) => text.split(/[^A-Za-z0-9_.-]+/);
  const nameIn = (root, owner, want) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const host = node.parentElement;
      const text = node.data.trim();
      if (host === null || text === "" || rowOf(host) !== owner || getComputedStyle(host).visibility !== "visible") continue;
      if (want !== null && (want.exact !== undefined ? text !== want.exact : !words(text).includes(want.word))) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const box = range.getBoundingClientRect();
      if (box.width > 0 && box.height > 0) return { text, left: box.left, fontSize: Number.parseFloat(getComputedStyle(host).fontSize) };
    }
    return null;
  };
  const ownBox = (row) => {
    const r = row.getBoundingClientRect();
    const nested = row.querySelector('[role="treeitem"]');
    const bottom = nested === null ? r.bottom : nested.getBoundingClientRect().top;
    return { top: r.top, bottom, height: bottom - r.top };
  };
  return Array.from(aside.querySelectorAll("[data-project-name]")).map((block) => {
    const project = block.getAttribute("data-project-name") ?? "";
    const head = block.querySelector('[data-testid^="project-row-"]');
    const headOwner = head === null ? null : rowOf(head);
    const rows = Array.from(block.querySelectorAll('[role="treeitem"]')).filter((row) => row !== headOwner && ownBox(row).height > 0).map((row) => {
      const id = row.getAttribute("data-terminal-id");
      const named = id !== null && arg.names[id] !== undefined ? nameIn(row, row, { exact: arg.names[id] }) : null;
      const group = id === null ? (arg.groups.find((g) => nameIn(row, row, { word: g }) !== null) ?? null) : null;
      const name = named ?? (group !== null ? nameIn(row, row, { word: group }) : nameIn(row, row, null));
      const level = Number.parseInt(row.getAttribute("aria-level") ?? "", 10);
      return { id, group, level: Number.isInteger(level) ? level : null, expandable: row.hasAttribute("aria-expanded"), name, ...ownBox(row) };
    });
    const headBox = head === null ? null : head.getBoundingClientRect();
    return { project, head: head === null ? null : { top: headBox.top, bottom: headBox.bottom, height: headBox.height, name: nameIn(head, headOwner, { exact: project }) }, rows };
  });
}`;

/** Every project block of the left column (document order) with its project row and tree rows. */
export async function readTreeLook(page: Page): Promise<readonly LookBlock[]> {
  const arg = { names: NAMES_BY_ID, groups: GROUP_NAMES };
  return z.array(LookBlockSchema).parse(await page.evaluate(`(${READ_LOOK})(${JSON.stringify(arg)})`));
}

// Height-shaping declarations (height, min-height, line-height, ...) that apply to a row of the left column or to
// an own element covering at least half the row's height, written with a raw non-zero length instead of a token.
const READ_RAW_ROW_HEIGHTS = `() => {
  const PROPS = ["height", "min-height", "max-height", "line-height", "block-size", "min-block-size"];
  const RAW = /(?:^|[^\\w.-])([+-]?(?:\\d+\\.?\\d*|\\.\\d+))(px|rem|em|pt|pc|cm|mm|in|q|ch|ex|lh|rlh|vh|vw|svh|lvh|dvh|vmin|vmax)(?![\\w-])/gi;
  const withoutVars = (value) => { let out = value; for (let i = 0; i < 8; i += 1) out = out.replace(/var\\([^()]*\\)/g, ""); return out; };
  const hasRawLength = (value) => [...withoutVars(value).matchAll(RAW)].some((m) => Number.parseFloat(m[1]) !== 0);
  const rules = [];
  const collect = (list) => {
    for (const rule of Array.from(list)) {
      if (rule instanceof CSSStyleRule) rules.push(rule);
      else if (rule instanceof CSSMediaRule) { if (window.matchMedia(rule.media.mediaText).matches) collect(rule.cssRules); }
      else if (rule instanceof CSSSupportsRule) { if (CSS.supports(rule.conditionText)) collect(rule.cssRules); }
      else if (rule.cssRules !== undefined) collect(rule.cssRules);
    }
  };
  for (const sheet of Array.from(document.styleSheets)) collect(sheet.cssRules);
  const matches = (el, selector) => { try { return el.matches(selector); } catch { return false; } };
  const aside = document.querySelector("aside.board-sidebar");
  const found = new Set();
  for (const row of [...aside.querySelectorAll('[data-testid^="project-row-"]'), ...aside.querySelectorAll('[role="treeitem"]')]) {
    const owner = row.closest('[role="treeitem"]');
    const r = row.getBoundingClientRect();
    const nested = owner === row ? row.querySelector('[role="treeitem"]') : null;
    const height = (nested === null ? r.bottom : nested.getBoundingClientRect().top) - r.top;
    if (height <= 0) continue;
    const shaping = [row, ...row.querySelectorAll("*")].filter((el) => el.closest('[role="treeitem"]') === owner && el.getBoundingClientRect().height >= height / 2);
    for (const el of shaping) {
      for (const prop of PROPS) {
        const values = rules.filter((rule) => rule.style.getPropertyValue(prop) !== "" && matches(el, rule.selectorText)).map((rule) => [rule.selectorText, rule.style.getPropertyValue(prop)]);
        if (el.style.getPropertyValue(prop) !== "") values.push(["style attribute", el.style.getPropertyValue(prop)]);
        for (const [where, value] of values) if (hasRawLength(value)) found.add(prop + ": " + value + " (" + where + ")");
      }
    }
  }
  return [...found].sort();
}`;

/** Raw-length height declarations shaping rows of the left column (`prop: value (selector)`), sorted. */
export async function readRawRowHeights(page: Page): Promise<readonly string[]> {
  return z.array(z.string()).parse(await page.evaluate(`(${READ_RAW_ROW_HEIGHTS})()`));
}

const PaintSchema = z.object({ css: z.string(), rgba: z.tuple([z.number(), z.number(), z.number(), z.number()]) });
const GuideColorsSchema = z.object({ lines: z.array(PaintSchema), background: PaintSchema, tokens: z.array(z.object({ name: z.string(), css: z.string() })) });
export type Rgba = z.infer<typeof PaintSchema>["rgba"];

const READ_GUIDE_COLORS = `(tokenNames) => {
  const aside = document.querySelector("aside.board-sidebar");
  const clear = (c) => c === "" || c === "none" || c === "transparent" || /^rgba\\(.*,\\s*0\\)$/.test(c);
  const lines = new Set();
  const add = (c) => { if (!clear(c)) lines.add(c); };
  for (const slot of aside.querySelectorAll(".tree-guide")) {
    for (const pseudo of [null, "::before", "::after"]) {
      const s = getComputedStyle(slot, pseudo);
      if (pseudo !== null && (s.content === "none" || s.content === "normal" || s.display === "none")) continue;
      add(s.backgroundColor);
      for (const side of ["Top", "Right", "Bottom", "Left"]) {
        if (!["none", "hidden"].includes(s["border" + side + "Style"]) && Number.parseFloat(s["border" + side + "Width"]) > 0) add(s["border" + side + "Color"]);
      }
    }
    for (const shape of slot.querySelectorAll("svg *")) {
      const s = getComputedStyle(shape);
      if (Number.parseFloat(s.strokeWidth) > 0) add(s.stroke);
    }
  }
  let background = "";
  for (let el = aside; el !== null && background === ""; el = el.parentElement) {
    const c = getComputedStyle(el).backgroundColor;
    if (!clear(c)) background = c;
  }
  const probe = document.createElement("div");
  document.body.appendChild(probe);
  const tokens = [];
  for (const name of tokenNames) {
    probe.style.backgroundColor = "var(" + name + ")";
    const css = getComputedStyle(probe).backgroundColor;
    if (!clear(css)) tokens.push({ name, css });
    probe.style.backgroundColor = "";
  }
  probe.remove();
  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const rgba = (css) => {
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = "#000";
    ctx.fillStyle = css;
    ctx.fillRect(0, 0, 1, 1);
    const d = ctx.getImageData(0, 0, 1, 1).data;
    return [d[0], d[1], d[2], d[3] / 255];
  };
  return { lines: [...lines].map((css) => ({ css, rgba: rgba(css) })), background: { css: background, rgba: rgba(background) }, tokens };
}`;

/** Colors the tree lines are drawn with, the left column's background, and every color token as the browser resolves it. */
export async function readGuideColors(page: Page, tokenNames: readonly string[]): Promise<z.infer<typeof GuideColorsSchema>> {
  return GuideColorsSchema.parse(await page.evaluate(`(${READ_GUIDE_COLORS})(${JSON.stringify(tokenNames)})`));
}

function linearChannel(byte: number): number {
  const c = byte / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** WCAG 2.2 contrast ratio of `top` painted over the opaque `bottom`. */
export function contrastOver(top: Rgba, bottom: Rgba): number {
  const alpha = top[3];
  const mixed = [0, 1, 2].map((i) => (top[i] ?? 0) * alpha + (bottom[i] ?? 0) * (1 - alpha));
  const lum = (c: readonly number[]): number => 0.2126 * linearChannel(c[0] ?? 0) + 0.7152 * linearChannel(c[1] ?? 0) + 0.0722 * linearChannel(c[2] ?? 0);
  const [a, b] = [lum(mixed), lum(bottom)];
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}
