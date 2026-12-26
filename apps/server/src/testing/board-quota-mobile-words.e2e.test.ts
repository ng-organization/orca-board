// #1620 手机触屏（390 和 320 两个宽度）验收测试：
// 额度页塞长账号名、长电脑名、「1 小时 57 分钟」重置剩余时间、冷却倒计时（134 秒）、旧数据横幅与登录已过期账号：
// 1. 按钮可点范围到 44×44（含额度页刷新按钮）。
// 2. 字不许被切断又没有省略号；若用省略号截断，至少剩三个字。
// 3. 页面不横向滚动。
// 4. 旧数据提示在对应供应商卡片内，冷却按钮带刷新图标且读屏名字完整。
import { ListQuotaOutputSchema, type ListQuotaOutput, type QuotaAccount } from "@orca-board/contract";
import type { Locator, Page } from "playwright-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { readPageOverflow } from "../board-quota-measure-test-fixture.ts";
import {
  quotaHeading,
  quotaRefreshButton,
  quotaRoot,
  startQuotaBoard,
  type QuotaBoard,
} from "../board-quota-test-fixture.ts";
import { openBoardPage, tapEntry } from "./board-open-page-test-fixture.ts";

const TITLE = "额度";
const REFRESH_RE = /刷新|冷却|秒/u;
const MIN_TAP_PX = 44;
const ONE_HOUR_57_MIN_MS = (1 * 60 + 57) * 60_000 + 30_000;
const COOLDOWN_MS = 134_000;
const LONG_ACCOUNT_NAME = "测试长账号名称甲乙丙丁戊己庚辛";
const LONG_MACHINE_NAME = "测试超长电脑名称示例工作站一二三";

let board: QuotaBoard | null = null;

beforeAll(async () => {
  board = await startQuotaBoard({
    personAlias: "测试别名甲",
    claudeShortNames: { [LONG_ACCOUNT_NAME]: "1" },
    agyShortNames: {},
  });
});

afterAll(async () => {
  await board?.close();
});

function liveBoard(): QuotaBoard {
  if (board === null) throw new Error("quota board was not started");
  return board;
}

function buildPayload(): ListQuotaOutput {
  const nowMs = Date.now();
  const staleAt = new Date(nowMs - 8 * 60_000).toISOString();
  const resetsAt = new Date(nowMs + ONE_HOUR_57_MIN_MS).toISOString();
  const activeAccount: QuotaAccount = {
    accountId: "1",
    slotNumber: 1,
    shortName: LONG_ACCOUNT_NAME,
    active: true,
    disabled: false,
    planLabel: "Pro",
    fiveHour: { status: "measured", usedPct: 68, resetsAt },
    sevenDay: { status: "measured", usedPct: 42, resetsAt },
    extraPools: [
      {
        poolKey: `${LONG_MACHINE_NAME}-pool`,
        label: LONG_MACHINE_NAME,
        fiveHour: { status: "measured", usedPct: 15, resetsAt },
        sevenDay: { status: "measured", usedPct: 28, resetsAt },
      },
    ],
    status: "ok",
    unavailableReason: null,
    dataUpdatedAt: staleAt,
    lastKnownAt: staleAt,
    retryAt: null,
  };
  const expiredAccount: QuotaAccount = {
    accountId: "2",
    slotNumber: 2,
    shortName: "测试过期号",
    active: false,
    disabled: false,
    planLabel: "Max",
    fiveHour: { status: "unavailable", reason: "login_expired" },
    sevenDay: { status: "unavailable", reason: "login_expired" },
    extraPools: [],
    status: "unavailable",
    unavailableReason: "login_expired",
    dataUpdatedAt: staleAt,
    lastKnownAt: staleAt,
    retryAt: null,
  };
  return ListQuotaOutputSchema.parse({
    providers: [
      {
        provider: "claude_code",
        status: "ok",
        unavailableReason: null,
        dataUpdatedAt: staleAt,
        lastKnownAt: staleAt,
        stale: true,
        refreshErrorReason: "rate_limited",
        accounts: [activeAccount, expiredAccount],
      },
      {
        provider: "codex",
        status: "unavailable",
        unavailableReason: "not_configured",
        dataUpdatedAt: null,
        accounts: [],
      },
    ],
    fetchedAt: new Date(nowMs).toISOString(),
    cacheTtlSeconds: 180,
    nextManualRefreshAt: new Date(nowMs + COOLDOWN_MS).toISOString(),
  });
}

const TextCheckSchema = z.object({
  clippedWithoutEllipsis: z.array(z.string()),
  tooShortEllipsis: z.array(z.string()),
});

const ButtonCheckSchema = z.object({
  smallButtons: z.array(
    z.object({
      label: z.string(),
      width: z.number(),
      height: z.number(),
    }),
  ),
});

interface Markable {
  setAttribute(name: string, value: string): void;
}

const MARK = "data-e2e-quota-mobile-words";

async function markLocator(locator: Locator, value: string): Promise<void> {
  await locator.evaluate(
    (el: Markable, [name, attrValue]) => {
      el.setAttribute(name, attrValue);
    },
    [MARK, value] as const,
  );
}

async function checkTextClipping(root: Locator, mark: string): Promise<z.infer<typeof TextCheckSchema>> {
  await markLocator(root, mark);
  return TextCheckSchema.parse(
    await root.page().evaluate(`(() => {
      const rootEl = document.querySelector('[${MARK}="${mark}"]');
      const clippedWithoutEllipsis = [];
      const tooShortEllipsis = [];
      if (rootEl !== null) {
        const nodes = rootEl.querySelectorAll("h1, h2, h3, p, span, button, time, code");
        for (const node of nodes) {
          if (!(node instanceof HTMLElement)) continue;
          const rect = node.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          const text = (node.innerText || "").trim();
          if (text.length === 0) continue;
          const cs = getComputedStyle(node);
          const overflowsX = cs.overflowX !== "visible" && node.scrollWidth > node.clientWidth + 1;
          if (!overflowsX) continue;
          if (cs.textOverflow !== "ellipsis") {
            clippedWithoutEllipsis.push(text.slice(0, 40));
            continue;
          }
          const approxVisibleChars = text.length * (node.clientWidth / Math.max(node.scrollWidth, 1));
          if (approxVisibleChars < 3) {
            tooShortEllipsis.push(text.slice(0, 40));
          }
        }
      }
      return { clippedWithoutEllipsis, tooShortEllipsis };
    })()`),
  );
}

async function checkButtonTapTargets(
  root: Locator,
  mark: string,
  minPx: number,
): Promise<z.infer<typeof ButtonCheckSchema>> {
  await markLocator(root, mark);
  return ButtonCheckSchema.parse(
    await root.page().evaluate(`(() => {
      const threshold = ${JSON.stringify(minPx)};
      const rootEl = document.querySelector('[${MARK}="${mark}"]');
      const smallButtons = [];
      if (rootEl !== null) {
        for (const btn of rootEl.querySelectorAll("button")) {
          const rect = btn.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          const cs = getComputedStyle(btn);
          if (cs.visibility === "hidden" || cs.display === "none") continue;
          if (rect.width < threshold - 0.5 || rect.height < threshold - 0.5) {
            const label = (btn.getAttribute("aria-label") || btn.innerText || "").trim().slice(0, 40);
            smallButtons.push({
              label,
              width: Math.round(rect.width * 10) / 10,
              height: Math.round(rect.height * 10) / 10,
            });
          }
        }
      }
      return { smallButtons };
    })()`),
  );
}

async function isInsideArticle(locator: Locator, mark: string): Promise<boolean> {
  await markLocator(locator, mark);
  return z.boolean().parse(
    await locator.page().evaluate(`(() => {
      const el = document.querySelector('[${MARK}="${mark}"]');
      return el !== null && el.closest("article") !== null;
    })()`),
  );
}

async function openSeededQuota(page: Page): Promise<Locator> {
  await openBoardPage(page, "quota", { press: tapEntry, entryMs: null });
  await quotaHeading(page, TITLE).waitFor({ state: "visible", timeout: 5_000 });
  const root = quotaRoot(page, TITLE);
  await expect
    .poll(async () => (await root.innerText()).includes(LONG_ACCOUNT_NAME), {
      message: "额度页渲染出长账号名测试数据",
      timeout: 5_000,
    })
    .toBe(true);
  return root;
}

it.each([390, 320])(
  "手机触屏 %i 宽：长账号名、长电脑名、1 小时 57 分与冷却按钮下，不横向滚动、不无省略号切断、省略后至少剩 3 字、按钮 ≥ 44×44",
  async (width) => {
    const handle = await liveBoard().openPage({
      viewport: { width, height: 844 },
      touch: true,
      respond: () => Promise.resolve(buildPayload()),
    });
    const { page } = handle;
    try {
      const root = await openSeededQuota(page);
      const rootMark = `root-${String(width)}`;

      const overflow = await readPageOverflow(page);
      expect(overflow.scrollWidth, `${String(width)}px 整页无横向溢出`).toBeLessThanOrEqual(overflow.innerWidth);

      const textCheck = await checkTextClipping(root, rootMark);
      expect(textCheck.clippedWithoutEllipsis, `${String(width)}px 不许切断又没有省略号`).toEqual([]);
      expect(textCheck.tooShortEllipsis, `${String(width)}px 省略后至少剩 3 个字`).toEqual([]);

      const refresh = quotaRefreshButton(root, REFRESH_RE);
      expect(await refresh.locator("svg").count(), `${String(width)}px 冷却按钮前面有刷新图标`).toBeGreaterThanOrEqual(1);
      const refreshText = (await refresh.innerText()).trim();
      expect(refreshText, `${String(width)}px 冷却按钮只写秒数`).toMatch(/^\d+\s*秒$/u);
      expect(refreshText, `${String(width)}px 冷却按钮不再写「刷新（）」`).not.toContain("刷新（");
      const refreshAccessibleName = (await refresh.getAttribute("aria-label")) ?? "";
      expect(refreshAccessibleName, `${String(width)}px 冷却按钮读屏名字完整`).toContain("刷新");

      const staleBanner = root.getByTestId("quota-stale-banner-claude_code");
      const insideCard = await isInsideArticle(staleBanner, `stale-${String(width)}`);
      expect(insideCard, `${String(width)}px 旧数据提示放在 Claude Code 卡片里`).toBe(true);
      expect(await staleBanner.innerText(), `${String(width)}px 旧数据提示简短写法`).not.toContain("刷新失败");

      const buttonCheck = await checkButtonTapTargets(root, rootMark, MIN_TAP_PX);
      expect(buttonCheck.smallButtons, `${String(width)}px 额度页按钮可点范围到 44×44`).toEqual([]);
    } finally {
      await handle.close();
    }
  },
);
