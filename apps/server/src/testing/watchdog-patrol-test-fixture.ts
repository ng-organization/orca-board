// 后台巡检第一步的验收夹具：复用 watchdog-1168-test-fixture 的真后台与假 herdr-core，
// 额外接上假手机推送收件箱（alerts.pushFetch）和终端消息拦截，用来核对：
// 1. 哪些 AI 归谁管、该叫醒上级还是推手机还是不动；
// 2. 第一步不做自动换号重起、不自动确认信任框；
// 3. 父链只认 AI、跳过只跑 bash 的底座；
// 4. 现任对接识别（含 project / orca.project、orca.replaces 换人过渡、认不出与分不清）；
// 5. SessionEnd 收尾事件区分自己关掉和意外退出；
// 6. 同一件事只叫/推一次，后台重启后不漏推。
//
// ── 本轮在测试里暂定的新约定（实现时可沿用或调整，见报告）────────────────────────────────
// - 脚本起的终端记号：labels["orca.scripted"] = "1"
// - 对接后台命令满一小时再等时间：[limits] liaison_wait_minutes（默认 20）
// - 收尾钩子入口：POST /api/watchdog/session-end，body: { terminalId, reason }
//   reason: "prompt_input_exit" | "logout" | "clear" | "resume" | "other"
// ─────────────────────────────────────────────────────────────────────────────────────────────
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  API_PREFIX, CONTRACT_VERSION, CONTRACT_VERSION_HEADER, GetWatchdogStatusOutputSchema,
  ProjectIdSchema, SubscribePushOutputSchema, parseJson, workGroupRosterDocName,
  type GetWatchdogStatusOutput,
} from "@orca-board/contract";
import { expect, vi } from "vitest";
import { z } from "zod";
import type { HerdrClientHandlers, HerdrMachineView, HerdrRunParams, HerdrTerminal } from "../adapters/herdr-types.ts";
import { deviceApi, pairNamedDevice } from "../device-revoke-test-fixture.ts";
import { loadServerConfig, type RunningServer } from "../index.ts";
import type { StartServerAlertsOptions } from "../service/alerts-service.ts";
import { terminal } from "../service/board-activity-1124-test-fixture.ts";
import {
  createPushInbox, createSubscription, openPush, subscribeBody, type FakeSubscription, type PushInbox, type PushPayload,
} from "./alerts-push-inbox-test-fixture.ts";
import {
  MIN, NOW, agyAt, bootWatchdog, claudeAt, herdrStatus, stopWatchdogScenes, type WatchdogRig, type WatchdogScene,
} from "./watchdog-1168-test-fixture.ts";

export { MIN, NOW, agyAt, claudeAt, herdrStatus, stopWatchdogScenes };

/** 假脚本记号标签：主干尚未定义，先在此暂定。 */
const SCRIPTED_LABEL = "orca.scripted";
export const PROJECT_ID = ProjectIdSchema.parse("repo:0123456789abcdef");
const FAST_ALERT_RULES = {
  holdMs: { waiting: 20, error: 20, new_reply: 20 },
  mergeWindowMs: 25,
  workingResetMs: 1,
} as const;
const PATROL_SETTLE = { timeout: 2_500, interval: 20 } as const;
const RosterIndexSchema = z.object({ groups: z.array(z.string()).default([]) });

/** 只跑 bash 的底座终端（不是 AI，父链往上找时必须跳过）。 */
export function baseShellAt(address: string, patch: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return terminal(address, {
    argv: ["bash"],
    status: null,
    reported: false,
    pid: null,
    labels: { "orca.role": "base", "orca.name": `base-${address}`, ...patch.labels },
    ...patch,
  });
}

/** 带脚本记号的终端。 */
export function scriptedAt(address: string, patch: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return claudeAt(address, {
    ...patch,
    labels: { [SCRIPTED_LABEL]: "1", ...patch.labels },
  });
}

/** 现任对接终端。projectKey 支持 "project"（脚本起的）或 "orca.project"（产品起的）。 */
export function liaisonAt(
  address: string,
  options: {
    readonly projectKey?: "project" | "orca.project";
    readonly project?: string;
    readonly scripted?: boolean;
    readonly replaces?: string;
    readonly role?: string;
    readonly status?: HerdrTerminal["status"];
    readonly statusMs?: number;
    readonly labels?: Record<string, string>;
  } = {},
): HerdrTerminal {
  const projectKey = options.projectKey ?? "orca.project";
  const project = options.project ?? "orca-demo";
  return claudeAt(address, {
    status: options.status ?? herdrStatus("working", "claude-code", { msg: "Monitoring" }),
    status_ms: options.statusMs ?? NOW - 30 * MIN,
    labels: {
      "orca.role": options.role ?? "liaison",
      "orca.name": `liaison-${address}`,
      [projectKey]: project,
      ...(options.scripted === true ? { [SCRIPTED_LABEL]: "1" } : {}),
      ...(options.replaces !== undefined ? { "orca.replaces": options.replaces } : {}),
      ...options.labels,
    },
  });
}

/** 在假 herdr-core 的共享文档里写入工作组花名册，代表「产品登记」。 */
export function writeProductRoster(
  scene: WatchdogScene,
  groupId: string,
  leadAddress: string,
  members: readonly { readonly terminalId: string; readonly address: string; readonly role: string }[] = [],
): void {
  const parsed = RosterIndexSchema.safeParse(scene.core.base.readDoc("owg-index").value);
  const groups = [...new Set([...(parsed.success ? parsed.data.groups : []), groupId])];
  scene.core.base.writeDocDirect("owg-index", { groups });
  scene.core.base.writeDocDirect(workGroupRosterDocName(groupId), {
    groupId,
    projectId: PROJECT_ID,
    issueNumber: 1,
    issueQueue: [1],
    completedIssues: [],
    leadTerminalId: leadAddress,
    configVersion: "a".repeat(64),
    createdAt: new Date(NOW - 60 * MIN).toISOString(),
    members: members.map((m) => ({
      terminalId: m.terminalId,
      address: m.address,
      role: m.role,
      deliveredReportSeq: 0,
      aiProgram: "claude",
      model: "claude-sonnet-5-5",
    })),
    worktrees: [],
    scratchDirs: [],
    pendingCleanupDirs: [],
    isolatedSessions: [],
  });
}

interface SentMessage {
  readonly address: string;
  readonly text: string;
}

interface BootPatrolRigOptions {
  readonly terminals: readonly HerdrTerminal[];
  readonly screens?: Readonly<Record<string, string>>;
  readonly machines?: readonly HerdrMachineView[];
  readonly toml?: string;
  readonly serverToml?: string;
  readonly root?: string;
  readonly alerts?: Partial<StartServerAlertsOptions>;
  readonly onRunTerminal?: (params: HerdrRunParams) => HerdrTerminal;
  readonly prepareScene?: (scene: WatchdogScene, root: string) => void;
  readonly subscribeMobile?: boolean;
}

function installPatrolSceneHooks(params: {
  readonly scene: WatchdogScene;
  readonly options: BootPatrolRigOptions;
  readonly sent: SentMessage[];
}): { readonly clearStatus: (address: string, foreground?: HerdrTerminal["foreground"]) => Promise<void> } {
  const { scene, options, sent } = params;
  const machines = options.machines ?? [];
  const statusOverrides = new Map<string, { readonly status: null; readonly foreground: HerdrTerminal["foreground"] }>();
  let liveHandlers: HerdrClientHandlers | null = null;
  let clearSeq = 50_000;
  const origStart = scene.client.start.bind(scene.client);
  const origList = scene.client.listTerminals.bind(scene.client);
  const applyOverrides = (items: readonly HerdrTerminal[]): HerdrTerminal[] =>
    items.map((item) => {
      const ov = statusOverrides.get(item.address);
      return ov === undefined ? item : { ...item, status: ov.status, foreground: ov.foreground, status_ms: scene.core.clock.nowMs };
    });
  scene.client.start = (handlers) => {
    liveHandlers = handlers;
    return origStart({
      ...handlers,
      onSnapshot: (snap) => handlers.onSnapshot({ ...snap, terminals: applyOverrides(snap.terminals), machines }),
    });
  };
  scene.client.listTerminals = async (all) => {
    const res = await origList(all);
    return { ...res, terminals: applyOverrides(res.terminals), machines: [...machines] };
  };
  scene.client.listMachines = () => Promise.resolve([...machines]);
  const origSend = scene.dispatch.sendToTerminal.bind(scene.dispatch);
  scene.dispatch.sendToTerminal = (sendParams) => {
    sent.push({ address: sendParams.terminal.replace(/^m1:/u, ""), text: sendParams.text });
    return origSend(sendParams);
  };
  if (options.onRunTerminal !== undefined) {
    const handler = options.onRunTerminal;
    scene.dispatch.runTerminal = (runParams) => Promise.resolve(handler(runParams));
  }
  return {
    clearStatus: async (address, foreground = null) => {
      statusOverrides.set(address, { status: null, foreground });
      clearSeq += 1;
      await liveHandlers?.onEvent({
        seq: clearSeq,
        type: "status",
        terminal: address,
        data: { status: null, reported: true, status_ms: scene.core.clock.nowMs },
      });
    },
  };
}

export interface PatrolRig extends WatchdogRig {
  readonly inbox: PushInbox;
  readonly sent: readonly SentMessage[];
  readonly sentTo: (address: string) => readonly string[];
  readonly actionsOn: (address: string) => readonly string[];
  readonly readPushes: () => readonly PushPayload[];
  readonly advanceMinutes: (minutes: number) => void;
  readonly clearStatus: (address: string, foreground?: HerdrTerminal["foreground"]) => Promise<void>;
  readonly sub: FakeSubscription;
}

const rigScenes = new WeakMap<RunningServer, WatchdogScene>();

/** 启动带假推送收件箱和消息记录的巡检测试后台，并自动配对一台手机订阅推送。 */
export async function bootPatrolRig(options: BootPatrolRigOptions): Promise<PatrolRig> {
  const inbox = createPushInbox();
  const sent: SentMessage[] = [];
  let clearStatusFn: (address: string, foreground?: HerdrTerminal["foreground"]) => Promise<void> = () => Promise.resolve();
  const rig = await bootWatchdog({
    terminals: options.terminals,
    ...(options.screens !== undefined ? { screens: options.screens } : {}),
    ...(options.toml !== undefined ? { toml: options.toml } : {}),
    ...(options.root !== undefined ? { root: options.root } : {}),
    prepare: (scene, configOptions) => {
      const rootDir = join(configOptions.homeDir, "..");
      if (options.serverToml !== undefined) {
        const cfg = loadServerConfig(configOptions);
        writeFileSync(cfg.paths.configFile, `${options.serverToml}\n`, "utf8");
      }
      options.prepareScene?.(scene, rootDir);
      clearStatusFn = installPatrolSceneHooks({ scene, options, sent }).clearStatus;
      return Promise.resolve({
        alerts: { pushFetch: inbox.fetch, rules: FAST_ALERT_RULES, ...options.alerts },
      });
    },
  });

  const sub = createSubscription("web.push.apple.com", "patrol-phone");
  if (options.subscribeMobile !== false) {
    const clock = {
      now: () => new Date(rig.scene.core.clock.nowMs),
      advance: (ms: number) => { rig.scene.core.clock.nowMs += ms; },
      offsetIso: (ms: number) => new Date(rig.scene.core.clock.nowMs + ms).toISOString(),
    };
    const paired = await pairNamedDevice(rig.server, clock, "Patrol Phone");
    const res = await deviceApi(rig.server, "POST", "/alerts/push/subscribe", {
      token: paired.token,
      body: subscribeBody(sub, "mobile"),
    });
    expect(res.status, `subscribe mobile push: ${res.text}`).toBe(200);
    parseJson(res.text, SubscribePushOutputSchema);
  }

  rigScenes.set(rig.server, rig.scene);
  return {
    ...rig,
    inbox,
    sent,
    sentTo: (address) => sent.filter((item) => item.address === address).map((item) => item.text),
    actionsOn: (address) => rig.scene.actionsOn(address),
    readPushes: () => inbox.to(sub.endpoint).map((req) => openPush(req, sub).payload),
    advanceMinutes: (minutes) => { rig.scene.core.clock.nowMs += minutes * MIN; },
    clearStatus: (address, foreground) => clearStatusFn(address, foreground),
    sub,
  };
}

/** 是否有自动点击/按键/重起/关停等「第一步禁止动手」的动作。 */
export function hasForbiddenStepOneAction(actions: readonly string[]): boolean {
  return actions.some((kind) => kind === "keys" || kind === "slash" || kind === "kill" || kind === "run");
}

/** 等待满足某个条件（用于异步巡检和合并窗口）。 */
export async function waitUntil(fn: () => void, what: string): Promise<void> {
  await vi.waitFor(() => {
    try {
      fn();
    } catch (err: unknown) {
      throw new Error(`${what}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
  }, PATROL_SETTLE);
}

export async function readPatrolStatus(server: RunningServer): Promise<GetWatchdogStatusOutput> {
  const res = await deviceApi(server, "GET", "/watchdog/status", { token: server.ownerToken });
  expect(res.status, `GET /watchdog/status: ${res.text}`).toBe(200);
  return parseJson(res.text, GetWatchdogStatusOutputSchema);
}

/** 等至少再跑完一轮后台巡检（按 lastScanAt 变化判断，不用固定 sleep）。 */
export async function waitNextPatrolRound(server: RunningServer): Promise<void> {
  const before = (await readPatrolStatus(server)).lastScanAt;
  const scene = rigScenes.get(server);
  if (scene !== undefined) {
    scene.core.clock.nowMs += 1;
  }
  await vi.waitFor(async () => {
    const current = (await readPatrolStatus(server)).lastScanAt;
    if (current === null || current === before) {
      throw new Error(`waiting for next patrol round after ${String(before)}`);
    }
  }, PATROL_SETTLE);
}

/** 暂定的 SessionEnd 收尾钩子入口。 */
export async function postSessionEnd(
  server: RunningServer,
  terminalId: string,
  reason: "prompt_input_exit" | "logout" | "clear" | "resume" | "other",
  token = server.ownerToken,
): Promise<number> {
  const res = await fetch(`${server.baseUrl}${API_PREFIX}/watchdog/session-end`, {
    method: "POST",
    headers: {
      [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION,
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ terminalId, reason }),
  });
  return res.status;
}

/** 把推送载荷拼成可搜索的文本，方便断言原因和角色线索。 */
export function pushTexts(pushes: readonly PushPayload[]): string {
  return pushes.map((p) => `${p.title}\n${p.body}`).join("\n---\n");
}
