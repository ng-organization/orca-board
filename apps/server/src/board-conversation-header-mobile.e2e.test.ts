import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { API_PREFIX, CONTRACT_VERSION, CONTRACT_VERSION_HEADER, ConversationSessionIdSchema, parseJson } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import type { Locator, Page, Route } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { HerdrMachineView, HerdrStatus, HerdrTerminal } from "./adapters/herdr-types.ts";
import type { RunningServer, SessionLocatorPort } from "./index.ts";
import { field, terminal } from "./service/board-activity-1124-test-fixture.ts";
import { bootStalledScene, stopStalledScenes } from "./testing/board-stalled-test-fixture.ts";
import { withBoardTools } from "./testing/project-other-group-board-test-fixture.ts";
import { MIN, NOW } from "./testing/watchdog-1168-test-fixture.ts";
import { silentClaude } from "./testing/watchdog-parked-wait-test-fixture.ts";

// #1611 浏览器验收测试：手机 390×844 与 320×568（中英文）对话页头第二行改字、省略号、点击热区 44×44、
// 本机不写电脑名、远端写电脑名、手机不写哪家 AI、电脑宽度（1280×800）照旧。
// - 字不许被切断又没有省略号；省略以后至少剩三个字；按钮能点的地方 >= 44×44。
// - 「等手下（2 个）」「停住 1 小时 57 分钟」「额度已满」顶替状态词，不并排，读屏与悬停完整。
// - 全部用编出来的名字。
// - 永远成立（带上型号后，任何宽度、语言、状态、名字长短）：第二行不撑出页头；行首行尾没有孤零零的「·」；
//   每个「·」两边一样宽；省略后至少剩三个字；手机上行数有上限。

afterEach(stopStalledScenes);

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
  remoteStalled: "m2:t2",
  shortRemote: "m3:t1",
  errorLead: "m1:t7",
  midRemote: "m4:t1",
  remoteQuota: "m2:t3",
  narrowRemote: "m5:t1",
} as const;
type AgentId = (typeof IDS)[keyof typeof IDS];
const AGENT_NAMES: Readonly<Record<AgentId, string>> = {
  [IDS.lead]: "team-lead-alpha",
  [IDS.childA]: CHILD_A_NAME,
  [IDS.childB]: CHILD_B_NAME,
  [IDS.stalled]: LONG_TITLE,
  [IDS.quota]: "quota-worker-beta",
  [IDS.normal]: "normal-worker-gamma",
  [IDS.remote]: "remote-worker-delta",
  [IDS.remoteStalled]: "remote-stalled-epsilon",
  [IDS.shortRemote]: "short-remote-zeta",
  [IDS.errorLead]: "error-lead-eta",
  [IDS.midRemote]: "mid-remote-theta",
  [IDS.remoteQuota]: "remote-quota-iota",
  [IDS.narrowRemote]: "narrow-remote-kappa",
};
const SHORT_MACHINE = "nas";
/** 五个字母的短电脑名：比三个字母的长一点，照样整个放得下。 */
const MID_MACHINE = "mini1";
/** 字母多、笔画窄：按字数算长名，画出来却很窄。 */
const NARROW_MACHINE = "mail-filter";
const NARROW_ROLE = "facilitator";

const PHONE_390 = { width: 390, height: 844 } as const;
const PHONE_320 = { width: 320, height: 568 } as const;
const DESKTOP = { width: 1280, height: 800 } as const;
const WAIT = { timeout: 8_000, interval: 100 } as const;
const MIN_HIT_PX = 44;
const MIN_REMAINING_CHARS = 3;
/** 后台时钟比 NOW 晚 20 秒：行与页头上的停住时长稳定落在整分钟上。 */
const CLOCK_LEAD_MS = 20_000;

const NORMAL_CWD = "/work/repo/normal-worker";
const working = (msg: string): HerdrStatus => ({ state: "working", app: "claude-code", msg });

function buildTerminals(): readonly HerdrTerminal[] {
  return [
    terminal("t1", {
      name: "team-lead-alpha",
      labels: { role: "worker" },
      status: working("Coordinating workers"),
      status_ms: NOW - 120 * MIN,
      pid: null,
    }),
    terminal("t2", {
      name: CHILD_A_NAME,
      parent: "t1",
      labels: { role: "reviewer" },
      status: working("Checking footer"),
      status_ms: NOW - 2 * MIN,
      pid: null,
    }),
    terminal("t3", {
      name: CHILD_B_NAME,
      parent: "t1",
      labels: { role: "verifier" },
      status: working("Checking header"),
      status_ms: NOW - 2 * MIN,
      pid: null,
    }),
    silentClaude("t4", null, 117, {
      name: LONG_TITLE,
      labels: { role: "worker" },
      created_ms: NOW - 180 * MIN,
    }),
    terminal("t5", {
      name: "quota-worker-beta",
      labels: { role: "worker" },
      status_ms: NOW - 5 * MIN,
      status: { state: "error", app: "claude-code", msg: "Claude usage limit reached. Your limit will reset at 5pm." },
      pid: null,
    }),
    terminal("t6", {
      name: "normal-worker-gamma",
      cwd: NORMAL_CWD,
      labels: { role: "worker" },
      status: working("Editing layout"),
      status_ms: NOW - 2 * MIN,
      pid: null,
    }),
    terminal(`${REMOTE_MACHINE}/t1`, {
      name: "remote-worker-delta",
      labels: { role: "worker" },
      status: working("Building bundle"),
      status_ms: NOW - 2 * MIN,
      pid: null,
    }),
    silentClaude(`${REMOTE_MACHINE}/t2`, null, 117, {
      name: "remote-stalled-epsilon",
      labels: { role: "worker" },
      created_ms: NOW - 180 * MIN,
    }),
    terminal(`${REMOTE_MACHINE}/t3`, {
      name: "remote-quota-iota",
      labels: { role: "数据库迁移安全审查员" },
      status_ms: NOW - 5 * MIN,
      status: { state: "error", app: "claude-code", msg: "Claude usage limit reached. Your limit will reset at 5pm." },
      pid: null,
    }),
    terminal(`${SHORT_MACHINE}/t1`, {
      name: "short-remote-zeta",
      labels: { role: "worker" },
      status: working("Building"),
      status_ms: NOW - 2 * MIN,
      pid: null,
    }),
    terminal(`${MID_MACHINE}/t1`, {
      name: "mid-remote-theta",
      labels: { role: "worker" },
      status: working("Building"),
      status_ms: NOW - 2 * MIN,
      pid: null,
    }),
    terminal(`${NARROW_MACHINE}/t1`, {
      name: "narrow-remote-kappa",
      labels: { role: NARROW_ROLE },
      status: working("Building"),
      status_ms: NOW - 2 * MIN,
      pid: null,
    }),
    terminal("t7", {
      name: "error-lead-eta",
      labels: { role: "lead" },
      status_ms: NOW - 5 * MIN,
      status: { state: "error", app: "claude-code", msg: "Command failed with exit code 1" },
      pid: null,
    }),
    terminal("t8", {
      name: "helper-under-error-lead",
      parent: "t7",
      labels: { role: "worker" },
      status: working("Checking"),
      status_ms: NOW - 2 * MIN,
      pid: null,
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
  const terminals = buildTerminals();
  const remoteMachine: HerdrMachineView = {
    name: REMOTE_MACHINE,
    target: REMOTE_MACHINE,
    id: "remote-1611-id",
    host: REMOTE_MACHINE,
    session: "remote-1611-session",
    version: "0.1.23",
    state: "connected",
  };
  const shortMachine: HerdrMachineView = {
    ...remoteMachine, name: SHORT_MACHINE, target: SHORT_MACHINE, id: "short-1611-id", host: SHORT_MACHINE, session: "short-1611-session",
  };
  const midMachine: HerdrMachineView = {
    ...remoteMachine, name: MID_MACHINE, target: MID_MACHINE, id: "mid-1611-id", host: MID_MACHINE, session: "mid-1611-session",
  };
  const narrowMachine: HerdrMachineView = {
    ...remoteMachine, name: NARROW_MACHINE, target: NARROW_MACHINE, id: "narrow-1611-id", host: NARROW_MACHINE, session: "narrow-1611-session",
  };
  const machines = [remoteMachine, shortMachine, midMachine, narrowMachine];
  const rig = await bootStalledScene({
    boardDistDir: distDir,
    terminals,
    prepare: (scene, configOptions) => {
      const orcaHome = configOptions.env["ORCA_HOME"] ?? "";
      const configDir = join(orcaHome, "config");
      mkdirSync(configDir, { recursive: true });
      writeFileSync(
        join(configDir, "config.toml"),
        `[herdr]\nmachine_poll_interval_ms = 200\n\n[board]\nmachine_name = ${JSON.stringify(LOCAL_MACHINE)}\n`,
        "utf8",
      );
      const sessionFile = writeModelSessionFile(join(orcaHome, ".."));
      Object.assign(scene.client, {
        listTerminals: () => Promise.resolve({ terminals: [...terminals], hidden_finished: 0, machines }),
        listMachines: () => Promise.resolve(machines),
      });
      scene.core.clock.nowMs = NOW + CLOCK_LEAD_MS;
      const sessionLocator: SessionLocatorPort = {
        locate: (target) => Promise.resolve(
          target.cwd === NORMAL_CWD
            ? {
              kind: "located",
              session: { provider: "claude_code", sessionId: ConversationSessionIdSchema.parse("sess-1611"), filePath: sessionFile, fullFilePath: null, fileExists: true },
            }
            : { kind: "empty" },
        ),
      };
      return Promise.resolve({ sessionLocator });
    },
  });
  rig.scene.core.clock.nowMs = NOW + CLOCK_LEAD_MS;
  await vi.waitFor(async () => {
    await rig.server.boardService.pollMachinesOnce();
    const agents = await listAgentsMap(rig.server);
    expect(field(agents.get(IDS.lead)?.["waitingOn"], "kind")).toBe("children");
    expect(field(agents.get(IDS.stalled)?.["anomaly"], "kind")).toBe("stalled");
    expect(field(agents.get(IDS.quota)?.["anomaly"], "kind")).toBe("quota_exhausted");
  }, { timeout: 10_000, interval: 100 });
  return { server: rig.server, close: rig.stop };
}

async function withScene(body: (scene: {
  readonly server: RunningServer;
  readonly open: (viewport: { readonly width: number; readonly height: number }, locale: Locale, touch: boolean) => Promise<Page>;
  readonly showModelEverywhere: (page: Page) => Promise<void>;
}) => Promise<void>): Promise<void> {
  await withBoardTools(async (tools) => {
    const scene = await bootMobileHeaderScene(tools.distDir);
    const cleanups: (() => Promise<void>)[] = [];
    try {
      await body({
        server: scene.server,
        open: (viewport, locale, hasTouch) => tools.openBoard(scene.server, locale, { viewport, hasTouch }),
        showModelEverywhere: async (page) => {
          cleanups.push(await installModelRoute(page));
        },
      });
    } finally {
      try {
        for (const cleanup of cleanups.reverse()) await cleanup();
      } finally {
        await scene.close();
      }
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

async function waitForHeaderAudit(
  page: Page,
  agentId: AgentId,
  expectedParts: readonly string[],
  message: string,
): Promise<z.infer<typeof HeaderAuditSchema>> {
  const expectedName = AGENT_NAMES[agentId];
  await expect.poll(async () => {
    const heading = await page.locator('[data-testid="conversation-view"] header h2').innerText();
    if (heading.trim() !== expectedName) return false;
    const audit = await readHeaderAudit(page);
    return expectedParts.every((part) => audit.visibleMeta.includes(part));
  }, { ...WAIT, message }).toBe(true);
  return readHeaderAudit(page);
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
      const roleWorker = t(locale, "board.team_role_worker");

      // 1. 普通本机 AI：不写电脑名、不写哪家 AI、保留角色和模型简称
      await openConversation(page, IDS.normal, true);
      const normal = await waitForHeaderAudit(
        page,
        IDS.normal,
        [roleWorker, "Opus 5.6", workingWord],
        `${vpLabel} ${locale} normal 页头显示角色「${roleWorker}」、型号 Opus 5.6 和状态「${workingWord}」`,
      );
      expect(commonLayoutProblems(normal, `${vpLabel} ${locale} normal`)).toEqual([]);
      expect(normal.visibleMeta, "手机普通页头不写本机名").not.toContain(LOCAL_MACHINE);
      expect(normal.visibleMeta, "手机普通页头不写哪家 AI").not.toContain("Claude Code");
      expect(normal.visibleMeta).toContain(roleWorker);
      expect(normal.visibleMeta).toContain("Opus 5.6");
      expect(normal.visibleMeta).toContain(workingWord);

      // 2. 等手下（2 个）：顶替状态词、不列手下名、读屏与悬停完整
      await openConversation(page, IDS.lead, true);
      const lead = await waitForHeaderAudit(
        page,
        IDS.lead,
        [waitingChildrenShort],
        `${vpLabel} ${locale} lead 页头切换到 ${AGENT_NAMES[IDS.lead]} 并显示「${waitingChildrenShort}」`,
      );
      expect(commonLayoutProblems(lead, `${vpLabel} ${locale} lead`)).toEqual([]);
      expect(lead.visibleMeta, "等手下（2 个）可见").toContain(waitingChildrenShort);
      expect(lead.visibleMeta, "等手下不与状态词并排").not.toContain(workingWord);
      expect(lead.visibleMeta, "等手下不列手下名字").not.toContain(CHILD_A_NAME);
      expect(lead.visibleMeta, "手机等手下页头不写哪家 AI").not.toContain("Claude Code");
      expect(lead.accessibleTexts.some((s) => s.includes(waitingChildrenNamed)), `读屏完整：${JSON.stringify(lead.accessibleTexts)}`).toBe(true);
      expect(lead.titleTexts.some((s) => s.includes(waitingChildrenNamed)), `悬停完整：${JSON.stringify(lead.titleTexts)}`).toBe(true);

      // 3. 停住 1 小时 57 分钟 + 长标题：顶替状态词、无切断无省略号、读屏与悬停完整
      await openConversation(page, IDS.stalled, true);
      const stalled = await waitForHeaderAudit(
        page,
        IDS.stalled,
        [stalledText],
        `${vpLabel} ${locale} stalled 页头切换到 ${AGENT_NAMES[IDS.stalled]} 并显示「${stalledText}」`,
      );
      expect(commonLayoutProblems(stalled, `${vpLabel} ${locale} stalled`)).toEqual([]);
      expect(stalled.visibleMeta, "停住时长完整可见").toContain(stalledText);
      expect(stalled.visibleMeta, "停住不与状态词并排").not.toContain(workingWord);
      expect(stalled.visibleMeta, "手机停住页头不写哪家 AI").not.toContain("Claude Code");
      expect(stalled.accessibleTexts.some((s) => s.includes(stalledText)), `读屏完整：${JSON.stringify(stalled.accessibleTexts)}`).toBe(true);
      expect(stalled.titleTexts.some((s) => s.includes(stalledText)), `悬停完整：${JSON.stringify(stalled.titleTexts)}`).toBe(true);

      // 4. 额度已满：顶替「出错」、读屏与悬停完整
      await openConversation(page, IDS.quota, true);
      const quota = await waitForHeaderAudit(
        page,
        IDS.quota,
        [quotaText],
        `${vpLabel} ${locale} quota 页头切换到 ${AGENT_NAMES[IDS.quota]} 并显示「${quotaText}」`,
      );
      expect(commonLayoutProblems(quota, `${vpLabel} ${locale} quota`)).toEqual([]);
      expect(quota.visibleMeta, "额度已满可见").toContain(quotaText);
      expect(quota.visibleMeta, "额度已满不与出错并排").not.toContain(errorWord);
      expect(quota.accessibleTexts.some((s) => s.includes(quotaText)), `读屏完整：${JSON.stringify(quota.accessibleTexts)}`).toBe(true);
      expect(quota.titleTexts.some((s) => s.includes(quotaText)), `悬停完整：${JSON.stringify(quota.titleTexts)}`).toBe(true);

      // 5. 别的电脑（长电脑名）：显示电脑名（省略后至少 3 个字），不写哪家 AI
      await openConversation(page, IDS.remote, true);
      const remote = await waitForHeaderAudit(
        page,
        IDS.remote,
        [REMOTE_MACHINE.slice(0, 8)],
        `${vpLabel} ${locale} remote 页头切换到 ${AGENT_NAMES[IDS.remote]} 并显示电脑名`,
      );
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
    const local = await waitForHeaderAudit(
      page,
      IDS.normal,
      ["Claude Code", "Opus 5.6"],
      "电脑 1280×800 normal 页头显示「Claude Code」和型号 Opus 5.6",
    );
    expect(local.visibleMeta, "电脑宽度本机页头不写本机名").not.toContain(LOCAL_MACHINE);
    expect(local.visibleMeta, "电脑宽度照旧写哪家 AI").toContain("Claude Code");
    expect(local.visibleMeta).toContain("Opus 5.6");

    await openConversation(page, IDS.remote, false);
    const remote = await waitForHeaderAudit(
      page,
      IDS.remote,
      [REMOTE_MACHINE, "Claude Code"],
      "电脑 1280×800 remote 页头切换到远端会话并显示电脑名和「Claude Code」",
    );
    expect(remote.visibleMeta, "电脑宽度远端页头写电脑名").toContain(REMOTE_MACHINE);
    expect(remote.visibleMeta, "电脑宽度远端页头照旧写哪家 AI").toContain("Claude Code");
  });
});

const CONVERSATION_ROUTE_RE = /\/conversation\?/u;
const TEARDOWN_CLOSED_ERROR_RE = /Response has been disposed|Target page, context or browser has been closed|Request context disposed|Browser closed|context closed|Route is already handled/iu;

function isTeardownClosedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return TEARDOWN_CLOSED_ERROR_RE.test(message);
}

/** 真实手机上页头总带着型号；假会话记录只给一个终端（给多了会把停住判活），这里在会话接口上补。 */
async function installModelRoute(page: Page): Promise<() => Promise<void>> {
  const inFlight = new Set<Promise<undefined>>();
  let closing = false;
  let stopping: Promise<void> | null = null;
  const isClosing = (): boolean => closing;
  const handler = async (route: Route): Promise<void> => {
    const done = Promise.withResolvers<undefined>();
    inFlight.add(done.promise);
    try {
      if (isClosing()) {
        await route.abort();
        return;
      }
      const response = await route.fetch();
      if (isClosing()) {
        await response.dispose();
        await route.abort();
        return;
      }
      const body = parseJson(await response.text(), z.looseObject({}));
      if (isClosing()) {
        await response.dispose();
        await route.abort();
        return;
      }
      const telemetry = {
        modelId: "claude-opus-5-6", modelShortName: "Opus 5.6", modelFullName: "Claude Opus 5.6", effort: null,
        contextUsage: { usedTokens: 90_000, maxTokens: 1_000_000, usedPct: 9 },
      };
      await route.fulfill({ response, body: JSON.stringify({ ...body, telemetry }) });
    } catch (error: unknown) {
      if (!isClosing() || !isTeardownClosedError(error)) throw error;
    } finally {
      inFlight.delete(done.promise);
      done.resolve(undefined);
    }
  };
  await page.route(CONVERSATION_ROUTE_RE, handler);
  return () => {
    if (stopping !== null) return stopping;
    closing = true;
    stopping = (async () => {
      try {
        await page.unroute(CONVERSATION_ROUTE_RE, handler);
      } catch (error: unknown) {
        if (!isTeardownClosedError(error)) throw error;
      } finally {
        await Promise.all(inFlight);
      }
    })();
    return stopping;
  };
}

const SubtitleLayoutSchema = z.object({
  overflow: z.boolean(),
  lines: z.array(z.string()),
  problems: z.array(z.string()),
});

async function readSubtitleLayout(page: Page): Promise<z.infer<typeof SubtitleLayoutSchema>> {
  const raw: unknown = await page.evaluate(`(() => {
    const header = document.querySelector('[data-testid="conversation-view"] header');
    const meta = header.querySelector('[data-testid="conversation-header-meta"]');
    // 只量屏幕上真看得见的字和图标（被裁掉的不算），不管里面怎么分层、怎么写。
    const clip = (node, rect) => {
      let left = rect.left;
      let right = rect.right;
      for (let el = node; el !== meta.parentElement; el = el.parentElement) {
        if (getComputedStyle(el).overflowX === "visible") continue;
        const box = el.getBoundingClientRect();
        left = Math.max(left, box.left);
        right = Math.min(right, box.right);
      }
      return { left, right, mid: rect.top + rect.height / 2 };
    };
    const items = [];
    const walker = document.createTreeWalker(meta, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      if (node.nodeType === Node.TEXT_NODE) {
        const el = node.parentElement;
        if (node.data.trim() === "" || el.closest(".sr-only, svg") !== null || el.getBoundingClientRect().height <= 1) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        items.push({ text: node.data.trim(), ...clip(el, range.getBoundingClientRect()) });
      } else if (node.tagName.toLowerCase() === "svg" && node.getBoundingClientRect().width > 0) {
        items.push({ text: "", ...clip(node.parentElement, node.parentElement.getBoundingClientRect()) });
      }
    }
    const rows = [];
    for (const item of items.filter((x) => x.right - x.left > 0.5)) {
      const row = rows.find((r) => Math.abs(r[0].mid - item.mid) < 7);
      if (row === undefined) rows.push([item]); else row.push(item);
    }
    const problems = [];
    for (const row of rows) {
      row.sort((a, b) => a.left - b.left);
      row.forEach((item, i) => {
        if (item.text !== "·") return;
        if (i === 0 || i === row.length - 1) { problems.push("行首或行尾挂着「·」：" + row.map((x) => x.text).join(" ")); return; }
        const before = item.left - row[i - 1].right;
        const after = row[i + 1].left - item.right;
        if (Math.abs(before - after) > 1.5) problems.push("「·」两边不一样宽：" + row[i - 1].text + " " + before.toFixed(1) + "px，" + row[i + 1].text + " " + after.toFixed(1) + "px");
      });
    }
    const pen = document.createElement("canvas").getContext("2d");
    for (const el of meta.querySelectorAll("span")) {
      if (el.children.length > 0 || el.scrollWidth <= el.clientWidth + 1 || el.getBoundingClientRect().height <= 1) continue;
      const cs = getComputedStyle(el);
      pen.font = cs.fontWeight + " " + cs.fontSize + " " + cs.fontFamily;
      const limit = el.getBoundingClientRect().left + el.clientWidth - pen.measureText("\u2026").width + 0.5;
      const range = document.createRange();
      let shown = 0;
      for (let n = 0; n < el.firstChild.length; n += 1) {
        range.setStart(el.firstChild, n);
        range.setEnd(el.firstChild, n + 1);
        if (range.getBoundingClientRect().right <= limit) shown += 1;
      }
      if (shown < ${String(MIN_REMAINING_CHARS)} || cs.textOverflow !== "ellipsis") problems.push("省略后只剩 " + String(shown) + " 个字或没有省略号：" + el.textContent);
    }
    const metaRight = meta.getBoundingClientRect().right;
    return {
      overflow: header.scrollWidth > header.clientWidth + 1 || items.some((x) => x.right > metaRight + 1),
      lines: rows.map((row) => row.map((x) => x.text).filter((t) => t !== "").join(" ")),
      problems,
    };
  })()`);
  return SubtitleLayoutSchema.parse(raw);
}

/** 分两组跑，免得一条里开的对话太多、机器忙时超时。 */
const LAYOUT_GROUPS = {
  本机: [IDS.normal, IDS.lead, IDS.stalled, IDS.quota, IDS.errorLead],
  别的电脑: [IDS.shortRemote, IDS.remote, IDS.remoteStalled],
} as const;
const FAR_IDS: ReadonlySet<string> = new Set([IDS.remote, IDS.remoteStalled]);

/** 手机上第二行最多几行：320 宽放不下「停住 1 小时 57 分钟」时可以折到第二行；长电脑名要自己缩短，不许独占一行。 */
function maxLines(width: number, locale: Locale, id: string): number {
  if (width === PHONE_390.width && locale === "zh-CN" && id === IDS.remote) return 1;
  return width === PHONE_320.width && FAR_IDS.has(id) ? 3 : 2;
}

async function waitForSubtitleModel(page: Page, agentId: AgentId, where: string): Promise<z.infer<typeof SubtitleLayoutSchema>> {
  const expectedName = AGENT_NAMES[agentId];
  await expect.poll(async () => {
    const heading = await page.locator('[data-testid="conversation-view"] header h2').innerText();
    if (heading.trim() !== expectedName) return false;
    return (await readSubtitleLayout(page)).lines.join(" ").includes("Opus 5.6");
  }, { ...WAIT, message: `${where} 页头切换到 ${expectedName} 并显示型号 Opus 5.6` }).toBe(true);
  return readSubtitleLayout(page);
}

describe.each([
  ["390×844", PHONE_390],
  ["320×568", PHONE_320],
] as const)("#1611 打回 手机 %s", (vpLabel, viewport) => {
  it.each([
    ["zh-CN", "本机"], ["zh-CN", "别的电脑"], ["en", "本机"], ["en", "别的电脑"],
  ] as const)("%s %s：带型号时第二行不挂孤零零的分隔点、分隔点两边一样宽、长电脑名缩短而不是独占一行", async (locale, group) => {
    await withScene(async ({ open, showModelEverywhere }) => {
      const page = await open(viewport, locale, true);
      await showModelEverywhere(page);
      const found: string[] = [];
      for (const id of LAYOUT_GROUPS[group]) {
        await openConversation(page, id, true);
        const where = `${vpLabel} ${locale} ${id}`;
        const layout = await waitForSubtitleModel(page, id, where);
        found.push(...layout.problems.map((p) => `${where}：${p}`));
        if (layout.overflow) found.push(`${where}：撑出页头`);
        if (layout.lines.length > maxLines(viewport.width, locale, id)) found.push(`${where}：第二行折成 ${JSON.stringify(layout.lines)}`);
      }
      expect(found).toEqual([]);
    });
  });
});

const LONG_WAIT = "等后台：pnpm run test --project e2e apps/server/src/board-conversation-header-mobile.e2e.test.ts，1 小时 57 分钟";

it.each([1024, 1280] as const)("#1611 打回 电脑 %d 宽：分隔点两边一样宽；很长的等待文案省略在页头里，不撑出、不把哪家 AI 挤没", async (width) => {
  await withScene(async ({ open, showModelEverywhere }) => {
    const page = await open({ width, height: 800 }, "zh-CN", false);
    await showModelEverywhere(page);
    await openConversation(page, IDS.shortRemote, false);
    expect((await waitForSubtitleModel(page, IDS.shortRemote, `电脑 ${String(width)} 短电脑名`)).problems, "短电脑名").toEqual([]);

    await openConversation(page, IDS.remoteStalled, false);
    await waitForSubtitleModel(page, IDS.remoteStalled, `电脑 ${String(width)} 远端停住`);
    await page.evaluate(`document.querySelector('[data-testid="conversation-header-waiting-or-anomaly"]').textContent = ${JSON.stringify(LONG_WAIT)}`);
    const layout = await readSubtitleLayout(page);
    expect({ overflow: layout.overflow, lines: layout.lines.length }, "长等待文案").toEqual({ overflow: false, lines: 1 });
    expect(layout.problems, "长等待文案").toEqual([]);
    expect(await readStatusCut(page), "长等待文案被切掉的地方要有省略号").toEqual({ cut: true, ellipsized: true });
  });
});

const StatusCutSchema = z.object({ cut: z.boolean(), ellipsized: z.boolean() });

/** 状态那段字有没有被切掉；切掉的话，省略号是不是画在看得见的地方（父层硬切掉的不算有省略号）。 */
async function readStatusCut(page: Page): Promise<z.infer<typeof StatusCutSchema>> {
  const raw: unknown = await page.evaluate(`(() => {
    const el = document.querySelector('[data-testid="conversation-header-waiting-or-anomaly"]');
    const box = el.getBoundingClientRect();
    let visibleRight = box.right;
    for (let up = el.parentElement; up !== null; up = up.parentElement) {
      if (getComputedStyle(up).overflowX !== "visible") visibleRight = Math.min(visibleRight, up.getBoundingClientRect().right);
    }
    const range = document.createRange();
    range.selectNodeContents(el);
    const cs = getComputedStyle(el);
    return {
      cut: range.getBoundingClientRect().right > visibleRight + 1,
      ellipsized: cs.textOverflow === "ellipsis" && cs.overflowX !== "visible" && box.right <= visibleRight + 1,
    };
  })()`);
  return StatusCutSchema.parse(raw);
}

const MachineFitSchema = z.object({ shown: z.number(), full: z.number(), freeOnLine: z.number() });

/** 电脑名看得见多宽、该有多宽、它所在那一行右边还空多少。 */
async function readMachineFit(page: Page): Promise<z.infer<typeof MachineFitSchema>> {
  const raw: unknown = await page.evaluate(`(() => {
    const meta = document.querySelector('[data-testid="conversation-view"] header [data-testid="conversation-header-meta"]');
    const name = meta.querySelector('[data-testid="conversation-header-machine"]');
    const box = name.getBoundingClientRect();
    let right = box.right;
    for (const el of meta.querySelectorAll("span, svg")) {
      const r = el.getBoundingClientRect();
      if (el.children.length === 0 && r.width > 0 && Math.abs(r.top + r.height / 2 - (box.top + box.height / 2)) < 7) right = Math.max(right, r.right);
    }
    return { shown: name.clientWidth, full: name.scrollWidth, freeOnLine: meta.getBoundingClientRect().right - right };
  })()`);
  return MachineFitSchema.parse(raw);
}

/** 省略号只在真放不下时出现：名字被省略时，那一行右边不该还空着一截。 */
const MAX_FREE_WHEN_CLIPPED_PX = 8;

// 永远成立（决定第 180 条）：电脑名几个字、窗口多宽都一样——「·」两边一样宽；行里还有空就不省略电脑名。
// 一个宽度一条：每条自己开后台，机器忙时也不超时。
it.each([
  [320, true],
  [430, true],
  [900, true],
  [1280, false],
] as const)("#1611 打回二 %d 宽：任意长短、宽窄的电脑名和角色名分隔点两边一样宽，行里还空着时不省略电脑名", async (width, touch) => {
  await withScene(async ({ open, showModelEverywhere }) => {
    const page = await open({ width, height: 800 }, "zh-CN", touch);
    await showModelEverywhere(page);
    const found: string[] = [];
    for (const id of [IDS.shortRemote, IDS.midRemote, IDS.narrowRemote, IDS.remote]) {
      await openConversation(page, id, touch);
      const layout = await waitForSubtitleModel(page, id, `${String(width)} ${id}`);
      found.push(...layout.problems.map((p) => `${id}：${p}`));
      const fit = await readMachineFit(page);
      if (fit.full > fit.shown + 1 && fit.freeOnLine > MAX_FREE_WHEN_CLIPPED_PX) {
        found.push(`${id}：电脑名省略成 ${String(fit.shown)}/${String(fit.full)}px，同一行还空 ${fit.freeOnLine.toFixed(0)}px`);
      }
    }
    expect(found).toEqual([]);
  });
});

// 短状态是这一行里最要紧的字：长电脑名、长角色名先缩，不能把它切掉。
it.each([
  { scene: "停住", id: IDS.remoteStalled, text: t("zh-CN", "board.anomaly_stalled", { duration: "1 小时 57 分钟" }) },
  { scene: "长角色名、额度已满", id: IDS.remoteQuota, text: t("zh-CN", "board.anomaly_quota_exhausted") },
])("#1611 打回二 电脑 1024 宽 别的电脑$scene：长名字先缩短，状态整句看得见", async ({ id, text }) => {
  await withScene(async ({ open, showModelEverywhere }) => {
    const page = await open({ width: 1024, height: 800 }, "zh-CN", false);
    await showModelEverywhere(page);
    await openConversation(page, id, false);
    await waitForSubtitleModel(page, id, `电脑 1024 ${id}`);
    expect(await page.getByTestId("conversation-header-waiting-or-anomaly").innerText()).toBe(text);
    expect((await readStatusCut(page)).cut, "状态被切掉了").toBe(false);
  });
});
