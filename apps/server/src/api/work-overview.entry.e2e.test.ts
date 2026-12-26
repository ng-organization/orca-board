// 验收测试：#1843 进度总览接进真看板（真起后台、假终端、假 gh、假 tailscale、临时数据库、真浏览器）。
// 一次起后台测完：电脑 1280 鼠标、手机 390 `.tap()`、中英文、实时报「要你定」和答复、排队变化、断开/恢复 gh、
// 320/375/390 四按钮底栏不折行不截断、以及 #1842 主屏幕独立窗口底栏字都在屏幕里。
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectIdSchema, RemoteRepoProjectIdSchema, contractParts, parseJson, type AgentSummary } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import type { Locator, Page } from "playwright-core";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  bootWithBoardClock,
  createScopedBoardContexts,
  getSharedBoardBrowser,
  mintBoardPairingCode,
  resolvePrebuiltBoardDist,
} from "../board-browser-test-fixture.ts";
import { settleFrames } from "../board-composer-test-fixture.ts";
import type { HerdrClientHandlers } from "../adapters/herdr-types.ts";
import { getWorkJournal, type JournalEntry } from "../adapters/sqlite/sqlite-work-journal.ts";
import { startServer, type RunningServer } from "../index.ts";
import { FakeGithub, REMOTE } from "../service/work-overview-github-test-fixture.ts";
import {
  IOS_PHONE_ENVIRONMENTS,
  OPAQUE_STATUS_BAR_ENV,
  applyIosEnvironment,
  measureIosBar,
  readDocumentViewportLock,
  type IosViewportSpec,
} from "../testing/board-bottom-bar-ios-test-fixture.ts";
import { BARS, drawerBar, pageBar, settleMotion } from "../testing/board-bottom-bar-test-fixture.ts";
import { FakeWorkGroupCore, toAddress } from "../testing/work-groups-805-core-test-fixture.ts";
import { PROJECT_ID, SETTLE, call, okJson } from "../testing/work-groups-805-test-fixture.ts";

const { WorkOverviewSchema } = contractParts["work-groups/overview"].values;
const DESKTOP = { width: 1280, height: 800 } as const;
const PHONE = { width: 390, height: 844 } as const;
const PHONE_WIDTHS = [320, 375, 390] as const;
const LOCALES = ["zh-CN", "en"] as const;
const MIN_TAP = 44;
const HOUR_MS = 60 * 60 * 1_000;
const REFRESH_ADVANCE_MS = 61_000;
const LEAD = "m1:t1";
const ASKER = "m2:t5";
const PROJECT = {
  kind: "remote_repo",
  id: RemoteRepoProjectIdSchema.parse(PROJECT_ID),
  machineCode: null,
  name: "acme/widgets",
} as const;
const BLOCK_KEYS = ["waiting", "inProgress", "queued", "justMerged"] as const;

const BoxSchema = z.object({ left: z.number(), top: z.number(), right: z.number(), bottom: z.number(), width: z.number(), height: z.number() });
const FourButtonBarSchema = z.object({
  box: BoxSchema,
  viewportWidth: z.number(),
  pageOverflow: z.number(),
  buttons: z.array(z.object({
    id: z.string(),
    text: z.string(),
    lit: z.boolean(),
    box: BoxSchema,
    icon: BoxSchema,
    labelLines: z.number(),
    clipped: z.boolean(),
  })),
});

interface OverviewWorld {
  readonly server: RunningServer;
  readonly groupId: string;
  readonly asker: AgentSummary;
  readonly github: FakeGithub;
  readonly advanceClockMs: (ms: number) => void;
  readonly openPage: (locale: Locale, viewport: { readonly width: number; readonly height: number }, hasTouch: boolean) => Promise<Page>;
  readonly close: () => Promise<void>;
}

function recordJournal(server: RunningServer, nowMs: number, entry: Pick<JournalEntry, "kind" | "issue" | "occurredAt" | "groupId"> & Partial<JournalEntry>): void {
  getWorkJournal(server.store).insert({
    id: `entry-${entry.kind}-${String(entry.issue)}`,
    precision: "exact",
    recordedAt: new Date(nowMs).toISOString(),
    source: "live",
    projectId: ProjectIdSchema.parse(PROJECT_ID),
    repo: "acme/widgets",
    role: null,
    isLead: null,
    step: null,
    terminalId: null,
    agent: null,
    model: null,
    reportKind: null,
    prNumber: null,
    commit: null,
    note: null,
    ...entry,
  });
}

async function startOverviewWorld(): Promise<OverviewWorld> {
  const root = mkdtempSync(join(tmpdir(), "orca-overview-entry-e2e-"));
  const home = join(root, "home");
  mkdirSync(join(home, "config"), { recursive: true });
  writeFileSync(join(home, "config", "config.toml"), "[work_overview]\ngithub_refresh_seconds = 60\nmerged_hours = 24\n", "utf8");
  const tailscale = join(root, "fake-tailscale");
  writeFileSync(tailscale, `#!/bin/sh\nprintf '%s\\n' '{"BackendState":"Stopped"}'\n`, "utf8");
  chmodSync(tailscale, 0o755);

  let clockOffsetMs = 0;
  const now = (): Date => new Date(Date.now() + clockOffsetMs);
  const core = new FakeWorkGroupCore(root);
  const github = new FakeGithub();
  const handlerRef: { current: HerdrClientHandlers | null } = { current: null };
  await core.addTerminal(LEAD, { "orca.name": "lead-agent" });
  await core.addTerminal(ASKER, { "orca.name": "worker-asker" });

  const baseMs = now().getTime();
  const hoursAgo = (hours: number): string => new Date(baseMs - hours * HOUR_MS).toISOString();
  github.setIssues([
    { number: 101, title: "Overview entry wiring" },
    { number: 102, title: "Queued issue one" },
    { number: 103, title: "Queued issue two" },
    { number: 104, title: "Queued issue added live" },
    { number: 200, title: "Split parent issue", children: [201, 202] },
    { number: 201, title: "Split child one", parent: 200 },
    { number: 202, title: "Split child two", parent: 200 },
    ...Array.from(Array.from({ length: 10 }).keys(), (idx) => ({ number: 300 + idx, title: `Active work item ${String(300 + idx)}` })),
    {
      number: 95,
      title: "Design check for owner",
      labels: ["ready-for-human"],
      timeline: [{ event: "labeled", label: "ready-for-human", at: hoursAgo(4) }],
    },
    { number: 90, title: "Recently merged work", state: "CLOSED", closedAt: hoursAgo(1) },
  ]);

  const dist = await resolvePrebuiltBoardDist();
  const server = await bootWithBoardClock((clockNow) =>
    startServer({
      configOptions: { env: { ORCA_HOME: home, ORCA_PORT: "0", ORCA_TAILSCALE_BIN: tailscale }, homeDir: home },
      boardDistDir: dist.distDir,
      now: () => new Date(clockNow().getTime() + clockOffsetMs),
      herdrDispatch: core.dispatch,
      sessionLocator: { locate: () => Promise.resolve({ kind: "empty" }) },
      herdrClient: {
        ...core.client,
        start: (given) => { handlerRef.current = given; return core.client.start(given); },
        setTerminalLabels: async (params) => {
          await core.setLabels(params.terminal, params.labels);
          const address = toAddress(params.terminal);
          const found = (await core.client.listTerminals(true)).terminals.find((terminal) => terminal.address === address);
          if (found === undefined) throw new Error(`fake core has no terminal ${address}`);
          return found;
        },
      },
      createGithubCliAdapter: () => ({ readJson: github.readJson, readApi: github.readApi, dispose: () => undefined }),
      projectResolver: { resolveProject: () => Promise.resolve(PROJECT), lookupRemoteRepo: () => Promise.resolve(REMOTE), clearCache: () => undefined },
    }),
  );

  const started = okJson(
    await call(server, "POST", "/work-groups", {
      projectId: PROJECT_ID,
      issueNumber: 101,
      leadTerminalId: LEAD,
      issueQueue: [101, 102, 103],
    }),
    "workGroups.start",
  );
  const { groupId } = z.looseObject({ groupId: z.string() }).parse(started);
  await core.setLabels(ASKER, { group: groupId, "orca.role": "worker" });

  recordJournal(server, baseMs, { kind: "role_started", issue: 101, occurredAt: hoursAgo(2), groupId, step: "implement", terminalId: ASKER });
  recordJournal(server, baseMs, { kind: "role_started", issue: 201, occurredAt: hoursAgo(2), groupId, step: "implement", terminalId: LEAD });
  for (let i = 0; i < 10; i += 1) {
    recordJournal(server, baseMs, { kind: "role_started", issue: 300 + i, occurredAt: hoursAgo(2), groupId, step: "review", terminalId: LEAD });
  }
  recordJournal(server, baseMs, { kind: "merged", issue: 90, occurredAt: hoursAgo(1), groupId, prNumber: 901 });

  await handlerRef.current?.onEvent({
    seq: 1_000,
    type: "status",
    terminal: toAddress(ASKER),
    machine: "box2",
    data: { status: { state: "blocked", app: "claude-code", kind: "question" }, reported: true, status_ms: baseMs },
  });
  const asker = await vi.waitFor(() => {
    const found = server.boardService.listAgents({ kind: "owner" }).projects
      .flatMap((project) => project.agents)
      .find((agent) => agent.terminalId === ASKER && agent.status === "waiting" && agent.groupLabel === groupId);
    if (found === undefined) throw new Error("waiting agent not ready yet");
    return found;
  }, SETTLE);
  const askerCaller = { kind: "standalone_agent" as const, agentId: asker.id, machineCode: asker.machineCode };
  const registeredQuestion = server.questionService.registerQuestion(
    askerCaller,
    {
      source: "hook",
      kind: "ask_user",
      askUser: { items: [{ question: "Keep old cache option?", multiSelect: false, allowFreeText: true, options: [] }] },
    },
  );
  if (!registeredQuestion.ok) throw new Error(`registerQuestion failed: ${registeredQuestion.code}`);
  // 像真 hook 一样保持长等，避免前面用例拨过 15s 宽限期后被判成 hook_disconnected 清掉。
  const questionWaitAbort = new AbortController();
  const questionWaitDone = server.questionService.waitQuestion(
    askerCaller,
    { questionId: registeredQuestion.output.question.id, timeoutSeconds: 600 },
    questionWaitAbort.signal,
  ).then((result) => {
    if (!result.ok) throw new Error(`waitQuestion failed: ${result.code}`);
  });

  const contexts = createScopedBoardContexts(await getSharedBoardBrowser());
  return {
    server,
    groupId,
    asker,
    github,
    advanceClockMs: (ms) => {
      clockOffsetMs += ms;
    },
    openPage: async (locale, viewport, hasTouch) => {
      const code = await mintBoardPairingCode(server);
      const context = await contexts.newContext({ viewport, hasTouch, locale });
      const page = await context.newPage();
      page.setDefaultTimeout(6_000);
      await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(code)}`);
      await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
      await settleMotion(page);
      return page;
    },
    close: async () => {
      questionWaitAbort.abort();
      await questionWaitDone;
      await contexts.closeAll();
      await server.stop();
      await dist.cleanup();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

let world: OverviewWorld | null = null;
beforeAll(async () => {
  world = await startOverviewWorld();
});
afterAll(async () => {
  await world?.close();
});

function getWorld(): OverviewWorld {
  if (world === null) throw new Error("overview world failed to start");
  return world;
}

const blockTitleKey = {
  waiting: "work_overview.waiting",
  inProgress: "work_overview.in_progress",
  queued: "work_overview.queued",
  justMerged: "work_overview.just_merged",
} as const;

async function readOverviewApi(server: RunningServer) {
  const result = await call(server, "GET", "/work-overview");
  okJson(result, "workGroups.overview");
  return parseJson(result.text, WorkOverviewSchema);
}

async function readEntryBadgeText(bar: Locator, locale: Locale): Promise<string> {
  const label = t(locale, "board.overview_entry");
  const raw = await bar.getByTestId("overview-open-button").innerText();
  return raw.replace(label, "").trim();
}

async function readBlockTops(page: Page, locale: Locale): Promise<readonly { readonly key: (typeof BLOCK_KEYS)[number]; readonly box: z.infer<typeof BoxSchema> }[]> {
  const names = BLOCK_KEYS.map((key) => ({ key, name: t(locale, blockTitleKey[key]) }));
  return z.array(z.object({ key: z.enum(BLOCK_KEYS), box: BoxSchema })).parse(await page.evaluate(`((entries) => {
    const boxOf = (r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height });
    return entries.map(({ key, name }) => {
      const heading = [...document.querySelectorAll("h3")].find((el) => el.textContent.trim() === name);
      if (heading === undefined) throw new Error("missing heading " + name);
      const section = heading.closest("section");
      return { key, box: boxOf(section.getBoundingClientRect()) };
    });
  })(${JSON.stringify(names)})`));
}

/** 页面里那层滚动区横向藏着滚不出来，内容撑宽了整个文档也量不出来：两层都量，取大的。 */
async function readPageOverflow(page: Page): Promise<number> {
  return z.number().parse(await page.evaluate(`Math.max(...[document.documentElement, ...document.querySelectorAll(".main-subpage-scroll")]
    .map((el) => el.scrollWidth - el.clientWidth))`));
}

/** 总览页里看得见、却小于 44×44 的按钮。 */
async function readSmallTargets(page: Page): Promise<readonly string[]> {
  return z.array(z.string()).parse(await page.evaluate(`[...document.querySelectorAll(".main-subpage-scroll button")]
    .filter((el) => el.checkVisibility())
    .map((el) => ({ el, box: el.getBoundingClientRect() }))
    .filter(({ box }) => Math.min(box.width, box.height) < ${String(MIN_TAP - 0.01)})
    .map(({ el, box }) => (el.getAttribute("aria-label") ?? el.textContent.trim()) + " " + box.width + "x" + box.height)`));
}

async function measureFourButtonBar(page: Page, spot: keyof typeof BARS): Promise<z.infer<typeof FourButtonBarSchema>> {
  await page.locator(BARS[spot]).filter({ visible: true }).waitFor({ state: "visible" });
  await settleMotion(page);
  return FourButtonBarSchema.parse(await page.evaluate(`((selector) => {
    const boxOf = (r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height });
    const nav = [...document.querySelectorAll(selector)].find((el) => el.checkVisibility());
    const buttons = [...nav.querySelectorAll("button")].map((el) => {
      const icon = el.querySelector("svg");
      if (icon === null) throw new Error("missing icon on " + el.dataset.testid);
      const own = el.getBoundingClientRect();
      const labelSpans = [...el.querySelectorAll("span")].filter((s) => s.checkVisibility() && s.textContent.trim() !== "");
      const mainLabel = labelSpans[0];
      const walker = document.createTreeWalker(mainLabel ?? el, NodeFilter.SHOW_TEXT);
      const rects = [];
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        if (node.data.trim() === "") continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        rects.push(...[...range.getClientRects()].filter((r) => r.width > 0));
      }
      const clipped = [...el.querySelectorAll("*")].some((node) => getComputedStyle(node).overflowX !== "visible" && node.scrollWidth > node.clientWidth + 1)
        || rects.some((r) => r.left < own.left - 0.5 || r.right > own.right + 0.5);
      return {
        id: el.dataset.testid,
        text: el.textContent.trim(),
        lit: el.getAttribute("aria-pressed") === "true",
        box: boxOf(own),
        icon: boxOf(icon.getBoundingClientRect()),
        labelLines: new Set(rects.map((r) => Math.round(r.top))).size,
        clipped,
      };
    });
    return {
      box: boxOf(nav.getBoundingClientRect()),
      viewportWidth: innerWidth,
      pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      buttons,
    };
  })(${JSON.stringify(BARS[spot])})`));
}

function expectFourButtonsFit(measured: z.infer<typeof FourButtonBarSchema>, where: string): void {
  expect.soft(measured.buttons.map((b) => b.id), `${where}：四个按钮顺序`).toEqual([
    "conversations-open-button",
    "overview-open-button",
    "issues-open-button",
    "more-open-button",
  ]);
  expect.soft(measured.pageOverflow, `${where}：页面无横向溢出`).toBeLessThanOrEqual(0);
  const tops = measured.buttons.map((b) => b.box.top);
  expect.soft(Math.max(...tops) - Math.min(...tops), `${where}：四个按钮在同一行`).toBeLessThanOrEqual(1);
  measured.buttons.forEach((b, index) => {
    expect.soft(Math.min(b.box.width, b.box.height), `${where}「${b.text}」热区 ≥ 44`).toBeGreaterThanOrEqual(MIN_TAP - 0.01);
    expect.soft([b.labelLines, b.clipped], `${where}「${b.text}」不折行不截断`).toEqual([1, false]);
    const prevRight = measured.buttons[index - 1]?.box.right ?? Math.max(0, measured.box.left);
    expect.soft(b.box.left, `${where}「${b.text}」不压左边按钮`).toBeGreaterThanOrEqual(prevRight - 0.5);
    expect.soft(b.box.right, `${where}「${b.text}」不超出屏幕`).toBeLessThanOrEqual(Math.min(measured.box.right, measured.viewportWidth) + 0.5);
  });
}

it("电脑 1280（鼠标，中英文）：从左栏入口进总览、四块和实际一致、两栏排布、点一行出去再回来、实时报/答/改排队/断开恢复 gh", async () => {
  const { server, groupId, github, advanceClockMs, openPage } = getWorld();
  const page = await openPage("zh-CN", DESKTOP, false);
  try {
    const apiData = await readOverviewApi(server);
    expect(apiData.waiting.status).toBe("ok");
    expect(apiData.inProgress.status).toBe("ok");
    expect(apiData.queued.status).toBe("ok");
    expect(apiData.justMerged.status).toBe("ok");

    // 中文入口进入总览
    await pageBar(page).getByTestId("overview-open-button").click();
    await page.getByRole("heading", { level: 2, name: t("zh-CN", "work_overview.title") }).waitFor({ state: "visible" });
    expect(await pageBar(page).getByTestId("overview-open-button").getAttribute("aria-pressed")).toBe("true");
    expect(await readEntryBadgeText(pageBar(page), "zh-CN")).toBe("2");
    expect(await readPageOverflow(page)).toBeLessThanOrEqual(0);

    // 电脑两栏排布：等你定/在做在左，排队中/最近完成在右
    const blocks = await readBlockTops(page, "zh-CN");
    const byKey = new Map(blocks.map((entry) => [entry.key, entry.box]));
    expect(byKey.get("queued")?.left ?? 0).toBeGreaterThan(byKey.get("waiting")?.right ?? 9999);
    expect(byKey.get("justMerged")?.left ?? 0).toBeGreaterThan(byKey.get("inProgress")?.right ?? 9999);

    // 展开大单再收起
    const expandBtn = page.getByRole("button", { name: "展开 #200 的小单" });
    await expandBtn.click();
    await page.getByText(/Split child one/u).waitFor({ state: "visible" });
    await page.getByRole("button", { name: "收起 #200 的小单" }).click();

    // 点一行出去（去对话页），再点入口回来
    await page.getByRole("button", { name: /Keep old cache option\?/u }).click();
    await page.getByTestId("conversation-view").waitFor({ state: "visible" });
    await pageBar(page).getByTestId("overview-open-button").click();
    await page.getByRole("heading", { level: 2, name: t("zh-CN", "work_overview.title") }).waitFor({ state: "visible" });

    // 点要核对的单去工单详情，再回来
    await page.getByRole("button", { name: /Design check for owner/u }).click();
    await page.getByTestId("issue-detail-view").waitFor({ state: "visible" });
    await pageBar(page).getByTestId("overview-open-button").click();
    await page.getByRole("heading", { level: 2, name: t("zh-CN", "work_overview.title") }).waitFor({ state: "visible" });

    // 报一条「要你定」，不刷新自己出现
    const reported = okJson(await call(server, "POST", `/work-groups/${groupId}/report`, {
      groupId,
      from: LEAD,
      seq: 1,
      report: {
        kind: "decide",
        question: "Live reported decision question",
        options: ["Option A", "Option B"],
        recommendation: "Option A",
        reason: "Testing live refresh",
      },
    }), "workGroups.report");
    const { entryId } = z.looseObject({ entryId: z.string() }).parse(reported);
    await page.getByText("Live reported decision question").waitFor({ state: "visible", timeout: 5_000 });
    expect(await readEntryBadgeText(pageBar(page), "zh-CN")).toBe("3");

    // 答复命令答了，自己消掉
    okJson(await call(server, "POST", "/work-groups/answer", { entryId, text: "Option A" }), "workGroups.answer");
    await page.getByText("Live reported decision question").waitFor({ state: "detached", timeout: 5_000 });
    expect(await readEntryBadgeText(pageBar(page), "zh-CN")).toBe("2");

    // 排队变了（队头不变，只在末尾加一张 #104），不刷新自己出现
    okJson(await call(server, "POST", `/work-groups/${groupId}/queue`, { groupId, issues: [101, 102, 103, 104] }), "workGroups.queue");
    await page.getByText(/Queued issue added live/u).waitFor({ state: "visible", timeout: 5_000 });

    // 断开 gh，拨过缓存间隔并触发重查：用到 gh 的块写查不到/GitHub 连不上，别的照常
    github.failWhen = () => "failed";
    advanceClockMs(REFRESH_ADVANCE_MS);
    okJson(await call(server, "POST", `/work-groups/${groupId}/report`, {
      groupId,
      from: LEAD,
      seq: 2,
      report: {
        kind: "decide",
        question: "Trigger github failure check",
        options: ["Yes", "No"],
        recommendation: "Yes",
        reason: "Refresh trigger",
      },
    }), "workGroups.report");
    await page.getByText(t("zh-CN", "work_overview.reason_github")).first().waitFor({ state: "visible", timeout: 5_000 });
    expect(await page.getByText(/#101/u).first().isVisible(), "本地在做的数据照常还在").toBe(true);
    expect(await page.getByText(/#90/u).first().isVisible(), "本地最近完成的数据照常还在").toBe(true);

    // 恢复 gh，拨过缓存间隔并触发重查：缺口消掉、恢复正常
    github.failWhen = () => undefined;
    advanceClockMs(REFRESH_ADVANCE_MS);
    await page.getByRole("button", { name: t("zh-CN", "work_overview.retry") }).first().click();
    // 断网期间仍保留上次成功拿到的条目，要等缺口提示真的消失再核对恢复后的内容。
    await expect.poll(() => page.getByText(t("zh-CN", "work_overview.reason_github")).count(), { timeout: 5_000 }).toBe(0);
    await page.getByText(/Design check for owner/u).waitFor({ state: "visible", timeout: 5_000 });

    // 切到英文核对标题、入口与无横向滚动条
    await pageBar(page).getByTestId("more-open-button").click();
    await page.getByTestId("locale-toggle").click();
    await page.getByRole("heading", { level: 2, name: t("en", "work_overview.title") }).waitFor({ state: "visible" });
    expect(await pageBar(page).getByTestId("overview-open-button").innerText()).toContain("Work");
    expect(await readPageOverflow(page)).toBeLessThanOrEqual(0);
  } finally {
    await page.context().close();
  }
});

it.each(LOCALES)("手机 390（.tap()，%s）：从入口进、四块上下排、四个数滚下去贴顶且点击跳到标题不被挡、热区 ≥ 44、三条杠带件数、320/375/390 四按钮不折不截", async (locale) => {
  const { openPage } = getWorld();
  const page = await openPage(locale, PHONE, true);
  try {
    // 320/375/390 宽，列表页底栏四个按钮都不折行、不截断、热区 ≥ 44
    for (const width of PHONE_WIDTHS) {
      await page.setViewportSize({ width, height: PHONE.height });
      expectFourButtonsFit(await measureFourButtonBar(page, "page"), `${locale} ${String(width)} 列表页`);
    }

    await page.setViewportSize(PHONE);
    await pageBar(page).getByTestId("overview-open-button").tap();
    await page.getByRole("heading", { level: 2, name: t(locale, "work_overview.title") }).waitFor({ state: "visible" });
    await settleMotion(page);

    expect(await pageBar(page).getByTestId("overview-open-button").getAttribute("aria-pressed")).toBe("true");
    expect(await readPageOverflow(page), `${locale} 390 总览页无横向滚动条`).toBeLessThanOrEqual(0);

    expect.soft(await readSmallTargets(page), `${locale} 390 总览页里的按钮热区 ≥ 44`).toEqual([]);

    // 四块上下排
    const blocks = await readBlockTops(page, locale);
    for (let i = 1; i < blocks.length; i += 1) {
      expect.soft(blocks[i]?.box.top ?? 0, `${locale} ${blocks[i]?.key ?? "unknown"} 排在前一块下方`).toBeGreaterThanOrEqual((blocks[i - 1]?.box.bottom ?? 0) - 1);
    }

    // 滚到底以后四个数仍贴顶
    const jumpNav = page.getByRole("navigation", { name: t(locale, "work_overview.jump_label") });
    const initialNavTop = (await jumpNav.boundingBox())?.y ?? -1;
    await page.evaluate(`(() => {
      const scroller = document.querySelector(".main-subpage-scroll");
      if (scroller !== null) scroller.scrollTop = scroller.scrollHeight;
    })()`);
    await settleFrames(page);
    const scrolledNavBox = await jumpNav.boundingBox();
    expect.soft(scrolledNavBox?.y ?? -1, `${locale} 滚动后四个数仍贴顶`).toBeGreaterThanOrEqual(0);
    expect.soft(Math.abs((scrolledNavBox?.y ?? -999) - initialNavTop), `${locale} 滚动后四个数位置不变`).toBeLessThanOrEqual(2);

    // 依次 .tap() 每个数：真的滚到对应块且标题不被挡住，且热区 ≥ 44px
    for (const key of BLOCK_KEYS) {
      const label = t(locale, blockTitleKey[key]);
      const jumpBtn = jumpNav.getByRole("button").filter({ hasText: label });
      const btnBox = await jumpBtn.boundingBox();
      expect.soft(btnBox?.height ?? 0, `${locale} 跳转按钮「${label}」热区 ≥ 44`).toBeGreaterThanOrEqual(MIN_TAP - 0.01);
      await jumpBtn.tap();
      await settleFrames(page);
      const navBox = await jumpNav.boundingBox();
      const headingBox = await page.locator("h3").filter({ hasText: new RegExp(`^${label}$`, "u") }).boundingBox();
      expect.soft(headingBox?.y ?? -1, `${locale} 点「${label}」后标题完整露在四个数下面`).toBeGreaterThanOrEqual((navBox?.y ?? 0) + (navBox?.height ?? 0) - 1);
    }

    // 点一行去对话页：三条杠带着与入口一致的件数；抽屉里 320/375/390 四按钮不折不截
    const overviewCount = await readEntryBadgeText(pageBar(page), locale);
    await page.getByRole("button", { name: /Keep old cache option\?/u }).tap();
    await page.getByTestId("conversation-view").waitFor({ state: "visible" });
    expect((await page.getByTestId("mobile-drawer-trigger").innerText()).trim(), `${locale} 三条杠件数与入口一致`).toBe(overviewCount);

    await page.getByTestId("mobile-drawer-trigger").tap();
    await drawerBar(page).waitFor({ state: "visible" });
    for (const width of PHONE_WIDTHS) {
      await page.setViewportSize({ width, height: PHONE.height });
      expectFourButtonsFit(await measureFourButtonBar(page, "drawer"), `${locale} ${String(width)} 抽屉`);
    }
    await page.setViewportSize(PHONE);
    await drawerBar(page).getByTestId("overview-open-button").tap();
    await page.getByRole("heading", { level: 2, name: t(locale, "work_overview.title") }).waitFor({ state: "visible" });

    if (locale === "zh-CN") {
      await pageBar(page).getByTestId("more-open-button").tap();
      await page.getByTestId("locale-toggle").tap();
      await page.getByRole("heading", { level: 2, name: t("en", "work_overview.title") }).waitFor({ state: "visible" });
    }
  } finally {
    await page.context().close();
  }
});

const TRANSLUCENT_STATUS_BAR_ENV: IosViewportSpec = IOS_PHONE_ENVIRONMENTS.find((env) => env.id === "translucent-status-bar") ?? {
  id: "translucent-status-bar", identity: "iphone-standalone", viewport: { width: 402, height: 874 }, vhPx: 874, dvhPx: 812, safeTopPx: 62, safeBottomPx: 34, standalone: true,
};

it.each<{ readonly name: string; readonly env: IosViewportSpec }>([
  { name: "不透明状态栏（402×812，100vh=874，安全区 0/34）", env: OPAQUE_STATUS_BAR_ENV },
  { name: "透明状态栏（402×874，100vh=874，100dvh=812，安全区 62/34）", env: TRANSLUCENT_STATUS_BAR_ENV },
])("主屏幕打开（#1842，$name）：底栏变成四个后，列表页和总览页四个按钮的字都在屏幕里", async ({ name, env }) => {
  const { openPage } = getWorld();
  const page = await openPage("zh-CN", env.viewport, true);
  try {
    await applyIosEnvironment(page, env);

    const checkScreen = async (where: string): Promise<void> => {
      const bar = await measureIosBar(page, "page");
      expect.soft(Math.abs(bar.barBottom - env.viewport.height), `${name}・${where}：底栏贴底`).toBeLessThanOrEqual(1);
      expect.soft(bar.buttonGap, `${name}・${where}：让开底部安全区`).toBeGreaterThanOrEqual(env.safeBottomPx - 0.5);
      expect.soft(bar.buttonGap, `${name}・${where}：安全区不让两次`).toBeLessThanOrEqual(env.safeBottomPx + 16);
      expect.soft(bar.buttons.map((b) => b.id)).toEqual([
        "conversations-open-button",
        "overview-open-button",
        "issues-open-button",
        "more-open-button",
      ]);
      for (const button of bar.buttons) {
        expect.soft(button.label.bottom, `${name}・${where}「${button.text}」字在屏幕里`).toBeLessThanOrEqual(env.viewport.height);
        expect.soft(button.clipped, `${name}・${where}「${button.text}」字未截断`).toBe(false);
      }
      const lock = await readDocumentViewportLock(page);
      expect.soft(lock.docScrollHeight, `${name}・${where}：文档不超出视口高度`).toBeLessThanOrEqual(lock.innerHeight + 1);
      expect.soft(lock.scrollYAfterPush, `${name}・${where}：整页推不动`).toBe(0);
    };

    await checkScreen("列表页");
    await pageBar(page).getByTestId("overview-open-button").tap();
    await page.getByRole("heading", { level: 2, name: t("zh-CN", "work_overview.title") }).waitFor({ state: "visible" });
    await settleMotion(page);
    await checkScreen("总览页");
  } finally {
    await page.context().close();
  }
});

// ---- 打回的测试 ----

const okItems = (items: readonly unknown[], gaps: readonly unknown[] = []) => ({ status: "ok", items, gaps, unrecordedCount: 0 });
/** 角标上最长的几种写法：「至少 12」/ At least 12，和整个接口查不到时的「查不到」/ Unavailable。 */
const LONG_BADGES = [
  {
    name: "至少 12",
    status: 200,
    body: {
      generatedAt: "2026-12-07T10:00:00.000Z",
      waiting: {
        ...okItems(
          Array.from(Array.from({ length: 12 }).keys(), (i) => ({ id: `report/${String(i)}`, kind: "answer", unrecorded: false, question: "q", issue: null, agentName: null, since: null, target: null })),
          [{ source: "inbox", projectId: null, githubReason: null }],
        ),
        beforeUpdate: [],
      },
      inProgress: okItems([]), queued: okItems([]), justMerged: okItems([]),
    },
  },
  { name: "查不到", status: 500, body: { error: "INTERNAL_ERROR" } },
] as const;

/** 角标盖掉了自己图标面积的几成、压没压到自己的字、压到了旁边哪几个按钮的图标或字、伸没伸出这条底栏。 */
async function measureBadge(page: Page, spot: keyof typeof BARS) {
  await page.locator(`${BARS[spot]} [data-testid="overview-waiting-badge"]`).filter({ visible: true }).waitFor({ state: "visible" });
  await settleMotion(page);
  return z.object({ iconCovered: z.number(), coversLabel: z.boolean(), neighbours: z.array(z.string()), outsideBar: z.boolean(), astray: z.boolean() }).parse(await page.evaluate(`((selector) => {
    const nav = [...document.querySelectorAll(selector)].find((el) => el.checkVisibility());
    const badge = nav.querySelector('[data-testid="overview-waiting-badge"]');
    const button = badge.closest("button");
    const b = badge.getBoundingClientRect();
    const area = (r) => Math.max(0, Math.min(b.right, r.right) - Math.max(b.left, r.left)) * Math.max(0, Math.min(b.bottom, r.bottom) - Math.max(b.top, r.top));
    const icon = button.querySelector("svg").getBoundingClientRect();
    return {
      iconCovered: area(icon) / (icon.width * icon.height),
      coversLabel: area(button.querySelector("span").getBoundingClientRect()) > 1,
      neighbours: [...nav.querySelectorAll("button")].filter((other) => other !== button)
        .filter((other) => area(other.querySelector("svg").getBoundingClientRect()) > 1 || area(other.querySelector("span").getBoundingClientRect()) > 1)
        .map((other) => other.dataset.testid),
      outsideBar: b.left < nav.getBoundingClientRect().left - 0.5 || b.right > nav.getBoundingClientRect().right + 0.5,
      astray: b.left + b.width / 2 < button.getBoundingClientRect().left + 8 || b.left + b.width / 2 > button.getBoundingClientRect().right - 8,
    };
  })(${JSON.stringify(BARS[spot])})`));
}

/** 对话页三条杠上的件数：离图标几 px（横竖取大的），盖没盖住图标。 */
async function triggerCountProblems(page: Page, what: string): Promise<readonly string[]> {
  await page.getByTestId("mobile-drawer-waiting-count").filter({ visible: true }).waitFor({ state: "visible" });
  await settleMotion(page);
  const { gap, covered } = z.object({ gap: z.number(), covered: z.boolean() }).parse(await page.evaluate(`(() => {
    const trigger = [...document.querySelectorAll('[data-testid="mobile-drawer-trigger"]')].find((el) => el.checkVisibility());
    const icon = trigger.querySelector("svg").getBoundingClientRect();
    const count = trigger.querySelector('[data-testid="mobile-drawer-waiting-count"]').getBoundingClientRect();
    const dx = Math.max(count.left - icon.right, icon.left - count.right);
    const dy = Math.max(count.top - icon.bottom, icon.top - count.bottom);
    return { gap: Math.max(dx, dy), covered: dx < -0.5 && dy < -0.5 };
  })()`));
  return [
    ...(gap > 4 ? [`${what} 三条杠：件数离图标 ${gap.toFixed(1)}px，没贴着`] : []),
    ...(covered ? [`${what} 三条杠：件数盖住了图标`] : []),
  ];
}

/** 这一条底栏在 320、375、390 宽上角标的毛病，一处一句；没有就是空的。 */
async function badgeProblems(page: Page, spot: keyof typeof BARS, what: string): Promise<readonly string[]> {
  const problems: string[] = [];
  for (const width of PHONE_WIDTHS) {
    await page.setViewportSize({ width, height: PHONE.height });
    const { iconCovered, coversLabel, neighbours, outsideBar, astray } = await measureBadge(page, spot);
    const where = `${what} ${String(width)} ${spot}`;
    if (iconCovered > 0.25) problems.push(`${where}：角标盖掉了图标的 ${String(Math.round(iconCovered * 100))}%`);
    if (coversLabel) problems.push(`${where}：角标压到字`);
    if (neighbours.length > 0) problems.push(`${where}：角标压到旁边的 ${neighbours.join("、")}`);
    if (outsideBar) problems.push(`${where}：角标伸出底栏`);
    // 件数得落在「总览」这个按钮上头：飘在两个按钮中间，看不出是谁的。
    if (astray) problems.push(`${where}：角标不在「总览」按钮上头`);
    // 角标把别的按钮挤窄时，字会挤出自己的按钮、跟旁边的字叠在一起：四个按钮整排再量一遍。
    expectFourButtonsFit(await measureFourButtonBar(page, spot), where);
  }
  await page.setViewportSize(PHONE);
  return problems;
}

/** 列表页量一次，进一个对话拉出抽屉再量一次。 */
async function phoneBadgeProblems(page: Page, what: string): Promise<readonly string[]> {
  await page.getByTestId("project-list").waitFor({ state: "visible" });
  const onPage = await badgeProblems(page, "page", what);
  const collapsed = page.locator('[data-testid="project-list"] [data-testid^="project-row-"] [aria-expanded="false"]');
  if ((await collapsed.count()) > 0) await collapsed.first().tap();
  await page.getByText("worker-asker", { exact: true }).filter({ visible: true }).first().tap();
  const onTrigger = await triggerCountProblems(page, what);
  await page.getByTestId("mobile-drawer-trigger").tap();
  await drawerBar(page).waitFor({ state: "visible" });
  return [...onPage, ...onTrigger, ...await badgeProblems(page, "drawer", what)];
}

it("打回：手机 320、375、390，件数角标写得最长时也不盖住图标和字、不压旁边的按钮、不把哪个按钮的字挤出去，列表页和抽屉都一样；三条杠上的件数贴着图标", async () => {
  const { openPage } = getWorld();
  const problems: string[] = [];
  // 一次量完：中英文各开一页，每种长写法换一次应答。
  for (const locale of LOCALES) {
    const page = await openPage(locale, PHONE, true);
    for (const { name, status, body } of LONG_BADGES) {
      await page.route("**/api/work-overview", (route) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) }));
      await page.evaluate("sessionStorage.clear()");
      await page.reload();
      problems.push(...await phoneBadgeProblems(page, `${locale} ${name}`));
      await page.unrouteAll({ behavior: "wait" });
    }
    await page.context().close();
  }
  expect(problems).toEqual([]);
});
