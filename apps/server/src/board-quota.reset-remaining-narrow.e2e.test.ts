// 手机窄屏（触屏 390、320 宽）：额度页和对话面板里，两个窗口都写着最长的「12/26 04:00 重置 · 还剩 2 天 23 小时」时，
// 百分比完整看得见，文字不被截、不出省略号，要折行只在「·」那里折，整页没有横向溢出。
// 看板、后台和假额度命令都用额度页现成的夹具；两处的额度在浏览器里拦下来回造好的数据。
import { API_PREFIX, GetAgentQuotaOutputSchema, ListQuotaOutputSchema, type ListQuotaOutput, type QuotaWindow } from "@orca-board/contract";
import type { Locator, Page } from "playwright-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { openAgentConversation } from "./board-conversation-u5-test-fixture.ts";
import { routeQuotaPayload } from "./board-quota-data-test-fixture.ts";
import { readPageOverflow } from "./board-quota-measure-test-fixture.ts";
import { quotaHeading, quotaRoot, startQuotaBoard, type QuotaBoard } from "./board-quota-test-fixture.ts";
import { backToBoardList, openBoardPage, tapEntry } from "./testing/board-open-page-test-fixture.ts";

const TITLE = "额度";
/** 2 天 23 小时 30 分：跟现在一定不是同一天，测试跑多慢都还是「2 天 23 小时」。 */
const LONGEST_MS = (2 * 24 * 60 + 23 * 60 + 30) * 60_000;

let board: QuotaBoard | null = null;

beforeAll(async () => {
  board = await startQuotaBoard({ personAlias: "王小明（工具别名）", claudeShortNames: { "主力": "1" }, agyShortNames: {} });
});

afterAll(async () => {
  await board?.close();
});

function longestWindows(): { readonly fiveHour: QuotaWindow; readonly sevenDay: QuotaWindow } {
  const resetsAt = new Date(Date.now() + LONGEST_MS).toISOString();
  return { fiveHour: { status: "measured", usedPct: 100, resetsAt }, sevenDay: { status: "measured", usedPct: 88, resetsAt } };
}

function quotaPagePayload(): ListQuotaOutput {
  const base = routeQuotaPayload({ nowMs: Date.now(), nextManualRefreshAt: null, claudeShortNames: { 1: "主力" } });
  return ListQuotaOutputSchema.parse({
    ...base,
    providers: base.providers.slice(0, 1).map((group) => ({
      ...group, accounts: group.accounts.slice(0, 1).map((account) => ({ ...account, ...longestWindows() })),
    })),
  });
}

async function answerAgentQuota(page: Page): Promise<void> {
  await page.route((url) => decodeURIComponent(url.pathname) === `${API_PREFIX}/quota/agents/m1:t1`, async (route) => {
    const nowIso = new Date().toISOString();
    const body = GetAgentQuotaOutputSchema.parse({
      agentId: "m1:t1", provider: "claude_code", status: "matched", unavailableReason: null, source: "account_pool",
      accountId: "1", slotNumber: 1, shortName: "主力", poolKey: null, ...longestWindows(),
      hasHighUsage: true, dataUpdatedAt: nowIso, staleAt: null, stale: false, fetchedAt: nowIso,
    });
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
}

interface Markable {
  setAttribute(name: string, value: string): void;
}

const MARK = "data-e2e-reset-remaining";
const PieceSchema = z.object({ text: z.string(), lines: z.number(), problems: z.array(z.string()) });

/**
 * 在 root 里按看得见的字找出百分比和「·」前后两段（不管拆成几个元素），逐段量：
 * 占几行；有没有超出屏幕；有没有哪层会裁切的外框装不下它（省略号也属于这种）；百分比有没有被别的字压住。
 */
async function measurePieces(root: Locator, mark: string): Promise<readonly z.infer<typeof PieceSchema>[]> {
  await root.evaluate((el: Markable, [name, value]) => { el.setAttribute(name, value); }, [MARK, mark] as const);
  return z.array(PieceSchema).parse(await root.page().evaluate(String.raw`(() => {
    const root = document.querySelector('[${MARK}="${mark}"]');
    const chars = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      [...node.data].forEach((ch, at) => { if (ch.trim() !== "") chars.push({ ch, node, at }); });
    }
    const all = chars.map((c) => c.ch).join("");
    const cut = (from, text) => {
      const first = chars[from]; const last = chars[from + text.length - 1];
      const range = document.createRange(); range.setStart(first.node, first.at); range.setEnd(last.node, last.at + 1);
      const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
      const lines = [];
      for (const r of rects) { const mid = (r.top + r.bottom) / 2; if (!lines.some((m) => Math.abs(m - mid) < 4)) lines.push(mid); }
      const problems = rects.length === 0 ? ["看不见"] : [];
      if (rects.some((r) => r.left < -0.5 || r.right > window.innerWidth + 0.5)) problems.push("超出屏幕");
      for (let el = first.node.parentElement; el !== null; el = el === root ? null : el.parentElement) {
        const cs = getComputedStyle(el); const box = el.getBoundingClientRect();
        if (cs.overflowX !== "visible" && (el.scrollWidth > el.clientWidth || rects.some((r) => r.left < box.left - 1 || r.right > box.right + 1))) problems.push("横向被截：" + el.className);
        if ((cs.overflowY === "hidden" || cs.overflowY === "clip") && el.scrollHeight > el.clientHeight + 1) problems.push("纵向被截：" + el.className);
      }
      return { text, lines: lines.length, problems, rects };
    };
    const resets = [...all.matchAll(/(\d\d\/\d\d\d\d:\d\d重置)·(还剩2天23小时)/gu)].flatMap((m) => [cut(m.index, m[1]), cut(m.index + m[1].length + 1, m[2])]);
    const pcts = [...all.matchAll(/100%|88%/gu)].map((m) => cut(m.index, m[0]));
    const hit = (a, b) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
    for (const p of pcts) if (resets.some((s) => s.rects.some((a) => p.rects.some((b) => hit(a, b))))) p.problems.push("被重置文字压住");
    return [...pcts, ...resets].map(({ text, lines, problems }) => ({ text: text.replace(/^\d\d\/\d\d\d\d:\d\d/u, "日期钟点"), lines, problems }));
  })()`));
}

const ONE_WINDOW = [
  { text: "日期钟点重置", lines: 1, problems: [] },
  { text: "还剩2天23小时", lines: 1, problems: [] },
];
const ALL_READABLE = [
  { text: "100%", lines: 1, problems: [] },
  { text: "88%", lines: 1, problems: [] },
  ...ONE_WINDOW, ...ONE_WINDOW,
];

/** 等到 root 里的百分比和重置文字都完整；返回整页横向多出来几像素。 */
async function overflowOnceReadable(page: Page, root: Locator, mark: string, where: string): Promise<number> {
  await expect.poll(() => measurePieces(root, mark), { message: `${where}：百分比和两段文字都完整，各占一行`, timeout: 5_000 }).toEqual(ALL_READABLE);
  const overflow = await readPageOverflow(page);
  return overflow.scrollWidth - overflow.innerWidth;
}

it.each([390, 320])("手机触屏 %i 宽：额度页和对话面板都放得下最长的重置文字，不截断、不挤百分比", async (width) => {
  if (board === null) throw new Error("quota board was not started");
  const handle = await board.openPage({ viewport: { width, height: 844 }, touch: true, respond: () => Promise.resolve(quotaPagePayload()) });
  const { page } = handle;
  try {
    await answerAgentQuota(page);
    await openBoardPage(page, "quota", { press: tapEntry, entryMs: null });
    await quotaHeading(page, TITLE).waitFor({ state: "visible", timeout: 5_000 });
    expect(await overflowOnceReadable(page, quotaRoot(page, TITLE), "page", `额度页 ${String(width)}`), "整页没有横向溢出").toBeLessThanOrEqual(0);

    await backToBoardList(page, { press: tapEntry, entryMs: null });
    await openAgentConversation(page, "m1:t1");
    await page.getByTestId("conversation-view").locator("header").first().getByRole("button", { name: /额度/u }).tap();
    const panel = page.getByRole("dialog", { name: "模型与用量" });
    await panel.waitFor({ state: "visible", timeout: 5_000 });
    expect(await overflowOnceReadable(page, panel, "panel", `对话面板 ${String(width)}`), "整页没有横向溢出").toBeLessThanOrEqual(0);
  } finally {
    await handle.close();
  }
});
