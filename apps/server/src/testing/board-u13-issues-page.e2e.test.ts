import type { Locator, Page } from "playwright-core";
import { expect, it } from "vitest";
import {
  readViewportMetrics,
  setSafeAreaInsets,
} from "./board-u10-project-cards-test-fixture.ts";
import {
  collectCiPrefixedClasses,
  measureLongTitleInScope,
  openIssuesPage,
  readGroupOrderAndCounts,
  withU13IssuesBoard,
  type MultiRepoGhData,
} from "./board-u13-issues-page-test-fixture.ts";
import { closedIssue, isoDaysAgo, openIssue } from "./issues-api-gh-test-fixture.ts";

// #650（界面重做 U13：工单页和工单详情）开工前验收测试。
// 全程使用真实后端（含多仓库假 gh CLI）+ 真实构建前端 + Playwright，只依赖稳定 data-testid、ARIA 与词典可见文字。

const SAFE_TOP_PX = 59;
const SAFE_BOTTOM_PX = 34;
const ZH_GROUPS = ["等你定", "在做", "已开 PR", "没开始", "最近 7 天关掉"] as const;
const LONG_ISSUE_TITLE =
  "处理超长无空格标识与中英文混排工单标题换行验证_SuperLongUnbrokenIdentifierSegmentWithoutAnySpacesForOverflowGuardCheckAndLineWrapVerification2026";
const DETAIL_ISSUE_TITLE = "Decision needed on mobile safe area header layout";
const DETAIL_ISSUE_URL = "https://github.com/acme/alpha/issues/101";
const FORMAL_PR_URL = "https://github.com/acme/alpha/pull/501";
const DRAFT_PR_URL = "https://github.com/acme/alpha/pull/502";

function buildBaseGhData(): MultiRepoGhData {
  return {
    alpha: {
      mode: "ok",
      issues: [
        openIssue(101, {
          title: DETAIL_ISSUE_TITLE,
          body: "Please confirm the header spacing:\n\n- Keep top safe area offset\n- Preserve **GitHub** link in detail header",
          comments: [
            { author: "alice", createdAt: isoDaysAgo(2), body: "First review note on header spacing." },
            { author: "bob", createdAt: isoDaysAgo(1), body: "Ready to promote draft PR once approved." },
          ],
        }),
        openIssue(102, { title: "Clarify retry message for offline board", labels: ["needs-info"] }),
        openIssue(103, { title: LONG_ISSUE_TITLE, body: "Body for long title overflow verification." }),
        openIssue(104, { title: "Align project filter dropdown with dark surface" }),
        openIssue(105, { title: "Audit keyboard navigation on issue rows" }),
        closedIssue(106, 2, { title: "Fix stale badge threshold calculation" }),
      ],
      prs: [
        { number: 501, state: "OPEN", isDraft: false, closes: [101] },
        { number: 502, state: "OPEN", isDraft: true, closes: [101] },
        { number: 504, state: "OPEN", isDraft: false, closes: [104] },
      ],
    },
    beta: {
      mode: "ok",
      issues: [
        openIssue(202, { title: "Beta worker pipeline cleanup" }),
        openIssue(203, { title: "Beta release note sync" }),
      ],
      prs: [{ number: 603, state: "OPEN", isDraft: true, closes: [203] }],
    },
  };
}

async function waitIssuesLoaded(page: Page): Promise<void> {
  const issuesPage = page.getByTestId("sidebar-issues-page").filter({ visible: true }).first();
  await expect
    .poll(() => issuesPage.locator('section[data-testid^="issues-project-"]').count(), { timeout: 8_000 })
    .toBeGreaterThanOrEqual(2);
  const collapsed = issuesPage.locator('h3 button[aria-expanded="false"]');
  while ((await collapsed.count()) > 0) {
    const button = collapsed.first();
    const controlsId = await button.getAttribute("aria-controls");
    await button.click();
    if (controlsId !== null) {
      await issuesPage
        .locator(`h3 button[aria-controls="${controlsId}"][aria-expanded="true"]`)
        .waitFor({ state: "visible", timeout: 5_000 });
    }
  }
  await issuesPage.getByText(DETAIL_ISSUE_TITLE).first().waitFor({ state: "visible", timeout: 8_000 });
  await issuesPage.getByText("Beta worker pipeline cleanup").first().waitFor({ state: "visible", timeout: 8_000 });
}

async function expectWrappedWithoutOverflow(page: Page, scopeSelector: string, label: string): Promise<void> {
  const geo = await measureLongTitleInScope(page, scopeSelector, LONG_ISSUE_TITLE);
  expect(geo.found, `${label}：应找到超长标题元素`).toBe(true);
  expect(geo.docScrollWidth, `${label}：页面整体不应出现横向溢出`).toBeLessThanOrEqual(geo.innerWidth);
  expect(geo.right, `${label}：超长标题右边界不应撑出容器`).toBeLessThanOrEqual(geo.containerRight + 1);
  expect(geo.elScrollWidth, `${label}：超长标题自身不应横向溢出`).toBeLessThanOrEqual(geo.elClientWidth + 1);
  expect(geo.height, `${label}：超长标题应正常折行（高度明显大于单行）`).toBeGreaterThanOrEqual(geo.lineHeight * 1.6);
}

async function expectPrRowDraftState(detailView: Locator, url: string, expectDraft: boolean): Promise<void> {
  const link = detailView.locator(`a[href="${url}"]`).first();
  await link.waitFor({ state: "visible", timeout: 5_000 });
  expect(await link.getAttribute("target")).toBe("_blank");
  expect(await link.getAttribute("rel")).toContain("noopener");
  const listRow = detailView.locator("li", { has: link }).first();
  const rowText = ((await listRow.count()) > 0 ? await listRow.innerText() : await link.innerText()).trim();
  if (expectDraft) expect(rowText, `草稿 PR ${url} 应标出草稿`).toMatch(/草稿|Draft/u);
  else expect(rowText, `正式 PR ${url} 不应标出草稿`).not.toMatch(/草稿|Draft/u);
}

it("#650 验收 1（五组固定顺序与组名数量）：中文五组按固定顺序展示且每组数量与工单数一致（含 0）", async () => {
  await withU13IssuesBoard(buildBaseGhData(), async ({ projectIds, openDesktop }) => {
    const page = await openDesktop("zh-CN");
    await openIssuesPage(page);
    await waitIssuesLoaded(page);

    const alphaGroups = await readGroupOrderAndCounts(page, `[data-testid="issues-project-${projectIds.alpha}"]`, ZH_GROUPS);
    expect(alphaGroups, "alpha 五组顺序与数量应完全一致").toEqual([
      { label: "等你定", count: 2 },
      { label: "在做", count: 1 },
      { label: "已开 PR", count: 1 },
      { label: "没开始", count: 1 },
      { label: "最近 7 天关掉", count: 1 },
    ]);

    const betaGroups = await readGroupOrderAndCounts(page, `[data-testid="issues-project-${projectIds.beta}"]`, ZH_GROUPS);
    expect(betaGroups, "beta 五组顺序与数量（含 0）应完全一致").toEqual([
      { label: "等你定", count: 0 },
      { label: "在做", count: 1 },
      { label: "已开 PR", count: 1 },
      { label: "没开始", count: 0 },
      { label: "最近 7 天关掉", count: 0 },
    ]);
  });
});

it("#650 验收 2（多项目分块与按项目筛选保留、刷新可用）：全部项目分两块，单项目筛选准确，切回全部恢复两块且刷新拉取最新工单", async () => {
  const baseData = buildBaseGhData();
  await withU13IssuesBoard(baseData, async ({ projectIds, setGhData, openDesktop }) => {
    const page = await openDesktop("zh-CN");
    await openIssuesPage(page);
    await waitIssuesLoaded(page);

    const issuesPage = page.getByTestId("sidebar-issues-page").filter({ visible: true }).first();
    const alphaBlock = issuesPage.getByTestId(`issues-project-${projectIds.alpha}`);
    const betaBlock = issuesPage.getByTestId(`issues-project-${projectIds.beta}`);
    await alphaBlock.waitFor({ state: "visible", timeout: 5_000 });
    await betaBlock.waitFor({ state: "visible", timeout: 5_000 });
    expect(await alphaBlock.getByText(DETAIL_ISSUE_TITLE).count()).toBeGreaterThan(0);
    expect(await alphaBlock.getByText("Beta worker pipeline cleanup").count()).toBe(0);
    expect(await betaBlock.getByText("Beta worker pipeline cleanup").count()).toBeGreaterThan(0);
    expect(await betaBlock.getByText(DETAIL_ISSUE_TITLE).count()).toBe(0);

    const filter = issuesPage.getByRole("combobox", { name: /按项目筛选/u }).first();
    await filter.selectOption(projectIds.alpha);
    await issuesPage.getByText(DETAIL_ISSUE_TITLE).first().waitFor({ state: "visible", timeout: 5_000 });
    expect(await issuesPage.getByText("Beta worker pipeline cleanup").count()).toBe(0);
    expect(await readGroupOrderAndCounts(page, '[data-testid="sidebar-issues-page"]', ZH_GROUPS)).toEqual([
      { label: "等你定", count: 2 },
      { label: "在做", count: 1 },
      { label: "已开 PR", count: 1 },
      { label: "没开始", count: 1 },
      { label: "最近 7 天关掉", count: 1 },
    ]);

    await filter.selectOption(projectIds.beta);
    await issuesPage.getByText("Beta worker pipeline cleanup").first().waitFor({ state: "visible", timeout: 5_000 });
    expect(await issuesPage.getByText(DETAIL_ISSUE_TITLE).count()).toBe(0);

    await filter.selectOption("");
    await waitIssuesLoaded(page);
    await alphaBlock.waitFor({ state: "visible", timeout: 5_000 });
    await betaBlock.waitFor({ state: "visible", timeout: 5_000 });

    const refreshedTitle = "Refreshed issue after manual reload";
    setGhData({
      ...baseData,
      alpha: { ...baseData.alpha, issues: [...baseData.alpha.issues, openIssue(107, { title: refreshedTitle })] },
    });
    await issuesPage.getByRole("button", { name: /刷新/u }).first().click();
    await issuesPage.getByText(refreshedTitle).first().waitFor({ state: "visible", timeout: 8_000 });
  });
});

it("#650 验收 3（长标题换行不撑宽与 #613 手机/桌面视口无横向溢出）：390×844 安全区与 1280×800 下列表和详情均正常折行且无溢出", async () => {
  await withU13IssuesBoard(buildBaseGhData(), async ({ openMobile, openDesktop }) => {
    const mobile = await openMobile("zh-CN");
    await setSafeAreaInsets(mobile, SAFE_TOP_PX, SAFE_BOTTOM_PX);
    await openIssuesPage(mobile);
    await waitIssuesLoaded(mobile);
    await expectWrappedWithoutOverflow(mobile, '[data-testid="sidebar-issues-page"]', "390×844 工单列表");

    await mobile.getByTestId("sidebar-issues-page").getByText(LONG_ISSUE_TITLE).first().click();
    const mobileDetail = mobile.getByTestId("issue-detail-view").filter({ visible: true }).first();
    await mobileDetail.getByText(LONG_ISSUE_TITLE).first().waitFor({ state: "visible", timeout: 8_000 });
    await expectWrappedWithoutOverflow(mobile, '[data-testid="issue-detail-view"]', "390×844 工单详情");

    const desktop = await openDesktop("zh-CN");
    await openIssuesPage(desktop);
    await waitIssuesLoaded(desktop);
    await expectWrappedWithoutOverflow(desktop, '[data-testid="sidebar-issues-page"]', "1280×800 工单列表");
    const desktopListMetrics = await readViewportMetrics(desktop);
    expect(desktopListMetrics.scrollHeight, "1280×800 工单列表保持视口锁定").toBeLessThanOrEqual(desktopListMetrics.innerHeight + 1);

    await desktop.getByTestId("sidebar-issues-page").getByText(LONG_ISSUE_TITLE).first().click();
    const desktopDetail = desktop.getByTestId("issue-detail-view").filter({ visible: true }).first();
    await desktopDetail.getByText(LONG_ISSUE_TITLE).first().waitFor({ state: "visible", timeout: 8_000 });
    await expectWrappedWithoutOverflow(desktop, '[data-testid="issue-detail-view"]', "1280×800 工单详情");
    const desktopDetailMetrics = await readViewportMetrics(desktop);
    expect(desktopDetailMetrics.scrollHeight, "1280×800 工单详情保持视口锁定").toBeLessThanOrEqual(desktopDetailMetrics.innerHeight + 1);
  });
});

it("#650 验收 4（工单详情完整内容、留言带数量与页头操作）：编号、标题、正文 Markdown、关联 PR、工作组跳转、留言 · N、返回与 GitHub 外链", async () => {
  await withU13IssuesBoard(buildBaseGhData(), async ({ openDesktop }) => {
    const page = await openDesktop("zh-CN");
    await openIssuesPage(page);
    await waitIssuesLoaded(page);

    await page.getByTestId("sidebar-issues-page").getByText(DETAIL_ISSUE_TITLE).first().click();
    const detailView = page.getByTestId("issue-detail-view").filter({ visible: true }).first();
    await detailView.getByText("First review note on header spacing.").waitFor({ state: "visible", timeout: 8_000 });

    expect(await detailView.getByText("#101").count(), "详情应显示工单编号 #101").toBeGreaterThan(0);
    expect(await detailView.getByText(DETAIL_ISSUE_TITLE).count(), "详情应显示工单标题").toBeGreaterThan(0);
    expect(await detailView.locator("strong", { hasText: "GitHub" }).count(), "正文 Markdown 粗体应正确渲染").toBeGreaterThan(0);

    await detailView.getByRole("heading", { name: /关联 PR/u }).waitFor({ state: "visible", timeout: 5_000 });
    await expectPrRowDraftState(detailView, FORMAL_PR_URL, false);
    await expectPrRowDraftState(detailView, DRAFT_PR_URL, true);

    await detailView.getByRole("heading", { name: /工作组/u }).waitFor({ state: "visible", timeout: 5_000 });
    expect(await detailView.getByText("alpha-101").count(), "工作组名称应可见").toBeGreaterThan(0);
    await detailView.getByRole("button", { name: /alpha-lead/u }).first().waitFor({ state: "visible", timeout: 5_000 });

    const zhHeadings = (await detailView.getByRole("heading").allInnerTexts()).map((s) => s.replace(/\s+/gu, " ").trim());
    expect(await detailView.getByText("alice").count()).toBeGreaterThan(0);
    expect(await detailView.getByText("bob").count()).toBeGreaterThan(0);
    expect(await detailView.getByText("Ready to promote draft PR once approved.").count()).toBeGreaterThan(0);

    const ghLink = detailView.getByRole("link", { name: "在 GitHub 打开" }).first();
    await ghLink.waitFor({ state: "visible", timeout: 5_000 });
    expect(await ghLink.getAttribute("href")).toBe(DETAIL_ISSUE_URL);
    expect(await ghLink.getAttribute("target")).toBe("_blank");
    expect(await ghLink.getAttribute("rel")).toContain("noopener");

    await page.locator('aside.board-sidebar [data-testid="locale-toggle"]').click();
    await detailView.getByRole("link", { name: "Open on GitHub" }).first().waitFor({ state: "visible", timeout: 5_000 });
    const enHeadings = (await detailView.getByRole("heading").allInnerTexts()).map((s) => s.replace(/\s+/gu, " ").trim());
    await page.locator('aside.board-sidebar [data-testid="locale-toggle"]').click();

    await detailView.getByTestId("issue-detail-close").click();
    await expect.poll(() => page.getByTestId("issue-detail-view").filter({ visible: true }).count(), { timeout: 5_000 }).toBe(0);
    await page.getByTestId("sidebar-issues-page").filter({ visible: true }).first().waitFor({ state: "visible", timeout: 5_000 });

    await page.getByTestId("sidebar-issues-page").getByText(DETAIL_ISSUE_TITLE).first().click();
    const memberBtn = detailView.getByRole("button", { name: /alpha-lead/u }).first();
    await memberBtn.waitFor({ state: "visible", timeout: 8_000 });
    await memberBtn.click();
    await page.getByTestId("conversation-view").filter({ visible: true }).first().waitFor({ state: "visible", timeout: 6_000 });
    expect(await page.getByTestId("issue-detail-view").filter({ visible: true }).count()).toBe(0);

    expect(
      zhHeadings.some((text) => /^留言\s*·\s*2$/u.test(text)),
      `留言标题应带数量（留言 · 2），实际标题：${JSON.stringify(zhHeadings)}`,
    ).toBe(true);
    expect(
      enHeadings.some((text) => /^Comments\s*·\s*2$/u.test(text)),
      `英文留言标题应带数量（Comments · 2），实际标题：${JSON.stringify(enHeadings)}`,
    ).toBe(true);
  });
});

it("#650 验收 5（工单页与工单详情彻底脱离 ci-* 类）：正常态与错误态下均不存在任何 ci- 前缀类名", async () => {
  const baseData = buildBaseGhData();
  await withU13IssuesBoard(baseData, async ({ projectIds, setGhData, openDesktop }) => {
    const page = await openDesktop("zh-CN");
    await openIssuesPage(page);
    await waitIssuesLoaded(page);

    const listAllCi = await collectCiPrefixedClasses(page, '[data-testid="sidebar-issues-page"]');

    const filter = page.getByTestId("sidebar-issues-page").getByRole("combobox", { name: /按项目筛选/u }).first();
    await filter.selectOption(projectIds.alpha);
    await page.getByTestId("sidebar-issues-page").getByText(DETAIL_ISSUE_TITLE).first().waitFor({ state: "visible", timeout: 5_000 });
    const listSingleCi = await collectCiPrefixedClasses(page, '[data-testid="sidebar-issues-page"]');
    await filter.selectOption("");
    await waitIssuesLoaded(page);

    await page.getByTestId("sidebar-issues-page").getByText(DETAIL_ISSUE_TITLE).first().click();
    const detailView = page.getByTestId("issue-detail-view").filter({ visible: true }).first();
    await detailView.getByText("First review note on header spacing.").waitFor({ state: "visible", timeout: 8_000 });
    const detailReadyCi = await collectCiPrefixedClasses(page, '[data-testid="issue-detail-view"]');

    await detailView.getByTestId("issue-detail-close").click();
    setGhData({
      alpha: { ...baseData.alpha, mode: "no_access" },
      beta: { ...baseData.beta, mode: "no_access" },
    });

    await page.getByTestId("sidebar-issues-page").getByText("Clarify retry message for offline board").first().click();
    await detailView.getByRole("alert").first().waitFor({ state: "visible", timeout: 8_000 });
    const detailErrorCi = await collectCiPrefixedClasses(page, '[data-testid="issue-detail-view"]');

    await detailView.getByTestId("issue-detail-close").click();
    await page.getByTestId("sidebar-issues-page").getByRole("button", { name: /刷新/u }).first().click();
    await page.getByTestId("sidebar-issues-page").getByRole("alert").first().waitFor({ state: "visible", timeout: 8_000 });
    const listErrorCi = await collectCiPrefixedClasses(page, '[data-testid="sidebar-issues-page"]');

    expect(
      { listAllCi, listSingleCi, detailReadyCi, detailErrorCi, listErrorCi },
      "工单页与工单详情各状态下均不应含 ci-* 类",
    ).toEqual({
      listAllCi: [],
      listSingleCi: [],
      detailReadyCi: [],
      detailErrorCi: [],
      listErrorCi: [],
    });
  });
});
