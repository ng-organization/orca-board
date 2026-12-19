import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { API_PREFIX, CONTRACT_VERSION, CONTRACT_VERSION_HEADER, parseJson } from "@orca-board/contract";
import type { BrowserContext, Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { closeBoardWindow, fakeHcSource, freshLoginUrl, startBoardServer, withServerAndBrowser } from "./board-composer-slash-picker-test-fixture.ts";
import { settleFrames } from "./board-composer-test-fixture.ts";
import { U6_DESKTOP, U6_MOBILE, openU6Conversation } from "./board-conversation-u6-test-fixture.ts";
import { readTokenColor } from "./board-shell-test-fixture.ts";
import type { RunningServer } from "./index.ts";

// #703 验收测试（决定第 87 条）：390×844 与 1280×800 下，AI 回复和工单正文均满足
// 16px 字号、1.7 倍行高、14px 段距与首末清零、列表符号与 24px 缩进及 8px 项距、
// 加粗 650 纯白、正文暗一档且两处一致、页面/卡片底色 WCAG >= 4.5:1 对比度与无横向溢出。

const ISSUE_TITLE = "验证正文与列表排版";
const FIRST_PARA_MARKER = "第一段包含";
const WHITE_RGB = "rgb(255, 255, 255)";
const OLD_PRIMARY_RGB = "rgb(238, 238, 239)";
const MUTED_RGB = "rgb(157, 163, 176)";
const MIN_CONTRAST = 4.5;

const SAMPLE_MARKDOWN = [
  `${FIRST_PARA_MARKER} **加粗强调** 以及中英文混排，使用 Tailwind CSS 排版更易阅读。`,
  "",
  "第二段核对段距与正文颜色，确保中英文混排和常规段落换行清晰自然。",
  "",
  "- 项目一",
  "- 项目二",
  "",
  "1. 步骤一",
  "2. 步骤二",
  "",
  "- [x] 已完成任务项",
  "- [ ] 待办任务项",
  "",
  "末段用于核对容器最后一个子元素的底部边距清零。",
].join("\n");

const ProjectsSchema = z.object({
  projects: z.array(z.object({ id: z.string(), name: z.string(), kind: z.string() })),
});

const TypographyMetricsSchema = z.object({
  fontSize: z.number(), lineHeight: z.number(),
  firstChildMarginTop: z.number(), firstParaMarginBottom: z.number(),
  middleParaMarginBottom: z.number(), lastChildMarginBottom: z.number(),
  bodyColor: z.string(), strongFontWeight: z.number(), strongColor: z.string(),
  ulListStyleType: z.string(), ulPaddingLeft: z.number(), ulLiGap: z.number(),
  olListStyleType: z.string(), olPaddingLeft: z.number(), olLiGap: z.number(),
  taskListStyleType: z.string(), supportsTextAutospace: z.boolean(), textAutospace: z.string(),
  docScrollWidth: z.number(), innerWidth: z.number(),
});

type TypographyMetrics = z.infer<typeof TypographyMetricsSchema>;
interface RgbaColor { readonly r: number; readonly g: number; readonly b: number; readonly a: number }

function parseRgb(color: string): RgbaColor {
  const m = /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/u.exec(color);
  if (m === null) throw new Error(`unexpected CSS color: ${color}`);
  return { r: Number(m[1]) / 255, g: Number(m[2]) / 255, b: Number(m[3]) / 255, a: m[4] !== undefined ? Number(m[4]) : 1 };
}

function compositeOver(fg: RgbaColor, bg: RgbaColor): RgbaColor {
  const a = fg.a + bg.a * (1 - fg.a);
  if (a === 0) return { r: 0, g: 0, b: 0, a: 0 };
  const mix = (f: number, b: number): number => (f * fg.a + b * bg.a * (1 - fg.a)) / a;
  return { r: mix(fg.r, bg.r), g: mix(fg.g, bg.g), b: mix(fg.b, bg.b), a };
}

function luminance(c: RgbaColor): number {
  const lin = (ch: number): number => (ch <= 0.04045 ? ch / 12.92 : ((ch + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
}

function contrastOver(fgCss: string, bgCss: string): number {
  const bg = parseRgb(bgCss);
  const fg = compositeOver(parseRgb(fgCss), bg);
  const [l1, l2] = [luminance(fg), luminance(bg)];
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

async function bootTypographyBoard(rootDir: string): Promise<RunningServer> {
  const workDir = join(rootDir, "typo-remote");
  mkdirSync(workDir, { recursive: true });
  execFileSync("git", ["init", "-q", workDir], { stdio: "ignore" });
  execFileSync("git", ["-C", workDir, "remote", "add", "origin", "https://github.com/example-org/typo-remote.git"], { stdio: "ignore" });
  const now = Date.parse("2026-12-10T09:00:00.000Z");
  const hcBin = join(rootDir, "fake-hc-typo-703");
  writeFileSync(hcBin, fakeHcSource([{
    address: "t1", name: "typo-bot", labels: {}, parent: null, argv: ["claude"], cwd: workDir, state: "live",
    created_ms: now, status_ms: now + 1_000, title: "", turn: 1, reported: true, pid: process.pid,
    status: { state: "idle", app: "claude-code" },
    foreground: { pid: process.pid, name: "claude", argv: ["claude"], cwd: workDir },
  }]), { encoding: "utf8", mode: 0o755 });
  chmodSync(hcBin, 0o755);
  const convFile = join(rootDir, "sess-typo-703.jsonl");
  const lines = [
    { type: "user", timestamp: "2026-12-10T09:00:01.000Z", message: { content: "请展示完整 Markdown 排版示例。" } },
    { type: "assistant", timestamp: "2026-12-10T09:00:02.000Z", message: { content: [{ type: "text", text: SAMPLE_MARKDOWN }] } },
  ];
  writeFileSync(convFile, lines.map((item) => `${JSON.stringify(item)}\n`).join(""), "utf8");
  return startBoardServer(rootDir, { hcBin, convFile, sessionId: "sess-typo-703", hcSession: "isolated-typo-703-e2e" });
}

async function fetchRemoteProjectId(server: RunningServer): Promise<string> {
  const res = await fetch(new URL("/api/agents", server.baseUrl), {
    headers: { authorization: `Bearer ${server.ownerToken}`, [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION },
  });
  const parsed = parseJson(await res.text(), ProjectsSchema);
  const remote = parsed.projects.find((p) => p.kind === "remote_repo");
  if (remote === undefined) throw new Error("missing remote_repo project");
  return remote.id;
}

async function installIssueRoutes(context: BrowserContext, projectId: string): Promise<void> {
  const issue = {
    number: 703, title: ISSUE_TITLE, url: "https://github.com/example-org/typo-remote/issues/703",
    labels: [], updatedAt: "2026-12-10T09:00:00.000Z", closedAt: null, pullRequests: [], workGroups: [],
  };
  const json = (data: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(data) });
  const base = `${API_PREFIX}/projects/${encodeURIComponent(projectId)}/issues`;
  await context.route((u) => u.pathname === base, (r) => r.fulfill(json({
    projectId, truncated: false,
    groups: [
      { key: "waiting_on_owner", issues: [] }, { key: "in_progress", issues: [issue] },
      { key: "pr_open", issues: [] }, { key: "not_started", issues: [] }, { key: "recently_closed", issues: [] },
    ],
  })));
  await context.route((u) => u.pathname === `${base}/703`, (r) => r.fulfill(json({
    ...issue, body: SAMPLE_MARKDOWN, comments: [],
  })));
}

async function openIssueDetail(page: Page): Promise<void> {
  const direct = page.getByTestId("issues-open-button").filter({ visible: true });
  if ((await direct.count()) > 0) {
    await direct.first().click();
  } else {
    await page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).first().click({ timeout: 5_000 });
    const inDrawer = page.getByTestId("mobile-drawer-content").getByTestId("issues-open-button").first();
    await inDrawer.waitFor({ state: "visible", timeout: 5_000 });
    await inDrawer.click();
  }
  const issuesPage = page.getByTestId("sidebar-issues-page");
  await issuesPage.waitFor({ state: "visible", timeout: 5_000 });
  const projectToggle = issuesPage.locator("h3 button[aria-expanded]").first();
  await projectToggle.waitFor({ state: "visible", timeout: 5_000 });
  if ((await projectToggle.getAttribute("aria-expanded")) === "false") {
    await projectToggle.click();
  }
  await page.getByRole("button", { name: new RegExp(ISSUE_TITLE, "u") }).click();
  await page.getByTestId("issue-detail-view").waitFor({ state: "visible", timeout: 5_000 });
}

async function probeMarkdownTypography(page: Page, scopeSelector: string): Promise<TypographyMetrics> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`((scopeSel, marker) => {
    const scope = document.querySelector(scopeSel);
    if (scope === null) throw new Error("missing scope: " + scopeSel);
    const root = [...scope.querySelectorAll(".safe-markdown")].find((el) => (el.textContent ?? "").includes(marker)) ?? null;
    if (root === null) throw new Error("missing .safe-markdown with marker in " + scopeSel);
    const firstChild = root.firstElementChild;
    const lastChild = root.lastElementChild;
    const paras = [...root.children].filter((el) => el.tagName === "P");
    const strong = root.querySelector("strong");
    const ul = [...root.querySelectorAll("ul")].find((el) => !el.classList.contains("contains-task-list")) ?? null;
    const ol = root.querySelector("ol");
    const taskUl = root.querySelector("ul.contains-task-list");
    if (firstChild === null || lastChild === null || paras.length < 3 || strong === null || ul === null || ol === null || taskUl === null) {
      throw new Error("incomplete markdown DOM in " + scopeSel);
    }
    const ulItems = [...ul.children].filter((el) => el.tagName === "LI");
    const olItems = [...ol.children].filter((el) => el.tagName === "LI");
    if (ulItems.length < 2 || olItems.length < 2) throw new Error("missing list items in " + scopeSel);
    const [p1Cs, p2Cs, firstCs, lastCs] = [getComputedStyle(paras[0]), getComputedStyle(paras[1]), getComputedStyle(firstChild), getComputedStyle(lastChild)];
    const [strongCs, ulCs, olCs, taskCs] = [getComputedStyle(strong), getComputedStyle(ul), getComputedStyle(ol), getComputedStyle(taskUl)];
    return {
      fontSize: parseFloat(p1Cs.fontSize),
      lineHeight: parseFloat(p1Cs.lineHeight),
      firstChildMarginTop: parseFloat(firstCs.marginTop),
      firstParaMarginBottom: parseFloat(p1Cs.marginBottom),
      middleParaMarginBottom: parseFloat(p2Cs.marginBottom),
      lastChildMarginBottom: parseFloat(lastCs.marginBottom),
      bodyColor: p1Cs.color,
      strongFontWeight: parseFloat(strongCs.fontWeight),
      strongColor: strongCs.color,
      ulListStyleType: ulCs.listStyleType,
      ulPaddingLeft: parseFloat(ulCs.paddingLeft),
      ulLiGap: ulItems[1].getBoundingClientRect().top - ulItems[0].getBoundingClientRect().bottom,
      olListStyleType: olCs.listStyleType,
      olPaddingLeft: parseFloat(olCs.paddingLeft),
      olLiGap: olItems[1].getBoundingClientRect().top - olItems[0].getBoundingClientRect().bottom,
      taskListStyleType: taskCs.listStyleType,
      supportsTextAutospace: typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("text-autospace", "normal"),
      textAutospace: p1Cs.getPropertyValue("text-autospace").trim(),
      docScrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    };
  })(${JSON.stringify(scopeSelector)}, ${JSON.stringify(FIRST_PARA_MARKER)})`);
  return TypographyMetricsSchema.parse(raw);
}

function assertLayoutAndListTypography(m: TypographyMetrics, label: string): void {
  expect.soft(m.fontSize, `${label} 正文字号为 16px`).toBe(16);
  expect.soft(Math.abs(m.lineHeight - 16 * 1.7), `${label} 行高为 16×1.7=27.2px（实测 ${String(m.lineHeight)}px）`).toBeLessThanOrEqual(0.5);
  expect.soft(Math.abs(m.firstChildMarginTop), `${label} 首段 margin-top 为 0px`).toBeLessThanOrEqual(0.5);
  expect.soft(Math.abs(m.firstParaMarginBottom - 14), `${label} 首段 margin-bottom 为 14px（实测 ${String(m.firstParaMarginBottom)}px）`).toBeLessThanOrEqual(0.5);
  expect.soft(Math.abs(m.middleParaMarginBottom - 14), `${label} 段落 margin-bottom 为 14px（实测 ${String(m.middleParaMarginBottom)}px）`).toBeLessThanOrEqual(0.5);
  expect.soft(Math.abs(m.lastChildMarginBottom), `${label} 末段 margin-bottom 为 0px`).toBeLessThanOrEqual(0.5);
  expect.soft(m.ulListStyleType, `${label} 无序列表圆点为 disc`).toBe("disc");
  expect.soft(m.olListStyleType, `${label} 有序列表序号为 decimal`).toBe("decimal");
  expect.soft(Math.abs(m.ulPaddingLeft - 24), `${label} 无序列表左缩进为 24px（实测 ${String(m.ulPaddingLeft)}px）`).toBeLessThanOrEqual(0.5);
  expect.soft(Math.abs(m.olPaddingLeft - 24), `${label} 有序列表左缩进为 24px（实测 ${String(m.olPaddingLeft)}px）`).toBeLessThanOrEqual(0.5);
  expect.soft(Math.abs(m.ulLiGap - 8), `${label} 无序列表项间距为 8px（实测 ${String(m.ulLiGap)}px）`).toBeLessThanOrEqual(0.5);
  expect.soft(Math.abs(m.olLiGap - 8), `${label} 有序列表项间距为 8px（实测 ${String(m.olLiGap)}px）`).toBeLessThanOrEqual(0.5);
  expect.soft(m.taskListStyleType, `${label} 任务列表不误出 disc`).toBe("none");
  expect.soft(m.supportsTextAutospace ? m.textAutospace : "normal", `${label} 支持时 text-autospace 为 normal`).toBe("normal");
  expect.soft(m.docScrollWidth, `${label} 无横向溢出（scrollWidth <= innerWidth + 1）`).toBeLessThanOrEqual(m.innerWidth + 1);
}

function assertColorAndContrast(m: TypographyMetrics, bg: { readonly page: string; readonly surface: string }, label: string): void {
  expect.soft(m.strongFontWeight, `${label} 加粗字重为 650`).toBe(650);
  expect.soft(m.strongColor, `${label} 加粗颜色为纯白`).toBe(WHITE_RGB);
  expect.soft(m.bodyColor, `${label} 正文颜色不得为纯白`).not.toBe(WHITE_RGB);
  expect.soft(m.bodyColor, `${label} 正文颜色应比原 --color-text-primary (#eeeeef) 暗一档`).not.toBe(OLD_PRIMARY_RGB);
  const bodyLum = luminance(parseRgb(m.bodyColor));
  expect.soft(bodyLum, `${label} 正文颜色亮度应明显低于 #eeeeef（实测 ${m.bodyColor}）`).toBeLessThan(luminance(parseRgb(OLD_PRIMARY_RGB)) - 0.05);
  expect.soft(bodyLum, `${label} 正文颜色亮度应高于 #9da3b0（实测 ${m.bodyColor}）`).toBeGreaterThan(luminance(parseRgb(MUTED_RGB)));
  expect.soft(contrastOver(m.bodyColor, bg.page), `${label} 正文色在页面底色上对比度 >= 4.5:1`).toBeGreaterThanOrEqual(MIN_CONTRAST);
  expect.soft(contrastOver(m.bodyColor, bg.surface), `${label} 正文色在卡片底色上对比度 >= 4.5:1`).toBeGreaterThanOrEqual(MIN_CONTRAST);
  expect.soft(contrastOver(m.strongColor, bg.page), `${label} 加粗色在页面底色上对比度 >= 4.5:1`).toBeGreaterThanOrEqual(MIN_CONTRAST);
  expect.soft(contrastOver(m.strongColor, bg.surface), `${label} 加粗色在卡片底色上对比度 >= 4.5:1`).toBeGreaterThanOrEqual(MIN_CONTRAST);
}

it("#703 决定第 87 条：390×844 与 1280×800 下 AI 回复和工单正文均满足排版字号、行高、段距、列表、加粗纯白与对比度", async () => {
  await withServerAndBrowser("orca-703-typo-", bootTypographyBoard, async (server, browser) => {
    const projectId = await fetchRemoteProjectId(server);
    const context = await browser.newContext({ viewport: { ...U6_MOBILE }, locale: "zh-CN" });
    await installIssueRoutes(context, projectId);
    try {
      const page = await context.newPage();
      await page.goto(await freshLoginUrl(server));
      await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
      const bg = {
        page: await readTokenColor(page, "--color-bg-page"),
        surface: await readTokenColor(page, "--color-bg-surface"),
      };

      await openU6Conversation(page, "m1:t1");
      await page.getByTestId("conversation-view").getByText(FIRST_PARA_MARKER).waitFor({ state: "visible", timeout: 5_000 });
      const mobileAi = await probeMarkdownTypography(page, '[data-testid="conversation-view"]');
      assertLayoutAndListTypography(mobileAi, "390×844 AI 回复");
      assertColorAndContrast(mobileAi, bg, "390×844 AI 回复");

      await openIssueDetail(page);
      await page.getByTestId("issue-detail-view").getByText(FIRST_PARA_MARKER).waitFor({ state: "visible", timeout: 5_000 });
      const mobileIssue = await probeMarkdownTypography(page, '[data-testid="issue-detail-view"]');
      assertLayoutAndListTypography(mobileIssue, "390×844 工单正文");
      assertColorAndContrast(mobileIssue, bg, "390×844 工单正文");
      expect.soft(mobileIssue.bodyColor, "390×844 工单正文颜色应与 AI 回复正文颜色一致").toBe(mobileAi.bodyColor);

      await page.setViewportSize({ ...U6_DESKTOP });
      await page.getByTestId("sidebar-project-list").waitFor({ state: "visible", timeout: 5_000 });
      const desktopIssue = await probeMarkdownTypography(page, '[data-testid="issue-detail-view"]');
      assertLayoutAndListTypography(desktopIssue, "1280×800 工单正文");
      assertColorAndContrast(desktopIssue, bg, "1280×800 工单正文");

      await openU6Conversation(page, "m1:t1");
      await page.getByTestId("conversation-view").getByText(FIRST_PARA_MARKER).waitFor({ state: "visible", timeout: 5_000 });
      const desktopAi = await probeMarkdownTypography(page, '[data-testid="conversation-view"]');
      assertLayoutAndListTypography(desktopAi, "1280×800 AI 回复");
      assertColorAndContrast(desktopAi, bg, "1280×800 AI 回复");
      expect.soft(desktopIssue.bodyColor, "1280×800 工单正文颜色应与 AI 回复正文颜色一致").toBe(desktopAi.bodyColor);
    } finally {
      await closeBoardWindow({ context });
    }
  });
});
