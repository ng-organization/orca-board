import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ListQuestionsOutputSchema,
  parseJson,
  type ListQuestionsOutput,
  type PendingQuestion,
} from "@orca-board/contract";
import type { Browser, Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import type { HerdrStatus } from "../adapters/herdr-types.ts";
import { expandCollapsedProjects } from "../board-browser-test-fixture.ts";
import {
  freshLoginUrl,
  startBoardServer,
  withServerAndBrowser,
} from "../board-composer-slash-picker-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import {
  startFakeHerdrServer,
  type FakeHerdrServerHandle,
  type FakeHerdrTerminalSpec,
} from "./fake-herdr-server.ts";

interface MobileCopyViewport {
  readonly label: string;
  readonly width: number;
  readonly height: number;
  readonly isMobile: boolean;
}

interface AgentSpec {
  readonly id: string;
  readonly address: string;
  readonly name: string;
  readonly status: HerdrStatus | null;
}

const VIEWPORTS: readonly MobileCopyViewport[] = [
  { label: "390", width: 390, height: 844, isMobile: true },
  { label: "320", width: 320, height: 700, isMobile: true },
  { label: "1280", width: 1280, height: 800, isMobile: false },
];

const LONG_AGENT_NAME = "修复设备页在手机上按钮错位的问题";
const LONG_MACHINE_NAME = "工作站开发机-长电脑名-01";
const SESSION_ID = "sess-1612-current";
const OLD_SESSION_ID = "sess-1612-old-1";
const TINY_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const BORN_MS = Date.parse("2026-12-25T08:00:00.000Z");

const AGENTS = {
  idleLong: {
    id: "m1:t1",
    address: "t1",
    name: LONG_AGENT_NAME,
    status: { state: "idle", app: "claude-code" },
  },
  workingLong: {
    id: "m1:t2",
    address: "t2",
    name: "实现列表分页与筛选功能-长标题",
    status: { state: "working", app: "claude-code" },
  },
  loginLong: {
    id: "m1:t3",
    address: "t3",
    name: "登录验收-长标题对话",
    status: { state: "blocked", kind: "auth", app: "claude-code", msg: "Token expired" },
  },
  errored: {
    id: "m1:t4",
    address: "t4",
    name: "退出验收-长标题对话",
    status: { state: "error", app: "claude-code" },
  },
  unreported: {
    id: "m1:t5",
    address: "t5",
    name: "未知状态验收-长标题",
    status: null,
  },
  observedApproval: {
    id: "m1:t6",
    address: "t6",
    name: "终端批准验收-长标题",
    status: { state: "blocked", kind: "approval", app: "claude-code" },
  },
  boardApproval: {
    id: "m1:t7",
    address: "t7",
    name: "看板批准验收-长标题",
    status: { state: "blocked", kind: "approval", app: "claude-code" },
  },
  offlineRemote: {
    id: "m2:t1",
    address: "offline-box/t1",
    name: "离线电脑验收-长标题",
    status: { state: "working", app: "claude-code" },
  },
} as const satisfies Record<string, AgentSpec>;

const LayoutAuditSchema = z.object({
  scrollWidth: z.number(),
  clientWidth: z.number(),
  clippedWithoutEllipsis: z.array(z.string()),
  shortTruncated: z.array(z.string()),
  undersizedButtons: z.array(z.string()),
  headingTitle: z.string().nullable(),
  headingTruncated: z.boolean(),
});

type LayoutAudit = z.infer<typeof LayoutAuditSchema>;

const AUDIT_SCRIPT = `(selectors) => {
  const shown = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const s = getComputedStyle(el);
    return s.display !== "none" && s.visibility !== "hidden";
  };
  const norm = (s) => (s ?? "").replace(/\\s+/g, " ").trim();
  const isMainHeaderMeta = (el) =>
    el.closest('[data-testid="conversation-header-meta"]') !== null &&
    document.querySelector('[data-testid="conversation-subpage-back"]') === null;
  const visibleChars = (el) => {
    const node = el.firstChild;
    if (node === null || node.nodeType !== 3) return Infinity;
    const box = el.getBoundingClientRect();
    const room = box.left + el.clientWidth - parseFloat(getComputedStyle(el).fontSize);
    const range = document.createRange();
    let count = 0;
    for (let i = 1; i <= node.length; i += 1) {
      range.setStart(node, 0);
      range.setEnd(node, i);
      if (range.getBoundingClientRect().right > room) break;
      count = i;
    }
    return count;
  };
  const clippedWithoutEllipsis = [];
  const shortTruncated = [];
  const undersizedButtons = [];

  for (const sel of selectors) {
    const root = document.querySelector(sel);
    if (!root || !shown(root)) continue;
    for (const el of root.querySelectorAll("p, span, h1, h2, h3, div")) {
      if (!shown(el) || el.closest("button") !== null) continue;
      if (el.children.length > 0) continue;
      const text = norm(el.textContent);
      if (text.length === 0) continue;
      if (el.scrollWidth > el.clientWidth + 1) {
        const s = getComputedStyle(el);
        if (s.textOverflow !== "ellipsis" || s.overflowX !== "hidden") {
          clippedWithoutEllipsis.push(text.slice(0, 24));
        } else if (!isMainHeaderMeta(el) && visibleChars(el) < 3) {
          shortTruncated.push(text);
        }
      }
    }
    for (const btn of root.querySelectorAll("button")) {
      if (!shown(btn)) continue;
      const r = btn.getBoundingClientRect();
      if (r.width < 43.5 || r.height < 43.5) {
        undersizedButtons.push(norm(btn.textContent || btn.getAttribute("aria-label") || "btn") + ":" + Math.round(r.width) + "x" + Math.round(r.height));
      }
    }
  }

  const heading = document.querySelector('[data-testid="conversation-view"] header h1, [data-testid="conversation-view"] header h2');
  const headingTitle = heading ? heading.getAttribute("title") : null;
  const headingTruncated = heading ? heading.scrollWidth > heading.clientWidth + 1 : false;
  const d = document.documentElement;
  return {
    scrollWidth: d.scrollWidth,
    clientWidth: d.clientWidth,
    clippedWithoutEllipsis,
    shortTruncated,
    undersizedButtons,
    headingTitle,
    headingTruncated,
  };
}`;

function buildSpec(workDir: string, spec: AgentSpec, idx: number): FakeHerdrTerminalSpec {
  const reported = spec.status !== null;
  return {
    address: spec.address,
    name: spec.name,
    argv: ["claude"],
    cwd: workDir,
    pid: process.pid,
    createdMs: BORN_MS + idx * 1_000,
    statusMs: reported ? BORN_MS + idx * 1_000 + 2_000 : null,
    turn: reported ? 1 : 0,
    reported,
    status: spec.status,
    foreground: { pid: process.pid, name: "claude", argv: ["claude"], cwd: workDir },
    screen: "MOBILE_COPY_TERMINAL_READY",
  };
}

function makeObservedApprovalQuestion(): PendingQuestion {
  return {
    id: "q:1612_obs_approval",
    questionNumber: 1,
    source: "observed",
    answerableOnBoard: false,
    kind: "approval",
    agentId: AGENTS.observedApproval.id,
    agentName: AGENTS.observedApproval.name,
    provider: "claude_code",
    machineCode: "m1",
    machineLabel: LONG_MACHINE_NAME,
    projectId: null,
    projectName: null,
    isWorkerRole: false,
    askedAt: "2026-12-25T08:05:00.000Z",
    approval: {
      toolName: "Bash",
      summary: "检查手机端样式",
      command: "pnpm build",
      inputPreview: null,
      suggestions: [],
    },
  };
}

function makeBoardApprovalQuestion(): PendingQuestion {
  return {
    ...makeObservedApprovalQuestion(),
    id: "q:1612_board_approval",
    questionNumber: 3,
    source: "hook",
    answerableOnBoard: true,
    agentId: AGENTS.boardApproval.id,
    agentName: AGENTS.boardApproval.name,
    approval: {
      toolName: "Bash",
      summary: "检查手机端样式",
      command: "pnpm build",
      inputPreview: null,
      suggestions: [{
        index: 0, label: "Bash(pnpm build)", destination: "session",
        payload: { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "pnpm build" }], behavior: "allow", destination: "session" },
      }],
    },
  };
}

function makeLoginQuestion(): PendingQuestion {
  return {
    id: "q:1612_login_agent",
    questionNumber: 2,
    source: "observed",
    answerableOnBoard: false,
    kind: "login",
    agentId: AGENTS.loginLong.id,
    agentName: AGENTS.loginLong.name,
    provider: "claude_code",
    machineCode: "m1",
    machineLabel: LONG_MACHINE_NAME,
    projectId: null,
    projectName: null,
    isWorkerRole: false,
    askedAt: "2026-12-25T08:04:00.000Z",
    login: { scope: "agent", reason: "Session expired" },
  };
}

function replaceQuestions(base: ListQuestionsOutput, questions: readonly PendingQuestion[]): ListQuestionsOutput {
  return ListQuestionsOutputSchema.parse({
    serverTime: base.serverTime,
    totalCount: questions.length,
    questions: [...questions],
    groups: [],
  });
}

async function installMockRoutes(page: Page): Promise<void> {
  const SnapSchema = z.record(z.string(), z.unknown());
  let latest: z.infer<typeof SnapSchema> | null = null;
  const idlePath = `/api/agents/${AGENTS.idleLong.id}/conversation`;

  await page.route((url) => decodeURIComponent(url.pathname) === idlePath, async (route) => {
    const sid = new URL(route.request().url()).searchParams.get("sessionId");
    if (sid === OLD_SESSION_ID && latest !== null) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          agentId: AGENTS.idleLong.id,
          serverTime: latest["serverTime"],
          conversationSeq: latest["conversationSeq"],
          mode: "conversation",
          sessionId: OLD_SESSION_ID,
          isCurrentSession: false,
          hasPreviousSessions: true,
          olderCursor: null,
          hasMoreOlder: false,
          blocks: [{
            id: "old-r1", sessionId: OLD_SESSION_ID, timestamp: "2026-03-04T09:20:00.000Z",
            kind: "assistant_reply", text: "**结论。**旧对话的回复。", isError: false, truncated: false, outputId: null,
          }],
        }),
      });
      return;
    }
    const resp = await route.fetch();
    const json = parseJson(await resp.text(), SnapSchema);
    latest = json;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        agentId: AGENTS.idleLong.id, serverTime: json["serverTime"], conversationSeq: json["conversationSeq"],
        mode: "empty", emptyReason: "no_messages", sessionId: null, isCurrentSession: true, hasPreviousSessions: true,
        blocks: [], olderCursor: null, hasMoreOlder: false,
      }),
    });
  });

  await page.route((url) => decodeURIComponent(url.pathname) === `${idlePath}/sessions`, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        agentId: AGENTS.idleLong.id,
        serverTime: "2026-12-25T08:10:00.000Z",
        currentSessionId: SESSION_ID,
        sessions: [
          {
            sessionId: OLD_SESSION_ID,
            order: 1,
            startedAt: "2026-03-04T09:15:00.000Z",
            lastActivityAt: "2026-03-04T09:30:00.000Z",
            title: "旧对话",
            isCurrent: false,
          },
          {
            sessionId: SESSION_ID,
            order: 2,
            startedAt: "2026-12-25T08:00:00.000Z",
            lastActivityAt: "2026-12-25T08:10:00.000Z",
            title: "当前对话",
            isCurrent: true,
          },
        ],
      }),
    }),
  );

  await page.route((url) => url.pathname === "/api/questions", async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    const upstream = await route.fetch();
    const parsed = ListQuestionsOutputSchema.parse(await upstream.json());
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(replaceQuestions(parsed, [makeObservedApprovalQuestion(), makeLoginQuestion(), makeBoardApprovalQuestion()])),
    });
  });
}

async function openAgent(page: Page, agent: AgentSpec): Promise<void> {
  const list = page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first();
  if ((await list.count()) === 0) {
    await page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).first().click();
    const drawer = page.locator('[role="dialog"]').filter({ visible: true }).first();
    await drawer.waitFor({ state: "visible", timeout: 5_000 });
    await expandCollapsedProjects(drawer);
    await drawer.getByTestId(`agent-open-${agent.id}`).first().click();
    await drawer.waitFor({ state: "hidden", timeout: 5_000 });
  } else {
    await expandCollapsedProjects(list);
    await list.getByTestId(`agent-open-${agent.id}`).first().click();
  }
  const view = page.getByTestId("conversation-view");
  await view.getByRole("heading", { name: agent.name, exact: true }).waitFor({ state: "visible", timeout: 7_000 });
}

async function runAudit(page: Page, selectors: readonly string[]): Promise<LayoutAudit> {
  const raw: unknown = await page.evaluate(`(${AUDIT_SCRIPT})(${JSON.stringify(selectors)})`);
  return LayoutAuditSchema.parse(raw);
}

function assertMobileLayout(audit: LayoutAudit, tag: string, isMobile: boolean): void {
  expect.soft(audit.scrollWidth, `${tag}: 页面无横向溢出`).toBeLessThanOrEqual(audit.clientWidth + 1);
  expect.soft(audit.clippedWithoutEllipsis, `${tag}: 字不许被切断又没有省略号`).toEqual([]);
  expect.soft(audit.shortTruncated, `${tag}: 省略以后至少剩三个字`).toEqual([]);
  if (isMobile) {
    expect.soft(audit.undersizedButtons, `${tag}: 手机端按钮可点区域至少 44x44`).toEqual([]);
  }
}

async function verifyUploadRetryButtons(page: Page, vp: MobileCopyViewport, locale: "zh-CN" | "en"): Promise<void> {
  const imagesPath = `/api/agents/${AGENTS.idleLong.id}/images`;
  await page.route((url) => decodeURIComponent(url.pathname) === imagesPath, (route) => route.fulfill({
    status: 503,
    contentType: "application/json",
    body: JSON.stringify({
      defined: true, status: 503, code: "TERMINAL_NOT_READY", message: "TERMINAL_NOT_READY",
      data: { params: { agentId: AGENTS.idleLong.id }, retryable: true, aiHint: "retry_with_backoff" },
    }),
  }), { times: 1 });
  await page.getByTestId("composer-image-input").setInputFiles({ name: "重试.png", mimeType: "image/png", buffer: TINY_PNG });
  const imageRetry = page.locator('[data-testid^="composer-image-retry-"]');
  await imageRetry.waitFor({ state: "visible" });
  await page.getByTestId("composer-retry-upload-button").waitFor({ state: "visible" });
  assertMobileLayout(
    await runAudit(page, ['[data-testid="composer-image-strip"]', '[data-testid="composer-error"]']),
    `${vp.label}/${locale} 图片没传上去的两个重试`, vp.isMobile,
  );
  await page.getByTestId("composer-image-strip").getByRole("button").last().click();
  await imageRetry.waitFor({ state: "detached" });
}

async function verifyImageChipAndPreviousSession(page: Page, vp: MobileCopyViewport, locale: "zh-CN" | "en"): Promise<void> {
  const tag = `${vp.label}/${locale}`;
  await page.getByTestId("composer-image-input").setInputFiles({ name: "截图.png", mimeType: "image/png", buffer: TINY_PNG });
  await page.getByTestId("composer-image-strip").waitFor({ state: "visible" });
  assertMobileLayout(await runAudit(page, ['[data-testid="composer-image-strip"]']), `${tag} 发话框里的图片`, vp.isMobile);

  await page.getByTestId("conversation-menu-trigger").click();
  await page.getByTestId("conversation-menu-sessions").click();
  await page.getByTestId(`session-item-${OLD_SESSION_ID}`).click();
  const backButton = page.getByTestId("back-to-current-session-button");
  await backButton.waitFor({ state: "visible" });
  const meta = (await page.getByTestId("conversation-header-meta").innerText()).replace(/\s+/gu, "");
  const expected = locale === "zh-CN" ? /^第1次对话·3月4日09:15·只读$/u : /^Conversation#1·Mar4,?09:15(?:AM)?·Read-only$/iu;
  expect.soft(meta, `${tag} #3: 旧对话标题写第几次、开始时间、只读`).toMatch(expected);
  const footer = (await page.getByTestId("composer-lock-banner").innerText()).trim();
  expect.soft(footer, `${tag} #3: 旧对话底部只留按钮`).toBe(locale === "zh-CN" ? "回到当前对话" : "Back to current conversation");
  assertMobileLayout(
    await runAudit(page, ['[data-testid="conversation-view"] header', '[data-testid="composer-lock-banner"]']),
    `${tag} #3 旧对话`, vp.isMobile,
  );
  if (vp.isMobile) await backButton.tap();
  else await backButton.click();
  await page.getByTestId("composer-textarea").waitFor({ state: "visible" });
}

async function verifyViewportAndLocale(
  browser: Browser,
  server: RunningServer,
  vp: MobileCopyViewport,
  locale: "zh-CN" | "en",
): Promise<void> {
  const ctx = await browser.newContext({
    viewport: { width: vp.width, height: vp.height },
    locale,
    timezoneId: "UTC",
    hasTouch: vp.isMobile,
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(7_000);
  try {
    await installMockRoutes(page);
    const login = new URL(await freshLoginUrl(server));
    await page.goto(`${server.baseUrl}/${login.hash}`);
    await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]')
      .filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
    await expandCollapsedProjects(page);

    const tagBase = `${vp.label}/${locale}`;

    // #2:发话框占位与完整读屏标签 + 标题悬停全称
    await openAgent(page, AGENTS.idleLong);
    const textarea = page.getByTestId("composer-textarea");
    const placeholder = (await textarea.getAttribute("placeholder")) ?? "";
    const ariaLabel = (await textarea.getAttribute("aria-label")) ?? "";
    expect.soft(placeholder, `${tagBase} #2: 占位提示去掉 AI 名字`).not.toContain(LONG_AGENT_NAME);
    expect.soft(ariaLabel, `${tagBase} #2: 读屏标签保留完整 AI 名字`).toContain(LONG_AGENT_NAME);
    if (locale === "zh-CN") {
      expect.soft(placeholder, `${tagBase} #2: 中文斜杠占位定稿`).toBe("发话，输入 / 选技能…");
    }
    const idleAudit = await runAudit(page, ['[data-testid="conversation-view"] header', '[data-testid="composer-input-bar"]']);
    assertMobileLayout(idleAudit, `${tagBase} #2`, vp.isMobile);
    if (idleAudit.headingTruncated) {
      expect.soft(idleAudit.headingTitle, `${tagBase} #2: 截断标题悬停可见全称`).toContain(LONG_AGENT_NAME);
    }

    // #3:空对话与已退出
    const emptyEl = page.getByTestId("conversation-empty");
    await emptyEl.waitFor({ state: "visible" });
    expect.soft((await emptyEl.innerText()).trim(), `${tagBase} #3: 空对话只写一句`)
      .toBe(locale === "zh-CN" ? "暂无对话内容" : "No conversation yet");

    await verifyUploadRetryButtons(page, vp, locale);
    await verifyImageChipAndPreviousSession(page, vp, locale);

    await openAgent(page, AGENTS.errored);
    const errBanner = (await page.getByTestId("composer-lock-banner").innerText()).trim();
    expect.soft(await page.getByTestId("agent-exited-notice").count(), `${tagBase} #3: 去掉顶部黄条`).toBe(0);
    if (locale === "zh-CN") {
      expect.soft(errBanner, `${tagBase} #3: 已退出定稿`).toContain("这个 AI 已退出");
      expect.soft(errBanner, `${tagBase} #3: 不再写已出错或退出`).not.toContain("已出错或退出");
    }
    assertMobileLayout(await runAudit(page, ['[data-testid="composer-lock-banner"]']), `${tagBase} #3`, vp.isMobile);

    // #4:登录、未知状态、电脑连不上
    await openAgent(page, AGENTS.loginLong);
    const loginBanner = (await page.getByTestId("composer-lock-banner").innerText()).trim();
    if (locale === "zh-CN") {
      expect.soft(loginBanner, `${tagBase} #4: 登录定稿含长电脑名`).toContain(`请在 ${LONG_MACHINE_NAME} 的终端登录`);
      expect.soft(loginBanner, `${tagBase} #4: 删除代输密码声明`).not.toContain("看板不会代输密码");
    } else {
      expect.soft(loginBanner, `${tagBase} #4: 英文删除代输密码声明`).not.toMatch(/never enters passwords/iu);
    }
    assertMobileLayout(await runAudit(page, ['[data-testid="composer-lock-banner"]']), `${tagBase} #4 login`, vp.isMobile);

    await openAgent(page, AGENTS.unreported);
    const unrepBanner = (await page.getByTestId("composer-lock-banner").innerText()).trim();
    if (locale === "zh-CN") {
      expect.soft(unrepBanner, `${tagBase} #4: 未知状态定稿`).toContain("状态未知，请在终端发话");
    }

    await openAgent(page, AGENTS.offlineRemote);
    const offBanner = (await page.getByTestId("composer-lock-banner").innerText()).trim();
    if (locale === "zh-CN") {
      expect.soft(offBanner, `${tagBase} #4: 电脑连不上定稿`).toContain("对应电脑连不上");
    }

    // #5:不可在看板批的批准卡
    await openAgent(page, AGENTS.observedApproval);
    const obsNotice = (await page.getByTestId("question-observed-notice-q:1612_obs_approval").innerText()).trim();
    expect.soft(obsNotice, `${tagBase} #5: 去掉 orca run`).not.toMatch(/orca run/iu);
    if (locale === "zh-CN") {
      expect.soft(obsNotice, `${tagBase} #5: 批准卡回终端定稿`).toBe("请在终端批准或拒绝");
    }
    assertMobileLayout(await runAudit(page, ['[data-testid="approval-dock"]']), `${tagBase} #5`, vp.isMobile);

    await openAgent(page, AGENTS.boardApproval);
    await page.getByTestId("question-allow-once-q:1612_board_approval").waitFor({ state: "visible" });
    assertMobileLayout(await runAudit(page, ['[data-testid="approval-dock"]']), `${tagBase} 能在看板批的批准卡`, vp.isMobile);

    // #20:叫停确认框
    await openAgent(page, AGENTS.workingLong);
    const stopButton = page.getByTestId("stop-agent-button");
    await stopButton.waitFor({ state: "visible" });
    assertMobileLayout(await runAudit(page, ['[data-testid="composer-input-bar"]']), `${tagBase} 叫停键`, vp.isMobile);
    if (vp.isMobile) await stopButton.tap();
    else await stopButton.click();
    const dialog = page.getByRole("alertdialog");
    await dialog.waitFor({ state: "visible", timeout: 5_000 });
    const dlgText = (await dialog.innerText()).trim();
    expect.soft(dlgText, `${tagBase} #20: 确认框去掉 AI 名字`).not.toContain(AGENTS.workingLong.name);
    if (locale === "zh-CN") {
      expect.soft(dlgText, `${tagBase} #20: 中文定稿`).toContain("确认叫停？");
      expect.soft(dlgText, `${tagBase} #20: 删除第二句`).not.toContain("不会杀掉进程");
    } else {
      expect.soft(dlgText, `${tagBase} #20: 英文定稿`).toContain("Confirm stop?");
      expect.soft(dlgText, `${tagBase} #20: 英文删除第二句`).not.toMatch(/without killing the process/iu);
    }
    assertMobileLayout(await runAudit(page, ['[role="alertdialog"]']), `${tagBase} #20`, vp.isMobile);
  } finally {
    await ctx.close();
  }
}

async function withMobileCopyBoard(run: (server: RunningServer, browser: Browser) => Promise<void>): Promise<void> {
  const holder: { handle: FakeHerdrServerHandle | null } = { handle: null };
  const boot = async (rootDir: string): Promise<RunningServer> => {
    const workDir = join(rootDir, "mobile-copy-repo");
    mkdirSync(workDir, { recursive: true });
    const fakeHerdr = await startFakeHerdrServer({
      coreInfo: { id: "m1-core", name: LONG_MACHINE_NAME },
      machines: [{ name: "offline-box", id: "offline-core", session: "offline-sess", state: "unreachable" }],
      terminals: Object.values(AGENTS).map((spec, idx) => buildSpec(workDir, spec, idx)),
    });
    holder.handle = fakeHerdr;
    const convFile = join(rootDir, `${SESSION_ID}.jsonl`);
    writeFileSync(convFile, "", "utf8");
    return startBoardServer(rootDir, {
      hcBin: fakeHerdr.hcBin,
      convFile,
      sessionId: SESSION_ID,
      hcSession: "isolated-1612-mobile-copy",
    });
  };
  try {
    await withServerAndBrowser("orca-board-1612-", boot, run);
  } finally {
    if (holder.handle !== null) await holder.handle.close();
  }
}

for (const vp of VIEWPORTS) {
  for (const locale of ["zh-CN", "en"] as const) {
    it(`#1612 ${vp.label} 宽度 ${locale} 发话框提示、锁住说明、已退出与叫停框验收`, async () => {
      let verified = "";
      await withMobileCopyBoard(async (server, browser) => {
        await verifyViewportAndLocale(browser, server, vp, locale);
        verified = `${vp.label}/${locale}`;
      });
      expect(verified, "完成对应视口与语言验收").toBe(`${vp.label}/${locale}`);
    });
  }
}
