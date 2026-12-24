// 误报台账与 watchdog.status / feedback / stats 的验收夹具：真后台 startServer（临时数据目录、可写本机 [limits]）
// + 主干现有的内存假 herdr-core（SceneCore，两个 AI 终端，后台时钟由 scene.clock.nowMs 拨）。
// 接口一律按统一契约 contract.watchdog.<名字> 上登记的 method / path 经 HTTP 调，不绑内部模块。
//
// 对外约定（写代码的工人照此对齐）：
//   status   无入参 → { running, lastScanAt: ISO | null, monitoredTerminalCount, stallMinutes }
//   feedback { terminalId, verdict: "true_stuck" | "false_positive", reasonKind?, note? } → { id, recordedAt: ISO（后台时钟）}
//            terminalId 只要格式合法就收：意外退出的终端回报时已经不在了，也要记下。
//   stats    { windowDays?（默认 7）} → { windowDays, totalCount, trueStuckCount, falsePositiveCount, falsePositiveRate（0..1）,
//            byReason: { [reasonKind]: { totalCount, trueStuckCount, falsePositiveCount } } }
//   命令：orca watchdog status | feedback --terminal-id … --verdict … [--reason-kind …] [--note …] | stats [--window-days N]，打印同样的 JSON。
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contract, parseJson } from "@orca-board/contract";
import { expect } from "vitest";
import { z } from "zod";
import { api, type ApiResult } from "../device-pairing-test-fixture.ts";
import { startServer, type RunningServer } from "../index.ts";
import { SceneCore, field, terminal } from "../service/board-activity-1124-test-fixture.ts";

const cleanups: (() => void | Promise<void>)[] = [];

export async function stopWatchdogRigs(): Promise<void> {
  while (cleanups.length > 0) await cleanups.pop()?.();
}

export interface WatchdogRig {
  readonly server: RunningServer;
  readonly scene: SceneCore;
  /** 全部数据都在这个临时目录下；传回 bootWatchdog 就是「同一数据目录再起一个后台」。 */
  readonly root: string;
  readonly stop: () => Promise<void>;
}

function newRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-watchdog-")));
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }); });
  return root;
}

/** 回停后台的函数：叫几次都只停一次，测试没叫的由 stopWatchdogRigs 停。 */
function stopAtCleanup(server: RunningServer): () => Promise<void> {
  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    await server.stop();
  };
  cleanups.push(stop);
  return stop;
}

export async function bootWatchdog(options: { readonly root?: string; readonly toml?: string } = {}): Promise<WatchdogRig> {
  const root = options.root ?? newRoot();
  const orcaHome = join(root, "orca-home");
  mkdirSync(join(orcaHome, "config"), { recursive: true });
  if (options.toml !== undefined) writeFileSync(join(orcaHome, "config", "orchestration.toml"), options.toml, "utf8");
  const scene = new SceneCore([terminal("t1"), terminal("t2")]);
  const server = await startServer({
    configOptions: {
      env: { ORCA_HOME: orcaHome, ORCA_PORT: "0", XDG_RUNTIME_DIR: join(root, "xdg-run"), XDG_DATA_HOME: join(root, "xdg-data") },
      homeDir: join(root, "home"),
    },
    boardDistDir: "", now: () => new Date(scene.clock.nowMs), herdrClient: scene.client, herdrDispatch: scene.base.dispatch,
    sessionLocator: { locate: () => Promise.resolve({ kind: "empty" }) },
  });
  return { server, scene, root, stop: stopAtCleanup(server) };
}

export type WatchdogProcedure = "status" | "feedback" | "stats";
export type WatchdogInput = Readonly<Record<string, string | number>>;

const RouteSchema = z.looseObject({ method: z.enum(["GET", "POST"]), path: z.string().startsWith("/") });

/** 按契约登记的 method / path 调；GET 的入参放查询串，POST 放请求体。`token` 为 null 时不带凭证。 */
export function callWatchdog(
  server: RunningServer, name: WatchdogProcedure, input: WatchdogInput = {}, token: string | null = server.ownerToken,
): Promise<ApiResult> {
  const route = RouteSchema.safeParse(field(field(field(field(contract, "watchdog"), name), "~orpc"), "route"));
  if (!route.success) throw new Error(`unified contract has no contract.watchdog.${name} yet (needs a GET/POST route with a path)`);
  const { method, path } = route.data;
  const auth = token !== null ? { token } : {};
  if (method === "POST") return api(server, method, path, { ...auth, body: input });
  const query = new URLSearchParams(Object.entries(input).map(([key, value]): [string, string] => [key, String(value)])).toString();
  return api(server, method, query === "" ? path : `${path}?${query}`, auth);
}

const StatusSchema = z.looseObject({
  running: z.boolean(), lastScanAt: z.string().nullable(), monitoredTerminalCount: z.number().int().nonnegative(), stallMinutes: z.number().int(),
});
const FeedbackSchema = z.looseObject({ id: z.string().min(1), recordedAt: z.string() });
const CountsSchema = z.looseObject({ totalCount: z.number().int(), trueStuckCount: z.number().int(), falsePositiveCount: z.number().int() });
const StatsSchema = CountsSchema.extend({ windowDays: z.number().int(), falsePositiveRate: z.number(), byReason: z.record(z.string(), CountsSchema) });

export type StatusOutput = z.infer<typeof StatusSchema>;
export type FeedbackOutput = z.infer<typeof FeedbackSchema>;
export type StatsOutput = z.infer<typeof StatsSchema>;
export const parseStatus = (text: string): StatusOutput => parseJson(text, StatusSchema);
export const parseFeedback = (text: string): FeedbackOutput => parseJson(text, FeedbackSchema);
export const parseStats = (text: string): StatsOutput => parseJson(text, StatsSchema);

function okText(res: ApiResult, what: string): string {
  expect(res.status, `${what}: ${res.text.slice(0, 400)}`).toBe(200);
  return res.text;
}

export async function getStatus(rig: WatchdogRig): Promise<StatusOutput> {
  return parseStatus(okText(await callWatchdog(rig.server, "status"), "watchdog.status"));
}

export async function sendFeedback(rig: WatchdogRig, input: WatchdogInput): Promise<FeedbackOutput> {
  return parseFeedback(okText(await callWatchdog(rig.server, "feedback", input), "watchdog.feedback"));
}

export async function getStats(rig: WatchdogRig, input: WatchdogInput = {}): Promise<StatsOutput> {
  return parseStats(okText(await callWatchdog(rig.server, "stats", input), "watchdog.stats"));
}
