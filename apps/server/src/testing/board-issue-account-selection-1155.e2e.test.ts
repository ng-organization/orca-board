// #1155 验收测试（标准 2 真浏览器部分）：工单详情页工作组区的挑号依据，电脑鼠标与 iPhone 竖屏手指都能用。
// 真后台（#650 的多仓库假 gh）+ 真构建前端 + Playwright。工单详情回包先照常经后台拿到，再在浏览器里给负责人
// 那一行补上挑号依据、给工作组补上最近挑号失败（服务端组装见 issues-account-selection-1155.integration.test.ts）。
// - 1280×800 鼠标：成员行露出选中短名与借用提示；点开挑号依据看到跳过样本，不裸露内部原因码；再点收起；有失败摘要；
// - 390×844、hasTouch：手指 .tap() 展开 / 收起（iphone-pitfalls 第 7 条，不靠悬停、不拿 click 冒充手指），
//   展开后页面无横向溢出，64 位长短名正常折行不撑宽，成员名与状态仍在屏内。
import { API_PREFIX, parseJson } from "@orca-board/contract";
import type { Locator, Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { measureLongTitleInScope, openIssuesPage, withU13IssuesBoard, type MultiRepoGhData } from "./board-u13-issues-page-test-fixture.ts";
import { openIssue } from "./issues-api-gh-test-fixture.ts";

const ISSUE_NUMBER = 101;
const ISSUE_TITLE = "账号池挑号依据在工单详情里展示";
const LEAD_GROUP = "alpha-101";
const SELECTED_ALIAS = "worker-alpha";
const LONG_ALIAS = "worker-iphone-portrait-long-semantic-alias-wrap-check-0123456789";
const SAMPLE_ALIASES = ["worker-beta", "worker-delta", "worker-zeta", LONG_ALIAS] as const;
const KNOWN_REASONS = ["quota_exhausted", "five_hour_quota_high", "pool_rate_limited"] as const;
const ROLE_LABEL_ZH = "审查";
const DETAIL_SELECTOR = '[data-testid="issue-detail-view"]';

const SELECTION = {
  strategy: "quota_and_load", quotaDataStatus: "ok", selectedAlias: SELECTED_ALIAS, borrowedExpiring: true, totalCandidates: 6,
  skippedByReason: { quota_exhausted: 2, five_hour_quota_high: 1, pool_rate_limited: 1, future_custom_reason: 1 },
  skippedSample: [
    { accountAlias: "worker-beta", reason: "quota_exhausted" },
    { accountAlias: LONG_ALIAS, reason: "quota_exhausted", allReasons: ["quota_exhausted", "pool_rate_limited"] },
    { accountAlias: "worker-delta", reason: "five_hour_quota_high" },
    { accountAlias: "worker-epsilon", reason: "pool_rate_limited", liveLoad: 3 },
    { accountAlias: "worker-zeta", reason: "future_custom_reason" },
  ],
} as const;

const FAILURE = {
  role: "reviewer", at: new Date(Date.now() - 20 * 60_000).toISOString(), code: "NO_ACCOUNT_AVAILABLE",
  message: "No usable account for role \"reviewer\" (2 candidates; skipped: quota_exhausted=1, five_hour_quota_high=1).",
  accountSelection: {
    strategy: "quota_and_load", quotaDataStatus: "ok", selectedAlias: null, borrowedExpiring: false, totalCandidates: 2,
    skippedByReason: { quota_exhausted: 1, five_hour_quota_high: 1 },
    skippedSample: [{ accountAlias: "reviewer-gamma", reason: "quota_exhausted" }, { accountAlias: "reviewer-delta", reason: "five_hour_quota_high" }],
  },
} as const;

function ghData(): MultiRepoGhData {
  return {
    alpha: { mode: "ok", issues: [openIssue(ISSUE_NUMBER, { title: ISSUE_TITLE, body: "工单正文" })], prs: [] },
    beta: { mode: "ok", issues: [], prs: [] },
  };
}

const DetailSchema = z.looseObject({
  workGroups: z.array(z.looseObject({ name: z.string(), agents: z.array(z.looseObject({ id: z.string() })) })),
});

/** 在真后台的回包上给负责人那一行补挑号依据、给工作组补最近挑号失败；找不到负责人所在工作组就记下来。 */
function withSelection(raw: unknown, problems: string[]): unknown {
  const detail = DetailSchema.parse(raw);
  const target = detail.workGroups.find((group) => group.name === LEAD_GROUP && group.agents.length > 0);
  if (target === undefined) problems.push(`backend detail has no ${LEAD_GROUP} group with agents: ${JSON.stringify(detail.workGroups)}`);
  return {
    ...detail,
    workGroups: detail.workGroups.map((group) => group !== target ? group : {
      ...group,
      agents: group.agents.map((member, index) => (index === 0 ? { ...member, accountSelection: SELECTION } : member)),
      recentSelectionFailures: [FAILURE],
    }),
  };
}

async function installSelectionRoute(page: Page, problems: string[]): Promise<void> {
  const detailPath = new RegExp(`^${API_PREFIX}/projects/[^/]+/issues/${String(ISSUE_NUMBER)}/?$`, "u");
  await page.route((url) => detailPath.test(decodeURIComponent(url.pathname)), async (route) => {
    const response = await route.fetch();
    const body = withSelection(parseJson(await response.text(), z.unknown()), problems);
    const headers = Object.fromEntries(Object.entries(response.headers()).filter(([key]) => !["content-length", "content-encoding"].includes(key.toLowerCase())));
    await route.fulfill({ response, headers, body: JSON.stringify(body) });
  });
}

async function openDetail(page: Page, finger: boolean, problems: string[]): Promise<Locator> {
  await installSelectionRoute(page, problems);
  await openIssuesPage(page);
  const issuesPage = page.getByTestId("sidebar-issues-page").filter({ visible: true }).first();
  const title = issuesPage.getByText(ISSUE_TITLE).first();
  await expect.poll(async () => {
    const collapsed = issuesPage.locator('h3 button[aria-expanded="false"]');
    if ((await collapsed.count()) > 0) await collapsed.first().click();
    return title.isVisible();
  }, { timeout: 8_000 }).toBe(true);
  if (finger) await title.tap();
  else await title.click();
  const detail = page.locator(DETAIL_SELECTOR).filter({ visible: true }).first();
  await detail.getByText(ISSUE_TITLE).first().waitFor({ state: "visible", timeout: 8_000 });
  return detail;
}

// ───────── 按实现对齐：只改这一节 ─────────
/** 成员行（露出选中短名的最内层 li）、其中打开对话的按钮，以及展开 / 收起挑号依据的控件。 */
function memberRow(detail: Locator): Locator {
  const rows = detail.locator("li").filter({ hasText: SELECTED_ALIAS });
  return rows.filter({ hasNot: detail.page().locator("li").filter({ hasText: SELECTED_ALIAS }) }).first();
}
function openConversationButton(row: Locator): Locator {
  return row.getByRole("button", { name: /的对话/u }).first();
}
function selectionToggle(row: Locator): Locator {
  return row.locator("[aria-expanded], summary").or(row.getByRole("button", { name: /挑号依据/u })).first();
}
// ─────────────────────────────────────────

async function sampleVisible(detail: Locator, alias: string): Promise<boolean> {
  const hits = detail.getByText(alias, { exact: false });
  const count = await hits.count();
  for (let i = 0; i < count; i += 1) if (await hits.nth(i).isVisible()) return true;
  return false;
}

async function expectSamples(detail: Locator, shown: boolean, label: string, problems: readonly string[]): Promise<void> {
  for (const alias of SAMPLE_ALIASES) {
    await expect.poll(() => sampleVisible(detail, alias), { timeout: 5_000, message: `${label}：跳过样本 ${alias} ${shown ? "应显示" : "应收起"}；${problems.join("; ")}` }).toBe(shown);
  }
}

async function expectExpandedText(detail: Locator, label: string, problems: readonly string[]): Promise<void> {
  const text = await detail.innerText();
  for (const code of KNOWN_REASONS) expect(text.includes(code), `${label}：不应裸露内部原因码 ${code}`).toBe(false);
  expect(text.includes(ROLE_LABEL_ZH), `${label}：工作组区应有最近挑号失败摘要（角色「${ROLE_LABEL_ZH}」）；${problems.join("; ")}`).toBe(true);
}

const PageGeometrySchema = z.object({ docScrollWidth: z.number(), innerWidth: z.number(), maxRight: z.number(), offender: z.string() });

async function readDetailGeometry(page: Page): Promise<z.infer<typeof PageGeometrySchema>> {
  const raw: unknown = await page.evaluate(`(() => {
    const root = document.querySelector(${JSON.stringify(DETAIL_SELECTOR)});
    let maxRight = 0; let offender = "";
    for (const el of root === null ? [] : Array.from(root.querySelectorAll("*"))) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || getComputedStyle(el).visibility !== "visible") continue;
      if (r.right > maxRight) { maxRight = r.right; offender = el.tagName + ":" + (el.textContent || "").trim().slice(0, 60); }
    }
    return { docScrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth, maxRight, offender };
  })()`);
  return PageGeometrySchema.parse(raw);
}

it("#1155 标准 2 电脑端 1280×800 鼠标：成员行露出短名与借用提示，点开挑号依据看到跳过样本、再点收起，组里有最近挑号失败摘要", async () => {
  await withU13IssuesBoard(ghData(), async ({ openDesktop }) => {
    const problems: string[] = [];
    const page = await openDesktop("zh-CN");
    const detail = await openDetail(page, false, problems);
    const row = memberRow(detail);
    await row.waitFor({ state: "visible", timeout: 8_000 });
    expect(/借/u.test(await row.innerText()), "借用快清零的成员行应带借用提示").toBe(true);

    await expectSamples(detail, false, "默认收起", problems);
    await selectionToggle(row).click();
    await expectSamples(detail, true, "鼠标点开", problems);
    await expectExpandedText(detail, "鼠标点开", problems);
    await selectionToggle(row).click();
    await expectSamples(detail, false, "鼠标再点收起", problems);
    expect(problems).toEqual([]);
  });
});

it("#1155 标准 2 iPhone 竖屏 390×844 手指轻触：tap 展开 / 收起挑号依据，展开后无横向溢出、长短名折行、成员名与状态仍在屏内", async () => {
  await withU13IssuesBoard(ghData(), async ({ openMobile }) => {
    const problems: string[] = [];
    const page = await openMobile("zh-CN");
    const detail = await openDetail(page, true, problems);
    const row = memberRow(detail);
    await row.waitFor({ state: "visible", timeout: 8_000 });

    await expectSamples(detail, false, "手机默认收起", problems);
    await selectionToggle(row).tap();
    await expectSamples(detail, true, "手指轻触展开", problems);
    await expectExpandedText(detail, "手指轻触展开", problems);

    const geo = await readDetailGeometry(page);
    expect(geo.docScrollWidth, "390×844 展开后页面不应横向溢出").toBeLessThanOrEqual(geo.innerWidth);
    expect(geo.maxRight, `390×844 展开后工单详情里不应有元素伸出屏幕右边（${geo.offender}）`).toBeLessThanOrEqual(geo.innerWidth + 1);
    const longAlias = await measureLongTitleInScope(page, DETAIL_SELECTOR, LONG_ALIAS);
    expect(longAlias.found, "应找到 64 位长短名").toBe(true);
    expect(longAlias.right, "长短名右边界不应撑出详情区").toBeLessThanOrEqual(longAlias.containerRight + 1);
    expect(longAlias.elScrollWidth, "长短名自身不应横向溢出").toBeLessThanOrEqual(longAlias.elClientWidth + 1);
    expect(longAlias.height, "长短名应正常折行（高度明显大于单行）").toBeGreaterThanOrEqual(longAlias.lineHeight * 1.6);
    const box = await openConversationButton(row).boundingBox();
    expect(box !== null && box.width > 0 && box.x + box.width <= geo.innerWidth + 1, `成员名与状态按钮应仍在屏内：${JSON.stringify(box)}`).toBe(true);

    await selectionToggle(row).tap();
    await expectSamples(detail, false, "手指再轻触收起", problems);
    expect(problems).toEqual([]);
  });
});
