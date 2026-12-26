import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { readStatus, type Box, type StatusPlace } from "./board-row-styles-measure-test-fixture.ts";
import { nearestKind, pictureOf, type IconPicture } from "./board-row-styles-pixels-test-fixture.ts";
import { overviewRow, withRowStylesBoard, type BoardLocale, type RowStylesBoard } from "./board-row-styles-test-fixture.ts";

// #399 验收标准 6（按决定第 81 条与 #647 U10 更新）：
// - 窄屏总览与桌面左栏统一为项目卡列表：每行不显示可见状态文字（状态靠 12px 彩点形状/底色区分，读屏照旧念完整细分状态）；
// - 对话页头保持「12px 图标 + 语义色完整状态文字」，图标形状与左栏六种彩点一致。
type DotKind = "waiting" | "error" | "working" | "unseen" | "seen" | "unreported";
const KIND_SAMPLES: Readonly<Record<DotKind, string>> = {
  waiting: "deep-ai",
  error: "broken-ai",
  working: "busy-ai",
  unseen: "reply-ai",
  seen: "lead-ai",
  unreported: "silent-ai",
};

const STATUS_TEXT: Readonly<Record<BoardLocale, Readonly<Record<string, string>>>> = {
  "zh-CN": {
    "deep-ai": "等你 · 要批准", "broken-ai": "出错", "busy-ai": "处理中", "remote-ai": "处理中",
    "reply-ai": "待查看", "lead-ai": "完成", "quiet-ai": "完成", "silent-ai": "未知",
  },
  en: {
    "deep-ai": "Waiting · Approval", "broken-ai": "Error", "busy-ai": "Processing", "remote-ai": "Processing",
    "reply-ai": "To review", "lead-ai": "Done", "quiet-ai": "Done", "silent-ai": "Unknown",
  },
};
const OVERVIEW_AIS = Object.keys(STATUS_TEXT["zh-CN"]);
const HEADER_AIS = ["deep-ai", "broken-ai", "busy-ai", "reply-ai", "quiet-ai", "silent-ai"];
const BOTH: readonly BoardLocale[] = ["zh-CN", "en"];
const textOf = (locale: BoardLocale, name: string): string => STATUS_TEXT[locale][name] ?? `missing text for ${name}`;

const GOOD_HEADER_LOOK = { 状态文字看得到: true, 背景透明: true, 前面一个12px图标: true };

async function lookAt(page: Page, place: StatusPlace, text: string): Promise<{ verdict: typeof GOOD_HEADER_LOOK; icon: Box | null; detail: unknown }> {
  if (place.kind === "overview-row") await overviewRow(page, place.name).scrollIntoViewIfNeeded();
  const look = await readStatus(page, place, text);
  return {
    verdict: { 状态文字看得到: look.matches > 0, 背景透明: look.matches > 0 && look.backgrounds.length === 0, 前面一个12px图标: look.icons.length === 1 },
    icon: look.icons.length === 1 ? (look.icons[0] ?? null) : null,
    detail: look,
  };
}

async function overviewDotBox(page: Page, name: string): Promise<Box | null> {
  const row = overviewRow(page, name);
  await row.scrollIntoViewIfNeeded();
  const dot = row.locator("[data-status-dot] svg, [data-status-dot]").first();
  const box = await dot.boundingBox();
  if (box === null) return null;
  return { left: box.x, top: box.y, right: box.x + box.width, bottom: box.y + box.height, width: box.width, height: box.height };
}

async function sidebarDots(board: RowStylesBoard): Promise<{ kinds: Record<string, string>; references: Record<string, IconPicture> }> {
  const sidebar = board.page.locator("aside.board-sidebar");
  const dotOf = (name: string) => sidebar.getByRole("treeitem").filter({ has: board.page.getByText(name, { exact: true }) }).locator("[data-status-dot]").first();
  const kinds: Record<string, string> = {};
  for (const name of OVERVIEW_AIS) kinds[name] = (await dotOf(name).getAttribute("data-status-dot")) ?? "none";
  const references: Record<string, IconPicture> = {};
  for (const [kind, sample] of Object.entries(KIND_SAMPLES)) {
    const box = await dotOf(sample).boundingBox();
    if (box === null) throw new Error(`no left-column dot for ${sample}`);
    references[kind] = await pictureOf(board.page, { left: box.x, top: box.y, right: box.x + box.width, bottom: box.y + box.height, width: box.width, height: box.height });
  }
  return { kinds, references };
}

async function pictureOrNull(page: Page, icon: Box | null): Promise<IconPicture | null> {
  return icon === null ? null : pictureOf(page, icon);
}

async function kindReport(board: RowStylesBoard, pictures: Readonly<Record<string, IconPicture | null>>): Promise<{ got: Record<string, unknown>; want: Record<string, unknown>; dotKinds: Set<string> }> {
  const { kinds, references } = await sidebarDots(board);
  const got: Record<string, unknown> = {};
  const want: Record<string, unknown> = {};
  for (const [name, picture] of Object.entries(pictures)) {
    const nearest = picture === null ? { kind: "没有图标", distances: {} } : nearestKind(picture, references);
    got[name] = { 图标种类: nearest.kind, 左栏彩点: kinds[name], 形状差: nearest.distances };
    want[name] = { 图标种类: kinds[name], 左栏彩点: kinds[name] };
  }
  return { got, want, dotKinds: new Set(Object.keys(pictures).map((name) => kinds[name] ?? "none")) };
}

it("#399 标准 6（决定第 81 条）总览状态：中、英文下总览每个 AI 行不显示可见状态词，且有一个可见状态彩点", async () => {
  await withRowStylesBoard({ locales: BOTH }, async (board) => {
    const got: Record<string, unknown> = {};
    for (const name of OVERVIEW_AIS) {
      const { verdict } = await lookAt(board.page, { kind: "overview-row", name }, textOf(board.locale, name));
      const dot = await overviewRow(board.page, name).locator("[data-status-dot]").count();
      got[name] = { 无可见状态词: !verdict.状态文字看得到, 有状态彩点: dot === 1 };
    }
    expect(got, `${board.locale}：总览每个 AI 行不带状态词且有唯一状态彩点`).toEqual(
      Object.fromEntries(OVERVIEW_AIS.map((n) => [n, { 无可见状态词: true, 有状态彩点: true }])),
    );
  });
});

it("#399 标准 6（决定第 81 条）总览状态：每个 AI 行的状态彩点种类与左栏彩点一致（六种都对得上，按截图形状认）", async () => {
  await withRowStylesBoard({ locales: ["zh-CN"] }, async (board) => {
    const pictures: Record<string, IconPicture | null> = {};
    for (const name of OVERVIEW_AIS) {
      const dot = overviewRow(board.page, name).locator("[data-status-dot]").first();
      const box = await dot.boundingBox();
      pictures[name] = await pictureOrNull(
        board.page,
        box === null ? await overviewDotBox(board.page, name) : { left: box.x, top: box.y, right: box.x + box.width, bottom: box.y + box.height, width: box.width, height: box.height },
      );
    }
    await board.open("quiet-ai");
    const { got, want, dotKinds } = await kindReport(board, pictures);
    expect(dotKinds, "这些 AI 在左栏的彩点六种都有").toEqual(new Set(["waiting", "error", "working", "unseen", "seen", "unreported"]));
    expect(got, "总览状态彩点的种类 = 左栏彩点的种类").toMatchObject(want);
  });
});

it("#399 标准 6 总览状态：中、英文下总览每个 AI 行，读屏读得到完整状态文字（照旧）", async () => {
  await withRowStylesBoard({ locales: BOTH }, async (board) => {
    const missing: string[] = [];
    for (const name of OVERVIEW_AIS) {
      const snapshot = await overviewRow(board.page, name).ariaSnapshot();
      if (!snapshot.includes(textOf(board.locale, name))) missing.push(`${name} 缺「${textOf(board.locale, name)}」：${snapshot.replace(/\s+/gu, " ")}`);
    }
    expect(missing, `${board.locale}：总览每行在读屏看到的内容里有完整状态文字`).toEqual([]);
  });
});

async function openInSidebar(board: RowStylesBoard, name: string): Promise<void> {
  await board.open(name);
  await expect.poll(() => board.page.getByTestId("conversation-view").getByRole("heading", { level: 2 }).first().textContent(), {
    message: `对话页打开的是 ${name}`, timeout: 3_000,
  }).toBe(name);
}

function headerStatusTextOf(locale: BoardLocale, name: string): string {
  if (name === "deep-ai") return locale === "zh-CN" ? "等你" : "Waiting";
  if (name === "busy-ai") return locale === "zh-CN" ? "等手下（1 个）" : "Waiting on 1";
  return textOf(locale, name);
}

function headerFullTextOf(locale: BoardLocale, name: string): string {
  if (name === "busy-ai") return locale === "zh-CN" ? "等手下（1 个：deep-ai）" : "Waiting on 1 (deep-ai)";
  return textOf(locale, name);
}

it.each(BOTH)("#399 标准 6 对话页头状态：%s 界面下对话页头的状态文字照词典（等你折叠为单字）、背景透明（没有色块）、前面有一个 12px 图标；读屏读得到完整状态文字", async (locale) => {
  await withRowStylesBoard({ locales: [locale], blockMarkRead: true }, async (board) => {
    const got: Record<string, unknown> = {};
    for (const name of HEADER_AIS) {
      await openInSidebar(board, name);
      const visibleText = headerStatusTextOf(board.locale, name);
      const fullText = headerFullTextOf(board.locale, name);
      const { verdict, detail } = await lookAt(board.page, { kind: "conversation-header" }, visibleText);
      const heard = (await board.page.getByTestId("conversation-view").ariaSnapshot()).includes(fullText);
      got[name] = { ...verdict, 读屏读得到: heard, 量到: detail };
    }
    expect(got, `${board.locale}：对话页头的状态`).toMatchObject(Object.fromEntries(HEADER_AIS.map((n) => [n, { ...GOOD_HEADER_LOOK, 读屏读得到: true }])));
  });
});

it("#399 标准 6 对话页头状态：页头状态前的图标，种类跟同一个 AI 在左栏的彩点一致（六种都对得上，按截图形状认）", async () => {
  await withRowStylesBoard({ locales: ["zh-CN"], blockMarkRead: true }, async (board) => {
    const pictures: Record<string, IconPicture | null> = {};
    for (const name of HEADER_AIS) {
      await openInSidebar(board, name);
      pictures[name] = await pictureOrNull(board.page, (await lookAt(board.page, { kind: "conversation-header" }, headerStatusTextOf("zh-CN", name))).icon);
    }
    const { got, want, dotKinds } = await kindReport(board, pictures);
    expect(dotKinds, "打开过的 AI 在左栏的彩点六种都有（reply-ai 保持没看）").toEqual(new Set(["waiting", "error", "working", "unseen", "seen", "unreported"]));
    expect(got, "对话页头状态图标的种类 = 左栏彩点的种类").toMatchObject(want);
  });
});
