import { afterAll, beforeAll, expect, it } from "vitest";
import { FULL_RESET_OFFSET_MS, LAST_KNOWN_OFFSET_MS, localClockPattern } from "./board-quota-data-test-fixture.ts";
import {
  countVisibleText, fontSizeInRow, measureBottomNav, probeRow, quotaPageLines, readPageOverflow, scanPrivateText,
  type RowProbe, type TextMarker,
} from "./board-quota-measure-test-fixture.ts";
import {
  QUOTA_DESKTOP, QUOTA_MOBILE, quotaHeading, quotaRefreshButton, quotaRoot, startQuotaBoard,
  type QuotaBoard, type QuotaPageHandle,
} from "./board-quota-test-fixture.ts";
import { LEAK, PRIVATE_TOKENS } from "./quota-tool-output-test-fixture.ts";
import { openBoardPage, readMoreMenu, switchBoardLocale, tapEntry } from "./testing/board-open-page-test-fixture.ts";

// #771 验收测试（#738 额度页 5/5）：真后台 + 真浏览器 + 假查额度命令（Claude Code 走公开标准格式、agy 走 agy-swap 格式，
// Codex 不配命令）。造数里每个账号都带邮箱、工具人名别名、组织名等隐私字段，配置里给短名「主力」「备用」「Gemini 主号（夜班）」。
// 本文件管验收标准第 2 条（真实内容与全部状态，手机触屏与电脑各一遍，含第 4 条第 7 条「不靠悬停也看得见」）和第 5 条（双语切换）。
// 找元素只按看得见的：地标、角色、名字和文字；一行 = 同时含这一行几样文字的最小元素（见 board-quota-measure-test-fixture.ts）。

const TITLE = "额度";
const NAV = /^(看板底部入口|Board navigation)$/u;
const PERSON_ALIAS = "王小明（工具别名）";
const SHORT_NAMES = ["主力", "备用", "Gemini 主号（夜班）"];
const LEAK_TOKENS = [...PRIVATE_TOKENS, LEAK.email, LEAK.alias, "王小明", "工具别名"];
const HAN_OR_FULLWIDTH = /[\p{Script=Han}\u3000-\u303f\uff00-\uffef]/u;
const THIRD_PARTY = /第三方|third-?party/iu;

const ROW = {
  claude1: ["#1 · 主力", "34%", "28%"],
  claude2: ["#2", "100%", "80%"],
  claude3: ["#3 · 备用", "12%"],
  claude4: ["#4", /免费/u],
  claude5: ["#5", /受限|频繁|限流|限速/u],
  claude6: ["#6", /登录.{0,4}过期|过期.{0,4}登录/u],
  agy1: ["#1 · Gemini 主号（夜班）", "98%", "42%"],
  agy2: ["#2", "18%"],
  codex: ["Codex", "暂时没有公开的查询工具"],
} satisfies Readonly<Record<string, readonly TextMarker[]>>;

let board: QuotaBoard | null = null;

beforeAll(async () => {
  board = await startQuotaBoard({
    personAlias: PERSON_ALIAS,
    claudeShortNames: { "主力": "1", "备用": "3" },
    agyShortNames: { "Gemini 主号（夜班）": "1" },
  });
});

afterAll(async () => {
  await board?.close();
});

function liveBoard(): QuotaBoard {
  if (board === null) throw new Error("quota board was not started");
  return board;
}

async function row(handle: QuotaPageHandle, markers: readonly TextMarker[], label: string, title: string = TITLE): Promise<RowProbe> {
  const probe = await probeRow(handle.page, title, markers);
  expect.soft(probe.found, `${label}：额度页上找不到同时含 ${markers.map(String).join(" / ")} 的一行；页面文字：${probe.text}`).toBe(true);
  return probe;
}

async function waitForQuotaRows(handle: QuotaPageHandle): Promise<void> {
  await quotaHeading(handle.page, TITLE).waitFor({ state: "visible", timeout: 5_000 });
  await expect.poll(async () => (await probeRow(handle.page, TITLE, ROW.claude1)).found, {
    message: "额度页按假命令的数据列出 Claude Code「#1 · 主力」这一行", timeout: 8_000,
  }).toBe(true);
}

async function expectGrouping(handle: QuotaPageHandle): Promise<void> {
  for (const name of [/^ClaudeCode/u, /^agy/iu, /^Codex/u]) {
    expect.soft(await countVisibleText(handle.page, TITLE, name), `分组名 ${String(name)} 直接显示在额度页上`).toBeGreaterThan(0);
  }
  const claude = await row(handle, ["Claude Code", "#3 · 备用", "#6"], "Claude Code 分组");
  expect.soft(claude.text, "Claude Code 分组里不混进 agy 的号").not.toContain("Gemini主号");
  const agy = await row(handle, [/agy/iu, "#1 · Gemini 主号（夜班）", "18%"], "agy 分组");
  expect.soft(agy.text, "agy 分组里不混进 Claude Code 的号").not.toContain("#1·主力");
  const codex = await row(handle, ROW.codex, "Codex 分组");
  expect.soft(codex.text, "Codex 分组里不混进别的程序").not.toContain("#1·主力");
}

async function expectWindowStates(handle: QuotaPageHandle): Promise<void> {
  const normal = await row(handle, ROW.claude1, "正常用量（34% / 28%）");
  expect.soft([normal.amber, normal.coral], "< 80% 的号不出现琥珀色或珊瑚红（[琥珀, 珊瑚红] 个数）").toEqual([0, 0]);
  const full = await row(handle, ROW.claude2, "已用满（5 小时 100%、7 天正好 80%）");
  expect.soft(full.coral, "100% 用满标珊瑚红").toBeGreaterThan(0);
  expect.soft(full.amber, "正好 80% 也按偏高标琥珀色").toBeGreaterThan(0);
  const resetClock = new RegExp(localClockPattern(FULL_RESET_OFFSET_MS), "u");
  expect.soft(full.text, `用满的号写明按本机时区（Asia/Shanghai）的重置时间 ${resetClock.source}`).toMatch(resetClock);
  expect.soft(await countVisibleText(handle.page, TITLE, resetClock), "重置时间直接显示，不靠悬停").toBeGreaterThan(0);
  const unlimited = await row(handle, ROW.claude3, "Ultra 无 5 小时上限");
  expect.soft(unlimited.text, "没有 5 小时上限的号写「不限」").toContain("不限");
  const high = await row(handle, ROW.agy1, "agy #1（缺 5 小时、7 天 98%）");
  expect.soft(high.text, "agy 没上报 5 小时的窗口写「—」").toContain("—");
  expect.soft(high.amber, "≥ 80% 标琥珀色").toBeGreaterThan(0);
  expect.soft(high.coral, "98% 没用满，不标珊瑚红").toBe(0);
}

async function expectUnavailable(handle: QuotaPageHandle): Promise<void> {
  const cases: readonly { readonly markers: readonly TextMarker[]; readonly label: string }[] = [
    { markers: ROW.claude4, label: "免费号无数据" }, { markers: ROW.claude5, label: "请求受限" },
    { markers: ROW.claude6, label: "登录过期" }, { markers: ROW.codex, label: "未配置" },
  ];
  for (const { markers, label } of cases) {
    const probe = await row(handle, markers, `查不到 · ${label}`);
    expect.soft(probe.text, `${label}的号写「查不到」`).toContain("查不到");
  }
  const lastKnown = new RegExp(`${localClockPattern(LAST_KNOWN_OFFSET_MS)}|2小时前|两小时前`, "u");
  await row(handle, [...ROW.claude5, lastKnown], "请求受限的号附上次读到的时间（本机时区时刻或「2 小时前」）");
  const codex = await row(handle, ROW.codex, "Codex 未配置");
  expect.soft(codex.text, "未配置且暂无公开工具的程序标明未配置").toMatch(/未配置|尚未配置|没配置/u);
  expect.soft(codex.text, "Codex 卡片不提示去配 quota_command").not.toContain("quota_command");
  for (const reason of [/免费/u, /登录.{0,4}过期|过期.{0,4}登录/u, /暂时没有公开的查询工具/u]) {
    expect.soft(await countVisibleText(handle.page, TITLE, reason), `原因 ${reason.source} 直接显示，不靠悬停`).toBeGreaterThan(0);
  }
}

async function expectExtraPools(handle: QuotaPageHandle): Promise<void> {
  const withPool = await row(handle, ROW.agy1, "agy #1（带第三方模型额度）");
  expect.soft(withPool.text, "有 extraPools 的号在行内附第三方模型那一行").toMatch(THIRD_PARTY);
  expect.soft(withPool.text, "第三方模型 5 小时 15%").toContain("15%");
  expect.soft(withPool.text, "这一行只属于 agy #1，不含 agy #2").not.toContain("18%");
  const main = await fontSizeInRow(handle.page, TITLE, ROW.agy1, "98%");
  const extra = await fontSizeInRow(handle.page, TITLE, ROW.agy1, "15%");
  expect.soft(extra, `第三方模型那一行是次级小字（${String(extra)}px ≤ 主用量 ${String(main)}px）`).toBeLessThanOrEqual(main);
  const without = await row(handle, ROW.agy2, "agy #2（没有 extraPools）");
  expect.soft(without.text, "没有 extraPools 的号不渲染第三方模型那一行").not.toMatch(THIRD_PARTY);
  const claude = await row(handle, ["Claude Code", "#3 · 备用", "#6"], "Claude Code 分组");
  expect.soft(claude.text, "Claude Code 的号都没有 extraPools").not.toMatch(THIRD_PARTY);
}

async function expectAllStates(handle: QuotaPageHandle): Promise<void> {
  await expectGrouping(handle);
  await expectWindowStates(handle);
  await expectUnavailable(handle);
  await expectExtraPools(handle);
}

async function privateTextHits(handle: QuotaPageHandle): Promise<readonly string[]> {
  return scanPrivateText(handle.page, LEAK_TOKENS);
}

it("#771 验收 2 + 验收 4 第 7 条（iPhone 390×844 触屏 .tap()）：按程序分组只显示编号/短名，正常、偏高、用满、不限、—、查不到与第三方模型都直接显示，不出现邮箱，整页无横向溢出", async () => {
  const handle = await liveBoard().openPage({ viewport: QUOTA_MOBILE, touch: true });
  try {
    await openBoardPage(handle.page, "quota", { press: tapEntry, entryMs: null });
    await waitForQuotaRows(handle);
    await expectAllStates(handle);
    expect.soft(await privateTextHits(handle), "整页 DOM 文字与属性里没有邮箱、工具人名别名等隐私串").toEqual([]);
    const overflow = await readPageOverflow(handle.page);
    expect(overflow.scrollWidth, "390×844 整页没有横向溢出（scrollWidth ≤ innerWidth）").toBeLessThanOrEqual(overflow.innerWidth);
  } finally {
    await handle.close();
  }
});

it("#771 验收 2（电脑 1280×800 鼠标）：同一份数据在宽屏下同样分组、区分全部状态、不出现邮箱", async () => {
  const handle = await liveBoard().openPage({ viewport: QUOTA_DESKTOP, touch: false });
  try {
    await openBoardPage(handle.page, "quota", { entryMs: null });
    await waitForQuotaRows(handle);
    await expectAllStates(handle);
    expect(await privateTextHits(handle), "整页 DOM 文字与属性里没有邮箱、工具人名别名等隐私串").toEqual([]);
  } finally {
    await handle.close();
  }
});

const ZH_MORE = ["CI", "额度", "设备", "切换界面语言 中/EN"];

async function switchLocale(handle: QuotaPageHandle, expectFirst: string): Promise<readonly string[]> {
  await switchBoardLocale(handle.page);
  await expect.poll(async () => (await measureBottomNav(handle.page, NAV)).buttons[0]?.text, {
    message: `切换语言后底行第一个入口变成「${expectFirst}」`, timeout: 5_000,
  }).toBe(expectFirst);
  return (await measureBottomNav(handle.page, NAV)).buttons.map((button) => button.text);
}

async function expectEnglishQuotaPage(handle: QuotaPageHandle, title: string): Promise<void> {
  await quotaHeading(handle.page, title).waitFor({ state: "visible", timeout: 5_000 });
  expect.soft(await quotaHeading(handle.page, TITLE).isVisible(), "英文界面下不再显示中文标题「额度」").toBe(false);
  const text = SHORT_NAMES.reduce((acc, name) => acc.replaceAll(name.replace(/\s+/gu, ""), ""), (await quotaPageLines(handle.page, title)).join("").replace(/\s+/gu, ""));
  expect.soft(text.match(HAN_OR_FULLWIDTH)?.[0] ?? "", `英文额度页除用户配的短名外没有中文或全角字（页面文字：${text.slice(0, 400)}）`).toBe("");
  expect.soft(text, "窗口标签切成英文 5 小时").toMatch(/5h|5-?hours?|5hr/iu);
  expect.soft(text, "窗口标签切成英文 7 天").toMatch(/7d|7-?days?/iu);
  await expect.poll(() => quotaRefreshButton(quotaRoot(handle.page, title), /refresh/iu).isVisible(), { message: "刷新按钮切成英文", timeout: 3_000 }).toBe(true);
  const unlimited = await row(handle, ["#3 · 备用", "12%"], "英文：Ultra 无 5 小时上限", title);
  expect.soft(unlimited.text, "「不限」切成英文").toMatch(/unlimited|nolimit/iu);
  await row(handle, ["#6", /expired/iu], "英文：登录过期原因", title);
  await row(handle, ["#5", /rate|limit/iu], "英文：请求受限原因", title);
  const codexEn = await row(handle, ["Codex", "No public query tool available yet"], "英文：Codex 无公开查询工具", title);
  expect.soft(codexEn.text, "英文 Codex 卡片不提示去配 quota_command").not.toContain("quota_command");
}

it("#771 验收 5（电脑 1280×800）：切到英文后额度页标题、分组状态、窗口标签、原因、刷新按钮与底行入口都切换，切回中文复原", async () => {
  const handle = await liveBoard().openPage({ viewport: QUOTA_DESKTOP, touch: false });
  try {
    await openBoardPage(handle.page, "quota", { entryMs: null });
    await waitForQuotaRows(handle);
    expect.soft((await measureBottomNav(handle.page, NAV)).buttons.map((b) => b.text), "中文底行入口").toEqual(["总览", "工单", "更多"]);
    expect.soft(await readMoreMenu(handle.page), "中文「更多」里的入口").toEqual(ZH_MORE);
    await expect.poll(() => quotaRefreshButton(quotaRoot(handle.page, TITLE), /^刷新/u).isVisible(), { message: "中文刷新按钮", timeout: 3_000 }).toBe(true);

    expect.soft(await switchLocale(handle, "Work"), "英文底行入口").toEqual(["Work", "Issues", "More"]);
    const english = await readMoreMenu(handle.page);
    const quotaEn = english[1] ?? "";
    expect.soft([english[0], english[2], english[3]], "英文「更多」里的入口").toEqual(["CI", "Devices", "Switch display language EN/ZH"]);
    expect(quotaEn.length > 0 && !HAN_OR_FULLWIDTH.test(quotaEn), `英文「额度」入口有字且不含中文（实际「${quotaEn}」）`).toBe(true);
    await expectEnglishQuotaPage(handle, quotaEn);

    expect(await switchLocale(handle, "总览"), "切回中文后底行入口复原").toEqual(["总览", "工单", "更多"]);
    expect(await readMoreMenu(handle.page), "切回中文后「更多」里的入口复原").toEqual(ZH_MORE);
    await quotaHeading(handle.page, TITLE).waitFor({ state: "visible", timeout: 5_000 });
  } finally {
    await handle.close();
  }
});
