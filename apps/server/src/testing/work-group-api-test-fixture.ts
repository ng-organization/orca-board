// 工作组测试共用夹具：工作组、上报、收件箱、名额这几类接口怎么调、怎么读（起后台见 work-group-server-test-fixture.ts）。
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
import { REPORT_KINDS } from "@orca-board/contract";
import { expect, vi } from "vitest";
import { z } from "zod";
import type { ApiResult } from "../device-pairing-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import { toAddress } from "./work-group-core-test-fixture.ts";
import { LEAD, SETTLE, call, okJson, type Harness } from "./work-group-server-test-fixture.ts";

export const PROJECT_ID = "repo:0123456789abcdef";
/** startGroup 起的组用的工单号。 */
export const ISSUE = 123456;
const GROUP_PATTERN = /^wg-123456-[a-z0-9]{6}$/u;

type JsonObject = Readonly<Record<string, unknown>>;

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

/** GET /slots 的全部作用域。 */
async function listSlots(server: RunningServer): Promise<z.infer<typeof SlotListSchema>["slots"]> {
  return SlotListSchema.parse(okJson(await call(server, "GET", "/slots"), "slots.list")).slots;
}

/** orca-slots 里所有作用域的持有者与排队者（不绑作用域键名）。 */
export async function allSlotRefs(server: RunningServer): Promise<readonly string[]> {
  return (await listSlots(server)).flatMap((slot) => [...slot.holders, ...slot.queue].map((entry) => entry.holder));
}

/** GET /slots 里作用域 `scope` 的持有者、FIFO 队列与离线占用标记；作用域不在时为空。 */
export async function slotView(server: RunningServer, scope: string): Promise<SlotView> {
  const entry = (await listSlots(server)).find((s) => s.scope === scope);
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
