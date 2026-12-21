// #805 验收测试夹具：在假 herdr-core 上起真后台（startServer），全部经 HTTP 接口调用。
//
// 测试约定的接口形状（交办人凭证调用；看板与 AI 共用一套接口，见 ADR 0026 第 1 节）：
// - POST /work-groups                     { projectId, issueNumber, leadTerminalId }，返回里带组号与配置版本哈希
// - GET  /work-groups、GET /work-groups/{groupId}
// - POST /work-groups/{groupId}/report    { from: <成员终端编号>, seq: <正整数>, report: Done/Decide/StuckReportPayload }
// - POST /work-groups/{groupId}/wait      { timeoutSeconds }
// - POST /work-groups/{groupId}/disband   {}
// - POST /slots/acquire                   { scope, holder, limit? }（独占资源不传 limit 时上限为 1）
// - POST /slots/release                   { scope, holder, force? }
// - GET  /slots                           { slots: [{ scope, holders: [{ holder, offlineOccupied }], queue: [{ holder }] }] }
// 编排配置从隔离数据目录的 config/orchestration.toml 读（与 models.role 校验同一位置）。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPORT_KINDS, parseJson } from "@orca-board/contract";
import { loadOrchestrationConfig } from "@orca-board/host-runtime";
import { updateOwnerQuoteCache } from "@orca-board/leak-scan";
import { expect, vi } from "vitest";
import { z } from "zod";
import type { SessionLocatorPort } from "../adapters/conversation-types.ts";
import { api, type ApiResult } from "../device-pairing-test-fixture.ts";
import { startServer, type RunningServer, type StartServerOptions } from "../index.ts";
import { FakeWorkGroupCore, toAddress } from "./work-groups-805-core-test-fixture.ts";

export const PROJECT_ID = "repo:0123456789abcdef";
export const LEAD = "m1:t1";
const ISSUE = 123456;
const GROUP_PATTERN = /^wg-123456-[a-z0-9]{6}$/u;
export const SETTLE = { timeout: 3_000, interval: 20 } as const;

type JsonObject = Readonly<Record<string, unknown>>;
const EMPTY_SESSIONS: SessionLocatorPort = { locate: () => Promise.resolve({ kind: "empty" }) };
const cleanups: (() => void | Promise<void>)[] = [];
let homeCount = 0;

export async function runCleanups(): Promise<void> {
  while (cleanups.length > 0) await cleanups.pop()?.();
}

export interface Harness {
  readonly core: FakeWorkGroupCore;
  readonly root: string;
}

/** 一台新的假 herdr-core，主控机上已有负责人终端 m1:t1。 */
export async function createHarness(): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), "orca-wg-805-"));
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }); });
  const work = join(root, "work");
  mkdirSync(work);
  const core = new FakeWorkGroupCore(work);
  await core.addTerminal(LEAD);
  return { core, root };
}

export interface Booted {
  readonly server: RunningServer;
  /** 这次启动时 config/orchestration.toml 合并后的 LoadedOrchestrationConfig.version。 */
  readonly configVersion: string;
}

/**
 * 每次都用一个全新的数据目录（空 SQLite）起后台，状态只能从 herdr-core 重建。
 * `ports` 默认用 `h.core` 自己的端口；#855 起派角色的测试传入包了一层 terminal.run / file.write 的端口。
 * `extra` 是额外的 startServer 注入项（#1139 传假 GitHub 与项目解析）。
 */
export async function boot(
  h: Harness, orchestrationToml?: string, ports: Pick<FakeWorkGroupCore, "client" | "dispatch"> = h.core,
  extra: Omit<StartServerOptions, "configOptions" | "herdrClient" | "herdrDispatch"> = {},
): Promise<Booted> {
  homeCount += 1;
  const home = join(h.root, `home-${String(homeCount)}`);
  const overridePath = join(home, "config", "orchestration.toml");
  mkdirSync(join(home, "config"), { recursive: true });
  updateOwnerQuoteCache({ cacheDir: join(home, ".cache", "orca-board", "owner-quote"), roots: [] });
  if (orchestrationToml !== undefined) writeFileSync(overridePath, orchestrationToml, "utf8");
  const server = await startServer({
    sessionLocator: EMPTY_SESSIONS, boardDistDir: "", ...extra,
    configOptions: { env: { ORCA_HOME: home, ORCA_PORT: "0" }, homeDir: home },
    herdrClient: ports.client, herdrDispatch: ports.dispatch,
  });
  cleanups.push(() => server.stop());
  const loaded = await loadOrchestrationConfig({ localOverridePath: overridePath });
  return { server, configVersion: loaded.version };
}

export function call(server: RunningServer, method: "GET" | "POST", path: string, body?: unknown): Promise<ApiResult> {
  return api(server, method, path, { token: server.ownerToken, ...(body !== undefined ? { body } : {}) });
}

export function okJson(result: ApiResult, label: string): unknown {
  expect(result.status, `${label} answered HTTP ${String(result.status)}: ${result.text.slice(0, 400)}`).toBe(200);
  return parseJson(result.text, z.unknown());
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function children(value: unknown): readonly unknown[] {
  if (Array.isArray(value)) return value;
  return isObject(value) ? Object.values(value) : [];
}

/** 递归找第一个匹配 `pattern` 的字符串（不绑字段名）。 */
export function findString(value: unknown, pattern: RegExp): string | null {
  if (typeof value === "string") return pattern.test(value) ? value : null;
  for (const child of children(value)) {
    const found = findString(child, pattern);
    if (found !== null) return found;
  }
  return null;
}

/** 递归收集满足条件的对象。 */
function collectObjects(value: unknown, pred: (obj: JsonObject) => boolean): JsonObject[] {
  const here = isObject(value) && pred(value) ? [value] : [];
  return [...here, ...children(value).flatMap((child) => collectObjects(child, pred))];
}

export async function startGroup(server: RunningServer, leadTerminalId: string = LEAD): Promise<{ readonly groupId: string; readonly body: unknown }> {
  const res = await call(server, "POST", "/work-groups", { projectId: PROJECT_ID, issueNumber: ISSUE, leadTerminalId });
  const body = okJson(res, "workGroups.start");
  const groupId = findString(body, GROUP_PATTERN);
  if (groupId === null) throw new Error(`workGroups.start returned no wg-${String(ISSUE)}-<6 chars> group id: ${res.text}`);
  return { groupId, body };
}

export function donePayload(tag: string): JsonObject {
  return { kind: "done", summary: `done ${tag}`, links: [`https://example.com/org/repo/pull/${tag}`], evidence: `EVIDENCE-${tag} checks green` };
}

export function report(server: RunningServer, groupId: string, from: string, seq: unknown, payload: unknown): Promise<ApiResult> {
  return call(server, "POST", `/work-groups/${groupId}/report`, { from, seq, report: payload });
}

/** 组内成员终端：带 group / orca.role 标签。 */
export function addMember(h: Harness, id: string, groupId: string, role = "worker"): Promise<void> {
  return h.core.addTerminal(id, { group: groupId, "orca.role": role });
}

function isReportEntry(obj: JsonObject): boolean {
  const kind = obj["kind"];
  return typeof obj["seq"] === "number" && typeof kind === "string" && REPORT_KINDS.some((k) => k === kind);
}

/** oin-<groupId> 里的全部汇报条目。 */
export function inboxEntries(h: Harness, groupId: string): JsonObject[] {
  return collectObjects(h.core.readDoc(`oin-${groupId}`).value, isReportEntry);
}

export function entrySeqs(entries: readonly JsonObject[]): number[] {
  return entries.map((e) => e["seq"]).filter((s): s is number => typeof s === "number").sort((a, b) => a - b);
}

function mentions(value: unknown, id: string): boolean {
  const text = JSON.stringify(value);
  return text.includes(`"${id}"`) || text.includes(`"${toAddress(id)}"`);
}

function seqFromMap(map: unknown, id: string): number | null {
  if (!isObject(map)) return null;
  const hit = map[id] ?? map[toAddress(id)];
  return typeof hit === "number" ? hit : null;
}

/** owg-<groupId> 里成员 `memberId` 的 deliveredReportSeq（成员对象带该字段，或以成员编号为键的映射）。 */
export function deliveredSeq(h: Harness, groupId: string, memberId: string): number | null {
  const holders = collectObjects(h.core.readDoc(`owg-${groupId}`).value, (obj) => "deliveredReportSeq" in obj);
  for (const obj of holders) {
    const field = obj["deliveredReportSeq"];
    if (typeof field === "number" && mentions(obj, memberId)) return field;
    const mapped = seqFromMap(field, memberId);
    if (mapped !== null) return mapped;
  }
  return null;
}

export function acquire(server: RunningServer, scope: string, holder: string, limit?: number): Promise<ApiResult> {
  return call(server, "POST", "/slots/acquire", { scope, holder, ...(limit !== undefined ? { limit } : {}) });
}

export function release(server: RunningServer, scope: string, holder: string, force?: boolean): Promise<ApiResult> {
  return call(server, "POST", "/slots/release", { scope, holder, ...(force !== undefined ? { force } : {}) });
}

const SlotListSchema = z.looseObject({
  slots: z.array(z.looseObject({
    scope: z.string(),
    holders: z.array(z.looseObject({ holder: z.string(), offlineOccupied: z.boolean().optional() })),
    queue: z.array(z.looseObject({ holder: z.string() })),
  })),
});

export interface SlotView {
  readonly holders: readonly string[];
  readonly queue: readonly string[];
  readonly offline: Readonly<Record<string, boolean | undefined>>;
}

/** GET /slots 里作用域 `scope` 的持有者、FIFO 队列与离线占用标记；作用域不在时为空。 */
export async function slotView(server: RunningServer, scope: string): Promise<SlotView> {
  const listed = SlotListSchema.parse(okJson(await call(server, "GET", "/slots"), "slots.list"));
  const entry = listed.slots.find((s) => s.scope === scope);
  return {
    holders: entry?.holders.map((x) => x.holder) ?? [],
    queue: entry?.queue.map((x) => x.holder) ?? [],
    offline: Object.fromEntries((entry?.holders ?? []).map((x) => [x.holder, x.offlineOccupied])),
  };
}

/** 等后台把 `scope` 处理成预期的持有者与队列（只轮询，不固定等待）。 */
export async function expectSlot(server: RunningServer, scope: string, holders: readonly string[], queue: readonly string[]): Promise<void> {
  await vi.waitFor(async () => {
    const view = await slotView(server, scope);
    expect({ holders: [...view.holders].sort(), queue: view.queue }).toEqual({ holders: [...holders].sort(), queue });
  }, SETTLE);
}
