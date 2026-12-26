import type { CiProject } from "@orca-board/contract";
import type { Page } from "playwright-core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { settleFrames } from "../board-composer-test-fixture.ts";
import {
  openCiPage,
  withU14CiBoard,
  type U14ProjectIds,
} from "./board-u14-ci-page-test-fixture.ts";

// #2024（内容照 #1619，决定第 165 条）：390px 与 320px 触屏下 CI 页的长名字排版、省略与 44×44 点击范围。
// 本文件在改前预写：标「预期红」的用例在当前实现下应失败，标「守住」的用例当前就绿、改完仍须保持绿。

const MIN_TAP_PX = 44;
const VIEWPORTS = [
  { name: "390x844", width: 390, height: 844 },
  { name: "320x568", width: 320, height: 568 },
] as const;

const LONG_PROJECT_NAME = "fake-super-long-project-display-name-for-mobile-truncation-verification";
const LONG_RUNNER_NAME = "fake-self-hosted-long-runner-node-name-for-single-line-check-01";
const LONG_GH_HOSTED_NAME = "GitHub Actions 9999998888777766665555";
const LONG_MERGE_BRANCH = "gh-readonly-queue/main/pr-1534-362d5bd13a0b4c998877665544332211";
const LONG_UNKNOWN_BRANCH = "gh-readonly-queue/main/long-unrecognized-branch-name-without-pr-number-abcdef";
const RECENT_STARTED_AT = new Date(Date.now() - 5 * 60_000).toISOString();

function runUrl(repo: string, id: number): string {
  return `https://github.com/example-org/${repo}/actions/runs/${String(id)}`;
}

function buildLongNameProjects(ids: U14ProjectIds): readonly CiProject[] {
  return [
    {
      projectId: ids.alpha,
      projectName: LONG_PROJECT_NAME,
      owner: "example-org",
      repo: "alpha-remote",
      error: null,
      queued: [
        {
          id: 8101,
          workflowName: "wf-long-queue-merge",
          branch: LONG_MERGE_BRANCH,
          event: "merge_group",
          startedAt: RECENT_STARTED_AT,
          htmlUrl: runUrl("alpha-remote", 8101),
          jobs: [],
          jobsError: null,
        },
      ],
      inProgress: [
        {
          id: 8102,
          workflowName: "wf-long-active-run",
          branch: LONG_UNKNOWN_BRANCH,
          event: "push",
          startedAt: RECENT_STARTED_AT,
          htmlUrl: runUrl("alpha-remote", 8102),
          jobs: [
            {
              id: 9101,
              name: "job-self-hosted-long",
              status: "in_progress",
              runnerKind: "self_hosted",
              runnerName: LONG_RUNNER_NAME,
              htmlUrl: `${runUrl("alpha-remote", 8102)}/job/9101`,
            },
            {
              id: 9102,
              name: "job-github-hosted-long",
              status: "in_progress",
              runnerKind: "github_hosted",
              runnerName: LONG_GH_HOSTED_NAME,
              htmlUrl: `${runUrl("alpha-remote", 8102)}/job/9102`,
            },
          ],
          jobsError: null,
        },
      ],
      completed: [
        {
          id: 8103,
          workflowName: "wf-long-completed-unknown",
          branch: LONG_UNKNOWN_BRANCH,
          event: "merge_group",
          startedAt: RECENT_STARTED_AT,
          htmlUrl: runUrl("alpha-remote", 8103),
          conclusion: "success",
        },
      ],
      runners: {
        status: "available",
        items: [
          { name: LONG_RUNNER_NAME, online: true, busy: true, labels: ["self-hosted"] },
          { name: "fake-runner-offline-long-02", online: false, busy: false, labels: ["self-hosted"] },
        ],
      },
    },
  ];
}

const LineCheckSchema = z.object({
  found: z.boolean(),
  text: z.string(),
  lineCount: z.number(),
  clippedWithoutEllipsis: z.boolean(),
  isTruncated: z.boolean(),
  visibleChars: z.number(),
});

const PageMetricsSchema = z.object({
  scrollWidth: z.number(),
  innerWidth: z.number(),
  smallButtons: z.array(
    z.object({
      label: z.string(),
      width: z.number(),
      height: z.number(),
    }),
  ),
  runnerLine: LineCheckSchema,
  unknownBranchLine: LineCheckSchema,
  projectHeadingLine: LineCheckSchema,
});

async function auditMobileCiPage(page: Page): Promise<z.infer<typeof PageMetricsSchema>> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`(() => {
    const ciRoot = document.querySelector('[data-testid="sidebar-ci-page"]');
    if (ciRoot === null) {
      const empty = { found: false, text: "", lineCount: 0, clippedWithoutEllipsis: false, isTruncated: false, visibleChars: 0 };
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        smallButtons: [],
        runnerLine: empty,
        unknownBranchLine: empty,
        projectHeadingLine: empty,
      };
    }

    const isVisible = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility === "visible";
    };

    const countLines = (el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const tops = [];
      for (const rect of Array.from(range.getClientRects())) {
        if (rect.width < 1 || rect.height < 1) continue;
        if (!tops.some((t) => Math.abs(t - rect.top) < 2)) tops.push(rect.top);
      }
      return tops.length;
    };

    const estimateVisibleChars = (el, text) => {
      if (text.length === 0) return 0;
      const maxWidth = el.clientWidth;
      if (maxWidth <= 0) return 0;
      const style = getComputedStyle(el);
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d");
      if (ctx === null) return text.length;
      ctx.font = style.fontWeight + " " + style.fontSize + " " + style.fontFamily;
      const ellipsisW = ctx.measureText("…").width;
      const budget = Math.max(0, maxWidth - ellipsisW);
      let used = 0;
      let count = 0;
      for (const ch of Array.from(text)) {
        const w = ctx.measureText(ch).width;
        if (used + w > budget) break;
        used += w;
        count += 1;
      }
      return count;
    };

    const inspectTextEl = (el) => {
      if (el === null) {
        return { found: false, text: "", lineCount: 0, clippedWithoutEllipsis: false, isTruncated: false, visibleChars: 0 };
      }
      const text = (el.textContent ?? "").replace(/\\s+/gu, " ").trim();
      const style = getComputedStyle(el);
      const isTruncated = el.scrollWidth > el.clientWidth + 1;
      const hasEllipsis = style.textOverflow === "ellipsis" && (style.overflowX === "hidden" || style.overflowX === "clip" || style.overflow === "hidden");
      const clippedWithoutEllipsis = isTruncated && !hasEllipsis;
      const visibleChars = isTruncated ? estimateVisibleChars(el, text) : Array.from(text).length;
      return {
        found: true,
        text,
        lineCount: countLines(el),
        clippedWithoutEllipsis,
        isTruncated,
        visibleChars,
      };
    };

    const findLeafByExact = (target) =>
      Array.from(ciRoot.querySelectorAll("*")).find(
        (el) => isVisible(el) && el.childElementCount === 0 && (el.textContent ?? "").trim() === target,
      ) ?? null;

    const smallButtons = [];
    for (const el of Array.from(ciRoot.querySelectorAll('button, [role="button"]'))) {
      if (!isVisible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < ${String(MIN_TAP_PX)} - 0.5 || r.height < ${String(MIN_TAP_PX)} - 0.5) {
        smallButtons.push({
          label: ((el.getAttribute("aria-label") ?? el.textContent) ?? "").trim(),
          width: r.width,
          height: r.height,
        });
      }
    }

    const runnerEl = findLeafByExact(${JSON.stringify(LONG_RUNNER_NAME)});
    const unknownBranchEl = findLeafByExact(${JSON.stringify(LONG_UNKNOWN_BRANCH)});
    const projectHeadingEl = findLeafByExact(${JSON.stringify(LONG_PROJECT_NAME)});

    return {
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      smallButtons,
      runnerLine: inspectTextEl(runnerEl),
      unknownBranchLine: inspectTextEl(unknownBranchEl),
      projectHeadingLine: inspectTextEl(projectHeadingEl),
    };
  })()`);
  return PageMetricsSchema.parse(raw);
}

describe("expected red before #2024 implementation", () => {
  it("390px 与 320px 触屏：长机器名和长分支名各占一行不折行，省略带省略号且至少剩 3 个字，按钮达到 44×44", async () => {
    await withU14CiBoard(
      (ids) => ({ kind: "ok", projects: buildLongNameProjects(ids) }),
      async ({ openMobile }) => {
        const page = await openMobile("zh-CN");
        await openCiPage(page);
        const ciPage = page.getByTestId("sidebar-ci-page").filter({ visible: true }).first();
        await ciPage.getByText("wf-long-active-run").first().waitFor({ state: "visible", timeout: 8_000 });

        for (const vp of VIEWPORTS) {
          await page.setViewportSize({ width: vp.width, height: vp.height });
          const audit = await auditMobileCiPage(page);

          expect(audit.runnerLine.found, `${vp.name} 应渲染长机器名`).toBe(true);
          expect(audit.runnerLine.lineCount, `${vp.name} 长机器名应单行不折行`).toBe(1);
          expect(audit.runnerLine.clippedWithoutEllipsis, `${vp.name} 长机器名不许无省略号截断`).toBe(false);
          expect(audit.runnerLine.visibleChars, `${vp.name} 长机器名省略后至少剩 3 个字`).toBeGreaterThanOrEqual(3);

          expect(audit.unknownBranchLine.found, `${vp.name} 应渲染未识别 PR 号的长分支名`).toBe(true);
          expect(audit.unknownBranchLine.lineCount, `${vp.name} 长分支名应单行不折行`).toBe(1);
          expect(audit.unknownBranchLine.clippedWithoutEllipsis, `${vp.name} 长分支名不许无省略号截断`).toBe(false);
          expect(audit.unknownBranchLine.visibleChars, `${vp.name} 长分支名省略后至少剩 3 个字`).toBeGreaterThanOrEqual(3);

          expect(audit.projectHeadingLine.found, `${vp.name} 应渲染长项目名`).toBe(true);
          expect(audit.projectHeadingLine.lineCount, `${vp.name} 长项目名应单行不折行`).toBe(1);
          expect(audit.projectHeadingLine.clippedWithoutEllipsis, `${vp.name} 长项目名不许无省略号截断`).toBe(false);
          expect(audit.projectHeadingLine.visibleChars, `${vp.name} 长项目名省略后至少剩 3 个字`).toBeGreaterThanOrEqual(3);

          expect(audit.smallButtons, `${vp.name} 可见按钮可点范围均应达到 44×44`).toEqual([]);
        }
      },
    );
  });

  it("390px 触屏报错重试按钮可点范围也应达到 44×44", async () => {
    await withU14CiBoard(
      (ids) => ({
        kind: "ok",
        projects: buildLongNameProjects(ids).map((p) => ({ ...p, error: "timeout" as const })),
      }),
      async ({ openMobile }) => {
        const page = await openMobile("zh-CN");
        await openCiPage(page);
        const ciPage = page.getByTestId("sidebar-ci-page").filter({ visible: true }).first();
        await ciPage.getByRole("button", { name: /重试/u }).first().waitFor({ state: "visible", timeout: 8_000 });

        const audit = await auditMobileCiPage(page);
        expect(audit.smallButtons, "重试按钮可点范围应达到 44×44").toEqual([]);
      },
    );
  });
});

describe("guard tests that stay green", () => {
  it("守住：390px 与 320px 触屏长数据下页面不横向滚动", async () => {
    await withU14CiBoard(
      (ids) => ({ kind: "ok", projects: buildLongNameProjects(ids) }),
      async ({ openMobile }) => {
        const page = await openMobile("zh-CN");
        await openCiPage(page);
        const ciPage = page.getByTestId("sidebar-ci-page").filter({ visible: true }).first();
        await ciPage.getByText("wf-long-active-run").first().waitFor({ state: "visible", timeout: 8_000 });

        for (const vp of VIEWPORTS) {
          await page.setViewportSize({ width: vp.width, height: vp.height });
          const audit = await auditMobileCiPage(page);
          expect(audit.scrollWidth, `${vp.name} 页面不横向滚动`).toBeLessThanOrEqual(audit.innerWidth);
        }
      },
    );
  });
});
