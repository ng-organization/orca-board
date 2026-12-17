import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Browser, type Locator, type Page } from "playwright-core";
import { build as viteBuild } from "vite";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import {
  CHROMIUM_LAUNCH_ARGS,
  bootWithBoardClock,
  mintBoardPairingCode,
  resolveBoardBrowserExecutable,
} from "./board-browser-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";

// #323 3（行高口径按决定第 78、81、83 条更新）：按 1280×800 打开看板，展开项目卡并选中一项后左栏 aside.board-sidebar 里：
// 单行终端（普通终端行与无第二行说明的空着 AI 行）高度不超过 44px；带第二行活动说明或未知提示的 AI 行高度受控不超过 64px；
// 正文 body 的字号就是 --font-size-body，且不大于 13px。
const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const BOARD_DIR = resolve(REPO_ROOT, "apps/board");
const MAX_SINGLE_LINE_ROW_HEIGHT_PX = 44;
const MAX_TWO_LINE_ROW_HEIGHT_PX = 64;
const MAX_BODY_FONT_PX = 13;
const AI_ROW_COUNT = 6;
const PLAIN_ROW_COUNT = 2;
const tempDirs: string[] = [];

const EMPTY_SESSION_LOCATOR: SessionLocatorPort = {
  locate: () => Promise.resolve({ kind: "empty" }),
};

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function buildTerminals(workDir: string): readonly Record<string, unknown>[] {
  const createdMs = Date.parse("2026-12-09T09:00:00.000Z");
  const base = (address: string, name: string, offset: number): Record<string, unknown> => ({
    address, name, labels: {}, cwd: workDir, state: "live", created_ms: createdMs + offset,
    status_ms: createdMs + offset + 60_000, turn: 1, reported: true, title: "", pid: 300 + offset,
  });
  const ai = (address: string, name: string, offset: number, cmd: string, status: Record<string, unknown> | null): Record<string, unknown> => ({
    ...base(address, name, offset), argv: [cmd], status,
    foreground: { pid: 400 + offset, name: cmd, argv: [cmd], cwd: workDir },
  });
  return [
    ai("t1", "claude-working", 1, "claude", { state: "working", app: "claude-code", msg: "Running the board unit tests before asking for review" }),
    ai("t2", "agy-waiting", 2, "agy", { state: "blocked", kind: "permission", app: "antigravity", msg: "Approve deploy to staging" }),
    ai("t3", "claude-reply", 3, "claude", { state: "done", app: "claude-code", msg: "Patch ready for review" }),
    ai("t4", "codex-error", 4, "codex", { state: "error", app: "codex", msg: "Request failed, will retry" }),
    ai("t5", "claude-idle", 5, "claude", { state: "idle", app: "claude-code" }),
    { ...ai("t6", "claude-unreported", 6, "claude", null), reported: false, turn: 0, title: "Claude Code" },
    { ...base("t7", "dev-shell", 7), argv: ["zsh"], status: null, reported: false, turn: 0, title: "zsh work",
      foreground: { pid: 507, name: "/usr/bin/htop", argv: ["htop"], cwd: workDir } },
    { ...base("t8", "build-log", 8), argv: ["bash"], status: null, reported: false, turn: 0, title: "tail build.log",
      foreground: { pid: 508, name: "tail", argv: ["tail", "-f", "build.log"], cwd: workDir } },
  ];
}

function writeFakeHc(rootDir: string, workDir: string): string {
  const binPath = join(rootDir, "fake-hc-dense-rows");
  const script = [
    "#!/usr/bin/env node",
    `const terminals = ${JSON.stringify(buildTerminals(workDir))};`,
    "let framed = false, buf = Buffer.alloc(0), chSeq = 1;",
    "const sendFrame = (ch, k, p) => { const h = Buffer.alloc(9); h.writeUInt32LE(ch, 0); h.writeUInt8(k, 4); h.writeUInt32LE(p.length, 5); process.stdout.write(Buffer.concat([h, p])); };",
    "const send = (obj) => { const raw = JSON.stringify(obj); if (framed) sendFrame(0, 0, Buffer.from(raw, 'utf8')); else process.stdout.write(raw + '\\n'); };",
    "const onReq = ({ id, method, params }) => {",
    "  if (method === 'hello') { const f = params?.framed === true; process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { core: { id: 'local-core', name: 'local-host' }, framed: f, version: '0.1.23', generation: 1, features: ['framed', 'attach'], methods: ['hello', 'terminal.attach', 'terminal.list', 'terminal.read', 'events.subscribe', 'machine.list'] } }) + '\\n'); framed = f; return; }",
    "  if (method === 'events.subscribe') return send({ jsonrpc: '2.0', id, result: { seq: 1, terminals } });",
    "  if (method === 'terminal.list') return send({ jsonrpc: '2.0', id, result: { terminals, hidden_finished: 0, machines: [] } });",
    "  if (method === 'machine.list') return send({ jsonrpc: '2.0', id, result: { machines: [] } });",
    "  if (method === 'terminal.read') return send({ jsonrpc: '2.0', id, result: { text: 'DENSE_ROWS_SCREEN', complete: true, how: 'screen', why: null } });",
    "  if (method === 'terminal.attach') { const ch = chSeq++; send({ jsonrpc: '2.0', id, result: { channel: ch, resize_notifications: true, automatic_input: true, terminal: { ...terminals[6], cols: 80, rows: 24 } } }); sendFrame(ch, 0, Buffer.from('DENSE_ROWS_SCREEN\\r\\n', 'utf8')); }",
    "};",
    "process.stdin.on('data', (chunk) => {",
    "  buf = Buffer.concat([buf, chunk]);",
    "  while (!framed) { const nl = buf.indexOf(10); if (nl < 0) return; const s = buf.subarray(0, nl).toString('utf8').trim(); buf = buf.subarray(nl + 1); if (s) onReq(JSON.parse(s)); }",
    "  while (buf.length >= 9) { const n = buf.readUInt32LE(5); if (buf.length < 9 + n) return; const ch = buf.readUInt32LE(0), k = buf.readUInt8(4), p = buf.subarray(9, 9 + n); buf = buf.subarray(9 + n); if (ch === 0 && k === 0) onReq(JSON.parse(p.toString('utf8'))); else if (k === 2) sendFrame(ch, 2, Buffer.alloc(0)); }",
    "});",
  ].join("\n");
  writeFileSync(binPath, `${script}\n`, { encoding: "utf8", mode: 0o755 });
  chmodSync(binPath, 0o755);
  return binPath;
}

async function startDenseBoard(): Promise<RunningServer> {
  const rootDir = makeTempDir("orca-board-dense-rows-e2e-");
  const workDir = join(rootDir, "demo-repo");
  mkdirSync(workDir, { recursive: true });
  const distDir = join(rootDir, "board-dist");
  const fakeHcBin = writeFakeHc(rootDir, workDir);
  await viteBuild({ root: BOARD_DIR, logLevel: "silent", build: { outDir: distDir, emptyOutDir: true } });
  return bootWithBoardClock((now) => startServer({
    boardDistDir: distDir, now,
    configOptions: {
      env: {
        ORCA_HOME: join(rootDir, "orca-home"),
        ORCA_PORT: "0",
        ORCA_HC_BIN: fakeHcBin,
        HC_SESSION: "isolated-board-dense-rows-e2e-323",
        XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"),
        XDG_DATA_HOME: join(rootDir, "xdg-data"),
      },
    },
    sessionLocator: EMPTY_SESSION_LOCATOR,
  }));
}


interface RowHeight {
  readonly row: string;
  readonly height: number;
}

async function measureRows(sidebar: Locator, selector: string): Promise<RowHeight[]> {
  const rows = sidebar.locator(selector);
  const heights: RowHeight[] = [];
  for (let i = 0; i < (await rows.count()); i += 1) {
    const row = rows.nth(i);
    const box = await row.boundingBox();
    heights.push({ row: (await row.getAttribute("data-testid")) ?? `${selector}#${String(i)}`, height: box?.height ?? Number.NaN });
  }
  return heights;
}

async function expandPlainTerminals(sidebar: Locator): Promise<void> {
  const toggles = sidebar.locator('[data-testid^="plain-terminals-toggle-"]');
  for (let i = 0; i < (await toggles.count()); i += 1) {
    if ((await toggles.nth(i).getAttribute("aria-expanded")) !== "true") await toggles.nth(i).click();
  }
  await sidebar.locator('[data-testid^="plain-terminal-row-"]').first().waitFor({ state: "visible" });
}

const FontProbeSchema = z.object({ token: z.string(), tokenPx: z.number(), bodyPx: z.number() });

async function readBodyFont(page: Page): Promise<z.infer<typeof FontProbeSchema>> {
  const raw: unknown = await page.evaluate(`(() => {
    const token = getComputedStyle(document.documentElement).getPropertyValue("--font-size-body").trim();
    const probe = document.createElement("span");
    probe.style.fontSize = "var(--font-size-body)";
    document.documentElement.appendChild(probe);
    const tokenPx = Number.parseFloat(getComputedStyle(probe).fontSize);
    probe.remove();
    return { token, tokenPx, bodyPx: Number.parseFloat(getComputedStyle(document.body).fontSize) };
  })()`);
  return FontProbeSchema.parse(raw);
}

async function measureSidebar(page: Page): Promise<{ readonly ai: RowHeight[]; readonly plain: RowHeight[] }> {
  const sidebar = page.locator("aside.board-sidebar");
  await sidebar.waitFor({ state: "visible" });
  await expandPlainTerminals(sidebar);
  return {
    ai: await measureRows(sidebar, '[data-testid^="agent-row-"]'),
    plain: await measureRows(sidebar, '[data-testid^="plain-terminal-row-"]'),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

it("#323 3（决定第 78、81、83 条）1280×800 打开看板：单行终端高度 <= 44px、双行活动说明 AI 行高度 <= 64px；body 字号用 --font-size-body 且 <= 13px", async () => {
  const server = await startDenseBoard();
  let browser: Browser | null = null;
  try {
    const code = await mintBoardPairingCode(server);
    const executablePath = resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() });
    browser = await chromium.launch({ executablePath, headless: true, args: [...CHROMIUM_LAUNCH_ARGS] });
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "zh-CN" })).newPage();
    await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(code)}`);
    const list = page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first();
    await list.waitFor({ state: "visible" });
    const projectToggle = list.locator('[data-testid^="project-row-"] [aria-expanded="false"]').first();
    if ((await projectToggle.count()) > 0) await projectToggle.click();

    await list.getByRole("button", { name: "打开 claude-working 的对话" }).click();
    const withConversationOpen = await measureSidebar(page);
    await page.locator('aside.board-sidebar [data-testid^="plain-terminal-row-"] button.plain-terminal-row').first().click();
    await page.getByTestId("terminal-live-screen").filter({ hasText: "DENSE_ROWS_SCREEN" }).waitFor({ state: "visible" });
    const withTerminalOpen = await measureSidebar(page);
    const font = await readBodyFont(page);

    expect([withConversationOpen.ai.length, withConversationOpen.plain.length]).toEqual([AI_ROW_COUNT, PLAIN_ROW_COUNT]);
    const tooTallSingle = [withConversationOpen, withTerminalOpen]
      .flatMap((m) => [...m.plain, ...m.ai.filter((r) => r.row.endsWith("t5"))])
      .filter((r) => !(r.height <= MAX_SINGLE_LINE_ROW_HEIGHT_PX));
    const tooTallTwoLine = [withConversationOpen, withTerminalOpen]
      .flatMap((m) => m.ai)
      .filter((r) => !(r.height <= MAX_TWO_LINE_ROW_HEIGHT_PX));
    expect.soft(tooTallSingle, `单行高度应不超过 ${String(MAX_SINGLE_LINE_ROW_HEIGHT_PX)}px`).toEqual([]);
    expect.soft(tooTallTwoLine, `双行活动行高度应不超过 ${String(MAX_TWO_LINE_ROW_HEIGHT_PX)}px`).toEqual([]);
    expect.soft(font.token, "取值表里要有 --font-size-body").not.toBe("");
    expect.soft(font.bodyPx, "body 的字号应等于 --font-size-body").toBe(font.tokenPx);
    expect.soft(font.bodyPx, "body 字号应不大于 13px").toBeLessThanOrEqual(MAX_BODY_FONT_PX);
  } finally {
    if (browser !== null) await browser.close();
    await server.stop();
  }
});
