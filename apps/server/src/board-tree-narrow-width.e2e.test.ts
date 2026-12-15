import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CONTRACT_VERSION, CONTRACT_VERSION_HEADER, parseJson } from "@orca-board/contract";
import react from "@vitejs/plugin-react";
import { chromium, type Browser, type Page } from "playwright-core";
import { build as viteBuild } from "vite";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import { CHROMIUM_LAUNCH_ARGS, resolveBoardBrowserExecutable } from "./board-browser-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";

// #352 acceptance criterion 3 (updated for #472: sidebar rows are single-line
// >=34px / <=44px and no longer render group tags, while detail views still
// display both role and group): in zh-CN and en, at 300px and 360px sidebar
// widths, verify the single-line yield order (status unclipped -> name >= 48px
// or full -> role tag shrinks with ellipsis then hides while keeping tooltip,
// aria-label, and detail view labels -> no mark-read button), continuous guide
// lines, and single-line row height <= 44px.
const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const BOARD_DIR = resolve(REPO_ROOT, "apps/board");
const SIDEBAR_WIDTHS_PX = [300, 360] as const;
const MIN_LONG_NAME_WIDTH_PX = 48;
const MAX_ROW_HEIGHT_PX = 44;
const tempDirs: string[] = [];

const EMPTY_SESSION_LOCATOR: SessionLocatorPort = {
  locate: () => Promise.resolve({ kind: "empty" }),
};

const TagMeasureSchema = z.object({
  width: z.number(),
  scrollWidth: z.number(),
  clientWidth: z.number(),
  textOverflow: z.string(),
  overflow: z.string(),
});

const RowMeasureSchema = z.object({
  rowHeight: z.number(),
  slotWidth: z.number(),
  statusScrollWidth: z.number(),
  statusClientWidth: z.number(),
  statusWidth: z.number(),
  nameWidth: z.number(),
  nameScrollWidth: z.number(),
  nameClientWidth: z.number(),
  role: TagMeasureSchema,
  hasGroupTag: z.boolean(),
  buttonTitle: z.string().nullable(),
  buttonAriaLabel: z.string().nullable(),
  hasMarkReadButton: z.boolean(),
});
type RowMeasure = z.infer<typeof RowMeasureSchema>;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeAiRecord(
  workDir: string,
  spec: {
    readonly address: string;
    readonly name: string;
    readonly parent: string | null;
    readonly offset: number;
    readonly labels: Readonly<Record<string, string>>;
    readonly state: "idle" | "done" | "waiting";
  },
): Record<string, unknown> {
  const createdMs = Date.parse("2026-12-09T09:00:00.000Z");
  const status =
    spec.state === "waiting"
      ? { state: "blocked", kind: "permission", app: "claude-code", msg: "Approve edit" }
      : spec.state === "done"
        ? { state: "done", app: "claude-code", msg: "Ready for review" }
        : { state: "idle", app: "claude-code" };
  return {
    address: spec.address, name: spec.name, parent: spec.parent, labels: spec.labels,
    cwd: workDir, state: "live", created_ms: createdMs + spec.offset * 1_000,
    status_ms: createdMs + spec.offset * 1_000 + 60_000, turn: 1, reported: true,
    title: "", pid: 3_000 + spec.offset, argv: ["claude"], status,
    foreground: { pid: 4_000 + spec.offset, name: "claude", argv: ["claude"], cwd: workDir },
  };
}

function buildNarrowTreeTerminals(workDir: string): readonly Record<string, unknown>[] {
  const createdMs = Date.parse("2026-12-09T09:00:00.000Z");
  return [
    makeAiRecord(workDir, { address: "t1", name: "lead-claude", parent: null, offset: 1, labels: {}, state: "idle" }),
    makeAiRecord(workDir, { address: "t2", name: "mid-claude", parent: "t1", offset: 2, labels: { role: "coder" }, state: "idle" }),
    makeAiRecord(workDir, { address: "t3", name: "worker-leaf-claude", parent: "t2", offset: 3, labels: { role: "debugger", group: "squad-alpha" }, state: "waiting" }),
    makeAiRecord(workDir, { address: "t4", name: "reply-leaf-claude", parent: "t2", offset: 4, labels: { role: "tester", group: "squad-beta" }, state: "done" }),
    makeAiRecord(workDir, { address: "t5", name: "ai", parent: "t2", offset: 5, labels: { role: "coder", group: "squad-b" }, state: "waiting" }),
    {
      address: "t14", name: "ops-shell", parent: "t1", labels: { role: "runner", group: "ops-team" },
      cwd: workDir, state: "live", created_ms: createdMs + 14_000, status_ms: createdMs + 74_000,
      turn: 0, reported: false, title: "ops", pid: 3_014, argv: ["bash"],
      foreground: { pid: 4_014, name: "bash", argv: ["bash"], cwd: workDir },
    },
    makeAiRecord(workDir, { address: "t15", name: "hosted-claude", parent: "t14", offset: 15, labels: {}, state: "idle" }),
  ];
}

function writeFakeHc(rootDir: string, workDir: string): string {
  const binPath = join(rootDir, "fake-hc-narrow-tree");
  const script = [
    "#!/usr/bin/env node",
    'import { createInterface } from "node:readline";',
    `const terminals = ${JSON.stringify(buildNarrowTreeTerminals(workDir))};`,
    "const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
    "createInterface({ input: process.stdin }).on('line', (line) => {",
    "  if (!line.trim()) return;",
    "  const { id, method } = JSON.parse(line);",
    "  if (method === 'hello') return send({ jsonrpc: '2.0', id, result: { core: { id: 'local-core', name: 'local-host' } } });",
    "  if (method === 'events.subscribe') return send({ jsonrpc: '2.0', id, result: { seq: 1, terminals } });",
    "  if (method === 'terminal.list') return send({ jsonrpc: '2.0', id, result: { terminals, hidden_finished: 0, machines: [] } });",
    "  if (method === 'machine.list') return send({ jsonrpc: '2.0', id, result: { machines: [] } });",
    "  if (method === 'terminal.read') return send({ jsonrpc: '2.0', id, result: { text: 'NARROW_TREE_SCREEN', complete: true, how: 'screen', why: null } });",
    "});",
  ].join("\n");
  writeFileSync(binPath, `${script}\n`, { encoding: "utf8", mode: 0o755 });
  chmodSync(binPath, 0o755);
  return binPath;
}

async function startNarrowBoard(): Promise<RunningServer> {
  const rootDir = makeTempDir("orca-board-narrow-tree-");
  const workDir = join(rootDir, "demo-repo");
  mkdirSync(workDir, { recursive: true });
  const fakeHcBin = writeFakeHc(rootDir, workDir);
  const distDir = join(rootDir, "board-dist");
  await viteBuild({ root: BOARD_DIR, plugins: [react()], logLevel: "silent", build: { outDir: distDir, emptyOutDir: true } });
  return startServer({
    boardDistDir: distDir,
    configOptions: {
      env: {
        ORCA_HOME: join(rootDir, "orca-home"),
        ORCA_PORT: "0",
        ORCA_HC_BIN: fakeHcBin,
        HC_SESSION: "isolated-board-narrow-tree-e2e",
        XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"),
        XDG_DATA_HOME: join(rootDir, "xdg-data"),
      },
    },
    sessionLocator: EMPTY_SESSION_LOCATOR,
  });
}

async function mintOneTimeCode(server: RunningServer): Promise<string> {
  const res = await fetch(`${server.baseUrl}/api/auth/one-time-code`, {
    method: "POST",
    headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${server.ownerToken}` },
  });
  if (res.status !== 200) throw new Error(`one-time code failed: ${String(res.status)}`);
  return parseJson(await res.text(), z.object({ code: z.string() })).code;
}

async function setSidebarWidth(page: Page, widthPx: number): Promise<void> {
  await page.evaluate(`(() => {
    const workspace = document.querySelector(".board-workspace");
    if (workspace !== null) workspace.style.gridTemplateColumns = "${String(widthPx)}px minmax(0, 1fr)";
  })()`);
}

async function measureRow(page: Page, terminalId: string): Promise<RowMeasure> {
  const script = `(() => {
    const row = document.querySelector(${JSON.stringify(`aside.board-sidebar [data-terminal-id="${terminalId}"]`)});
    if (row === null) throw new Error("Row not found: " + ${JSON.stringify(terminalId)});
    const button = row.querySelector("button.agent-row");
    const slot = row.querySelector(".agent-name-content");
    const status = row.querySelector("[data-status-dot]");
    const name = row.querySelector(".agent-name-main");
    const role = row.querySelector('[data-label-key="role"]');
    const group = row.querySelector('[data-label-key="group"]');
    if (!button || !slot || !status || !name || !role) throw new Error("Missing row parts for " + ${JSON.stringify(terminalId)});
    const tagInfo = (el) => {
      const style = getComputedStyle(el);
      return {
        width: el.getBoundingClientRect().width,
        scrollWidth: el.scrollWidth, clientWidth: el.clientWidth,
        textOverflow: style.textOverflow, overflow: style.overflow,
      };
    };
    return {
      rowHeight: row.getBoundingClientRect().height,
      slotWidth: slot.getBoundingClientRect().width,
      statusScrollWidth: status.scrollWidth, statusClientWidth: status.clientWidth,
      statusWidth: status.getBoundingClientRect().width,
      nameWidth: name.getBoundingClientRect().width,
      nameScrollWidth: name.scrollWidth, nameClientWidth: name.clientWidth,
      role: tagInfo(role), hasGroupTag: group !== null,
      buttonTitle: button.getAttribute("title"),
      buttonAriaLabel: button.getAttribute("aria-label"),
      hasMarkReadButton: row.querySelector(".agent-read-hint") !== null,
    };
  })()`;
  return RowMeasureSchema.parse(await page.evaluate(script));
}

async function measureGuideGap(page: Page, upperId: string): Promise<number> {
  const script = `(() => {
    const upperRow = document.querySelector(${JSON.stringify(`aside.board-sidebar [data-terminal-id="${upperId}"]`)});
    const lowerRow = upperRow?.nextElementSibling ?? null;
    const upper = upperRow?.querySelector(".tree-guide") ?? null;
    const lower = lowerRow?.querySelector(".tree-guide") ?? null;
    if (!upper || !lower || !lowerRow) throw new Error("Missing adjacent tree guides");
    const uRect = upper.getBoundingClientRect();
    const lRect = lower.getBoundingClientRect();
    const borderTop = Number.parseFloat(getComputedStyle(lowerRow).borderTopWidth) || 0;
    return Math.max(0, lRect.top - borderTop - uRect.bottom);
  })()`;
  return z.number().parse(await page.evaluate(script));
}

function assertCommonRowRules(measure: RowMeasure, label: string, roleVal: string): void {
  expect(measure.statusWidth, `${label} 状态彩点宽度 > 0`).toBeGreaterThan(0);
  expect(measure.statusScrollWidth, `${label} 状态彩点完整不切`).toBeLessThanOrEqual(measure.statusClientWidth);
  expect(measure.hasMarkReadButton, `${label} 行里无标为已读按钮`).toBe(false);
  expect(measure.rowHeight, `${label} 单行高度 <= 44px`).toBeLessThanOrEqual(MAX_ROW_HEIGHT_PX);
  expect(measure.hasGroupTag, `${label} 左栏不显示 group 标签`).toBe(false);
  expect(measure.buttonTitle, `${label} 悬停提示含 role`).toContain(roleVal);
  expect(measure.buttonAriaLabel, `${label} 读屏含 role`).toContain(roleVal);
  expect(measure.role.textOverflow, `${label} role 缩略用省略号`).toBe("ellipsis");
}

async function verifyLocaleLayout(page: Page, locale: "zh-CN" | "en"): Promise<void> {
  for (const widthPx of SIDEBAR_WIDTHS_PX) {
    await setSidebarWidth(page, widthPx);
    const waitingRow = await measureRow(page, "m1:t3");
    const replyRow = await measureRow(page, "m1:t4");
    const shortRow = await measureRow(page, "m1:t5");

    assertCommonRowRules(waitingRow, `${locale} ${String(widthPx)}px 等人长名`, "debugger");
    expect(waitingRow.nameWidth, `${locale} ${String(widthPx)}px 等人长名 >= 48px`).toBeGreaterThanOrEqual(MIN_LONG_NAME_WIDTH_PX);
    expect(waitingRow.role.width).toBeGreaterThan(0);

    assertCommonRowRules(replyRow, `${locale} ${String(widthPx)}px 新回复长名`, "tester");
    expect(replyRow.nameWidth, `${locale} ${String(widthPx)}px 新回复长名 >= 48px`).toBeGreaterThanOrEqual(MIN_LONG_NAME_WIDTH_PX);

    assertCommonRowRules(shortRow, `${locale} ${String(widthPx)}px 等人短名`, "coder");
    expect(shortRow.nameScrollWidth, `${locale} ${String(widthPx)}px 短名完整显示`).toBeLessThanOrEqual(shortRow.nameClientWidth);

    expect(await measureGuideGap(page, "m1:t3"), `${locale} ${String(widthPx)}px 树线连续`).toBeLessThanOrEqual(0.5);
  }

  await setSidebarWidth(page, 300);
  const baseRow = await measureRow(page, "m1:t3");
  const oneTagSidebarWidth = Math.round(300 - (baseRow.slotWidth - 80));
  await setSidebarWidth(page, oneTagSidebarWidth);
  const oneTagRow = await measureRow(page, "m1:t3");
  assertCommonRowRules(oneTagRow, `${locale} 80px 窄槽保 role`, "debugger");
  expect(oneTagRow.nameWidth, `${locale} 80px 窄槽时名字 >= 48px`).toBeGreaterThanOrEqual(MIN_LONG_NAME_WIDTH_PX);
  expect(oneTagRow.role.width, `${locale} 80px 窄槽时保留 role 缩略`).toBeGreaterThan(0);

  const noTagSidebarWidth = Math.round(300 - (baseRow.slotWidth - 60));
  await setSidebarWidth(page, noTagSidebarWidth);
  const noTagRow = await measureRow(page, "m1:t3");
  assertCommonRowRules(noTagRow, `${locale} 极窄槽藏标签`, "debugger");
  expect(noTagRow.nameWidth, `${locale} 极窄槽藏标签时名字 >= 48px`).toBeGreaterThanOrEqual(MIN_LONG_NAME_WIDTH_PX);
  expect(noTagRow.role.width, `${locale} 省略号也放不下时藏 role`).toBe(0);

  await setSidebarWidth(page, 300);

  await page.locator('aside.board-sidebar [data-terminal-id="m1:t3"] button.agent-row--actionable').click();
  const convView = page.getByTestId("conversation-view");
  await convView.waitFor({ state: "visible" });
  await expect.poll(() => convView.locator('[data-label-key="role"]').textContent()).toContain("debugger");
  await expect.poll(() => convView.locator('[data-label-key="group"]').textContent()).toContain("squad-alpha");

  await page.locator('aside.board-sidebar [data-terminal-id="m1:t14"] button.plain-terminal-row').click();
  const termView = page.getByTestId("terminal-screen-view");
  await termView.waitFor({ state: "visible" });
  await expect.poll(() => termView.locator('[data-label-key="role"]').textContent()).toContain("runner");
  await expect.poll(() => termView.locator('[data-label-key="group"]').textContent()).toContain("ops-team");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

it("#352 300px/360px 中英文左栏按让位顺序显示状态、名字、标签（缩略/隐藏仍保留悬停与读屏），无已读按钮，树线连续，详情可见 role/group", async () => {
  const server = await startNarrowBoard();
  let browser: Browser | null = null;
  try {
    const executablePath = resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() });
    browser = await chromium.launch({ executablePath, headless: true, args: [...CHROMIUM_LAUNCH_ARGS] });

    const verifiedLocales: string[] = [];
    for (const locale of ["zh-CN", "en"] as const) {
      const code = await mintOneTimeCode(server);
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale });
      const page = await context.newPage();
      await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(code)}`);
      await page.getByTestId("project-list").waitFor({ state: "visible" });
      await page.getByText("lead-claude", { exact: true }).first().click();
      await page.locator("aside.board-sidebar").waitFor({ state: "visible" });
      await verifyLocaleLayout(page, locale);
      verifiedLocales.push(locale);
      await context.close();
    }
    expect(verifiedLocales).toEqual(["zh-CN", "en"]);
  } finally {
    if (browser !== null) await browser.close();
    await server.stop();
  }
});
