// 左栏两行摆法的浏览器夹具：真后台 + 假 herdr-core（几台机器、一个项目），以及从页面外面量一行的办法。
// 后台环境里 HOME 和各 XDG 目录都指到临时目录，ORCA_TAILSCALE_BIN 指到临时目录里的假命令：不碰本机真的主目录和 Tailscale。
// 一行 = [role="treeitem"]；行里看得见的字按「中心高度差不到 8px 算同一行」分行，不认组件类名。
// 名字和文案由测试文件给（中文只写在词典和测试文件里）。
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveRemoteProjectId, type ProjectSummary } from "@orca-board/contract";
import type { Page } from "playwright-core";
import { onTestFailed } from "vitest";
import { z } from "zod";
import type { HerdrStatus } from "./adapters/herdr-types.ts";
import {
  bootWithBoardClock, bootWithDistCleanup, createScopedBoardContexts, getSharedBoardBrowser, mintBoardPairingCode, resolvePrebuiltBoardDist,
} from "./board-browser-test-fixture.ts";
import { setSafeAreaInsets } from "./board-u15-test-fixture.ts";
import { startServer, type RunningServer, type StartServerOptions } from "./index.ts";
import { startFakeHerdrServer, type FakeHerdrMachineSpec, type FakeHerdrTerminalSpec } from "./testing/fake-herdr-server.ts";

const NOW_MS = Date.UTC(2026, 11, 21, 12, 0, 0);
const MINUTE_MS = 60_000;
/** 每个时刻多退 20 秒，相对时间在页面开着的几十秒里不会跳到下一分钟。 */
const SETTLE_MS = 20_000;
const SAFE_TOP_PX = 47;
const SAFE_BOTTOM_PX = 34;
const REMOTE = "github.com/acme/demo-repo";
/** 比系统能给的最大进程号还大：后台按进程号查 ps 时，不会撞上本机真在跑的 AI、读到它的账号目录。 */
const FAKE_PID_BASE = 9_000_000;
/** Bounds only the printing: a page that stopped answering must not swallow the other lines. */
const PRINT_READ_LIMIT_MS = 3_000;

export interface SceneTerminal {
  readonly at: string;
  readonly name: string;
  readonly state: "idle" | "working" | "done" | "approval" | "unreported" | "shell";
  /** 最近一次动静是多少分钟前。 */
  readonly ago: number;
  readonly role?: string;
  readonly group?: string;
  readonly parent?: string;
  readonly msg?: string;
}

function statusOf(t: SceneTerminal): HerdrStatus | null {
  const app = "claude-code";
  const said = t.msg === undefined ? {} : { msg: t.msg };
  switch (t.state) {
    case "shell":
    case "unreported":
      return null;
    case "approval":
      return { state: "blocked", kind: "permission", app, ...said };
    case "idle":
    case "working":
    case "done":
      return { state: t.state, app, ...said };
  }
}

function toSpec(t: SceneTerminal, index: number, cwd: string): FakeHerdrTerminalSpec {
  const status = statusOf(t);
  const program = t.state === "shell" ? "bash" : "claude";
  return {
    address: t.at, name: `term-${String(index)}`, parent: t.parent ?? null, cwd, status, argv: [program],
    labels: {
      "orca.name": t.name,
      ...(t.role !== undefined ? { role: t.role } : {}),
      ...(t.group !== undefined ? { group: t.group } : {}),
    },
    createdMs: NOW_MS - 600 * MINUTE_MS + index, statusMs: NOW_MS - t.ago * MINUTE_MS - SETTLE_MS,
    turn: status === null ? 0 : 1, reported: status !== null, pid: FAKE_PID_BASE + index, screen: "COMPACT_ROWS_SCREEN",
    foreground: { pid: FAKE_PID_BASE + 1_000 + index, name: program, argv: [program], cwd },
  };
}

function projectResolver(): NonNullable<StartServerOptions["projectResolver"]> {
  const id = deriveRemoteProjectId(`https://${REMOTE}.git`);
  if (id === null) throw new Error("expected a valid remote project id");
  const project: ProjectSummary = { kind: "remote_repo", id, machineCode: null, name: "demo-repo" };
  return {
    resolveProject: () => Promise.resolve(project),
    lookupRemoteRepo: (asked) => Promise.resolve(asked === id ? REMOTE : null),
    clearCache: () => undefined,
  };
}

function writeFakeTailscale(root: string): string {
  const bin = join(root, "fake-tailscale");
  writeFileSync(bin, '#!/bin/sh\necho \'{"BackendState":"Stopped"}\'\n', { encoding: "utf8", mode: 0o755 });
  return bin;
}

// Recorded on every page, printed only when something failed. Times are ms since navigation start.
// taps = what each touch / click landed on (and menus coming and going); marks = how far opening the home list got.
// In a target name like id#2 the number tells nodes apart: a new number for the same test id means the element was replaced.
// Menus are noted so one redrawn under a tap shows. The event stream is read from a copy, only until the first list arrives.
const PAGE_WATCH = `(() => {
  const scene = window.__scene = { marks: {}, taps: [] };
  const now = () => Math.round(performance.now());
  const mark = (name) => { scene.marks[name] ??= now(); };
  const serials = new WeakMap();
  let lastSerial = 0;
  const nameOf = (el) => {
    const node = el?.closest?.("[data-testid]");
    if (!node) return el?.tagName ?? "nothing";
    if (!serials.has(node)) serials.set(node, ++lastSerial);
    return node.getAttribute("data-testid") + "#" + serials.get(node);
  };
  for (const type of ["touchstart", "touchend", "click"]) {
    document.addEventListener(type, (e) => {
      const at = e.touches?.[0] ?? e.changedTouches?.[0] ?? e;
      const hit = nameOf(document.elementFromPoint(at.clientX, at.clientY));
      scene.taps.push(now() + " " + type + " " + nameOf(e.target) + " at " + Math.round(at.clientX) + "," + Math.round(at.clientY) + " connected=" + e.target.isConnected + " hit=" + hit);
    }, true);
  }
  new MutationObserver((records) => {
    for (const record of records) {
      for (const [verb, nodes] of [["added", record.addedNodes], ["removed", record.removedNodes]]) {
        for (const node of nodes) {
          if (!(node instanceof Element)) continue;
          const menus = [node, ...node.querySelectorAll('[role^="menu"]')].filter((el) => el.matches('[role^="menu"]'));
          for (const el of menus) scene.taps.push(now() + " " + verb + " " + nameOf(el));
        }
      }
    }
  }).observe(document, { subtree: true, childList: true });
  document.addEventListener("DOMContentLoaded", () => mark("domReady"));
  window.addEventListener("load", () => mark("loaded"));
  const rows = new MutationObserver(() => {
    if (!document.querySelector('[data-testid^="project-row-"]')?.checkVisibility()) return;
    mark("projectRowShown");
    rows.disconnect();
  });
  rows.observe(document, { subtree: true, childList: true, attributes: true });
  const readUntilList = async (body) => {
    const reader = body.pipeThrough(new TextDecoderStream()).getReader();
    let seen = "";
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      seen += part.value;
      if (seen.includes('"snapshot"')) { mark("listReceived"); break; }
    }
    await reader.cancel();
  };
  const original = window.fetch;
  window.fetch = async (...args) => {
    const url = String(args[0]?.url ?? args[0]);
    const step = url.includes("/pairing/exchange") ? "pairing" : /\\/api\\/events(\\?|$)/.test(url) ? "events" : null;
    if (step !== null) mark(step + "Asked");
    const response = await original(...args);
    if (step !== null) mark(step + "Answered");
    if (step === "events" && response.body !== null) readUntilList(response.clone().body).catch((error) => { scene.taps.push("event stream copy: " + error); });
    return response;
  };
})()`;

/** Keeps the pin requests and answers of one page; returns the lines. */
function watchPinCalls(page: Page): readonly string[] {
  const lines: string[] = [];
  const opened = Date.now();
  const note = (text: string): void => { lines.push(`${String(Date.now() - opened)} ${text}`); };
  const isPin = (url: string): boolean => new URL(url).pathname.endsWith("/pin");
  page.on("request", (r) => { if (isPin(r.url())) note(`pin request ${r.postData() ?? ""}`); });
  page.on("requestfailed", (r) => { if (isPin(r.url())) note(`pin request failed ${r.failure()?.errorText ?? ""}`); });
  page.on("response", (r) => {
    if (!isPin(r.url())) return;
    r.text().then(
      (body) => { note(`pin answer ${String(r.status())} ${body}`); },
      (error: unknown) => { note(`pin answer ${String(r.status())}, body unreadable: ${String(error)}`); },
    );
  });
  return lines;
}

async function readForPrint(read: Promise<string>): Promise<string> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<string>((resolve) => {
    timer = setTimeout(() => { resolve(`unreadable: no answer in ${String(PRINT_READ_LIMIT_MS)} ms`); }, PRINT_READ_LIMIT_MS);
  });
  try {
    return await Promise.race([read.catch((error: unknown) => `unreadable: ${String(error)}`), late]);
  } finally {
    clearTimeout(timer);
  }
}

const ROWS_NOW = `JSON.stringify([...document.querySelectorAll('[data-testid^="project-row-"]')].map((el) => { const box = el.getBoundingClientRect(), css = getComputedStyle(el); return el.getAttribute("data-testid") + " " + box.width + "x" + box.height + " visibility=" + css.visibility + " display=" + css.display + " checkVisibility=" + el.checkVisibility(); }))`;

async function printScene(page: Page, pinCalls: readonly string[]): Promise<void> {
  const [inPage, alerts, rows] = await Promise.all([
    readForPrint(page.evaluate("JSON.stringify(window.__scene, null, 1)").then(String)),
    readForPrint(page.locator('[role="alert"], [data-testid="offline-notice"]').allInnerTexts().then((texts) => JSON.stringify(texts))),
    readForPrint(page.evaluate(ROWS_NOW).then(String)),
  ]);
  process.stderr.write(["===== compact board scene", inPage, ...pinCalls, `alerts ${alerts}`, `project rows ${rows}`, `url ${page.url().replace(/code=[^&]*/, "code=…")}`, "=====", ""].join("\n"));
}

export interface CompactBoard {
  /** 登录后的手机看板（手指、安全区 47/34px），停在首页列表。 */
  readonly openPhone: (viewport: { readonly width: number; readonly height: number }) => Promise<Page>;
  /** 登录后的电脑看板（1280×800、鼠标）。 */
  readonly openDesktop: () => Promise<Page>;
  readonly stop: () => Promise<void>;
}

async function startBoardServer(root: string, hcBin: string): Promise<RunningServer> {
  // 后台的主目录单独建在 root 外面，用完留着：收尾只删 root，任何时候都不删主目录。
  const home = mkdtempSync(join(tmpdir(), "iso-home-"));
  const env = {
    HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_STATE_HOME: join(home, ".local", "state"), XDG_CACHE_HOME: join(home, ".cache"),
    ORCA_HOME: join(root, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: hcBin, HC_SESSION: "isolated-board-compact-rows",
    ORCA_TAILSCALE_BIN: writeFakeTailscale(root), XDG_RUNTIME_DIR: join(root, "xdg-rt"), XDG_DATA_HOME: join(root, "xdg-data"),
  };
  return bootWithDistCleanup(await resolvePrebuiltBoardDist(), (boardDistDir) =>
    bootWithBoardClock((now) => startServer({
      boardDistDir, now, configOptions: { env, homeDir: home }, projectResolver: projectResolver(),
      sessionLocator: { locate: () => Promise.resolve({ kind: "empty" }) },
    }), () => new Date(NOW_MS)));
}

/** 起一次后台，几条测试共用；用完调 stop。 */
export async function bootCompactBoard(terminals: readonly SceneTerminal[], machines: readonly FakeHerdrMachineSpec[]): Promise<CompactBoard> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-board-compact-rows-")));
  const cwd = join(root, "demo-repo");
  mkdirSync(cwd, { recursive: true });
  const core = await startFakeHerdrServer({
    coreInfo: { id: "local-core", name: "local-host" }, framed: true, machines, stripAttachMachinePrefix: true, emitLabelsOnWrite: true,
    terminals: terminals.map((t, index) => toSpec(t, index, cwd)),
  });
  const server = await startBoardServer(root, core.hcBin);
  const contexts = createScopedBoardContexts(await getSharedBoardBrowser());
  const open = async (viewport: { readonly width: number; readonly height: number }, hasTouch: boolean): Promise<Page> => {
    const context = await contexts.newContext({ viewport, hasTouch, locale: "zh-CN" });
    await context.addInitScript(PAGE_WATCH);
    const page = await context.newPage();
    // A failed test prints taps, pin calls, alerts and how long opening took, however it failed (also a timeout).
    const pinCalls = watchPinCalls(page);
    onTestFailed(() => printScene(page, pinCalls));
    await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(await mintBoardPairingCode(server))}`);
    await page.locator('[data-testid^="project-row-"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
    if (hasTouch) await setSafeAreaInsets(page, SAFE_TOP_PX, SAFE_BOTTOM_PX);
    return page;
  };
  return {
    openPhone: (viewport) => open(viewport, true),
    openDesktop: () => open({ width: 1280, height: 800 }, false),
    stop: async () => {
      await contexts.closeAll();
      await server.stop();
      await core.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const TextSchema = z.object({
  text: z.string(), line: z.number(), lastLine: z.number(), left: z.number(), right: z.number(), shownWidth: z.number(), cut: z.boolean(), tip: z.string(),
});
const RowSchema = z.object({
  id: z.string().nullable(), level: z.number(), label: z.string(), top: z.number(), height: z.number(), fullyShown: z.boolean(), fits: z.boolean(),
  listBottom: z.number(), written: z.string(), lines: z.number(), texts: z.array(TextSchema), dotLine: z.number(), familyLine: z.number(), pinLine: z.number(),
  tips: z.string(), openHeight: z.number(), buttons: z.array(z.object({ label: z.string(), visible: z.boolean() })),
});
export type RowText = z.infer<typeof TextSchema>;
export type TreeRow = z.infer<typeof RowSchema>;

// 分行看的是行自己的排版，只按行以内的裁剪算，不受列表滚到哪影响。
// line 从 1 起；图标不在任何一行字上时为 0。cut = 字没显示全；tip = 这段字自己到整行为止各层的 title / aria-label。
const READ_ROWS = `((selector) => {
  const scope = [...document.querySelectorAll(selector)].find((el) => el.checkVisibility());
  if (scope === undefined) return [];
  const seen = (el) => el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  const clip = (from, rect) => {
    const r = { l: Math.max(rect.left, 0), r: Math.min(rect.right, innerWidth), t: Math.max(rect.top, 0), b: Math.min(rect.bottom, innerHeight) };
    for (let a = from; a !== null && a !== document.documentElement; a = a.parentElement) {
      const s = getComputedStyle(a), b = a.getBoundingClientRect();
      if (s.overflowX !== "visible") { r.l = Math.max(r.l, b.left); r.r = Math.min(r.r, b.right); }
      if (s.overflowY !== "visible") { r.t = Math.max(r.t, b.top); r.b = Math.min(r.b, b.bottom); }
    }
    return { height: Math.max(0, r.b - r.t), bottom: r.b };
  };
  const textsOf = (row) => {
    const out = [];
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const host = node.parentElement;
      if (node.data.trim() === "" || !seen(host)) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const full = range.getBoundingClientRect();
      const mids = [...range.getClientRects()].filter((r) => r.width >= 2 && r.height >= 2).map((r) => (r.top + r.bottom) / 2);
      let shown = { l: full.left, r: full.right };
      for (let a = host; a !== row.parentElement; a = a.parentElement) {
        const b = a.getBoundingClientRect();
        if (getComputedStyle(a).overflowX !== "visible") shown = { l: Math.max(shown.l, b.left), r: Math.min(shown.r, b.right) };
      }
      if (mids.length === 0 || shown.r - shown.l < 2) continue;
      const tips = [];
      for (let a = host; a !== row.parentElement; a = a.parentElement) tips.push(a.getAttribute("title") ?? "", a.getAttribute("aria-label") ?? "");
      out.push({ text: node.data.trim(), mids, left: shown.l, right: shown.r, shownWidth: shown.r - shown.l, cut: full.width > shown.r - shown.l + 1, tip: tips.join(" | ") });
    }
    return out;
  };
  return [...scope.querySelectorAll('[role="treeitem"]')].filter((row) => row.checkVisibility()).map((row) => {
    const box = row.getBoundingClientRect(), found = textsOf(row), bands = [];
    for (const mid of found.flatMap((t) => t.mids).sort((a, b) => a - b)) if (bands.length === 0 || mid - bands.at(-1) >= 8) bands.push(mid);
    const lineAt = (y) => bands.findIndex((band) => Math.abs(band - y) < 9) + 1;
    const lineOf = (pick) => {
      const el = [...row.querySelectorAll(pick)].find(seen);
      if (el === undefined) return 0;
      const r = el.getBoundingClientRect();
      return lineAt((r.top + r.bottom) / 2);
    };
    const open = row.querySelector('[data-testid^="agent-open-"], button.plain-terminal-row');
    return {
      id: row.getAttribute("data-terminal-id"), level: Number(row.getAttribute("aria-level")), label: row.getAttribute("aria-label") ?? "",
      top: box.top, height: box.height, listBottom: clip(row.parentElement, { left: 0, right: innerWidth, top: 0, bottom: innerHeight }).bottom,
      written: [...row.querySelectorAll("*")].flatMap((el) => [...el.childNodes]).filter((n) => n.nodeType === 3 && n.data.trim() !== "").map((n) => n.data.trim()).join(" · "),
      fullyShown: clip(row.parentElement, box).height >= box.height - 0.5,
      fits: row.scrollWidth <= row.clientWidth && box.left >= -0.5 && box.right <= innerWidth + 0.5, lines: bands.length,
      texts: found.map(({ mids, ...t }) => ({ ...t, line: lineAt(mids[0]), lastLine: lineAt(mids.at(-1)) })),
      dotLine: lineOf("[data-status-dot]"), familyLine: lineOf('svg[class*="text-family-"]'), pinLine: lineOf(":not(button) > [data-pin-icon]"),
      tips: [row, ...row.querySelectorAll("*")].flatMap((el) => [el.getAttribute("title") ?? "", el.getAttribute("aria-label") ?? ""]).join(" | "),
      openHeight: open === null ? 0 : open.getBoundingClientRect().height,
      buttons: [...row.querySelectorAll("button")].filter((b) => b !== open && !b.matches("[data-status-dot]"))
        .map((b) => ({ label: [b.getAttribute("aria-label"), b.title, b.textContent].join(" "), visible: seen(b) })),
    };
  });
})`;

/** 读 `selector` 里第一个看得见的列表的每一行（含工作组、收起的普通终端这类没有终端号的行）。 */
export async function readTreeRows(page: Page, selector: string): Promise<readonly TreeRow[]> {
  const raw: unknown = await page.evaluate(`${READ_ROWS}(${JSON.stringify(selector)})`);
  return z.array(RowSchema).parse(raw);
}

/** 手机：用手指把首页列表里收起的项目点开。 */
export async function expandHomeWithFinger(page: Page): Promise<void> {
  const collapsed = page.locator('[data-testid="project-list"] [data-testid^="project-row-"] [aria-expanded="false"]');
  while ((await collapsed.count()) > 0) await collapsed.first().tap();
}
