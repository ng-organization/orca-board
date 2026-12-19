import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { bootWithBoardClock } from "../board-browser-test-fixture.ts";
import { settleFrames } from "../board-composer-test-fixture.ts";
import { startServer, type RunningServer, type SessionLocatorPort } from "../index.ts";
import { FakeNameCore } from "./board-rename-core-test-fixture.ts";
import { folderIn } from "./board-rename-test-fixture.ts";
import { DESKTOP_VIEWPORT, waitForBoardReady } from "./board-u10-project-cards-test-fixture.ts";
import { withBoardTools } from "./project-other-group-board-test-fixture.ts";
import { makeRepo } from "./project-other-group-test-fixture.ts";

// #648（界面重做 U11）默认语言验收测试：
// 验证 config.toml [board].default_locale、环境变量 ORCA_DEFAULT_LOCALE、浏览器回退及手动切换后刷新持久化。

const SIDEBAR_SCOPE = "aside.board-sidebar";
const NO_SESSION: SessionLocatorPort = { locate: () => Promise.resolve({ kind: "empty" }) };
const FAST_TOML = "[herdr]\nreconnect_initial_ms = 50\nreconnect_max_ms = 200\nmachine_poll_interval_ms = 200\n";
const EN_LOCALE_TOGGLE_RE = /^(?:中\/EN|EN\/ZH)$/u;

interface LocaleBoardOptions {
  readonly extraConfigToml?: string;
  readonly extraEnv?: Readonly<Record<string, string>>;
}

interface LocaleBoardEnv {
  readonly openDesktop: (browserLocale: string) => Promise<Page>;
}

interface LocaleCheckResult {
  readonly headerOk: boolean;
  readonly entriesHead: readonly string[];
  readonly toggleOk: boolean;
  readonly entryCount: number;
}

async function withLocaleBoard(
  options: LocaleBoardOptions,
  body: (env: LocaleBoardEnv) => Promise<void>,
): Promise<void> {
  await withBoardTools(async (tools) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-u11-locale-")));
    const repoDir = makeRepo(join(root, "locale-repo"), null);
    const core = await FakeNameCore.start([{ address: "t1", name: "locale-agent", cwd: repoDir }], []);
    let server: RunningServer | null = null;
    try {
      const orcaHome = folderIn(root, "orca-home");
      const configDir = join(orcaHome, "config");
      mkdirSync(configDir, { recursive: true });
      const toml = options.extraConfigToml !== undefined ? `${FAST_TOML}\n${options.extraConfigToml}\n` : FAST_TOML;
      writeFileSync(join(configDir, "config.toml"), toml, "utf8");
      const env: Record<string, string> = {
        ORCA_HOME: orcaHome,
        ORCA_PORT: "0",
        ORCA_HC_BIN: core.relayIn(root),
        HC_SESSION: "orca-u11-locale-test",
        XDG_RUNTIME_DIR: folderIn(root, "xdg-run"),
        XDG_DATA_HOME: folderIn(root, "xdg-data"),
        XDG_CONFIG_HOME: folderIn(root, "xdg-config"),
        ...(options.extraEnv ?? {}),
      };
      server = await bootWithBoardClock((now) =>
        startServer({
          boardDistDir: tools.distDir,
          sessionLocator: NO_SESSION,
          now,
          configOptions: { env, homeDir: folderIn(root, "home") },
        }),
      );
      const liveServer = server;
      await body({
        openDesktop: (browserLocale) =>
          tools.openBoard(liveServer, browserLocale, { viewport: DESKTOP_VIEWPORT, waitForProjectList: false }),
      });
    } finally {
      if (server !== null) await server.stop();
      await core.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}

async function readLocaleCheck(page: Page, expected: "zh-CN" | "en"): Promise<LocaleCheckResult> {
  const header = page.locator(`${SIDEBAR_SCOPE} [data-testid="sidebar-header"]`).filter({ visible: true }).first();
  const nav = page.locator(`${SIDEBAR_SCOPE} [data-testid="sidebar-bottom-entries"]`).filter({ visible: true }).first();
  await header.waitFor({ state: "visible", timeout: 6_000 });
  await nav.waitFor({ state: "visible", timeout: 6_000 });
  const headerText = (await header.innerText()).replace(/\s+/gu, " ").trim();
  const rawEntries = await nav.locator("button").filter({ visible: true }).allInnerTexts();
  const entries = rawEntries.map((text) => text.replace(/\s+/gu, " ").trim());
  const toggleText = entries[4] ?? "";
  return {
    headerOk:
      expected === "zh-CN"
        ? headerText.includes("对话") && !headerText.includes("Conversations")
        : headerText.includes("Conversations") && !headerText.includes("对话"),
    entriesHead: entries.slice(0, 4),
    toggleOk: expected === "zh-CN" ? toggleText === "中/EN" : EN_LOCALE_TOGGLE_RE.test(toggleText),
    entryCount: entries.length,
  };
}

const EXPECTED_ZH: LocaleCheckResult = {
  headerOk: true,
  entriesHead: ["设备", "工单", "CI", "额度"],
  toggleOk: true,
  entryCount: 5,
};

const EXPECTED_EN: LocaleCheckResult = {
  headerOk: true,
  entriesHead: ["Devices", "Issues", "CI", "Quota"],
  toggleOk: true,
  entryCount: 5,
};

async function reloadAndWaitReady(page: Page): Promise<void> {
  await page.reload();
  await waitForBoardReady(page);
  await page.locator(`${SIDEBAR_SCOPE} [data-testid="sidebar-project-list"]`).filter({ visible: true }).first().waitFor({ state: "visible", timeout: 6_000 });
  await settleFrames(page);
}

it("#648 验收（默认语言 1 · config.toml）：安装设 [board].default_locale = zh-CN，浏览器 en-US 且干净 localStorage 打开看板默认显示中文", async () => {
  await withLocaleBoard({ extraConfigToml: '[board]\ndefault_locale = "zh-CN"' }, async ({ openDesktop }) => {
    const page = await openDesktop("en-US");
    await waitForBoardReady(page);

    await expect
      .poll(() => readLocaleCheck(page, "zh-CN"), { message: "安装设了中文时，即使浏览器是 en-US 也应默认显示中文（对话、设备、工单、CI、额度、中/EN）", timeout: 6_000 })
      .toEqual(EXPECTED_ZH);
  });
});

it("#648 验收（默认语言 2 · 未配置回退浏览器）：安装未设 default_locale，浏览器 en-US 且干净 localStorage 打开看板照浏览器显示英文", async () => {
  await withLocaleBoard({}, async ({ openDesktop }) => {
    const page = await openDesktop("en-US");
    await waitForBoardReady(page);

    await expect
      .poll(() => readLocaleCheck(page, "en"), { message: "安装未设 default_locale 时，浏览器 en-US 应默认显示英文（Conversations、Devices、Issues、CI、Quota）", timeout: 6_000 })
      .toEqual(EXPECTED_EN);
  });
});

it("#648 验收（默认语言 3a · 手动切换覆盖安装默认）：安装设了中文、浏览器 en-US 时，点中/EN 切为英文后刷新仍保持英文", async () => {
  await withLocaleBoard({ extraConfigToml: '[board]\ndefault_locale = "zh-CN"' }, async ({ openDesktop }) => {
    const page = await openDesktop("en-US");
    await waitForBoardReady(page);

    await expect
      .poll(() => readLocaleCheck(page, "zh-CN"), { message: "首次打开应先采用安装默认语言中文", timeout: 6_000 })
      .toEqual(EXPECTED_ZH);

    await page.locator(`${SIDEBAR_SCOPE} [data-testid="locale-toggle"]`).click();
    await expect
      .poll(() => readLocaleCheck(page, "en"), { message: "点击中/EN 后应切为英文", timeout: 5_000 })
      .toEqual(EXPECTED_EN);

    await reloadAndWaitReady(page);
    await expect
      .poll(() => readLocaleCheck(page, "en"), { message: "刷新后应仍保持手动切换的英文，不被安装默认语言中文覆盖", timeout: 6_000 })
      .toEqual(EXPECTED_EN);
  });
});

it("#648 验收（默认语言 3b · 手动切换覆盖浏览器语言）：安装未设 default_locale、浏览器 en-US 时，点中/EN 切为中文后刷新仍保持中文", async () => {
  await withLocaleBoard({}, async ({ openDesktop }) => {
    const page = await openDesktop("en-US");
    await waitForBoardReady(page);

    await expect
      .poll(() => readLocaleCheck(page, "en"), { message: "首次打开应先按浏览器 en-US 显示英文", timeout: 6_000 })
      .toEqual(EXPECTED_EN);

    await page.locator(`${SIDEBAR_SCOPE} [data-testid="locale-toggle"]`).click();
    await expect
      .poll(() => readLocaleCheck(page, "zh-CN"), { message: "点击中/EN 后应切为中文", timeout: 5_000 })
      .toEqual(EXPECTED_ZH);

    await reloadAndWaitReady(page);
    await expect
      .poll(() => readLocaleCheck(page, "zh-CN"), { message: "刷新后应仍保持手动切换的中文，不被浏览器 en-US 覆盖", timeout: 6_000 })
      .toEqual(EXPECTED_ZH);
  });
});

it("#648 验收（默认语言 · 环境变量 ORCA_DEFAULT_LOCALE）：未在 config.toml 配置时，设 ORCA_DEFAULT_LOCALE = zh-CN，浏览器 en-US 打开看板默认显示中文", async () => {
  await withLocaleBoard({ extraEnv: { ORCA_DEFAULT_LOCALE: "zh-CN" } }, async ({ openDesktop }) => {
    const page = await openDesktop("en-US");
    await waitForBoardReady(page);

    await expect
      .poll(() => readLocaleCheck(page, "zh-CN"), { message: "设置环境变量 ORCA_DEFAULT_LOCALE=zh-CN 后，浏览器 en-US 应默认显示中文", timeout: 6_000 })
      .toEqual(EXPECTED_ZH);
  });
});
