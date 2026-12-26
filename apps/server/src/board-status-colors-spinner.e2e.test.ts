import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { API_PREFIX, CONTRACT_VERSION, CONTRACT_VERSION_HEADER, parseJson } from "@orca-board/contract";
import type { Locator, Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { closeBoardWindow, fakeHcSource, freshLoginUrl, startBoardServer, withServerAndBrowser } from "./board-composer-slash-picker-test-fixture.ts";
import { settleFrames } from "./board-composer-test-fixture.ts";
import { U5_DESKTOP, expandAllIn, openAgentConversation, withU5Board, type U5TerminalSpec } from "./board-conversation-u5-test-fixture.ts";
import { buildU6LiveBashRecords } from "./board-conversation-u6-records-test-fixture.ts";
import { U6_DESKTOP, openU6Conversation, withU6Board } from "./board-conversation-u6-test-fixture.ts";
import { readTokenColor } from "./board-shell-test-fixture.ts";
import type { RunningServer } from "./index.ts";
import { openBoardPage } from "./testing/board-open-page-test-fixture.ts";
import { readIdentified } from "./testing/identified-projects-test-fixture.ts";

// #698 验收测试（决定第 85 条）：六种状态上色、完成态新绿色不污染工单/CI 页的 --color-status-idle-fg、
// 处理中圆环在列表/页头/底部活动行均无限旋转，prefers-reduced-motion: reduce 下静止仍可见。

const IDLE_FG_RGB = "rgb(188, 192, 202)";
const SIX_STATUS_TERMINALS: readonly U5TerminalSpec[] = [
  { address: "t1", name: "st-working", project: "status-repo", state: "working" },
  { address: "t2", name: "st-waiting", project: "status-repo", state: "permission" },
  { address: "t3", name: "st-reply", project: "status-repo", state: "done" },
  { address: "t4", name: "st-error", project: "status-repo", state: "error" },
  { address: "t5", name: "st-idle", project: "status-repo", state: "idle" },
  { address: "t6", name: "st-unknown", project: "status-repo", state: "unreported" },
];

const DotColorMapSchema = z.record(z.string(), z.object({ kind: z.string(), color: z.string() }));
const HeaderColorSchema = z.object({ textColor: z.string(), iconColor: z.string() });
const SpinnerItemSchema = z.object({
  hasSvg: z.boolean(), pathD: z.string().nullable(), visible: z.boolean(),
  animationName: z.string(), animationIterationCount: z.string(),
});
const SpinnersProbeSchema = z.object({ sidebar: SpinnerItemSchema, header: SpinnerItemSchema, liveActivity: SpinnerItemSchema });
const ProjectsSchema = z.object({ projects: z.array(z.object({ id: z.string(), name: z.string(), kind: z.string() })) });

function parseRgb(color: string): readonly [number, number, number] {
  const m = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/u.exec(color);
  if (m === null) throw new Error(`unexpected CSS color: ${color}`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function rgbDistance(a: string, b: string): number {
  const [ar, ag, ab] = parseRgb(a);
  const [br, bg, bb] = parseRgb(b);
  return Math.hypot(ar - br, ag - bg, ab - bb);
}

function expectDistinctGreen(color: string, replyFg: string, idleFg: string, label: string): void {
  const [r, g, b] = parseRgb(color);
  expect(g > r && g > b, `${label} 应明显偏绿（G > R 且 G > B），实测 ${color}`).toBe(true);
  expect(g - b, `${label} 应与青色拉开（G - B >= 30），实测 ${color}`).toBeGreaterThanOrEqual(30);
  expect(color, `${label} 不得与待查看青相同`).not.toBe(replyFg);
  expect(rgbDistance(color, replyFg), `${label} 与待查看青色差不足：${color} vs ${replyFg}`).toBeGreaterThanOrEqual(30);
  expect(color, `${label} 不得仍是原 idle 灰`).not.toBe(idleFg);
  expect(rgbDistance(color, idleFg), `${label} 与原 idle 灰色差不足：${color} vs ${idleFg}`).toBeGreaterThanOrEqual(30);
}

async function readStatusTokens(page: Page) {
  const [working, waiting, reply, error, idle, unreported, muted] = await Promise.all([
    readTokenColor(page, "--color-status-working-fg"), readTokenColor(page, "--color-status-waiting-fg"),
    readTokenColor(page, "--color-status-reply-fg"), readTokenColor(page, "--color-status-error-fg"),
    readTokenColor(page, "--color-status-idle-fg"), readTokenColor(page, "--color-status-unreported-fg"),
    readTokenColor(page, "--color-text-muted"),
  ]);
  return { working, waiting, reply, error, idle, unreported, muted };
}

async function readSidebarDots(page: Page): Promise<z.infer<typeof DotColorMapSchema>> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`(() => {
    const out = {};
    for (const btn of document.querySelectorAll('[data-testid="sidebar-project-list"] [data-testid^="agent-open-"]')) {
      const id = (btn.getAttribute("data-testid") ?? "").replace("agent-open-", "");
      const row = btn.closest("li") ?? btn.parentElement ?? btn;
      const dot = row.querySelector("[data-status-dot]");
      if (dot === null) continue;
      const svg = dot.querySelector("svg");
      out[id] = { kind: dot.getAttribute("data-status-dot") ?? "", color: getComputedStyle(svg ?? dot).color };
    }
    return out;
  })()`);
  return DotColorMapSchema.parse(raw);
}

async function readHeaderStatusColors(page: Page, statusWord: string): Promise<z.infer<typeof HeaderColorSchema>> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`((word) => {
    const meta = document.querySelector('[data-testid="conversation-header-meta"]');
    if (meta === null) throw new Error("missing conversation-header-meta");
    const w = document.createTreeWalker(meta, NodeFilter.SHOW_TEXT);
    let textEl = null;
    for (let n = w.nextNode(); n !== null; n = w.nextNode()) {
      if ((n.data ?? "").trim().includes(word) && n.parentElement !== null) { textEl = n.parentElement; break; }
    }
    if (textEl === null) throw new Error("missing header status word: " + word);
    const svg = meta.querySelector("svg");
    if (svg === null) throw new Error("missing header status svg");
    return { textColor: getComputedStyle(textEl).color, iconColor: getComputedStyle(svg).color };
  })(${JSON.stringify(statusWord)})`);
  return HeaderColorSchema.parse(raw);
}

async function probeWorkingSpinners(page: Page): Promise<z.infer<typeof SpinnersProbeSchema>> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`(() => {
    const readSpinner = (host) => {
      if (host === null) return { hasSvg: false, pathD: null, visible: false, animationName: "none", animationIterationCount: "0" };
      const svg = host.querySelector("svg");
      if (svg === null) return { hasSvg: false, pathD: null, visible: false, animationName: "none", animationIterationCount: "0" };
      const box = svg.getBoundingClientRect();
      const visible = box.width > 0 && box.height > 0 && getComputedStyle(svg).visibility !== "hidden";
      const path = svg.querySelector("path");
      let chosen = getComputedStyle(svg);
      for (let cur = svg; cur !== null && cur !== host.parentElement; cur = cur.parentElement) {
        const cs = getComputedStyle(cur);
        if (cs.animationName !== "none") { chosen = cs; break; }
        if (cur === host) break;
      }
      return {
        hasSvg: true, pathD: path !== null ? path.getAttribute("d") : null, visible,
        animationName: chosen.animationName, animationIterationCount: chosen.animationIterationCount,
      };
    };
    const list = document.querySelector('[data-testid="sidebar-project-list"]');
    return {
      sidebar: readSpinner(list ? list.querySelector('[data-status-dot="working"]') : null),
      header: readSpinner(document.querySelector('[data-testid="conversation-header-meta"]')),
      liveActivity: readSpinner(document.querySelector('[data-testid="conversation-live-activity"]')),
    };
  })()`);
  return SpinnersProbeSchema.parse(raw);
}

async function bootGithubBoard(rootDir: string): Promise<RunningServer> {
  const workDir = join(rootDir, "alpha-remote");
  mkdirSync(workDir, { recursive: true });
  execFileSync("git", ["init", "-q", workDir], { stdio: "ignore" });
  execFileSync("git", ["-C", workDir, "remote", "add", "origin", "https://github.com/example-org/alpha-remote.git"], { stdio: "ignore" });
  const now = Date.parse("2026-12-10T09:00:00.000Z");
  const hcBin = join(rootDir, "fake-hc-idle-698");
  const hcBinTmp = `${hcBin}.${String(process.pid)}.tmp`;
  writeFileSync(hcBinTmp, fakeHcSource([{
    address: "t1", name: "idle-check-bot", labels: {}, parent: null, argv: ["claude"], cwd: workDir, state: "live",
    created_ms: now, status_ms: now + 1_000, title: "", turn: 1, reported: true, pid: process.pid,
    status: { state: "idle", app: "claude-code" },
    foreground: { pid: process.pid, name: "claude", argv: ["claude"], cwd: workDir },
  }]), { encoding: "utf8", mode: 0o755 });
  renameSync(hcBinTmp, hcBin);
  chmodSync(hcBin, 0o755);
  const convFile = join(rootDir, "sess-idle-698.jsonl");
  writeFileSync(convFile, "", "utf8");
  return startBoardServer(rootDir, { hcBin, convFile, sessionId: "sess-idle-698", hcSession: "isolated-idle-698-e2e" });
}

async function fetchRemoteProjectId(server: RunningServer): Promise<string> {
  const text = await readIdentified(async () => (await fetch(new URL("/api/agents", server.baseUrl), {
    headers: { authorization: `Bearer ${server.ownerToken}`, [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION },
  })).text());
  const parsed = parseJson(text, ProjectsSchema);
  const remote = parsed.projects.find((p) => p.kind === "remote_repo");
  if (remote === undefined) throw new Error("missing remote_repo project");
  return remote.id;
}

it("#698 决定第 85 条：页头六种状态字与列表六种状态点按各自颜色上色，完成态采用新绿色且与待查看青和 idle 灰明显区分", async () => {
  await withU5Board({ terminals: SIX_STATUS_TERMINALS }, async ({ openPage }) => {
    const page = await openPage({ viewport: U5_DESKTOP, locale: "zh-CN", blockMarkRead: true });
    await expandAllIn(page.getByTestId("sidebar-project-list"));
    const tk = await readStatusTokens(page);
    expect(tk.idle, "--color-status-idle-fg 保持原值 #bcc0ca").toBe(IDLE_FG_RGB);

    const dots = await readSidebarDots(page);
    expect(dots["m1:t1"]).toEqual({ kind: "working", color: tk.working });
    expect(dots["m1:t2"]).toEqual({ kind: "waiting", color: tk.waiting });
    expect(dots["m1:t3"]).toEqual({ kind: "unseen", color: tk.reply });
    expect(dots["m1:t4"]).toEqual({ kind: "error", color: tk.error });
    expect([tk.unreported, tk.muted]).toContain(dots["m1:t6"]?.color);
    const seenDotColor = dots["m1:t5"]?.color ?? "";
    expect(dots["m1:t5"]?.kind).toBe("seen");
    expectDistinctGreen(seenDotColor, tk.reply, tk.idle, "列表完成状态点(seen)");

    const headerCases = [
      { id: "m1:t1", word: "处理中", expected: [tk.working] },
      { id: "m1:t2", word: "等你", expected: [tk.waiting] },
      { id: "m1:t3", word: "待查看", expected: [tk.reply] },
      { id: "m1:t4", word: "出错", expected: [tk.error] },
      { id: "m1:t5", word: "完成", expected: [seenDotColor] },
      { id: "m1:t6", word: "未知", expected: [tk.unreported, tk.muted] },
    ] as const;
    for (const tc of headerCases) {
      await openAgentConversation(page, tc.id);
      const colors = await readHeaderStatusColors(page, tc.word);
      expect(tc.expected, `页头「${tc.word}」状态字颜色`).toContain(colors.textColor);
      expect(tc.expected, `页头「${tc.word}」状态图标颜色`).toContain(colors.iconColor);
    }
  });
});

interface ColorNode {
  readonly ownerDocument: { readonly defaultView: { getComputedStyle(el: ColorNode): { readonly color: string } } | null };
}

async function readVisibleBadgeColor(container: Locator, exactText: string): Promise<string> {
  const badge = container.getByText(exactText, { exact: true }).first();
  await badge.waitFor({ state: "visible", timeout: 5_000 });
  await settleFrames(container.page());
  const raw: unknown = await badge.evaluate((el: ColorNode) => {
    const cs = el.ownerDocument.defaultView?.getComputedStyle(el);
    if (cs === undefined) throw new Error("missing defaultView");
    return cs.color;
  });
  return z.string().parse(raw);
}

function expectNeutralGrey(color: string, neutralGreys: readonly string[], label: string): void {
  expect(neutralGreys, `${label} 应保持中性灰（--color-status-idle-fg 或 --color-text-muted），实测 ${color}`).toContain(color);
  const [r, g, b] = parseRgb(color);
  expect(g - r < 15 && g - b < 15, `${label} 不得偏绿，实测 ${color}`).toBe(true);
}

async function installGithubIdleRoutes(
  context: Awaited<ReturnType<Parameters<Parameters<typeof withServerAndBrowser>[2]>[1]["newContext"]>>,
  projectId: string,
): Promise<void> {
  const issue = {
    number: 101, title: "验证草稿标签颜色", url: "https://github.com/example-org/alpha-remote/issues/101",
    labels: [], updatedAt: "2026-12-10T09:00:00.000Z", closedAt: null,
    pullRequests: [{ number: 701, url: "https://github.com/example-org/alpha-remote/pull/701", isDraft: true }], workGroups: [],
  };
  const json = (data: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(data) });
  await context.route((u) => u.pathname === `${API_PREFIX}/ci`, (r) => r.fulfill(json({
    projects: [{
      projectId, projectName: "alpha-remote", owner: "example-org", repo: "alpha-remote", queued: [], inProgress: [],
      completed: [{ id: 901, workflowName: "ci-cancelled", branch: "main", event: "push", startedAt: "2026-12-10T09:00:00.000Z", htmlUrl: "https://github.com/example-org/alpha-remote/actions/runs/901", conclusion: "cancelled" }],
      runners: { status: "available", items: [{ name: "idle-runner-1", online: true, busy: false, labels: ["self-hosted"] }] }, error: null,
    }],
  })));
  const base = `${API_PREFIX}/projects/${encodeURIComponent(projectId)}/issues`;
  await context.route((u) => u.pathname === base, (r) => r.fulfill(json({
    projectId, truncated: false,
    groups: [
      { key: "waiting_on_owner", issues: [] }, { key: "in_progress", issues: [] },
      { key: "pr_open", issues: [issue] }, { key: "not_started", issues: [] }, { key: "recently_closed", issues: [] },
    ],
  })));
  await context.route((u) => u.pathname === `${base}/101`, (r) => r.fulfill(json({ ...issue, body: "草稿 PR 颜色核对", comments: [] })));
}

it("#698 决定第 85 条：--color-status-idle-fg 保持原灰 #bcc0ca，CI 页与工单页中性灰徽章未被误改成绿色", async () => {
  await withServerAndBrowser("orca-698-idle-", bootGithubBoard, async (server, browser) => {
    const projectId = await fetchRemoteProjectId(server);
    const context = await browser.newContext({ viewport: U5_DESKTOP, locale: "zh-CN" });
    await installGithubIdleRoutes(context, projectId);
    try {
      const page = await context.newPage();
      await page.goto(await freshLoginUrl(server));
      await page.getByTestId("sidebar-project-list").waitFor({ state: "visible", timeout: 8_000 });
      expect(await readTokenColor(page, "--color-status-idle-fg")).toBe(IDLE_FG_RGB);
      const neutralGreys = [IDLE_FG_RGB, await readTokenColor(page, "--color-text-muted")];

      await openBoardPage(page, "ci", { entryMs: null });
      const ciPage = page.getByTestId("sidebar-ci-page");
      await ciPage.waitFor({ state: "visible", timeout: 5_000 });
      expectNeutralGrey(await readVisibleBadgeColor(ciPage, "空闲"), neutralGreys, "CI 空闲 runner 徽章");
      expectNeutralGrey(await readVisibleBadgeColor(ciPage, "已取消"), neutralGreys, "CI 已取消运行徽章");

      await openBoardPage(page, "issues", { entryMs: null });
      const issuesPage = page.getByTestId("sidebar-issues-page");
      await issuesPage.waitFor({ state: "visible", timeout: 5_000 });
      const projectToggle = issuesPage.locator("h3 button[aria-expanded]").first();
      await projectToggle.waitFor({ state: "visible", timeout: 5_000 });
      if ((await projectToggle.getAttribute("aria-expanded")) === "false") {
        await projectToggle.click();
      }
      await page.getByRole("button", { name: /验证草稿标签颜色/u }).click();
      const issueDetail = page.getByTestId("issue-detail-view");
      await issueDetail.waitFor({ state: "visible", timeout: 5_000 });
      expectNeutralGrey(await readVisibleBadgeColor(issueDetail, "草稿"), neutralGreys, "工单草稿 PR 徽章");
    } finally {
      await closeBoardWindow({ context });
    }
  });
});

it("#698 决定第 85 条：列表、页头、底部活动行均用处理中圆环且无限旋转，prefers-reduced-motion: reduce 下不旋转仍可见", async () => {
  const nowMs = Date.now();
  await withU6Board({
    terminals: [{
      address: "t1", name: "spin-worker", project: "spin-repo", state: "working",
      statusMs: nowMs - 12_000, activityMsg: "Running tests", records: buildU6LiveBashRecords(nowMs),
    }],
  }, async ({ openPage }) => {
    const page = await openPage(U6_DESKTOP);
    await openU6Conversation(page, "m1:t1");
    await page.getByTestId("conversation-live-activity").waitFor({ state: "visible", timeout: 5_000 });

    const spinning = await probeWorkingSpinners(page);
    for (const [place, item] of [
      ["列表 working 状态点", spinning.sidebar],
      ["对话页头 working 状态点", spinning.header],
      ["底部实时活动行", spinning.liveActivity],
    ] as const) {
      expect(item.hasSvg, `${place} 应渲染圆环 SVG 图标`).toBe(true);
      expect(item.visible, `${place} 图标应可见`).toBe(true);
      expect(item.pathD, `${place} 应与列表 working 状态点使用同一圆环路径`).toBe(spinning.sidebar.pathD);
      expect(item.animationName, `${place} 默认模式下应具有旋转动画`).not.toBe("none");
      expect(item.animationName, `${place} 不应使用旧 pulse 动画`).not.toMatch(/pulse/iu);
      expect(item.animationIterationCount, `${place} 应无限循环旋转`).toBe("infinite");
    }

    await page.emulateMedia({ reducedMotion: "reduce" });
    const reduced = await probeWorkingSpinners(page);
    for (const [place, item] of [
      ["列表 working 状态点", reduced.sidebar],
      ["对话页头 working 状态点", reduced.header],
      ["底部实时活动行", reduced.liveActivity],
    ] as const) {
      expect(item.visible, `reduce 模式下 ${place} 静止圆环仍可见`).toBe(true);
      expect(item.animationName, `reduce 模式下 ${place} 不得旋转`).toBe("none");
    }
  });
});
