import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_PREFIX, CONTRACT_VERSION, CONTRACT_VERSION_HEADER, ConversationSessionIdSchema, parseJson } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import type { Locator, Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { loadServerConfig } from "./adapters/config.ts";
import type { HerdrMachineView, HerdrStatus, HerdrTerminal } from "./adapters/herdr-types.ts";
import { bootWithBoardClock } from "./board-browser-test-fixture.ts";
import { startServer, type RunningServer, type SessionLocatorPort } from "./index.ts";
import { loadServerOrchestrationConfig } from "./server-bootstrap.ts";
import { MIN, NOW, SceneCore, field, terminal } from "./service/board-activity-1124-test-fixture.ts";
import { withBoardTools } from "./testing/project-other-group-board-test-fixture.ts";

// #1611 浏览器验收测试：手机 390×844 与 320×568（中英文）对话页头第二行改字、省略号、点击热区 44×44、
// 本机不写电脑名、远端写电脑名、手机不写哪家 AI、电脑宽度（1280×800）照旧。
// - 字不许被切断又没有省略号；省略以后至少剩三个字；按钮能点的地方 >= 44×44。
// - 「等手下（2 个）」「停住 1 小时 57 分钟」「额度已满」顶替状态词，不并排，读屏与悬停完整。
// - 全部用编出来的名字。

const LOCAL_MACHINE = "studio-desk";
const REMOTE_MACHINE = "build-box-with-a-very-long-device-name-for-mobile-header";
const LONG_TITLE = "stalled-worker-with-a-very-long-conversation-title-for-narrow-phone";
const CHILD_A_NAME = "审查：底栏搬家";
const CHILD_B_NAME = "验收：页头排版";

const IDS = {
  lead: "m1:t1",
  childA: "m1:t2",
  childB: "m1:t3",
  stalled: "m1:t4",
  quota: "m1:t5",
  normal: "m1:t6",
  remote: "m2:t1",
} as const;

const PHONE_390 = { width: 390, height: 844 } as const;
const PHONE_320 = { width: 320, height: 568 } as const;
const DESKTOP = { width: 1280, height: 800 } as const;
const WAIT = { timeout: 8_000, interval: 100 } as const;
const MIN_HIT_PX = 44;
const MIN_REMAINING_CHARS = 3;

const working = (msg: string): HerdrStatus => ({ state: "working", app: "claude-code", msg });

function buildTerminals(): readonly HerdrTerminal[] {
  return [
    terminal("t1", {
      name: "team-lead-alpha",
      labels: { role: "worker" },
      status: working("Coordinating workers"),
      status_ms: NOW - 120 * MIN,
    }),
    terminal("t2", {
      name: CHILD_A_NAME,
      parent: "t1",
      labels: { role: "reviewer" },
      status: working("Checking footer"),
      status_ms: NOW - 2 * MIN,
    }),
    terminal("t3", {
      name: CHILD_B_NAME,
      parent: "t1",
      labels: { role: "verifier" },
      status: working("Checking header"),
      status_ms: NOW - 2 * MIN,
    }),
    terminal("t4", {
      name: LONG_TITLE,
      labels: { role: "worker" },
      created_ms: NOW - 180 * MIN,
      status: working("Running tests"),
      status_ms: NOW - 117 * MIN,
    }),
    terminal("t5", {
      name: "quota-worker-beta",
      labels: { role: "worker" },
      status_ms: NOW - 5 * MIN,
      status: { state: "error", app: "claude-code", msg: "Claude usage limit reached. Your limit will reset at 5pm." },
    }),
    terminal("t6", {
      name: "normal-worker-gamma",
      labels: { role: "worker" },
      status: working("Editing layout"),
      status_ms: NOW - 2 * MIN,
    }),
    terminal(`${REMOTE_MACHINE}/t1`, {
      name: "remote-worker-delta",
      labels: { role: "worker" },
      status: working("Building bundle"),
      status_ms: NOW - 2 * MIN,
    }),
  ];
}

function writeModelSessionFile(root: string): string {
  const file = join(root, "sess-1611.jsonl");
  const lines = [
    JSON.stringify({ type: "user", timestamp: new Date(NOW - 10 * MIN).toISOString(), message: { content: "Check header layout." } }),
    JSON.stringify({
      type: "assistant",
      timestamp: new Date(NOW - 9 * MIN).toISOString(),
      message: {
        model: "claude-opus-5-6",
        role: "assistant",
        type: "message",
        content: [{ type: "text", text: "Checking mobile header layout." }],
        usage: { input_tokens: 1_000, cache_creation_input_tokens: 9_000, cache_read_input_tokens: 80_000, output_tokens: 200 },
      },
    }),
  ];
  writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
  return file;
}

const AgentJsonSchema = z.looseObject({ terminalId: z.string() });
const AgentsJsonSchema = z.looseObject({ projects: z.array(z.looseObject({ agents: z.array(AgentJsonSchema) })) });

async function listAgentsMap(server: RunningServer): Promise<ReadonlyMap<string, Readonly<Record<string, unknown>>>> {
  const res = await fetch(`${server.baseUrl}${API_PREFIX}/agents`, {
    headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${server.ownerToken}` },
  });
  const text = await res.text();
  if (res.status !== 200) throw new Error(`GET /agents failed: ${String(res.status)}`);
  return new Map(parseJson(text, AgentsJsonSchema).projects.flatMap((p) => p.agents).map((a) => [a.terminalId, a]));
}

interface MobileHeaderScene {
  readonly server: RunningServer;
  readonly close: () => Promise<void>;
}

async function bootMobileHeaderScene(distDir: string): Promise<MobileHeaderScene> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-1611-e2e-")));
  const sessionFile = writeModelSessionFile(root);
  const terminals = buildTerminals();
  const core = new SceneCore(terminals);
  const remoteMachine: HerdrMachineView = {
    name: REMOTE_MACHINE,
    target: REMOTE_MACHINE,
    id: "remote-1611-id",
    host: REMOTE_MACHINE,
    session: "remote-1611-session",
    version: "0.1.23",
    state: "connected",
  };
  core.client.listTerminals = () => Promise.resolve({ terminals: [...terminals], hidden_finished: 0, machines: [remoteMachine] });
  core.client.listMachines = () => Promise.resolve([remoteMachine]);
  core.clock.nowMs = NOW - 117 * MIN;

  const orcaHome = join(root, "orca-home");
  mkdirSync(join(orcaHome, "config"), { recursive: true });
  writeFileSync(join(orcaHome, "config", "config.toml"), `[board]\nmachine_name = ${JSON.stringify(LOCAL_MACHINE)}\n`, "utf8");
  const configOptions = {
    env: { ORCA_HOME: orcaHome, ORCA_PORT: "0", XDG_RUNTIME_DIR: join(root, "xdg-run"), XDG_DATA_HOME: join(root, "xdg-data") },
    homeDir: join(root, "home"),
  };
  await loadServerOrchestrationConfig(loadServerConfig(configOptions), { configOptions });
  const sessionLocator: SessionLocatorPort = {
    locate: () => Promise.resolve({
      kind: "located",
      session: { provider: "claude_code", sessionId: ConversationSessionIdSchema.parse("sess-1611"), filePath: sessionFile, fullFilePath: null, fileExists: true },
    }),
  };

  let server: RunningServer | null = null;
  const close = async (): Promise<void> => {
    if (server !== null) await server.stop();
    rmSync(root, { recursive: true, force: true });
  };
  try {
    server = await bootWithBoardClock((now) => startServer({
      boardDistDir: distDir, now, configOptions, herdrClient: core.client, herdrDispatch: core.base.dispatch,
      sessionLocator,
    }), () => new Date(core.clock.nowMs));
    core.clock.nowMs = NOW + 15_000;
    const live = server;
    await vi.waitFor(async () => {
      const agents = await listAgentsMap(live);
      expect(field(agents.get(IDS.lead)?.["waitingOn"], "kind")).toBe("children");
      expect(field(agents.get(IDS.stalled)?.["anomaly"], "kind")).toBe("stalled");
      expect(field(agents.get(IDS.quota)?.["anomaly"], "kind")).toBe("quota_exhausted");
    }, { timeout: 10_000, interval: 100 });
    return { server: live, close };
  } catch (err: unknown) {
    await close();
    throw err;
  }
}

async function withScene(body: (scene: {
  readonly server: RunningServer;
  readonly open: (viewport: { readonly width: number; readonly height: number }, locale: Locale, touch: boolean) => Promise<Page>;
}) => Promise<void>): Promise<void> {
  await withBoardTools(async (tools) => {
    const scene = await bootMobileHeaderScene(tools.distDir);
    try {
      await body({
        server: scene.server,
        open: (viewport, locale, hasTouch) => tools.openBoard(scene.server, locale, { viewport, hasTouch }),
      });
    } finally {
      await scene.close();
    }
  });
}

const COLLAPSED = '[data-testid^="project-row-"] [aria-expanded="false"], [role="treeitem"][aria-expanded="false"]';

async function expandAll(scope: Locator, touch: boolean): Promise<void> {
  const collapsed = scope.locator(COLLAPSED).filter({ visible: true });
  for (let i = 0; i < 20 && (await collapsed.count()) > 0; i += 1) {
    await (touch ? collapsed.first().tap() : collapsed.first().click());
  }
}

async function openConversation(page: Page, agentId: string, touch: boolean): Promise<void> {
  const list = page.locator('[data-testid="sidebar-project-list"], [data-testid="project-list"]').filter({ visible: true }).first();
  const viaDrawer = (await list.count()) === 0;
  let scope = list;
  if (viaDrawer) {
    const trigger = page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).first();
    await (touch ? trigger.tap() : trigger.click());
    scope = page.locator('[role="dialog"]').filter({ visible: true }).first();
    await scope.waitFor({ state: "visible", timeout: 5_000 });
  }
  const open = scope.getByTestId(`agent-open-${agentId}`);
  await expect.poll(async () => { await expandAll(scope, touch); return open.count(); }, { ...WAIT, message: `列表里有 ${agentId}` }).toBeGreaterThan(0);
  await (touch ? open.first().tap() : open.first().click());
  if (viaDrawer) await scope.waitFor({ state: "hidden", timeout: 4_000 });
  await page.getByTestId("conversation-view").waitFor({ state: "visible", timeout: 5_000 });
}

const HeaderAuditSchema = z.object({
  pageOverflow: z.boolean(),
  headerOverflow: z.boolean(),
  visibleMeta: z.string(),
  accessibleTexts: z.array(z.string()),
  titleTexts: z.array(z.string()),
  unellipsizedClips: z.array(z.string()),
  tooShortEllipsized: z.array(z.string()),
  smallButtons: z.array(z.object({ label: z.string(), width: z.number(), height: z.number() })),
});

async function readHeaderAudit(page: Page): Promise<z.infer<typeof HeaderAuditSchema>> {
  const raw: unknown = await page.evaluate(`(() => {
    const header = document.querySelector('[data-testid="conversation-view"] header');
    if (header === null) throw new Error("missing conversation header");
    const isVisible = (el) => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const cs = getComputedStyle(el);
      return cs.display !== "none" && cs.visibility !== "hidden" && cs.opacity !== "0";
    };
    const meta = header.querySelector('[data-testid="conversation-header-meta"]');
    if (meta === null) throw new Error("missing conversation-header-meta");
    const subtitleRow = meta.parentElement || meta;
    const norm = (s) => s.replace(/\\s+/g, " ").trim();
    const visibleMeta = (() => {
      const walker = document.createTreeWalker(subtitleRow, NodeFilter.SHOW_TEXT);
      const parts = [];
      for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
        const el = n.parentElement;
        if (el === null || !isVisible(el) || el.closest('.sr-only, [hidden], [aria-hidden="true"]') !== null) continue;
        const txt = norm(n.data);
        if (txt.length > 0) parts.push(txt);
      }
      return norm(parts.join(" "));
    })();
    const accessibleTexts = [
      ...[header, ...header.querySelectorAll("[aria-label]")].map((el) => el.getAttribute("aria-label") || ""),
      ...[...header.querySelectorAll(".sr-only")].map((el) => norm(el.textContent || "")),
    ].filter((s) => s.length > 0);
    const titleTexts = [...header.querySelectorAll("[title]")].map((el) => el.getAttribute("title") || "").filter((s) => s.length > 0);
    const unellipsizedClips = [];
    const tooShortEllipsized = [];
    for (const el of header.querySelectorAll("h2, span, div")) {
      if (!isVisible(el) || el.closest('.sr-only, [aria-hidden="true"], button') !== null) continue;
      const text = norm(el.textContent || "");
      if (text.length === 0 || el.children.length > 0) continue;
      const cs = getComputedStyle(el);
      const clipped = el.scrollWidth > el.clientWidth + 1;
      if (clipped && cs.textOverflow !== "ellipsis") {
        unellipsizedClips.push(text + " (" + Math.round(el.clientWidth) + "/" + Math.round(el.scrollWidth) + "px)");
      }
      if (clipped && cs.textOverflow === "ellipsis" && el.clientWidth < el.scrollWidth) {
        const avgCharW = el.scrollWidth / Math.max(text.length, 1);
        const estChars = Math.floor(el.clientWidth / Math.max(avgCharW, 1));
        if (estChars < ${String(MIN_REMAINING_CHARS)}) {
          tooShortEllipsized.push(text + " (~" + String(estChars) + " chars in " + Math.round(el.clientWidth) + "px)");
        }
      }
    }
    const smallButtons = [...header.querySelectorAll('button, [role="button"]')]
      .filter(isVisible)
      .map((btn) => {
        const r = btn.getBoundingClientRect();
        return { label: btn.getAttribute("aria-label") || norm(btn.textContent || ""), width: Math.round(r.width), height: Math.round(r.height) };
      })
      .filter((b) => b.width < ${String(MIN_HIT_PX)} || b.height < ${String(MIN_HIT_PX)});
    return {
      pageOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      headerOverflow: header.scrollWidth > header.clientWidth + 1,
      visibleMeta, accessibleTexts, titleTexts, unellipsizedClips, tooShortEllipsized, smallButtons,
    };
  })()`);
  return HeaderAuditSchema.parse(raw);
}

function commonLayoutProblems(audit: z.infer<typeof HeaderAuditSchema>, label: string): readonly string[] {
  const problems: string[] = [];
  if (audit.pageOverflow) problems.push(`${label}：整页横向溢出`);
  if (audit.headerOverflow) problems.push(`${label}：页头横向溢出`);
  if (audit.unellipsizedClips.length > 0) problems.push(`${label}：文字被切断且没有省略号 ${JSON.stringify(audit.unellipsizedClips)}`);
  if (audit.tooShortEllipsized.length > 0) problems.push(`${label}：省略后不足 ${String(MIN_REMAINING_CHARS)} 个字 ${JSON.stringify(audit.tooShortEllipsized)}`);
  if (audit.smallButtons.length > 0) problems.push(`${label}：按钮点击区域小于 44×44 ${JSON.stringify(audit.smallButtons)}`);
  return problems;
}

describe.each([
  ["390×844", PHONE_390],
  ["320×568", PHONE_320],
] as const)("#1611 手机 %s", (vpLabel, viewport) => {
  it.each(["zh-CN", "en"] as const)("%s：等手下、停住 1 小时 57 分钟、额度已满、普通状态、远端长电脑名全部符合页头改字、省略、热区 44×44、读屏与悬停要求", async (locale) => {
    await withScene(async ({ open }) => {
      const page = await open(viewport, locale, true);
      const waitingChildrenShort = t(locale, "board.waiting_children", { count: 2 });
      const waitingChildrenNamed = t(locale, "board.waiting_children_named", {
        count: 2,
        names: [CHILD_A_NAME, CHILD_B_NAME].join(t(locale, "board.waiting_children_sep")),
      });
      const stalledDuration = locale === "zh-CN" ? "1 小时 57 分钟" : "1h 57m";
      const stalledText = t(locale, "board.anomaly_stalled", { duration: stalledDuration });
      const quotaText = t(locale, "board.anomaly_quota_exhausted");
      const workingWord = t(locale, "board.status_working");
      const errorWord = t(locale, "board.status_error");

      // 1. 普通本机 AI：不写电脑名、不写哪家 AI、保留角色和模型简称
      await openConversation(page, IDS.normal, true);
      const normal = await readHeaderAudit(page);
      expect(commonLayoutProblems(normal, `${vpLabel} ${locale} normal`)).toEqual([]);
      expect(normal.visibleMeta, "手机普通页头不写本机名").not.toContain(LOCAL_MACHINE);
      expect(normal.visibleMeta, "手机普通页头不写哪家 AI").not.toContain("Claude Code");
      expect(normal.visibleMeta).toContain(t(locale, "board.team_role_worker"));
      expect(normal.visibleMeta).toContain("Opus 5.6");
      expect(normal.visibleMeta).toContain(workingWord);

      // 2. 等手下（2 个）：顶替状态词、不列手下名、读屏与悬停完整
      await openConversation(page, IDS.lead, true);
      const lead = await readHeaderAudit(page);
      expect(commonLayoutProblems(lead, `${vpLabel} ${locale} lead`)).toEqual([]);
      expect(lead.visibleMeta, "等手下（2 个）可见").toContain(waitingChildrenShort);
      expect(lead.visibleMeta, "等手下不与状态词并排").not.toContain(workingWord);
      expect(lead.visibleMeta, "等手下不列手下名字").not.toContain(CHILD_A_NAME);
      expect(lead.visibleMeta, "手机等手下页头不写哪家 AI").not.toContain("Claude Code");
      expect(lead.accessibleTexts.some((s) => s.includes(waitingChildrenNamed)), `读屏完整：${JSON.stringify(lead.accessibleTexts)}`).toBe(true);
      expect(lead.titleTexts.some((s) => s.includes(waitingChildrenNamed)), `悬停完整：${JSON.stringify(lead.titleTexts)}`).toBe(true);

      // 3. 停住 1 小时 57 分钟 + 长标题：顶替状态词、无切断无省略号、读屏与悬停完整
      await openConversation(page, IDS.stalled, true);
      const stalled = await readHeaderAudit(page);
      expect(commonLayoutProblems(stalled, `${vpLabel} ${locale} stalled`)).toEqual([]);
      expect(stalled.visibleMeta, "停住时长完整可见").toContain(stalledText);
      expect(stalled.visibleMeta, "停住不与状态词并排").not.toContain(workingWord);
      expect(stalled.visibleMeta, "手机停住页头不写哪家 AI").not.toContain("Claude Code");
      expect(stalled.accessibleTexts.some((s) => s.includes(stalledText)), `读屏完整：${JSON.stringify(stalled.accessibleTexts)}`).toBe(true);
      expect(stalled.titleTexts.some((s) => s.includes(stalledText)), `悬停完整：${JSON.stringify(stalled.titleTexts)}`).toBe(true);

      // 4. 额度已满：顶替「出错」、读屏与悬停完整
      await openConversation(page, IDS.quota, true);
      const quota = await readHeaderAudit(page);
      expect(commonLayoutProblems(quota, `${vpLabel} ${locale} quota`)).toEqual([]);
      expect(quota.visibleMeta, "额度已满可见").toContain(quotaText);
      expect(quota.visibleMeta, "额度已满不与出错并排").not.toContain(errorWord);
      expect(quota.accessibleTexts.some((s) => s.includes(quotaText)), `读屏完整：${JSON.stringify(quota.accessibleTexts)}`).toBe(true);
      expect(quota.titleTexts.some((s) => s.includes(quotaText)), `悬停完整：${JSON.stringify(quota.titleTexts)}`).toBe(true);

      // 5. 别的电脑（长电脑名）：显示电脑名（省略后至少 3 个字），不写哪家 AI
      await openConversation(page, IDS.remote, true);
      const remote = await readHeaderAudit(page);
      expect(commonLayoutProblems(remote, `${vpLabel} ${locale} remote`)).toEqual([]);
      expect(remote.visibleMeta, "手机远端页头写电脑名").toContain(REMOTE_MACHINE.slice(0, 8));
      expect(remote.visibleMeta, "手机远端页头不写哪家 AI").not.toContain("Claude Code");
    });
  });
});

it("#1611 电脑 1280×800：照旧写哪家 AI，本机不写电脑名、别的电脑写电脑名", async () => {
  await withScene(async ({ open }) => {
    const page = await open(DESKTOP, "zh-CN", false);

    await openConversation(page, IDS.normal, false);
    const local = await readHeaderAudit(page);
    expect(local.visibleMeta, "电脑宽度本机页头不写本机名").not.toContain(LOCAL_MACHINE);
    expect(local.visibleMeta, "电脑宽度照旧写哪家 AI").toContain("Claude Code");
    expect(local.visibleMeta).toContain("Opus 5.6");

    await openConversation(page, IDS.remote, false);
    const remote = await readHeaderAudit(page);
    expect(remote.visibleMeta, "电脑宽度远端页头写电脑名").toContain(REMOTE_MACHINE);
    expect(remote.visibleMeta, "电脑宽度远端页头照旧写哪家 AI").toContain("Claude Code");
  });
});
