import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { expandCollapsedProjects } from "./board-browser-test-fixture.ts";
import { readTokenColor, withShellBoard, type ShellTerminal } from "./board-shell-test-fixture.ts";

// #398 验收第 5 条：空状态，窗口 1920×1080。按已有的 data-testid 找：认证说明卡 auth-required、
// 「加载中」board-loading、「没有运行中的 AI」board-empty、对话区空状态 conversation-empty。
const VIEWPORT = { width: 1920, height: 1080 } as const;
const TERMINALS: readonly ShellTerminal[] = [{ address: "t1", name: "alpha-idle", project: "alpha-repo", status: "unreported" }];

const CenteringSchema = z.object({ width: z.number(), leftGap: z.number(), rightGap: z.number() });

// 留白按卡片外面第一层比它宽的元素的内容区量（卡片在这块里居中即算居中，不认是哪种元素）。
async function readCentering(page: Page, testId: string): Promise<z.infer<typeof CenteringSchema>> {
  return CenteringSchema.parse(await page.evaluate(`(() => {
    const card = document.querySelector('[data-testid="${testId}"]');
    const r = card.getBoundingClientRect();
    let host = card.parentElement;
    while (host !== null && host.getBoundingClientRect().width <= r.width + 4) host = host.parentElement;
    const h = host.getBoundingClientRect();
    const cs = getComputedStyle(host);
    const innerLeft = h.left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft);
    const innerRight = h.right - parseFloat(cs.borderRightWidth) - parseFloat(cs.paddingRight);
    return { width: r.width, leftGap: r.left - innerLeft, rightGap: innerRight - r.right };
  })()`));
}

const QuietSchema = z.object({ framed: z.array(z.string()), backgrounds: z.array(z.string()), page: z.string() });

// 「没有边框」：这块和它里面每个元素四边都没有画出来的边框；「背景跟页底相同」：这块和它里面每个元素
// 实际透出来的底色（自己不透明就用自己的，透明就往外找）都等于页底（body 实际的底色）。
async function readQuietness(page: Page, testId: string): Promise<z.infer<typeof QuietSchema>> {
  return QuietSchema.parse(await page.evaluate(`(() => {
    const root = document.querySelector('[data-testid="${testId}"]');
    const clear = (c) => c === "transparent" || /^rgba\\([^)]*,\\s*0(\\.0+)?\\)$/.test(c);
    const shownBg = (el) => {
      for (let n = el; n !== null; n = n.parentElement) { const c = getComputedStyle(n).backgroundColor; if (!clear(c)) return c; }
      return getComputedStyle(document.documentElement).backgroundColor;
    };
    const sides = ["Top", "Right", "Bottom", "Left"];
    const all = [root, ...root.querySelectorAll("*")];
    const framed = all.filter((el) => {
      const cs = getComputedStyle(el);
      return sides.some((s) => cs["border" + s + "Style"] !== "none" && parseFloat(cs["border" + s + "Width"]) > 0);
    }).map((el) => (el.textContent.trim().slice(0, 40) || el.tagName));
    return { framed, backgrounds: [...new Set(all.map(shownBg))], page: shownBg(document.body) };
  })()`));
}

async function readQuietWhenShown(page: Page, testId: string): Promise<z.infer<typeof QuietSchema>> {
  await page.getByTestId(testId).waitFor({ state: "visible", timeout: 5_000 });
  return readQuietness(page, testId);
}

it("#398 验收 5 空状态：1920×1080 认证说明卡宽度不超过 480px，且左右留白相等（差不超过 2px）", async () => {
  await withShellBoard(TERMINALS, async ({ openBoard }) => {
    const page = await openBoard({ viewport: VIEWPORT, locale: "zh-CN", signIn: false });
    await page.getByTestId("auth-required").waitFor({ state: "visible", timeout: 5_000 });
    const card = await readCentering(page, "auth-required");
    expect(card.width, "认证说明卡宽度不超过 480px").toBeLessThanOrEqual(480);
    expect(Math.abs(card.leftGap - card.rightGap), `认证说明卡左右留白相等（左 ${String(card.leftGap)}，右 ${String(card.rightGap)}）`).toBeLessThanOrEqual(2);
  });
});

it("#398 验收 5 空状态：1920×1080「加载中」没有边框、背景跟页底相同", async () => {
  await withShellBoard(TERMINALS, async ({ openBoard, proxy }) => {
    const gate = proxy.dropActiveSseAndGateNextReconnect();
    const page = await openBoard({ viewport: VIEWPORT, locale: "zh-CN", waitForList: false });
    await gate.nextRequestReady;
    const quiet = await readQuietWhenShown(page, "board-loading");
    gate.release();
    expect(quiet.framed, "「加载中」没有边框").toEqual([]);
    expect(quiet.backgrounds, "「加载中」背景跟页底相同").toEqual([quiet.page]);
  });
});

it("#398 验收 5 空状态：1920×1080「没有运行中的 AI」没有边框、背景跟页底相同", async () => {
  await withShellBoard([], async ({ openBoard }) => {
    const page = await openBoard({ viewport: VIEWPORT, locale: "zh-CN" });
    const quiet = await readQuietWhenShown(page, "board-empty");
    expect(quiet.framed, "「没有运行中的 AI」没有边框").toEqual([]);
    expect(quiet.backgrounds, "「没有运行中的 AI」背景跟页底相同").toEqual([quiet.page]);
  });
});

// 1920×1080 量到的对话区空状态样子（#643 U6 按补画 7-2 翻新：17px 紧行高标题 + 13px/1.6 弱化色说明，无描边透明底）：不量位置和宽高，只量看得见的样式。颜色写成取值表的名字。
interface Look {
  readonly color: string;
  readonly fontSize: string;
  readonly fontWeight: string;
  readonly lineHeight: string;
  readonly padding: string;
  readonly margin?: string;
}
const FRAMELESS = { textAlign: "center", backgroundColor: "rgba(0, 0, 0, 0)", border: "0px solid 0px solid 0px solid 0px solid", borderRadius: "0px 0px 0px 0px", boxShadow: "none", opacity: "1" };
const BEFORE: Readonly<Record<string, Readonly<Record<string, Look>>>> = {
  "conversation-empty": {
    "(整块)": { color: "--color-text-primary", fontSize: "13px", fontWeight: "400", lineHeight: "18.2px", padding: "24px 16px 24px 16px" },
    还没有对话内容: { color: "--color-text-primary", fontSize: "17px", fontWeight: "600", lineHeight: "20.4px", padding: "0px 0px 0px 0px", margin: "0px 0px 0px 0px" },
    "这个 AI 刚启动还没说过话，开始对话后会实时显示在这里。": { color: "--color-text-muted", fontSize: "13px", fontWeight: "400", lineHeight: "20.8px", padding: "0px 0px 0px 0px", margin: "0px 0px 0px 0px" },
  },
};

async function readLooks(page: Page, testId: string): Promise<Record<string, Record<string, string>>> {
  return z.record(z.string(), z.record(z.string(), z.string())).parse(await page.evaluate(`(() => {
    const root = document.querySelector('[data-testid="${testId}"]');
    const four = (cs, f) => ["Top", "Right", "Bottom", "Left"].map(f).join(" ");
    const look = (el, isRoot) => {
      const cs = getComputedStyle(el);
      const out = { textAlign: cs.textAlign, color: cs.color, backgroundColor: cs.backgroundColor, boxShadow: cs.boxShadow, opacity: cs.opacity,
        border: four(cs, (s) => cs["border" + s + "Width"] + " " + cs["border" + s + "Style"]),
        borderRadius: [cs.borderTopLeftRadius, cs.borderTopRightRadius, cs.borderBottomRightRadius, cs.borderBottomLeftRadius].join(" "),
        fontSize: cs.fontSize, fontWeight: cs.fontWeight, lineHeight: cs.lineHeight, padding: four(cs, (s) => cs["padding" + s]) };
      if (!isRoot) out.margin = four(cs, (s) => cs["margin" + s]);
      return out;
    };
    const result = { "(整块)": look(root, true) };
    for (const el of root.querySelectorAll("*")) if (el.childElementCount === 0 && el.textContent.trim() !== "") result[el.textContent.trim()] = look(el, false);
    return result;
  })()`));
}

async function expectedLooks(page: Page, testId: string): Promise<Record<string, Record<string, string>>> {
  const expected: Record<string, Record<string, string>> = {};
  for (const [part, look] of Object.entries(BEFORE[testId] ?? {})) {
    expected[part] = { ...FRAMELESS, ...look, color: await readTokenColor(page, look.color) };
  }
  return expected;
}

it("#398 验收 5 空状态（防改坏，现在就该过）：1920×1080 对话区空状态样子跟改前一样", async () => {
  await withShellBoard(TERMINALS, async ({ openBoard }) => {
    const page = await openBoard({ viewport: VIEWPORT, locale: "zh-CN" });
    await expandCollapsedProjects(page);
    await page.getByTestId("sidebar-project-list").getByText("alpha-idle", { exact: true }).first().click();
    await page.getByTestId("conversation-empty").waitFor({ state: "visible", timeout: 5_000 });
    expect(await readLooks(page, "conversation-empty"), "对话区空状态的样子跟改前一样").toEqual(await expectedLooks(page, "conversation-empty"));
  });
});
