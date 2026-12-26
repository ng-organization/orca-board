import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { CiProject, CiRunner } from "@orca-board/contract";
import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import {
  assertViewportMetaUnlocked,
} from "../board-u15-test-fixture.ts";
import {
  readViewportMetrics,
  setSafeAreaInsets,
} from "./board-u10-project-cards-test-fixture.ts";
import { collectCiPrefixedClasses } from "./board-u13-issues-page-test-fixture.ts";
import {
  auditCiLayoutAndLinks,
  openCiPage,
  readCiHeaderInfo,
  readCiProjectGroupOrder,
  readRunnersPlacement,
  withU14CiBoard,
  type U14ProjectIds,
} from "./board-u14-ci-page-test-fixture.ts";
import { switchBoardLocale } from "./board-open-page-test-fixture.ts";

// #651（界面重做 U14：CI 页）开工前验收测试。
// 基于真实后端 + 真实构建前端 + Playwright 浏览器，按外显行为与 DOM 语义覆盖 #651 全部验收要求。

const BOARD_ROOT = resolve(import.meta.dirname, "../../../board");
const SAFE_TOP_PX = 59;
const SAFE_BOTTOM_PX = 34;
const recentStartedAt = (): string => new Date(Date.now() - 5 * 60_000).toISOString();
const ZH_GROUPS = ["排队中", "运行中", "最近完成"] as const;
const EN_GROUPS = ["Queued", "In progress", "Recently completed"] as const;
const LONG_WORKFLOW =
  "workflow-long-unbroken-name-for-mobile-safe-area-and-desktop-overflow-verification-2026-build-smoke";
const LONG_BRANCH =
  "feature/very-long-unbroken-branch-name-for-narrow-phone-viewport-overflow-check";
const LONG_RUNNER = "self-hosted-long-runner-node-overflow-guard-01";

function runUrl(repo: string, id: number): string {
  return `https://github.com/example-org/${repo}/actions/runs/${String(id)}`;
}

function makeProject(params: {
  readonly projectId: string;
  readonly repo: string;
  readonly baseId: number;
  readonly runners: readonly CiRunner[];
  readonly workflowPrefix: string;
  readonly extraCompleted?: string;
  readonly error?: CiProject["error"];
}): CiProject {
  const { projectId, repo, baseId, runners, workflowPrefix, extraCompleted, error = null } = params;
  const queuedId = baseId + 1;
  const activeId = baseId + 2;
  const donePassId = baseId + 3;
  const doneFailId = baseId + 4;
  const completed: CiProject["completed"] = [
    { id: doneFailId, workflowName: `${workflowPrefix} Check`, branch: "fix/queue-order", event: "push", startedAt: recentStartedAt(), htmlUrl: runUrl(repo, doneFailId), conclusion: "failure" },
    { id: donePassId, workflowName: `${workflowPrefix} Release`, branch: "main", event: "push", startedAt: recentStartedAt(), htmlUrl: runUrl(repo, donePassId), conclusion: "success" },
    ...(extraCompleted !== undefined
      ? [{ id: baseId + 9, workflowName: extraCompleted, branch: "main", event: "push", startedAt: recentStartedAt(), htmlUrl: runUrl(repo, baseId + 9), conclusion: "cancelled" as const }]
      : []),
  ];
  return {
    projectId, projectName: repo, owner: "example-org", repo, error,
    queued: [{ id: queuedId, workflowName: `${workflowPrefix} Smoke`, branch: "feat/ci-u14", event: "push", startedAt: recentStartedAt(), htmlUrl: runUrl(repo, queuedId), jobs: [], jobsError: null }],
    inProgress: [{
      id: activeId, workflowName: `${workflowPrefix} Unit`, branch: "feat/ci-running", event: "push", startedAt: recentStartedAt(), htmlUrl: runUrl(repo, activeId),
      jobs: [
        { id: activeId * 10 + 1, name: `${workflowPrefix} lint-and-test`, status: "in_progress", runnerKind: "self_hosted", runnerName: runners[0]?.name ?? null, htmlUrl: `${runUrl(repo, activeId)}/job/1` },
        { id: activeId * 10 + 2, name: `${workflowPrefix} bundle-check`, status: "in_progress", runnerKind: "github_hosted", runnerName: null, htmlUrl: `${runUrl(repo, activeId)}/job/2` },
      ],
      jobsError: null,
    }],
    completed,
    runners: { status: "available", items: [...runners] },
  };
}

function buildStandardProjects(ids: U14ProjectIds, options?: { readonly emptyRunners?: boolean; readonly extraAlphaCompleted?: string; readonly error?: CiProject["error"] }): readonly CiProject[] {
  const empty = options?.emptyRunners === true;
  const alphaRunners: readonly CiRunner[] = empty
    ? []
    : [
        { name: "runner-main-01", online: true, busy: true, labels: ["self-hosted", "linux"] },
        { name: "runner-aux-02", online: true, busy: false, labels: ["self-hosted", "linux"] },
      ];
  const betaRunners: readonly CiRunner[] = empty
    ? []
    : [{ name: "runner-mini-03", online: false, busy: false, labels: ["self-hosted", "mac"] }];
  return [
    makeProject({ projectId: ids.alpha, repo: "alpha-remote", baseId: 1_000, runners: alphaRunners, workflowPrefix: "Alpha", ...(options?.extraAlphaCompleted !== undefined ? { extraCompleted: options.extraAlphaCompleted } : {}), ...(options?.error !== undefined ? { error: options.error } : {}) }),
    makeProject({ projectId: ids.beta, repo: "beta-remote", baseId: 2_000, runners: betaRunners, workflowPrefix: "Beta", ...(options?.error !== undefined ? { error: options.error } : {}) }),
  ];
}

function buildOverflowProjects(ids: U14ProjectIds): readonly CiProject[] {
  return [
    {
      projectId: ids.alpha, projectName: "alpha-remote", owner: "example-org", repo: "alpha-remote", error: null,
      queued: [{ id: 3_001, workflowName: LONG_WORKFLOW, branch: LONG_BRANCH, event: "push", startedAt: recentStartedAt(), htmlUrl: runUrl("alpha-remote", 3_001), jobs: [], jobsError: null }],
      inProgress: [{
        id: 3_002, workflowName: LONG_WORKFLOW, branch: LONG_BRANCH, event: "push", startedAt: recentStartedAt(), htmlUrl: runUrl("alpha-remote", 3_002),
        jobs: [
          { id: 30_021, name: "job-build-very-long-identifier-without-spaces-step-one", status: "in_progress", runnerKind: "self_hosted", runnerName: LONG_RUNNER, htmlUrl: `${runUrl("alpha-remote", 3_002)}/job/1` },
          { id: 30_022, name: "job-test-very-long-identifier-without-spaces-step-two", status: "in_progress", runnerKind: "github_hosted", runnerName: null, htmlUrl: `${runUrl("alpha-remote", 3_002)}/job/2` },
        ],
        jobsError: null,
      }],
      completed: [
        { id: 3_003, workflowName: LONG_WORKFLOW, branch: LONG_BRANCH, event: "push", startedAt: recentStartedAt(), htmlUrl: runUrl("alpha-remote", 3_003), conclusion: "failure" },
        { id: 3_004, workflowName: LONG_WORKFLOW, branch: "main", event: "push", startedAt: recentStartedAt(), htmlUrl: runUrl("alpha-remote", 3_004), conclusion: "success" },
      ],
      runners: {
        status: "available",
        items: [
          { name: LONG_RUNNER, online: true, busy: true, labels: ["self-hosted"] },
          { name: "runner-aux-02", online: true, busy: false, labels: ["self-hosted"] },
        ],
      },
    },
    makeProject({ projectId: ids.beta, repo: "beta-remote", baseId: 4_000, runners: [{ name: "runner-mini-03", online: false, busy: false, labels: ["self-hosted"] }], workflowPrefix: "Beta" }),
  ];
}

async function waitCiLoaded(page: Page, expectedWorkflow = "Alpha Smoke"): Promise<void> {
  const ciPage = page.getByTestId("sidebar-ci-page").filter({ visible: true }).first();
  await ciPage.getByText(expectedWorkflow).first().waitFor({ state: "visible", timeout: 8_000 });
}

it("#651 验收 1（按项目分块、每块三组固定顺序、筛选与刷新）：两项目分块，三组中英文严格有序，禁用口语词，筛选和刷新正常", async () => {
  await withU14CiBoard(
    (ids) => ({ kind: "ok", projects: buildStandardProjects(ids) }),
    async ({ projectIds, setCiResponse, openDesktop }) => {
      const page = await openDesktop("zh-CN");
      await openCiPage(page);
      await waitCiLoaded(page);

      const ciPage = page.getByTestId("sidebar-ci-page").filter({ visible: true }).first();
      const alphaCard = ciPage.getByTestId(`ci-project-${projectIds.alpha}`);
      const betaCard = ciPage.getByTestId(`ci-project-${projectIds.beta}`);
      await alphaCard.waitFor({ state: "visible", timeout: 5_000 });
      await betaCard.waitFor({ state: "visible", timeout: 5_000 });
      expect(await alphaCard.getByText("Alpha Smoke").count()).toBeGreaterThan(0);
      expect(await alphaCard.getByText("Beta Smoke").count()).toBe(0);
      expect(await betaCard.getByText("Beta Smoke").count()).toBeGreaterThan(0);
      expect(await betaCard.getByText("Alpha Smoke").count()).toBe(0);

      const alphaHrefs = [runUrl("alpha-remote", 1_001), runUrl("alpha-remote", 1_002), runUrl("alpha-remote", 1_004)];
      const alphaZh = await readCiProjectGroupOrder(page, projectIds.alpha, ZH_GROUPS, alphaHrefs);
      expect(alphaZh.groupLabels, "alpha 中文三组严格按 排队中 → 运行中 → 最近完成 排列").toEqual([...ZH_GROUPS]);
      expect(alphaZh.orderedTokens, "alpha 各组运行记录位于对应组标题之后").toEqual([
        "group:排队中", `href:${alphaHrefs[0] ?? ""}`,
        "group:运行中", `href:${alphaHrefs[1] ?? ""}`,
        "group:最近完成", `href:${alphaHrefs[2] ?? ""}`,
      ]);
      expect(alphaZh.rawText, "禁用口语词「正在跑」「最近跑完」").not.toMatch(/正在跑|最近跑完/u);

      const betaZh = await readCiProjectGroupOrder(page, projectIds.beta, ZH_GROUPS, [runUrl("beta-remote", 2_001), runUrl("beta-remote", 2_002), runUrl("beta-remote", 2_004)]);
      expect(betaZh.groupLabels, "beta 中文三组顺序一致").toEqual([...ZH_GROUPS]);

      await switchBoardLocale(page);
      await expect.poll(async () => (await readCiProjectGroupOrder(page, projectIds.alpha, EN_GROUPS, [])).groupLabels, { timeout: 5_000 }).toEqual([...EN_GROUPS]);
      await switchBoardLocale(page);
      await expect.poll(async () => (await readCiProjectGroupOrder(page, projectIds.alpha, ZH_GROUPS, [])).groupLabels, { timeout: 5_000 }).toEqual([...ZH_GROUPS]);

      const filter = ciPage.getByRole("combobox", { name: /按项目筛选/u }).first();
      await filter.selectOption(projectIds.alpha);
      await expect.poll(() => betaCard.count(), { timeout: 5_000 }).toBe(0);
      expect(await alphaCard.isVisible()).toBe(true);

      await filter.selectOption(projectIds.beta);
      await expect.poll(() => alphaCard.count(), { timeout: 5_000 }).toBe(0);
      expect(await betaCard.isVisible()).toBe(true);

      await filter.selectOption("");
      await alphaCard.waitFor({ state: "visible", timeout: 5_000 });
      await betaCard.waitFor({ state: "visible", timeout: 5_000 });

      setCiResponse({ kind: "ok", projects: buildStandardProjects(projectIds, { extraAlphaCompleted: "Alpha Refreshed Pipeline" }) });
      await ciPage.getByRole("button", { name: /刷新/u }).first().click();
      await ciPage.getByText("Alpha Refreshed Pipeline").first().waitFor({ state: "visible", timeout: 8_000 });
      expect(await ciPage.getByText("Alpha Refreshed Pipeline").count()).toBeGreaterThan(0);
    },
  );
});

it("#651 验收 2（#2024 页头不再显示「N 个项目 · M 台自托管机器」摘要行）：中英文和筛选项目后均不显示", async () => {
  await withU14CiBoard(
    (ids) => ({ kind: "ok", projects: buildStandardProjects(ids) }),
    async ({ projectIds, openDesktop }) => {
      const page = await openDesktop("zh-CN");
      await openCiPage(page);
      await waitCiLoaded(page);

      const zhAllHeader = await readCiHeaderInfo(page);
      expect(zhAllHeader.found, "应存在可见的 CI 页头").toBe(true);
      expect(zhAllHeader.text, `全部项目页头不应含摘要行，实际：${zhAllHeader.text}`).not.toMatch(/个项目|台自托管机器/u);

      await switchBoardLocale(page);
      await expect.poll(async () => (await page.getByTestId("sidebar-ci-page").textContent()) ?? "", { timeout: 5_000 }).toContain("In progress");
      const enAllHeader = await readCiHeaderInfo(page);
      expect(enAllHeader.text, `英文 CI 页头不应含摘要行，实际：${enAllHeader.text}`).not.toMatch(/\bprojects?\b|\bself-hosted runners?\b/iu);

      await switchBoardLocale(page);
      await expect.poll(async () => (await page.getByTestId("sidebar-ci-page").textContent()) ?? "", { timeout: 5_000 }).toContain("运行中");

      const ciPage = page.getByTestId("sidebar-ci-page").filter({ visible: true }).first();
      const alphaCard = ciPage.getByTestId(`ci-project-${projectIds.alpha}`);
      const betaCard = ciPage.getByTestId(`ci-project-${projectIds.beta}`);
      const filter = ciPage.getByRole("combobox", { name: /按项目筛选/u }).first();
      await filter.selectOption(projectIds.alpha);
      await expect.poll(() => betaCard.count(), { timeout: 5_000 }).toBe(0);
      await expect.poll(async () => (await readCiHeaderInfo(page)).text, { timeout: 5_000 }).not.toMatch(/个项目|台自托管机器/u);

      await filter.selectOption(projectIds.beta);
      await expect.poll(() => alphaCard.count(), { timeout: 5_000 }).toBe(0);
      await expect.poll(async () => (await readCiHeaderInfo(page)).text, { timeout: 5_000 }).not.toMatch(/个项目|台自托管机器/u);

      await filter.selectOption("");
      await alphaCard.waitFor({ state: "visible", timeout: 5_000 });
      await betaCard.waitFor({ state: "visible", timeout: 5_000 });
      await expect.poll(async () => (await readCiHeaderInfo(page)).text, { timeout: 5_000 }).not.toMatch(/个项目|台自托管机器/u);
    },
  );
});

it("#651 验收 3（最下面汇总列自托管机器，无机器时不显示该块）：机器块位于全部项目块下方，状态词按 #2024 显示", async () => {
  await withU14CiBoard(
    (ids) => ({ kind: "ok", projects: buildStandardProjects(ids) }),
    async ({ projectIds, setCiResponse, openDesktop }) => {
      const page = await openDesktop("zh-CN");
      await openCiPage(page);
      await waitCiLoaded(page);

      const withRunners = await readRunnersPlacement(page, ["runner-main-01", "runner-aux-02", "runner-mini-03"]);
      expect(withRunners.headingCount, "应仅存在一个汇总「自托管机器」区块").toBe(1);
      expect(withRunners.insideAnyProjectCard, "「自托管机器」不应嵌套在单个项目卡内").toBe(false);
      expect(withRunners.afterLastProjectCard, "「自托管机器」应位于最后一个项目块下方").toBe(true);
      expect(withRunners.runners.every((r) => r.found && r.afterHeading), `3 台机器均应列在底部自托管机器块内：${JSON.stringify(withRunners.runners)}`).toBe(true);
      expect(withRunners.runners[0]?.rowText, "runner-main-01 应显示在线与运行中").toMatch(/在线.*运行中|运行中.*在线/u);
      expect(withRunners.runners[1]?.rowText, "runner-aux-02 应显示在线与空闲").toMatch(/在线.*空闲|空闲.*在线/u);
      expect(withRunners.runners[2]?.rowText, "runner-mini-03 应只显示离线").toMatch(/离线/u);
      expect(withRunners.runners[2]?.rowText, "runner-mini-03 不再显示空闲/运行中").not.toMatch(/闲|空闲|忙|运行中|·/u);

      setCiResponse({ kind: "ok", projects: buildStandardProjects(projectIds, { emptyRunners: true }) });
      await page.getByTestId("sidebar-ci-page").getByRole("button", { name: /刷新/u }).first().click();
      await expect.poll(async () => (await readRunnersPlacement(page, ["runner-main-01", "runner-aux-02", "runner-mini-03"])).headingCount, { timeout: 5_000 }).toBe(0);

      const withoutRunners = await readRunnersPlacement(page, ["runner-main-01", "runner-aux-02", "runner-mini-03"]);
      expect(withoutRunners.headingCount, "无机器时页面不存在「自托管机器」标题").toBe(0);
      expect(withoutRunners.bodyTextMatchesOutsideHeader, "无机器时 CI 主体区不出现「自托管机器」字样").toBe(0);
      expect(await page.getByRole("heading", { name: /自托管机器|Self-hosted runners/iu }).count(), "无机器时无对应 heading").toBe(0);
      expect(await page.getByText(/^\s*(?:自托管机器|Self-hosted runners)\s*$/iu).count(), "无机器时无独立区块标题").toBe(0);

      await switchBoardLocale(page);
      await expect.poll(async () => (await page.getByTestId("sidebar-ci-page").textContent()) ?? "", { timeout: 5_000 }).toContain("In progress");
      expect(await page.getByRole("heading", { name: /Self-hosted runners/iu }).count(), "英文无机器时同样无自托管机器区块").toBe(0);
    },
  );
});

it("#651 验收 4（删 gh/ci.css 与彻底脱离 ci-* 类）：样式文件已删、正常态与错误态无 ci-* 类", async () => {
  expect.soft(existsSync(resolve(BOARD_ROOT, "src/gh/ci/ci.css")), "apps/board/src/gh/ci/ci.css 应已删除").toBe(false);
  expect.soft(readFileSync(resolve(BOARD_ROOT, "src/styles.css"), "utf8"), "styles.css 不再导入 ci.css").not.toMatch(/ci\.css/u);

  await withU14CiBoard(
    (ids) => ({ kind: "ok", projects: buildStandardProjects(ids) }),
    async ({ projectIds, setCiResponse, openDesktop }) => {
      const page = await openDesktop("zh-CN");
      await openCiPage(page);
      await waitCiLoaded(page);
      const normalClasses = await collectCiPrefixedClasses(page, '[data-testid="sidebar-ci-page"]');

      setCiResponse({ kind: "ok", projects: buildStandardProjects(projectIds, { emptyRunners: true }) });
      await page.getByTestId("sidebar-ci-page").getByRole("button", { name: /刷新/u }).first().click();
      await waitCiLoaded(page);
      const noRunnerClasses = await collectCiPrefixedClasses(page, '[data-testid="sidebar-ci-page"]');

      setCiResponse({ kind: "ok", projects: buildStandardProjects(projectIds, { error: "no_access" }) });
      await page.getByTestId("sidebar-ci-page").getByRole("button", { name: /刷新/u }).first().click();
      await page.getByTestId("sidebar-ci-page").getByRole("alert").first().waitFor({ state: "visible", timeout: 8_000 });
      const projectErrorClasses = await collectCiPrefixedClasses(page, '[data-testid="sidebar-ci-page"]');

      setCiResponse({ kind: "error", status: 500, body: { code: "INTERNAL_ERROR", message: "Simulated CI error" } });
      await page.getByTestId("sidebar-ci-page").getByRole("button", { name: /刷新/u }).first().click();
      await page.getByTestId("sidebar-ci-page").getByRole("alert").first().waitFor({ state: "visible", timeout: 8_000 });
      const pageErrorClasses = await collectCiPrefixedClasses(page, '[data-testid="sidebar-ci-page"]');

      expect({ normalClasses, noRunnerClasses, projectErrorClasses, pageErrorClasses }, "CI 页各状态下均不得存在 ci-* 类名").toEqual({
        normalClasses: [],
        noRunnerClasses: [],
        projectErrorClasses: [],
        pageErrorClasses: [],
      });
    },
  );
});

it("#651 验收 5（#613 手机 390×844 安全区与电脑 1280×800 无横向溢出及外链属性）：长名称多任务下不溢出且保留 _blank + noopener", async () => {
  await withU14CiBoard(
    (ids) => ({ kind: "ok", projects: buildOverflowProjects(ids) }),
    async ({ openMobile, openDesktop }) => {
      const tracked = [runUrl("alpha-remote", 3_001), runUrl("alpha-remote", 3_002), runUrl("alpha-remote", 3_003)];

      const mobile = await openMobile("zh-CN");
      await setSafeAreaInsets(mobile, SAFE_TOP_PX, SAFE_BOTTOM_PX);
      await openCiPage(mobile);
      await waitCiLoaded(mobile, LONG_WORKFLOW);
      await assertViewportMetaUnlocked(mobile);

      const mobileHeader = await readCiHeaderInfo(mobile);
      expect(mobileHeader.found, "手机 CI 页头应可见").toBe(true);
      expect(mobileHeader.headerTop, `手机 CI 页头顶边（${mobileHeader.headerTop.toFixed(1)}px）应在 59–79px`).toBeGreaterThanOrEqual(SAFE_TOP_PX - 0.5);
      expect(mobileHeader.headerTop, `手机 CI 页头顶边（${mobileHeader.headerTop.toFixed(1)}px）应在 59–79px`).toBeLessThanOrEqual(SAFE_TOP_PX + 20 + 0.5);

      const mobileAudit = await auditCiLayoutAndLinks(mobile, tracked);
      expect(mobileAudit.scrollWidth, "390×844 手机视口 CI 页无横向溢出").toBeLessThanOrEqual(mobileAudit.innerWidth);
      expect(mobileAudit.scrollHeight, "390×844 手机视口保持视口锁定").toBeLessThanOrEqual(mobileAudit.innerHeight + 1);
      for (const link of mobileAudit.links) {
        expect(link.found, `手机端应渲染运行链接 ${link.href}`).toBe(true);
        expect(link.target, `手机端链接应保留 target="_blank"`).toBe("_blank");
        expect(link.rel ?? "", `手机端链接 rel 应包含 noopener`).toContain("noopener");
        expect(link.left, `手机端链接左沿不出屏`).toBeGreaterThanOrEqual(-0.5);
        expect(link.right, `手机端链接右沿不出 390px`).toBeLessThanOrEqual(mobileAudit.innerWidth + 0.5);
      }

      const desktop = await openDesktop("zh-CN");
      await openCiPage(desktop);
      await waitCiLoaded(desktop, LONG_WORKFLOW);

      const desktopAudit = await auditCiLayoutAndLinks(desktop, tracked);
      const desktopMetrics = await readViewportMetrics(desktop);
      expect(desktopAudit.scrollWidth, "1280×800 电脑视口 CI 页无横向溢出").toBeLessThanOrEqual(desktopAudit.innerWidth);
      expect(desktopMetrics.scrollHeight, "1280×800 电脑视口保持视口锁定").toBeLessThanOrEqual(desktopMetrics.innerHeight + 1);
      for (const link of desktopAudit.links) {
        expect(link.found, `电脑端应渲染运行链接 ${link.href}`).toBe(true);
        expect(link.target, `电脑端链接应保留 target="_blank"`).toBe("_blank");
        expect(link.rel ?? "", `电脑端链接 rel 应包含 noopener`).toContain("noopener");
      }
    },
  );
});
