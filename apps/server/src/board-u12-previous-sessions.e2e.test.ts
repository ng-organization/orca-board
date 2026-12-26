import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { settleFrames } from "./board-composer-test-fixture.ts";
import { openAgentConversation, type U5Locale } from "./board-conversation-u5-test-fixture.ts";
import {
  U12_AGENT_ID,
  U12_AGENT_NAME,
  U12_LAST_REPLY_MARK,
  U12_MOBILE,
  U12_OLD_SESSION_REPLY,
  hasVisibleComposerInput,
  openConversationMenuEntry,
  readStageHeader,
  readViewportBounds,
  withU12Board,
  type StageHeaderInfo,
} from "./board-u12-test-fixture.ts";

// #649 U12 验收测试（验收项 2：之前的对话）：
// 从对话页右上「⋯」进入，页头返回箭头回对话、页头显示「之前的对话」、底部无输入框；
// 每行三项齐（第 N 次对话、开始时间 startedAt 而非 lastActivityAt、对话标题，title 为 null 时只显示两项）；
// 「当前」小标只出现一次且只在当前对话上；点开旧对话页头写「第 N 次对话 · 只读」和开始时间。

const MENU_SESSIONS_RE: Readonly<Record<U5Locale, RegExp>> = {
  "zh-CN": /^之前的对话$/u,
  en: /^Previous conversations$/iu,
};

const HEADER_SESSIONS_RE: Readonly<Record<U5Locale, RegExp>> = {
  "zh-CN": /之前的对话/u,
  en: /Previous conversations/iu,
};

const BACK_LABEL_RE: Readonly<Record<U5Locale, RegExp>> = {
  "zh-CN": /返回/u,
  en: /back/iu,
};

const CURRENT_BADGE_RE: Readonly<Record<U5Locale, RegExp>> = {
  "zh-CN": /当前/gu,
  en: /\bCurrent\b/giu,
};

const OLD_HEADER_SUB_RE: Readonly<Record<U5Locale, RegExp>> = {
  "zh-CN": /第\s*1\s*次对话\s*·\s*3月\s*4日\s*0?9:15\s*·\s*只读$/u,
  en: /(?:Conversation|Session)\s*#?1\s*·\s*Mar\s*4,\s*0?9:15\s*AM\s*·\s*Read-only$/iu,
};

interface SessionRowExpectation {
  readonly order: number;
  readonly orderRe: Readonly<Record<U5Locale, RegExp>>;
  readonly startedAtRe: Readonly<Record<U5Locale, RegExp>>;
  readonly forbiddenLastActivityRe: RegExp;
  readonly title: string | null;
  readonly isCurrent: boolean;
}

const SESSION_EXPECTATIONS: readonly SessionRowExpectation[] = [
  {
    order: 1,
    orderRe: { "zh-CN": /第\s*1\s*次对话/u, en: /(?:Conversation|Session)\s*#?1\b/iu },
    startedAtRe: { "zh-CN": /(?:3月\s*4日|0?3[-/]0?4).*0?9:15/u, en: /(?:Mar\s*4|0?3[-/]0?4).*0?9:15/iu },
    forbiddenLastActivityRe: /8月\s*19日|Aug\s*19|0?8[-/]19|:40\b/iu,
    title: "Viewport spacing audit",
    isCurrent: false,
  },
  {
    order: 2,
    orderRe: { "zh-CN": /第\s*2\s*次对话/u, en: /(?:Conversation|Session)\s*#?2\b/iu },
    startedAtRe: { "zh-CN": /(?:4月\s*6日|0?4[-/]0?6).*10:22/u, en: /(?:Apr\s*6|0?4[-/]0?6).*10:22/iu },
    forbiddenLastActivityRe: /9月\s*25日|Sep\s*25|0?9[-/]25|:51\b/iu,
    title: null,
    isCurrent: false,
  },
  {
    order: 3,
    orderRe: { "zh-CN": /第\s*3\s*次对话/u, en: /(?:Conversation|Session)\s*#?3\b/iu },
    startedAtRe: { "zh-CN": /(?:5月\s*7日|0?5[-/]0?7).*11:33/u, en: /(?:May\s*7|0?5[-/]0?7).*11:33/iu },
    forbiddenLastActivityRe: /11月\s*28日|Nov\s*28|11[-/]28|:59\b/iu,
    title: "Header safe area check",
    isCurrent: true,
  },
];

const SessionListSnapshotSchema = z.object({
  rows: z.array(z.object({ text: z.string(), height: z.number() })),
  containerText: z.string(),
});

async function readSessionRows(page: Page): Promise<z.infer<typeof SessionListSnapshotSchema>> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`(() => {
    const shown = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; };
    const norm = (s) => s.replace(/\\s+/g, " ").trim();
    const view = document.querySelector('[data-testid="conversation-view"]') ?? document.body;
    const candidates = [...view.querySelectorAll('li button, [role="listitem"] button, li')].filter(
      (el) => shown(el) && el.closest("header") === null && el.closest("aside") === null,
    );
    const leafButtons = candidates.filter((el) => el.tagName === "BUTTON");
    const items = leafButtons.length > 0 ? leafButtons : candidates;
    const rows = items.map((el) => ({ text: norm(el.innerText ?? el.textContent ?? ""), height: el.getBoundingClientRect().height }))
      .filter((r) => /(?:第\\s*\\d+\\s*次|Conversation\\s*#?\\d+|Session\\s*#?\\d+)/iu.test(r.text));
    return { rows, containerText: rows.map((r) => r.text).join(" | ") };
  })()`);
  return SessionListSnapshotSchema.parse(raw);
}

function findLeftBackButton(header: StageHeaderInfo, locale: U5Locale): StageHeaderInfo["buttons"][number] | null {
  const candidates = header.buttons.filter(
    (b) => b.testId !== "mobile-drawer-trigger" && !b.hasMenuPopup && b.right <= header.titleLeft + 16,
  );
  return candidates.find((b) => BACK_LABEL_RE[locale].test(`${b.ariaLabel} ${b.title} ${b.text}`)) ?? null;
}

async function readTopAreaText(page: Page): Promise<string> {
  await settleFrames(page);
  return z.string().parse(await page.evaluate(`(() => {
    const shown = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; };
    const norm = (s) => s.replace(/\\s+/g, " ").trim();
    const view = document.querySelector('[data-testid="conversation-view"]');
    if (view === null) throw new Error("missing conversation-view");
    const scroller = view.querySelector('[data-testid="conversation-scroll"]');
    const cutoff = scroller !== null ? scroller.getBoundingClientRect().top + 2 : 220;
    const parts = [];
    const walker = document.createTreeWalker(view, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
      const el = n.parentElement;
      if (el === null || !shown(el) || el.closest('[data-testid="conversation-scroll"]') !== null) continue;
      if (el.getBoundingClientRect().bottom <= cutoff) {
        const txt = norm(n.data);
        if (txt.length > 0) parts.push(txt);
      }
    }
    return norm(parts.join(" "));
  })()`));
}

function assertSessionRowsMatch(
  locale: U5Locale,
  snap: z.infer<typeof SessionListSnapshotSchema>,
): void {
  expect.soft(snap.rows.length, `${locale} 之前的对话应展示 3 条会话（实测 ${String(snap.rows.length)}）`).toBe(3);
  const currentMatches = snap.containerText.match(CURRENT_BADGE_RE[locale]) ?? [];
  expect.soft(currentMatches.length, `${locale} 「当前」小标只出现一次`).toBe(1);

  for (const spec of SESSION_EXPECTATIONS) {
    const row = snap.rows.find((r) => spec.orderRe[locale].test(r.text));
    expect.soft(row, `${locale} 应包含第 ${String(spec.order)} 次对话行（实测：${snap.containerText}）`).toBeDefined();
    if (row === undefined) continue;
    expect.soft(row.text, `${locale} 第 ${String(spec.order)} 次对话应显示 startedAt 开始时间`).toMatch(spec.startedAtRe[locale]);
    expect.soft(row.text, `${locale} 第 ${String(spec.order)} 次对话不能误显示 lastActivityAt`).not.toMatch(spec.forbiddenLastActivityRe);
    if (spec.title !== null) {
      expect.soft(row.text, `${locale} 第 ${String(spec.order)} 次对话应显示对话标题`).toContain(spec.title);
    } else {
      expect.soft(row.text, `${locale} 无标题会话不应输出 null/undefined`).not.toMatch(/\b(?:null|undefined)\b/iu);
      expect.soft(row.height, `${locale} 无标题会话行高正常`).toBeGreaterThan(20);
    }
    const rowCurrentCount = (row.text.match(CURRENT_BADGE_RE[locale]) ?? []).length;
    expect.soft(rowCurrentCount, `${locale} 第 ${String(spec.order)} 次对话「当前」小标数量`).toBe(spec.isCurrent ? 1 : 0);
  }
}

it("#649 验收 2（之前的对话列表）：从「⋯」进入后页头含返回箭头与「之前的对话」、底部无输入框、每行三项齐且用 startedAt、「当前」只一次、点返回回对话", async () => {
  await withU12Board(async ({ openPage }) => {
    for (const locale of ["zh-CN", "en"] as const) {
      const page = await openPage({ viewport: U12_MOBILE, locale, mockSessions: true });
      await openAgentConversation(page, U12_AGENT_ID);
      await page.getByText(U12_LAST_REPLY_MARK).waitFor({ state: "visible", timeout: 8_000 });

      await openConversationMenuEntry(page, MENU_SESSIONS_RE[locale]);
      await expect.poll(async () => (await readSessionRows(page)).rows.length, { timeout: 5_000 }).toBeGreaterThanOrEqual(3);

      const header = await readStageHeader(page);
      const headerFull = `${header.titleText} ${header.metaText}`;
      expect.soft(headerFull, `${locale} 页头应显示「之前的对话」`).toMatch(HEADER_SESSIONS_RE[locale]);
      const backBtn = findLeftBackButton(header, locale);
      expect.soft(backBtn, `${locale} 之前的对话页头左侧应有返回箭头按钮`).not.toBeNull();
      expect.soft(await hasVisibleComposerInput(page), `${locale} 之前的对话列表底部不应出现输入框`).toBe(false);

      const bounds = await readViewportBounds(page);
      expect.soft(bounds.scrollWidth, `${locale} 390×844 之前的对话列表无横向溢出`).toBeLessThanOrEqual(bounds.clientWidth + 1);

      assertSessionRowsMatch(locale, await readSessionRows(page));

      if (backBtn !== null) {
        const backLocator = page.locator("header").filter({ visible: true }).first()
          .locator('button:not([data-testid="mobile-drawer-trigger"]):not([aria-haspopup="menu"])')
          .filter({ visible: true }).first();
        await backLocator.click();
        await page.getByTestId("composer-textarea").waitFor({ state: "visible", timeout: 5_000 });
        await page.getByText(U12_LAST_REPLY_MARK).waitFor({ state: "visible", timeout: 5_000 });
      }
      await page.context().close();
    }
  });
});

it("#649 验收 2（点开旧的一次对话）：页头显示 AI 名与「第 N 次对话 · 开始时间 · 只读」，时间用 startedAt（非 lastActivityAt），不卡 U18 底部条样式", async () => {
  await withU12Board(async ({ openPage }) => {
    for (const locale of ["zh-CN", "en"] as const) {
      const page = await openPage({ viewport: U12_MOBILE, locale, mockSessions: true });
      await openAgentConversation(page, U12_AGENT_ID);
      await page.getByText(U12_LAST_REPLY_MARK).waitFor({ state: "visible", timeout: 8_000 });

      await openConversationMenuEntry(page, MENU_SESSIONS_RE[locale]);
      const oldSessionBtn = page.locator("li button, [role='listitem'] button")
        .filter({ hasText: /Viewport spacing audit/u }).first();
      await oldSessionBtn.waitFor({ state: "visible", timeout: 5_000 });
      await oldSessionBtn.click();

      await page.getByText(U12_OLD_SESSION_REPLY).waitFor({ state: "visible", timeout: 6_000 });

      const header = await readStageHeader(page);
      const topText = await readTopAreaText(page);
      expect.soft(header.titleText, `${locale} 旧对话页头大字为 AI 名字`).toBe(U12_AGENT_NAME);
      expect.soft(`${header.titleText} ${header.metaText}`, `${locale} 旧对话页头写「第 1 次对话 · 开始时间 · 只读」`).toMatch(OLD_HEADER_SUB_RE[locale]);
      expect.soft(topText, `${locale} 旧对话页头/顶部条应显示 startedAt 开始时间`).toMatch(SESSION_EXPECTATIONS[0]?.startedAtRe[locale] ?? /09:15/u);
      expect.soft(topText, `${locale} 旧对话页头/顶部条不应显示 lastActivityAt`).not.toMatch(SESSION_EXPECTATIONS[0]?.forbiddenLastActivityRe ?? /14:40/u);
      await page.context().close();
    }
  });
});
