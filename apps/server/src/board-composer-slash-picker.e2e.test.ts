import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { settleFrames } from "./board-composer-test-fixture.ts";
import {
  clearComposer,
  commandList,
  gate,
  readComposer,
  readOptions,
  readPickerGeometry,
  typeInComposer,
  unavailableMessagePrefix,
  visibleStrings,
} from "./board-composer-slash-picker-page-test-fixture.ts";
import {
  AGY_AGENT_ID,
  CLAUDE_AGENT_ID,
  PICKER_COMMANDS,
  manyCommands,
  withPickerBoard,
  type SlashAnswer,
} from "./board-composer-slash-picker-test-fixture.ts";

// #450 验收标准第 1、2、6–10 条（归并 open / filter / layout / a11y-i18n；中文状态文案已在各功能测试与 states 中覆盖，i18n 仅测英文零中文残留）。
const NAMES = PICKER_COMMANDS.map((c) => c.name);
const WIDE = { width: 1440, height: 900 } as const;
const NARROW = { width: 360, height: 740 } as const;
const MANY = manyCommands(40);
const MANY_NAMES = MANY.map((c) => c.name);
const EDGE_PX = 1;
const PAST_EIGHTH = 11;
const CJK_RE = /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/u;
const LATIN_RE = /[A-Za-z]/u;
const COMMAND_TEXTS = PICKER_COMMANDS.map((c) => `/${c.name} ${c.argumentHint ?? ""} ${c.description}`);

const isCommandData = (s: string): boolean => COMMAND_TEXTS.some((text) => text.includes(s));
const minus = (after: readonly string[], before: readonly string[]): readonly string[] => after.filter((s) => !before.includes(s));

async function namesShownFor(page: Page, typed: string): Promise<readonly (string | null)[]> {
  await clearComposer(page);
  await typeInComposer(page, typed);
  await commandList(page).waitFor({ state: "visible" });
  await page.getByRole("option").first().waitFor({ state: "visible" });
  return (await readOptions(page, NAMES)).options.map((o) => o.name);
}

async function verifyOpenListAndAria(page: Page): Promise<void> {
  expect((await readComposer(page)).value, "发话框一开始是空的").toBe("");
  await typeInComposer(page, "/");
  await commandList(page).waitFor({ state: "visible" });
  await page.getByRole("option").filter({ hasText: "/grilling" }).first().waitFor({ state: "visible" });

  const open = await readComposer(page);
  expect.soft(open.role, "发话框的 role 是 combobox").toBe("combobox");
  expect.soft(open.expanded, "发话框的 aria-expanded 是 true").toBe("true");
  expect.soft(await commandList(page).count(), "有一个看得见的 role=listbox").toBe(1);
  expect.soft(await commandList(page).getByRole("option").count(), "列表里每条命令都是 role=option").toBe(PICKER_COMMANDS.length);

  const start = await readOptions(page, NAMES);
  expect([...start.options.map((o) => o.name)].sort(), "列表里正好是接口返回的全部命令，各一条").toEqual([...NAMES].sort());
  for (const cmd of PICKER_COMMANDS) {
    const text = start.options.find((o) => o.name === cmd.name)?.text ?? "";
    expect.soft(text, `${cmd.name} 这条显示 /名字`).toContain(`/${cmd.name}`);
    expect.soft(text, `${cmd.name} 这条显示参数提示（有的话）`).toContain(cmd.argumentHint ?? "");
    expect.soft(text, `${cmd.name} 这条显示描述`).toContain(cmd.description);
    expect.soft(text.includes("内置"), cmd.builtin ? `内置命令 ${cmd.name} 带「内置」标记` : `非内置命令 ${cmd.name} 不带「内置」标记`).toBe(cmd.builtin);
  }

  const ids = start.options.map((o) => o.id);
  const startIndex = open.activeDescendant === null ? -1 : ids.indexOf(open.activeDescendant);
  expect.soft(open.activeDescendant === null || open.activeDescendant === "" || startIndex >= 0, "打开时 aria-activedescendant 合法").toBe(true);
  expect(ids.every((id) => id !== ""), "每条 option 都有 id").toBe(true);
  await page.keyboard.press("ArrowDown");
  const expectedIndex = startIndex < 0 ? 0 : startIndex + 1;
  expect((await readComposer(page)).activeDescendant, "按↓后 aria-activedescendant 指向下一条").toBe(ids[expectedIndex]);
}

it("验收 1、2、9 归并：打 / 弹出完整命令与读屏属性，表驱动大小写/词前缀筛选与排序，无匹配回车照常发送", async () => {
  await withPickerBoard({}, async (board) => {
    const { page } = board;
    await verifyOpenListAndAria(page);

    for (const [typed, hit, miss] of [
      ["/gri", "grilling", "code-review"],
      ["/GRI", "grilling", "code-review"],
      ["/review", "code-review", "grilling"],
      ["/Review", "code-review", "grilling"],
    ] as const) {
      const shown = await namesShownFor(page, typed);
      expect.soft(shown, `${typed} 筛出 ${hit}`).toContain(hit);
      expect.soft(shown, `${typed} 不含 ${miss}`).not.toContain(miss);
    }

    const ranked = await namesShownFor(page, "/review");
    expect(ranked[0], "整名相同的 review 排第一").toBe("review");
    const auditAt = ranked.indexOf("audit");
    expect(auditAt, "描述里有 Reviewer 的 audit 在列表里").toBeGreaterThanOrEqual(0);
    for (const nameMatch of ["review", "review-pr", "code-review"]) {
      const at = ranked.indexOf(nameMatch);
      expect.soft(at, `名字对上的 ${nameMatch} 在列表里`).toBeGreaterThanOrEqual(0);
      expect.soft(auditAt, `audit 排在 ${nameMatch} 后面`).toBeGreaterThan(at);
    }

    await clearComposer(page);
    await typeInComposer(page, "/zzzq");
    await page.getByText("没有匹配的命令").waitFor({ state: "visible" });
    expect(board.sentTexts(), "回车前还没发").toEqual([]);
    await page.keyboard.press("Enter");
    await expect.poll(() => board.sentTexts(), { message: "无匹配回车后发话接口收到 /zzzq", timeout: 3_000 }).toEqual(["/zzzq"]);
  });
});

it("验收 6 先取一次：打开 Claude 对话未打字已预取清单，接着打 / 直接展示不再发新请求", async () => {
  const first = gate<SlashAnswer>();
  const never = new Promise<SlashAnswer>(() => undefined);
  await withPickerBoard({ answer: ({ index }) => (index === 0 ? first.promise : never) }, async (board) => {
    const { page } = board;
    await expect.poll(() => board.listCalls().length, { message: "打开对话未打字已调用清单接口", timeout: 3_000 }).toBeGreaterThanOrEqual(1);
    expect(board.listCalls(), "只取了一次 Claude 的清单").toEqual([expect.objectContaining({ agentId: CLAUDE_AGENT_ID })]);
    expect((await readComposer(page)).value, "这时还没打字").toBe("");

    const delivered = page.waitForEvent("requestfinished", (req) => req.url().includes("/slash-commands"));
    first.open({ commands: PICKER_COMMANDS });
    await delivered;

    await typeInComposer(page, "/");
    await page.getByRole("option").filter({ hasText: "/grilling" }).first().waitFor({ state: "visible" });
    expect([...(await readOptions(page, NAMES)).options.map((o) => o.name)].sort(), "不等新请求就列出全部命令").toEqual([...NAMES].sort());
  });
});

it("验收 7 agy 的 AI：对话页里打 / 同样弹出命令列表并按当前 AI 拉取清单", async () => {
  await withPickerBoard({ startAgent: "agy" }, async (board) => {
    const { page } = board;
    await typeInComposer(page, "/");
    await commandList(page).waitFor({ state: "visible" });
    await page.getByRole("option").filter({ hasText: "/grilling" }).first().waitFor({ state: "visible" });
    const composer = await readComposer(page);
    expect.soft(composer.value, "/ 打进去了").toBe("/");
    expect.soft(composer.expanded, "发话框标成展开").toBe("true");
    expect(board.listCalls().filter((c) => c.agentId === AGY_AGENT_ID).length, "取了 agy 的清单").toBeGreaterThanOrEqual(1);

    await board.openAgent("claude");
    await typeInComposer(page, "/");
    await expect.poll(() => board.listCalls().filter((c) => c.agentId === CLAUDE_AGENT_ID).length, { timeout: 3_000 }).toBeGreaterThanOrEqual(1);
  });
});

it("验收 8 位置、滚动与窄屏：浮层不挤消息列表且左右对齐胶囊，超 8 条自动滚入可见区，360 窄屏不出视口", async () => {
  await withPickerBoard({ viewport: WIDE, answer: () => ({ commands: MANY }) }, async ({ page }) => {
    const before = (await page.getByTestId("conversation-scroll").boundingBox()) ?? { x: NaN, y: NaN, width: NaN, height: NaN };
    await typeInComposer(page, "/");
    await commandList(page).waitFor({ state: "visible" });
    await page.getByRole("option").filter({ hasText: "/skill-01" }).first().waitFor({ state: "visible" });

    const g = await readPickerGeometry(page);
    expect.soft(g.messages.top, "消息列表上沿不变").toBeCloseTo(before.y, 0);
    expect.soft(g.messages.left, "消息列表左沿不变").toBeCloseTo(before.x, 0);
    expect.soft(g.messages.height, "消息列表高度不变").toBeCloseTo(before.height, 0);
    expect.soft(g.messages.width, "消息列表宽度不变").toBeCloseTo(before.width, 0);
    expect.soft(Math.abs(g.panel.left - g.capsule.left), "列表左边跟发话框对齐").toBeLessThanOrEqual(EDGE_PX);
    expect.soft(Math.abs(g.panel.right - g.capsule.right), "列表右边跟发话框对齐").toBeLessThanOrEqual(EDGE_PX);
    expect(g.scroller, "40 条时列表有滚动层").not.toBeNull();

    for (let guard = 0; guard < PAST_EIGHTH + 3; guard += 1) {
      if ((await readOptions(page, MANY_NAMES)).highlightedIndex >= PAST_EIGHTH) break;
      await page.keyboard.press("ArrowDown");
    }
    expect((await readOptions(page, MANY_NAMES)).highlightedIndex, "按↓移到第 9 条以后").toBeGreaterThanOrEqual(PAST_EIGHTH);
    await expect.poll(async () => {
      const cur = await readPickerGeometry(page);
      return cur.scroller !== null && cur.highlighted !== null
        && cur.highlighted.top >= cur.scroller.top - EDGE_PX && cur.highlighted.bottom <= cur.scroller.bottom + EDGE_PX;
    }, { message: "高亮条目自动滚进列表可见范围", timeout: 2_000 }).toBe(true);

    await page.keyboard.press("Escape");
    await commandList(page).waitFor({ state: "hidden" });
    await page.setViewportSize(NARROW);
    await settleFrames(page);
    await clearComposer(page);
    await typeInComposer(page, "/");
    await commandList(page).waitFor({ state: "visible" });
    await page.getByRole("option").filter({ hasText: "/skill-01" }).first().waitFor({ state: "visible" });
    const ng = await readPickerGeometry(page);
    expect.soft(ng.panel.left >= -0.5 && ng.panel.right <= NARROW.width + 0.5, "窄屏列表左右不超出屏幕").toBe(true);
    expect.soft(ng.panel.top >= -0.5 && ng.panel.bottom <= NARROW.height + 0.5, "窄屏列表上下不超出屏幕").toBe(true);
    const overflow = z.number().parse(await page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth"));
    expect.soft(overflow, "整页没有横向溢出").toBeLessThanOrEqual(1);
  });
});

function builtinBadge(optionText: string): string {
  const cmd = PICKER_COMMANDS.find((c) => c.builtin);
  if (cmd === undefined) return optionText;
  return [`/${cmd.name}`, cmd.argumentHint ?? "", cmd.description].reduce((rest, part) => rest.replace(part, ""), optionText).trim();
}

function expectEnglishOnly(strings: readonly string[], state: string): void {
  expect.soft(strings.filter((s) => CJK_RE.test(s)), `英文界面${state}时列表里没有中文`).toEqual([]);
  expect.soft(strings.some((s) => LATIN_RE.test(s)), `英文界面${state}时列表里有英文固定文字`).toBe(true);
}

async function untilSomethingNew(page: Page, before: readonly string[], what: string): Promise<readonly string[]> {
  await expect.poll(async () => minus(await visibleStrings(page), before).length, { message: what, timeout: 3_000 }).toBeGreaterThan(0);
  return minus(await visibleStrings(page), before);
}

it("验收 10 英文界面：读取中、没有匹配、报错与重试、刷新、内置标记均取自英文词典且无中文残留", async () => {
  let phase: "error" | "normal" = "error";
  const held = gate<SlashAnswer>();
  const answer = ({ index }: { readonly index: number }): SlashAnswer | Promise<SlashAnswer> =>
    (phase === "error" ? "unavailable" : index === 0 ? held.promise : { commands: PICKER_COMMANDS });

  await withPickerBoard({ locales: ["en"], answer }, async (board) => {
    const message = await unavailableMessagePrefix("en");
    const beforeError = await visibleStrings(board.page);
    await typeInComposer(board.page, "/");
    await board.page.getByText(message).first().waitFor({ state: "visible" });
    const errStrings = minus(await visibleStrings(board.page), beforeError);
    expectEnglishOnly(errStrings, "出错");
    expect.soft(errStrings.some((x) => x.includes(message)), "显示英文词典报错").toBe(true);
    expect.soft(errStrings.some((x) => !x.includes(message) && LATIN_RE.test(x)), "同时有英文重试文案").toBe(true);

    phase = "normal";
    await board.reopen();
    const { page } = board;
    const baseline = await visibleStrings(page);
    await typeInComposer(page, "/");
    expectEnglishOnly(await untilSomethingNew(page, baseline, "读取中出现"), "读取中");

    held.open({ commands: PICKER_COMMANDS });
    await commandList(page).getByRole("option").filter({ hasText: "/grilling" }).first().waitFor({ state: "visible" });
    const listShown = minus(await visibleStrings(page), baseline);
    const badge = builtinBadge((await readOptions(page, NAMES)).options.find((o) => o.name === "compact")?.text ?? "");
    expectEnglishOnly(listShown, "显示清单");
    expect.soft(LATIN_RE.test(badge) && !CJK_RE.test(badge), "英文内置标记无中文").toBe(true);
    expect.soft(new Set(listShown.filter((s) => !isCommandData(s))).size, "含内置标记与刷新固定文字").toBeGreaterThanOrEqual(2);

    const beforeNoMatch = listShown.concat(baseline);
    await clearComposer(page);
    await typeInComposer(page, "/zzzq");
    await expect.poll(async () => (await readOptions(page, NAMES)).options.length, { timeout: 3_000 }).toBe(0);
    expectEnglishOnly(await untilSomethingNew(page, beforeNoMatch, "无匹配提示出现"), "没有匹配");
  });
});
