// 验收测试：#1021（#1014 子单 3）额度页缺工具提示与无公开工具说明，管验收标准 AC1–AC4 的浏览器部分。
// 真后台（临时 ORCA_HOME，端口 0，进程内假 herdr-core）+ 预打包看板 + 共享无头浏览器，三套配置各起一次后台：
// - 默认：只写一个空的本地 config.toml，三家都没配 providers.*.quota_command，推荐工具全靠仓库默认配置；
// - 覆盖：本地 config.toml 换掉 [quota_tools.claude_code] 的 tool_name 与 install_command（长且中间无空格的参数）；
// - 有数：claude_code 配上假查额度命令（公开标准格式，账号带邮箱、别名等隐私字段）。
// 找元素只按看得见的：地标、角色、名字和文字；「卡片」= 同时含程序名和那段文字的最小元素（见 board-quota-measure-test-fixture.ts）。
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserContext, Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import {
  bootWithBoardClock, bootWithDistCleanup, createScopedBoardContexts, getSharedBoardBrowser, mintBoardPairingCode,
  resolvePrebuiltBoardDist, type ScopedBoardContexts,
} from "./board-browser-test-fixture.ts";
import { FakeU5Core } from "./board-conversation-u5-test-fixture.ts";
import { QUOTA_TIME_ZONE, claudeStandardStdout } from "./board-quota-data-test-fixture.ts";
import {
  countVisibleText, measureBottomNav, probeRow, quotaPageLines, readPageOverflow, scanPrivateText, type RowProbe, type TextMarker,
} from "./board-quota-measure-test-fixture.ts";
import {
  QUOTA_DESKTOP, QUOTA_MOBILE, entryButton, quotaHeading, visibleBottomNav, visibleButton, type QuotaViewport,
} from "./board-quota-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";
import { cleanupQuotaApi, writeFakeQuotaCommand } from "./quota-api-test-fixture.ts";
import { LEAK, PRIVATE_TOKENS } from "./quota-tool-output-test-fixture.ts";

const TITLE = "额度";
const NAV = /^(看板底部入口|Board navigation)$/u;
const LOCALE_TOGGLE = /^(切换界面语言|Switch display language)$/u;
const NO_TOOL_ZH = "暂时没有公开的查询工具";
const NO_TOOL_EN = /Nopublicquerytoolavailableyet/iu;
const HAN_OR_FULLWIDTH = /[\p{Script=Han}\u3000-\u303f\uff00-\uffef]/u;
const PERSON_ALIAS = "测试别名甲（工具字段）";
const NO_SESSION: SessionLocatorPort = { locate: () => Promise.resolve({ kind: "empty" }) };

interface Tool {
  readonly toolName: string;
  readonly installCommand: string;
}

const DEFAULT_TOOL: Tool = { toolName: "claude-swap", installCommand: "uv tool install claude-swap" };
const CUSTOM_TOOL: Tool = { toolName: "custom-tool", installCommand: "custom-pkg install custom-tool --with-very-long-flag-for-wrap-check" };
const CUSTOM_TOML = [
  "[quota_tools.claude_code]",
  `tool_name = ${JSON.stringify(CUSTOM_TOOL.toolName)}`,
  `install_command = ${JSON.stringify(CUSTOM_TOOL.installCommand)}`,
  "",
].join("\n");

const strip = (text: string): string => text.replace(/\s+/gu, "");
const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

// ───────── 起后台、开页面 ─────────
interface GuidanceSetup {
  /** 原样追加到本地 config.toml 的内容。 */
  readonly extraToml?: string;
  /** 给了就给 claude_code 配一个吐这段 stdout 的假查额度命令。 */
  readonly claudeStdout?: string;
}

interface GuidancePage {
  readonly page: Page;
  readonly close: () => Promise<void>;
}

interface GuidanceBoard {
  readonly openPage: (viewport: QuotaViewport, touch: boolean) => Promise<GuidancePage>;
  readonly close: () => Promise<void>;
}

function localConfigToml(setup: GuidanceSetup): string {
  const parts: string[] = [];
  if (setup.claudeStdout !== undefined) {
    const command = writeFakeQuotaCommand("claude-quota-1021", { stdout: setup.claudeStdout });
    parts.push(`[providers.claude_code]\nquota_command = ${JSON.stringify(command.argv)}\n`);
  }
  if (setup.extraToml !== undefined) parts.push(setup.extraToml);
  return parts.join("\n");
}

async function bootGuidanceServer(rootDir: string, setup: GuidanceSetup, core: FakeU5Core): Promise<RunningServer> {
  const orcaHome = join(rootDir, "orca-home");
  const homeDir = join(rootDir, "home");
  mkdirSync(join(orcaHome, "config"), { recursive: true, mode: 0o700 });
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(orcaHome, "config", "config.toml"), localConfigToml(setup), { encoding: "utf8", mode: 0o600 });
  const env = {
    ORCA_HOME: orcaHome, ORCA_PORT: "0", ORCA_HC_BIN: core.relayIn(rootDir), HC_SESSION: "isolated-board-quota-e2e-1021",
    XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data"),
  };
  return bootWithDistCleanup(await resolvePrebuiltBoardDist(), (boardDistDir) =>
    bootWithBoardClock((now) => startServer({ boardDistDir, configOptions: { env, homeDir }, sessionLocator: NO_SESSION, now })));
}

async function openGuidancePage(
  contexts: ScopedBoardContexts<BrowserContext>, server: RunningServer, viewport: QuotaViewport, touch: boolean,
): Promise<GuidancePage> {
  const context = await contexts.newContext({ viewport: { ...viewport }, locale: "zh-CN", timezoneId: QUOTA_TIME_ZONE, hasTouch: touch });
  context.setDefaultTimeout(6_000);
  const page = await context.newPage();
  await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(await mintBoardPairingCode(server))}`);
  await page.getByRole("navigation").filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
  return { page, close: () => context.close() };
}

async function startGuidanceBoard(setup: GuidanceSetup): Promise<GuidanceBoard> {
  const rootDir = realpathSync(mkdtempSync(join(tmpdir(), "orca-board-quota-1021-")));
  const removeRoot = (): Promise<void> => {
    rmSync(rootDir, { recursive: true, force: true });
    return Promise.resolve();
  };
  const cleanups: (() => Promise<void>)[] = [cleanupQuotaApi, removeRoot];
  const closeAll = async (): Promise<void> => {
    for (const cleanup of cleanups) await cleanup();
  };
  try {
    const core = await FakeU5Core.start([{ address: "t1", name: "quota-agent", project: "quota-proj", state: "idle" }], rootDir);
    cleanups.unshift(() => core.close());
    const server = await bootGuidanceServer(rootDir, setup, core);
    cleanups.unshift(() => server.stop());
    const contexts = createScopedBoardContexts(await getSharedBoardBrowser());
    cleanups.unshift(() => contexts.closeAll());
    return { openPage: (viewport, touch) => openGuidancePage(contexts, server, viewport, touch), close: closeAll };
  } catch (err: unknown) {
    await closeAll();
    throw err;
  }
}

// ───────── 在页面上看 ─────────
/** 手机用手指 .tap()、电脑用鼠标 .click() 点底行「额度」，等三张程序卡片都出来。 */
async function openQuotaTab(page: Page, touch: boolean): Promise<void> {
  const entry = entryButton(visibleBottomNav(page, NAV), TITLE);
  await (touch ? entry.tap() : entry.click());
  await quotaHeading(page, TITLE).waitFor({ state: "visible", timeout: 5_000 });
  await expect.poll(() => countVisibleText(page, TITLE, /^Codex/u), { message: "额度页列出三家程序的卡片（等到 Codex 出现）", timeout: 8_000 })
    .toBeGreaterThan(0);
}

/** 同时含程序名和 marker 的最小元素；others 是别的程序名（去空格），这张卡片里不该有。 */
async function providerCard(page: Page, title: string, name: TextMarker, marker: TextMarker, others: readonly string[]): Promise<RowProbe> {
  const probe = await probeRow(page, title, [name, marker]);
  expect.soft(probe.found, `额度页上找不到同时含 ${String(name)} 与 ${String(marker)} 的卡片；页面文字：${probe.text}`).toBe(true);
  for (const other of others) expect.soft(probe.text, `${String(name)} 卡片里不混进 ${other}`).not.toContain(other);
  return probe;
}

const CommandFitSchema = z.object({ found: z.boolean(), inViewport: z.boolean(), clipped: z.boolean() });

/** 含整条命令的最小可见元素：整块在视口左右边界内，且它到页面根的每一层都没有被横向撑出（自动折行、不截断）。 */
async function measureCommandFit(page: Page, title: string, command: string): Promise<z.infer<typeof CommandFitSchema>> {
  return CommandFitSchema.parse(await page.evaluate(`(() => {
    const strip = (s) => (s ?? "").replace(/\\s+/gu, "");
    const shown = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== "hidden"; };
    const want = ${JSON.stringify(strip(command))};
    const head = [...document.querySelectorAll('h1,h2,h3,h4,[role="heading"]')].filter((h) => shown(h) && strip(h.textContent) === ${JSON.stringify(strip(title))}).at(-1);
    const root = head?.closest("section") ?? document.body;
    let best = null; let bestLen = Infinity;
    for (const el of root.querySelectorAll("*")) {
      if (!(el instanceof HTMLElement) || !shown(el)) continue;
      const text = strip(el.innerText);
      if (text.includes(want) && text.length < bestLen) { best = el; bestLen = text.length; }
    }
    if (best === null) return { found: false, inViewport: false, clipped: false };
    const box = best.getBoundingClientRect();
    let clipped = false;
    for (let el = best; el !== null && el !== root.parentElement; el = el.parentElement) { if (el.scrollWidth > el.clientWidth + 1) clipped = true; }
    return { found: true, inViewport: box.left >= -0.5 && box.right <= window.innerWidth + 0.5, clipped };
  })()`));
}

/** Claude Code 卡片：写出工具名（安装命令以外单独出现）、整条安装命令（直接可见、折行不截断）与装完点刷新的提示。 */
async function expectToolGuidance(page: Page, title: string, tool: Tool, refresh: RegExp, label: string): Promise<RowProbe> {
  const card = await providerCard(page, title, "Claude Code", tool.installCommand, ["Codex"]);
  expect.soft(card.text.replaceAll(strip(tool.installCommand), ""), `${label}：除安装命令外还写出工具名 ${tool.toolName}`).toContain(tool.toolName);
  expect.soft(card.text, `${label}：写明装完点刷新`).toMatch(refresh);
  const visible = await countVisibleText(page, title, new RegExp(escapeRe(strip(tool.installCommand)), "u"));
  expect.soft(visible, `${label}：安装命令「${tool.installCommand}」直接显示，不靠悬停`).toBeGreaterThan(0);
  expect.soft(await measureCommandFit(page, title, tool.installCommand), `${label}：安装命令整条在屏内、自动折行不被截断`)
    .toEqual({ found: true, inViewport: true, clipped: false });
  return card;
}

/** agy 与 Codex 卡片照实写「暂时没有公开的查询工具」（或英文对应文案），不提示去配 quota_command。 */
async function expectNoPublicTool(page: Page, title: string, marker: TextMarker, label: string): Promise<void> {
  const agy = await providerCard(page, title, /agy/iu, marker, ["ClaudeCode", "Codex"]);
  const codex = await providerCard(page, title, "Codex", marker, ["ClaudeCode", "agy"]);
  for (const [name, card] of [["agy", agy], ["Codex", codex]] as const) {
    expect.soft(card.text, `${label}：${name} 卡片不提示用户去配 quota_command`).not.toContain("quota_command");
  }
  const pattern = typeof marker === "string" ? new RegExp(escapeRe(strip(marker)), "u") : marker;
  expect.soft(await countVisibleText(page, title, pattern), `${label}：agy 与 Codex 两张卡片的说明都直接显示，不靠悬停`).toBeGreaterThanOrEqual(2);
}

async function pageText(page: Page, title: string): Promise<string> {
  return strip((await quotaPageLines(page, title)).join(""));
}

/** 点中/EN 切到英文，等底行入口换成英文，返回英文的额度页标题（底行同一位置的入口名）。 */
async function switchToEnglish(page: Page): Promise<string> {
  const index = (await measureBottomNav(page, NAV)).buttons.findIndex((button) => button.text === TITLE);
  await visibleButton(page, LOCALE_TOGGLE).click();
  await expect.poll(async () => (await measureBottomNav(page, NAV)).buttons[0]?.text, { message: "切英文后底行第一个入口变成 Devices", timeout: 5_000 })
    .toBe("Devices");
  const title = (await measureBottomNav(page, NAV)).buttons[index]?.text ?? "";
  expect(title.length > 0 && !HAN_OR_FULLWIDTH.test(title), `英文「额度」入口有字且不含中文（实际「${title}」）`).toBe(true);
  await quotaHeading(page, title).waitFor({ state: "visible", timeout: 5_000 });
  return title;
}

/** 切英文后看 Claude Code 卡片的英文指引与 agy、Codex 的英文说明，返回英文额度页的文字（去空格）。 */
async function expectEnglishGuidance(page: Page, tool: Tool): Promise<string> {
  const title = await switchToEnglish(page);
  const text = await pageText(page, title);
  await expectToolGuidance(page, title, tool, /refresh/iu, "英文");
  await expectNoPublicTool(page, title, NO_TOOL_EN, "英文");
  return text;
}

async function withPage(board: GuidanceBoard | null, viewport: QuotaViewport, touch: boolean, run: (page: Page) => Promise<void>): Promise<void> {
  if (board === null) throw new Error("quota board was not started");
  const handle = await board.openPage(viewport, touch);
  try {
    await openQuotaTab(handle.page, touch);
    await run(handle.page);
  } finally {
    await handle.close();
  }
}

// ───────── 用例 ─────────
describe("#1021 默认配置（三家都没配 quota_command）", () => {
  let board: GuidanceBoard | null = null;
  beforeAll(async () => {
    board = await startGuidanceBoard({ extraToml: "" });
  });
  afterAll(async () => {
    await board?.close();
  });

  it("#1021 AC1 + AC3（iPhone 390×844 触屏 .tap()）：Claude Code 卡片直接写出 claude-swap、uv tool install claude-swap 与装完点刷新；agy、Codex 写「暂时没有公开的查询工具」；整页无横向溢出", async () => {
    await withPage(board, QUOTA_MOBILE, true, async (page) => {
      await expectToolGuidance(page, TITLE, DEFAULT_TOOL, /刷新/u, "手机中文");
      await expectNoPublicTool(page, TITLE, NO_TOOL_ZH, "手机中文");
      const overflow = await readPageOverflow(page);
      expect(overflow.scrollWidth, "默认配置：390×844 整页没有横向溢出（scrollWidth ≤ innerWidth）").toBeLessThanOrEqual(overflow.innerWidth);
    });
  });

  it("#1021 AC1 + AC3（电脑 1280×800 鼠标 .click()）：中文同样直接显示；切英文后工具名、安装命令、刷新提示与 No public query tool available yet 全是英文，全页无中文，agy、Codex 不提 quota_command", async () => {
    await withPage(board, QUOTA_DESKTOP, false, async (page) => {
      await expectToolGuidance(page, TITLE, DEFAULT_TOOL, /刷新/u, "电脑中文");
      await expectNoPublicTool(page, TITLE, NO_TOOL_ZH, "电脑中文");
      const text = await expectEnglishGuidance(page, DEFAULT_TOOL);
      expect.soft(text.match(HAN_OR_FULLWIDTH)?.[0] ?? "", `英文额度页没有中文或全角字（页面文字：${text.slice(0, 400)}）`).toBe("");
    });
  });
});

describe("#1021 本地 config.toml 覆盖 [quota_tools.claude_code]", () => {
  let board: GuidanceBoard | null = null;
  beforeAll(async () => {
    board = await startGuidanceBoard({ extraToml: CUSTOM_TOML });
  });
  afterAll(async () => {
    await board?.close();
  });

  it("#1021 AC2（iPhone 390×844 触屏 .tap()）：页面显示新工具名 custom-tool 与新安装命令，不再出现 claude-swap 或旧默认命令；长无空格参数的命令与中英混排折行，整页无横向溢出", async () => {
    await withPage(board, QUOTA_MOBILE, true, async (page) => {
      await expectToolGuidance(page, TITLE, CUSTOM_TOOL, /刷新/u, "覆盖后手机中文");
      const text = await pageText(page, TITLE);
      expect.soft(text, "覆盖后不再出现旧默认工具名").not.toContain(DEFAULT_TOOL.toolName);
      expect.soft(text, "覆盖后不再出现旧默认安装命令").not.toContain(strip(DEFAULT_TOOL.installCommand));
      const overflow = await readPageOverflow(page);
      expect(overflow.scrollWidth, "覆盖配置：390×844 整页没有横向溢出（scrollWidth ≤ innerWidth）").toBeLessThanOrEqual(overflow.innerWidth);
    });
  });

  it("#1021 AC2（电脑 1280×800 鼠标 .click()）：切英文后同样只显示新工具名与新安装命令，全页无中文、不出现旧默认命令", async () => {
    await withPage(board, QUOTA_DESKTOP, false, async (page) => {
      const text = await expectEnglishGuidance(page, CUSTOM_TOOL);
      expect.soft(text.match(HAN_OR_FULLWIDTH)?.[0] ?? "", `英文额度页没有中文或全角字（页面文字：${text.slice(0, 400)}）`).toBe("");
      expect.soft(text, "英文界面不出现旧默认工具名").not.toContain(DEFAULT_TOOL.toolName);
      expect.soft(text, "英文界面不出现旧默认安装命令").not.toContain(strip(DEFAULT_TOOL.installCommand));
    });
  });
});

describe("#1021 已配置 claude_code 的假查额度命令", () => {
  let board: GuidanceBoard | null = null;
  beforeAll(async () => {
    board = await startGuidanceBoard({ claudeStdout: claudeStandardStdout({ personAlias: PERSON_ALIAS }) });
  });
  afterAll(async () => {
    await board?.close();
  });

  it("#1021 AC4（电脑 1280×800 鼠标 .click()）：Claude Code 正常列出账号与百分比，不显示缺工具提示；全页无邮箱、本机路径或私人信息", async () => {
    await withPage(board, QUOTA_DESKTOP, false, async (page) => {
      await expect.poll(async () => (await probeRow(page, TITLE, ["Claude Code", "#1", "34%", "28%"])).found, {
        message: "额度页按假命令的数据列出 Claude Code #1 这一行（34% / 28%）", timeout: 8_000,
      }).toBe(true);
      const card = await providerCard(page, TITLE, "Claude Code", "#3", ["Codex"]);
      for (const hint of [DEFAULT_TOOL.toolName, strip(DEFAULT_TOOL.installCommand), NO_TOOL_ZH, "quota_command"]) {
        expect.soft(card.text, `有数的 Claude Code 卡片不显示缺工具提示（不含 ${hint}）`).not.toContain(hint);
      }
      const tokens = [...PRIVATE_TOKENS, LEAK.email, PERSON_ALIAS, homedir(), tmpdir(), realpathSync(tmpdir()), "/Users/", "/home/"];
      expect(await scanPrivateText(page, tokens), "整页 DOM 文字与属性里没有邮箱、别名、本机路径").toEqual([]);
    });
  });
});
