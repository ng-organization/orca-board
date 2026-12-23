import type { Locator } from "playwright-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { resolveLocalMachineDisplayName } from "./adapters/config.ts";
import { readSubtitle } from "./board-header-model-context-943-cases-test-fixture.ts";
import {
  PHONE, claudeReply, startHeaderBoard, type HeaderBoard, type HeaderTerminal, type HeaderWindow,
} from "./board-header-model-context-943-test-fixture.ts";
import { ownerLine } from "./header-telemetry-940-test-fixture.ts";

// #981 验收（看板 e2e，手机 390×844、触屏、手指 tap）：打开名为「负责人：首页项目卡」（role=lead）的对话，
// 标题下的元信息行看得到的字里不再出现「负责人」，也不留开头的「·」或连续的「··」，来源和状态照常；读屏照样读得到「负责人」。
// 对照：不带角色前缀的 claude-liaison（role=liaison），元信息行照常出现「对接」。
// 真后台 + 预打包看板 + 进程内假 herdr-core（#943 夹具）；只读页面上看得到 / 读屏读得到的东西。

const LEAD_NAME = "负责人：首页项目卡";
const LIAISON_NAME = "claude-liaison";
const LOCAL_MACHINE = resolveLocalMachineDisplayName(null);
const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const records = (ask: string) => [ownerLine(1, ask), claudeReply(2, "claude-opus-5-5", 120_000, "好的，马上看。")];
const TERMINALS: readonly HeaderTerminal[] = [
  { address: "t1", name: LEAD_NAME, app: "claude-code", argv: ["claude"], labels: { role: "lead" }, records: records("首页项目卡改好了吗？") },
  { address: "t2", name: LIAISON_NAME, app: "claude-code", argv: ["claude"], labels: { role: "liaison" }, records: records("帮我对接一下。") },
];
const LABELS = {
  "zh-CN": { trigger: /上下文用量/u, sheetTitle: "模型与用量" },
  en: { trigger: /context usage/iu, sheetTitle: "Model & usage" },
} as const;
const COLLAPSED = ':is([data-testid="sidebar-project-list"], [data-testid="project-list"]) :is(button, [role="button"], [role="treeitem"])[aria-expanded="false"]';

let board: HeaderBoard | null = null;

beforeAll(async () => {
  board = await startHeaderBoard(TERMINALS, LABELS);
});

afterAll(async () => {
  await board?.close();
});

async function withPhone(body: (win: HeaderWindow) => Promise<void>): Promise<void> {
  if (board === null) throw new Error("#981 header board was not started");
  const win = await board.open(PHONE, "zh-CN", {});
  try {
    await body(win);
  } finally {
    await win.close();
  }
}

async function tapExpandAll(scope: Locator): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    const toggle = scope.locator(COLLAPSED).filter({ visible: true }).first();
    if ((await toggle.count()) === 0) return;
    await toggle.tap();
  }
}

/** 手机上用手指打开某个 AI 的对话：首页列表在就直接点，不在就先点左上角拉出抽屉再点。 */
async function tapOpenConversation(win: HeaderWindow, address: string, name: string): Promise<void> {
  const list = win.page.getByTestId("project-list").filter({ visible: true }).first();
  const fromList = (await list.count()) > 0;
  const drawer = win.page.locator('[role="dialog"]').filter({ visible: true }).first();
  if (!fromList) {
    await win.page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).first().tap();
    await drawer.waitFor({ state: "visible", timeout: 5_000 });
  }
  const scope = fromList ? list : drawer;
  await tapExpandAll(scope);
  await scope.getByTestId(`agent-open-m1:${address}`).first().tap();
  if (!fromList) await drawer.waitFor({ state: "hidden", timeout: 4_000 });
  await win.header.locator("h2").filter({ hasText: name }).waitFor({ state: "visible", timeout: 5_000 });
}

const SpokenSchema = z.array(z.string());

/** 读屏读得到的字：元信息行全部文字（aria-hidden 的不算）、页头里的 aria-label。 */
async function readSpoken(win: HeaderWindow): Promise<readonly string[]> {
  await win.meta.waitFor({ state: "visible", timeout: 5_000 });
  return SpokenSchema.parse(await win.page.evaluate(`(() => {
    const meta = document.querySelector('[data-testid="conversation-view"] header [data-testid="conversation-header-meta"]');
    if (meta === null) throw new Error("missing conversation header meta");
    const copy = meta.cloneNode(true);
    for (const hidden of copy.querySelectorAll('[aria-hidden="true"]')) hidden.remove();
    const labels = [...meta.closest("header").querySelectorAll("[aria-label]")].map((el) => el.getAttribute("aria-label") ?? "");
    return [copy.textContent ?? "", ...labels];
  })()`));
}

async function readHeaderFacts(win: HeaderWindow) {
  const [title, meta, spoken] = [await win.header.locator("h2").first().innerText(), await readSubtitle(win.meta), await readSpoken(win)];
  return { title, meta, spoken };
}

it("#981 手机 390×844 tap 打开「负责人：首页项目卡」（role=lead）：标题照常，元信息行看得到的字里没有「负责人」、不留多余「·」，来源和状态照常，读屏仍读得到「负责人」", async () => {
  await withPhone(async (win) => {
    await tapOpenConversation(win, "t1", LEAD_NAME);
    const facts = async () => {
      const seen = await readHeaderFacts(win);
      return {
        "标题可见且包含「负责人：首页项目卡」": (await win.header.locator("h2").first().isVisible()) && seen.title.includes(LEAD_NAME),
        "元信息行不含「负责人」": !seen.meta.includes("负责人"),
        "元信息行不以「·」开头": !seen.meta.startsWith("·"),
        "元信息行没有连续的「··」": !seen.meta.includes("··"),
        "元信息行以设备名和来源 Claude Code 开头、以状态「处理中」结尾": new RegExp(`^${escapeRe(LOCAL_MACHINE)}·Claude Code·.*处理中$`, "u").test(seen.meta),
        "读屏仍读得到「负责人」": seen.spoken.some((text) => text.includes("负责人")),
      };
    };
    await expect.poll(facts, { message: "「负责人：首页项目卡」的页头", timeout: 8_000 }).toEqual({
      "标题可见且包含「负责人：首页项目卡」": true,
      "元信息行不含「负责人」": true,
      "元信息行不以「·」开头": true,
      "元信息行没有连续的「··」": true,
      "元信息行以设备名和来源 Claude Code 开头、以状态「处理中」结尾": true,
      "读屏仍读得到「负责人」": true,
    });
  });
});

it("#981 对照：手机 390×844 tap 打开不带角色前缀的 claude-liaison（role=liaison），元信息行照常以「对接·<设备名>·Claude Code」开头", async () => {
  await withPhone(async (win) => {
    await tapOpenConversation(win, "t2", LIAISON_NAME);
    await expect.poll(() => readSubtitle(win.meta), { message: "claude-liaison 的页头元信息行", timeout: 8_000 }).toMatch(new RegExp(`^对接·${escapeRe(LOCAL_MACHINE)}·Claude Code·.*处理中$`, "u"));
    expect(await win.header.locator("h2").first().innerText()).toBe(LIAISON_NAME);
  });
});
