// 验收测试：#1029（#1013 子单 2）第 1、2 条——巡检检测：负责人卡住、三信号认出额度用完。
// 纯内存：花名册、终端列表、并发名额、屏幕文字、额度数据都是手搭的假数据，时钟用注入的 nowMs；不起子进程、不联网。
//
// 待实现（apps/server/src/service/work-group-supervisor-detectors.ts）的公开契约（见 #1029 评论）：
//   detectStalledLeads({ rosters, terminals, slots?, completedGroupIds?, limits: { stallMinutes }, nowMs })
//     → readonly { kind: "lead_stalled", dedupeKey: "stall:<groupId>:<leadAddress>:<statusMs>", groupId, leadAddress,
//                  leadName, idleMinutes, statusMs, summary }[]
//   matchQuotaErrorText(text) → string | null
//   detectLeadQuotaExhaustion({ lead, terminals, readScreen?, quotaOutput?, resolvedAccountAlias? })
//     → Promise<{ exhausted: boolean; source: "terminal_status" | "screen_prompt" | "quota_data" | null; reason: string | null }>
//
// 契约没写死、这里按宽松方式喂数据的地方（实现任选一种写法都能过）：
//   - 花名册 leadTerminalId 直接等于负责人终端 address；成员的 terminalId 与 address 相同。
//   - completedGroupIds 传「带 has() 的数组」：当 Set 用（has）或当数组用（includes / for…of）都行。
//   - slots 传并发名额列表（同 listSlots 的 slots[] / orca-slots 文档的 scopes[]：{ scope, limit, holders: [{ holder }], queue }），
//     占名额的是本组成员终端。
//   - readScreen 不管收什么参数都回负责人最近的屏幕：返回值既能当字符串用，也带 text 字段（同 HerdrReadResult）。
//   - 额度数据用 ListQuotaOutput；账号短名 shortName 就是终端标签 orca.account，同时也传 resolvedAccountAlias。
import type { ListQuotaOutput, WorkGroupRosterDoc } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import type { HerdrStatus, HerdrTerminal } from "../adapters/herdr-types.ts";

// ───────── 按约定对齐：只改这一节 ─────────
const MODULE_PATH = "./work-group-supervisor-detectors.ts";
async function exported(name: string): Promise<(...args: unknown[]) => Promise<unknown>> {
  const mod: unknown = await import(MODULE_PATH);
  const fn: unknown = typeof mod === "object" && mod !== null ? Reflect.get(mod, name) : undefined;
  if (typeof fn !== "function") throw new Error(`#1029 待实现：${MODULE_PATH} 没有导出函数 ${name}`);
  return (...args) => Promise.resolve<unknown>(Reflect.apply(fn, undefined, args));
}
// ─────────────────────────────────────────

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const MIN = 60_000;
const ISO = new Date(NOW).toISOString();
const GROUP = "wg-1029-stal01";
const LEAD = "t-lead";
const CHILD = "t-child";
const GEMINI_WORKER = "t-gem";
const ACCOUNT = "claude-a";
const StallEventsSchema = z.array(z.object({
  kind: z.string(), dedupeKey: z.string(), groupId: z.string(), leadAddress: z.string(), idleMinutes: z.number(), statusMs: z.number(),
}));

function terminal(address: string, patch: Partial<HerdrTerminal>): HerdrTerminal {
  return {
    address, name: address, parent: null, labels: { group: GROUP }, argv: ["claude"], cwd: "/work/fake-repo",
    state: "live", created_ms: NOW - 120 * MIN, title: "", turn: 3, reported: true,
    status: { state: "idle", app: "claude-code" }, status_ms: NOW - 60 * MIN, ...patch,
  };
}

function lead(state: HerdrStatus["state"], idleMinutes: number, msg?: string): HerdrTerminal {
  return terminal(LEAD, {
    labels: { group: GROUP, "orca.role": "lead", "orca.name": "lead-1029", "orca.account": ACCOUNT },
    status: { state, app: "claude-code", ...(msg !== undefined ? { msg } : {}) },
    status_ms: NOW - idleMinutes * MIN,
  });
}

function child(address: string, state: HerdrStatus["state"]): HerdrTerminal {
  return terminal(address, { parent: LEAD, labels: { group: GROUP, "orca.role": "worker" }, status: { state, app: "claude-code" } });
}

function roster(): WorkGroupRosterDoc {
  return {
    groupId: GROUP, projectId: "repo:abcdef0123456789", issueNumber: 1029, issueQueue: [], completedIssues: [], leadTerminalId: LEAD,
    configVersion: "a".repeat(64), createdAt: new Date(NOW - 120 * MIN).toISOString(), worktrees: [],
    scratchDirs: [], pendingCleanupDirs: [], isolatedSessions: [],
    members: [CHILD, GEMINI_WORKER].map((address) => ({ terminalId: address, address, role: "worker", deliveredReportSeq: 0 })),
  };
}

function idCollection(ids: readonly string[]): string[] & { has: (id: string) => boolean } {
  return Object.assign([...ids], { has: (id: string) => ids.includes(id) });
}

function geminiSlot(holder: string): unknown {
  return { scope: "resource:hub-core-id:gemini_app", limit: 1, holders: [{ holder, offlineOccupied: false }], queue: [] };
}

interface StallScene {
  readonly lead?: HerdrTerminal;
  readonly children?: readonly HerdrTerminal[];
  readonly slots?: readonly unknown[];
  readonly completed?: readonly string[];
  readonly nowMs?: number;
}

async function stalls(scene: StallScene = {}): Promise<z.infer<typeof StallEventsSchema>> {
  const detect = await exported("detectStalledLeads");
  const out = await detect({
    rosters: [roster()],
    terminals: [scene.lead ?? lead("done", 25), ...(scene.children ?? [child(CHILD, "idle"), child(GEMINI_WORKER, "done")])],
    slots: scene.slots ?? [],
    completedGroupIds: idCollection(scene.completed ?? []),
    limits: { stallMinutes: 20 },
    nowMs: scene.nowMs ?? NOW,
  });
  return StallEventsSchema.parse(out);
}

it("#1029 标准1：负责人 done、没有工作中的子终端、没占 gemini_app 名额、停顿超过 stallMinutes 时检出 1 条卡住事件", async () => {
  const statusMs = NOW - 25 * MIN;
  const events = await stalls();
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    kind: "lead_stalled", groupId: GROUP, leadAddress: LEAD, statusMs, idleMinutes: 25,
    dedupeKey: `stall:${GROUP}:${LEAD}:${String(statusMs)}`,
  });
});

it("#1029 标准1：有工作中的子终端时不报", async () => {
  expect(await stalls({ children: [child(CHILD, "working"), child(GEMINI_WORKER, "idle")] })).toEqual([]);
});

it("#1029 标准1：本组成员占着 gemini_app 名额时不报；名额被别的组占着不算本组", async () => {
  expect(await stalls({ slots: [geminiSlot(GEMINI_WORKER)] })).toEqual([]);
  expect(await stalls({ slots: [geminiSlot("t-other-group")] })).toHaveLength(1);
});

it("#1029 标准1：停顿未到 stallMinutes 时不报", async () => {
  expect(await stalls({ lead: lead("done", 19) })).toEqual([]);
});

it("#1029 标准1：负责人已上报 done 的工作组不报", async () => {
  expect(await stalls({ completed: [GROUP] })).toEqual([]);
});

it("#1029 标准1：同一 status_ms 连续多次检测，去重键保持一致；换了 status_ms 才算新的一次停顿", async () => {
  const keys = new Set<string>();
  for (const nowMs of [NOW, NOW + MIN, NOW + 5 * MIN]) {
    const events = await stalls({ nowMs });
    expect(events).toHaveLength(1);
    for (const event of events) keys.add(event.dedupeKey);
  }
  expect([...keys]).toEqual([`stall:${GROUP}:${LEAD}:${String(NOW - 25 * MIN)}`]);
  const later = await stalls({ lead: lead("done", 21), nowMs: NOW + 5 * MIN });
  expect(later.map((event) => event.dedupeKey)).toEqual([`stall:${GROUP}:${LEAD}:${String(NOW - 21 * MIN)}`]);
});

const NORMAL_SCREEN = ["> 继续审 PR", "⏺ 已推送修复，等 CI", "", "> "].join("\n");
const QUOTA_PROMPT_SCREEN = [
  "> 继续审 PR",
  "  ⎿  Stopped.",
  "╭──────────────────────────────────────╮",
  "│ What would you like to do?           │",
  "│ ❯ 1. Wait until quota resets         │",
  "│   2. Stop and wait for instructions  │",
  "╰──────────────────────────────────────╯",
].join("\n");

function screenReader(text: string): { readonly calls: unknown[][]; readonly read: (...args: unknown[]) => Promise<unknown> } {
  const calls: unknown[][] = [];
  const read = (...args: unknown[]): Promise<unknown> => {
    calls.push(args);
    return Promise.resolve(Object.assign(new String(text), { text, complete: true, how: "screen", why: null }));
  };
  return { calls, read };
}

function quotaOutput(usage: { readonly fiveHour: number; readonly sevenDay: number }): ListQuotaOutput {
  const measured = (usedPct: number) => ({ status: "measured" as const, usedPct, resetsAt: null });
  return {
    fetchedAt: ISO, cacheTtlSeconds: 300, nextManualRefreshAt: null,
    providers: [{
      provider: "claude_code", status: "ok", unavailableReason: null, dataUpdatedAt: ISO,
      accounts: [{
        accountId: "41", slotNumber: 41, shortName: ACCOUNT, active: true, disabled: false, planLabel: "Max",
        fiveHour: measured(usage.fiveHour), sevenDay: measured(usage.sevenDay), extraPools: [],
        status: "ok", unavailableReason: null, dataUpdatedAt: ISO, lastKnownAt: ISO, retryAt: null,
      }],
    }],
  };
}

interface QuotaScene {
  readonly lead: HerdrTerminal;
  readonly screen?: string;
  readonly children?: readonly HerdrTerminal[];
  readonly quota?: ListQuotaOutput;
}

async function quotaVerdict(scene: QuotaScene): Promise<{ readonly verdict: unknown; readonly screenCalls: number }> {
  const detect = await exported("detectLeadQuotaExhaustion");
  const reader = screenReader(scene.screen ?? NORMAL_SCREEN);
  const verdict = await detect({
    lead: scene.lead,
    terminals: [scene.lead, ...(scene.children ?? [child(CHILD, "idle")])],
    readScreen: reader.read,
    ...(scene.quota !== undefined ? { quotaOutput: scene.quota, resolvedAccountAlias: ACCOUNT } : {}),
  });
  return { verdict, screenCalls: reader.calls.length };
}

it.each([
  "Claude usage limit reached. Your limit will reset at 5pm.",
  "Quota limit reached for this model",
  "QUOTA REACHED",
  "Individual quota exhausted for today",
  "You've hit your 5-hour limit",
  "You've hit your limit · resets 3am",
])("#1029 标准2：终端 error 且带额度文案时认出额度用完（信号 1：%s）", async (msg) => {
  const match = await exported("matchQuotaErrorText");
  expect(await match(msg)).toEqual(expect.any(String));
  const { verdict } = await quotaVerdict({ lead: lead("error", 1, msg) });
  expect(verdict).toMatchObject({ exhausted: true, source: "terminal_status" });
});

it.each(["done", "blocked"] as const)("#1029 标准2：终端 %s、屏幕停在 Wait until quota resets 选择框时认出额度用完（信号 2）", async (state) => {
  const { verdict, screenCalls } = await quotaVerdict({ lead: lead(state, 3), screen: QUOTA_PROMPT_SCREEN });
  expect(verdict).toMatchObject({ exhausted: true, source: "screen_prompt" });
  expect(screenCalls).toBeGreaterThan(0);
});

it.each([
  { window: "5 小时", usage: { fiveHour: 100, sevenDay: 40 } },
  { window: "7 天", usage: { fiveHour: 30, sevenDay: 100 } },
])("#1029 标准2：额度数据 $window 用量满额、负责人停下且手下没人在干时认出额度用完（信号 3）", async ({ usage }) => {
  const { verdict } = await quotaVerdict({ lead: lead("done", 3), quota: quotaOutput(usage) });
  expect(verdict).toMatchObject({ exhausted: true, source: "quota_data" });
});

it("#1029 标准2：额度数据到 100% 但手下还有人在干、或用量没到 100% 时，不按额度数据判用完", async () => {
  const busy = await quotaVerdict({ lead: lead("done", 3), quota: quotaOutput({ fiveHour: 100, sevenDay: 50 }), children: [child(CHILD, "working")] });
  expect(busy.verdict).toMatchObject({ exhausted: false });
  const notFull = await quotaVerdict({ lead: lead("done", 3), quota: quotaOutput({ fiveHour: 99, sevenDay: 50 }) });
  expect(notFull.verdict).toMatchObject({ exhausted: false });
});

it.each([
  "TypeError: Cannot read properties of undefined (reading 'map')",
  "API Error: 500 Internal server error",
  "Request timed out (ECONNRESET)",
])("#1029 标准2：普通非额度错误不误判（%s）", async (msg) => {
  const match = await exported("matchQuotaErrorText");
  expect(await match(msg)).toBeNull();
  const errorScreen = `${NORMAL_SCREEN}\n⏺ ${msg}\n> `;
  const { verdict } = await quotaVerdict({ lead: lead("error", 2, msg), screen: errorScreen, quota: quotaOutput({ fiveHour: 35, sevenDay: 20 }) });
  expect(verdict).toMatchObject({ exhausted: false, source: null });
});
