// #1030 验收夹具：真后台（startServer）+ 假 herdr-core（外包巡检层）+ 可控时钟，只经 HTTP 调用。
//
// 测试约定的接口形状（见 #1030 评论「接口与数据契约约定」）：
// - POST /work-groups/wait-all { timeoutSeconds?, groupIds?, includeMainAhead? }
//   → 200 { timedOut, reason: "notices" | "timeout" | "aborted", notices: SupervisorNotice[] }
//   SupervisorNotice = { kind, dedupeKey, time, summary, groupId?, terminal?, links, meta? }
//   kind ∈ report / lead_missing / lead_error / lead_stalled / quota_relaunched / quota_relaunch_failed / main_ahead
// - 只有交办人、liaison 或 can_spawn_children 的第一层角色能调；普通工人 403 FORBIDDEN。
// - 后台从 ORCA_HOME/config/orchestration.toml 读 [limits]、[main_ahead.<id>] 与 [[account_bindings]]。
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { updateOwnerQuoteCache } from "@orca-board/leak-scan";
import { z } from "zod";
import type { SessionLocatorPort } from "../adapters/conversation-types.ts";
import { api, type ApiResult } from "../device-pairing-test-fixture.ts";
import { startServer, type RunningServer } from "../index.ts";
import { createHarness, okJson } from "./work-groups-805-test-fixture.ts";
import { SupervisorCore, createFakeClock, type FakeClock } from "./work-groups-supervisor-core-test-fixture.ts";

export const STALL_MINUTES = 20;
export const RELAUNCH_GAP_MINUTES = 30;
/** 负责人原来用的账号短名与两个备选（都在主控机 m1 上，custom 适配器，不涉及真实账号编号）。 */
export const LEAD_ACCOUNT = "acct-alpha";
export const ALTERNATE_ACCOUNTS: readonly string[] = ["acct-bravo", "acct-charlie"];
/** 「安静期」：没有新提醒时 wait-all 等多久就回来。契约里 timeoutSeconds 是正数（同单组 wait，可带小数）。 */
const QUIET_SECONDS = 0.3;
/** 盖住一轮定时巡检的安静期（比 supervisor_interval_seconds = 1 略长）。 */
export const PATROL_QUIET_SECONDS = 1.1;
const MAX_DRAIN_ROUNDS = 6;
export const QUOTA_PROMPT = "You have reached your plan limit.\nWait until quota resets (in 4h 12m), or press Esc to cancel.";

const EMPTY_SESSIONS: SessionLocatorPort = { locate: () => Promise.resolve({ kind: "empty" }) };
const cleanups: (() => void | Promise<void>)[] = [];

export async function runSupervisorCleanups(): Promise<void> {
  while (cleanups.length > 0) await cleanups.pop()?.();
}

export interface MainAheadDirs {
  readonly repoDir: string;
  readonly deployedDir: string;
}

function bindingBlock(alias: string): string {
  return [
    "[[account_bindings]]", 'machine_id = "m1"', `account_alias = "${alias}"`, 'adapter = "custom"',
    'command = "acct-run"', `extra_args = ["--account", "${alias}"]`, "",
  ].join("\n");
}

/** 本机编排表覆写：[limits]、账号绑定，以及可选的 [main_ahead.demo]。 */
export function supervisorToml(mainAhead?: MainAheadDirs): string {
  const limits = [
    "[limits]", `stall_minutes = ${String(STALL_MINUTES)}`, `quota_relaunch_gap_minutes = ${String(RELAUNCH_GAP_MINUTES)}`,
    "supervisor_interval_seconds = 1", "",
  ].join("\n");
  const bindings = [LEAD_ACCOUNT, ...ALTERNATE_ACCOUNTS].map(bindingBlock).join("\n");
  const watch = mainAhead === undefined
    ? ""
    : ["[main_ahead.demo]", `repo_dir = ${JSON.stringify(mainAhead.repoDir)}`, `deployed_dir = ${JSON.stringify(mainAhead.deployedDir)}`, ""].join("\n");
  return [limits, bindings, watch].join("\n");
}

export interface SupervisorRig {
  readonly server: RunningServer;
  readonly core: SupervisorCore;
  readonly clock: FakeClock;
  readonly root: string;
}

/** 新的临时数据目录 + 假 core（主控机上已有负责人终端 m1:t1）+ 可控时钟，起真后台。 */
export async function bootSupervisor(toml: string = supervisorToml()): Promise<SupervisorRig> {
  const harness = await createHarness();
  const clock = createFakeClock();
  const core = new SupervisorCore(harness.core, clock);
  const home = join(harness.root, "orca-home");
  mkdirSync(join(home, "config"), { recursive: true });
  updateOwnerQuoteCache({ cacheDir: join(home, ".cache", "orca-board", "owner-quote"), roots: [] });
  writeFileSync(join(home, "config", "orchestration.toml"), toml, "utf8");
  const server = await startServer({
    configOptions: { env: { ORCA_HOME: home, ORCA_PORT: "0" }, homeDir: home },
    herdrClient: core.client, herdrDispatch: core.dispatch, sessionLocator: EMPTY_SESSIONS, boardDistDir: "", now: clock.now,
  });
  cleanups.push(() => server.stop());
  return { server, core, clock, root: harness.root };
}

const NoticeSchema = z.looseObject({
  kind: z.string(),
  dedupeKey: z.string().min(1),
  time: z.string(),
  summary: z.string().min(1),
  groupId: z.string().optional(),
  terminal: z.string().optional(),
  links: z.array(z.string()),
  meta: z.record(z.string(), z.unknown()).optional(),
});
export type Notice = z.infer<typeof NoticeSchema>;

const WaitAllSchema = z.looseObject({
  timedOut: z.boolean(),
  reason: z.enum(["notices", "timeout", "aborted"]),
  notices: z.array(NoticeSchema),
});
export type WaitAllOutput = z.infer<typeof WaitAllSchema>;

export function postWaitAll(server: RunningServer, body: Readonly<Record<string, unknown>>, token: string = server.ownerToken): Promise<ApiResult> {
  return api(server, "POST", "/work-groups/wait-all", { token, body });
}

/** 交办人调一次 wait-all（默认最多等一个安静期），校验 200 与出参形状。 */
export async function waitAll(server: RunningServer, body: Readonly<Record<string, unknown>> = {}): Promise<WaitAllOutput> {
  const res = await postWaitAll(server, { timeoutSeconds: QUIET_SECONDS, ...body });
  return WaitAllSchema.parse(okJson(res, "workGroups.waitAll"));
}

export function noticesOf(output: WaitAllOutput, kind: string): readonly Notice[] {
  return output.notices.filter((n) => n.kind === kind);
}

/**
 * 连着调 wait-all（每次最多等 `quietSeconds`），直到有一次等满超时才回来：此时后台进门又扫过一轮、并且安静了这么久，
 * 「不该发生的动作」（重复重起、重复提醒）若要发生已经发生。返回途中收到的全部提醒；一直安静不下来（刷屏）就报错。
 * 要盖住一轮定时巡检（supervisor_interval_seconds = 1）时传大于 1 的安静期。
 */
export async function drainWaitAll(server: RunningServer, quietSeconds: number = QUIET_SECONDS): Promise<readonly Notice[]> {
  const collected: Notice[] = [];
  for (let round = 0; round < MAX_DRAIN_ROUNDS; round += 1) {
    const output = await waitAll(server, { timeoutSeconds: quietSeconds });
    collected.push(...output.notices);
    if (output.timedOut) return collected;
  }
  throw new Error(`wait-all never went quiet after ${String(MAX_DRAIN_ROUNDS)} rounds: ${JSON.stringify(collected.map((n) => n.kind))}`);
}
