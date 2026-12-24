// 提醒测试共用：看板事件与 VAPID 公钥的造数据。只给通用的造法，具体的项目名、AI 名放在各测试文件里（真实中文内容）。
import { Segment5BoardEventSchema, type AgentProvider, type Segment5BoardEvent, type WaitingKind } from "@orca-board/contract";
import type {
  IndexedDbDatabaseLike,
  IndexedDbFactoryLike,
  IndexedDbOpenRequestLike,
  IndexedDbRequestLike,
  IndexedDbTransactionLike,
} from "../../pairing/shell/indexed-db-credentials.ts";

export const SERVER_TIME = "2026-12-20T09:30:00.000Z";
export const SERVER_MS = Date.parse(SERVER_TIME);

type AgentStatus = "waiting" | "working" | "new_reply" | "error" | "idle";

export interface ProjectSpec {
  readonly id: string;
  readonly name: string;
}

export interface AgentSpec {
  readonly id: string;
  readonly name: string;
  readonly project: ProjectSpec;
  readonly status: AgentStatus;
  readonly provider?: AgentProvider;
  readonly statusSince?: string;
  readonly pinnedAt?: string;
}

interface AgentJson {
  readonly id: string;
  readonly terminalId: string;
  readonly machineCode: string;
  readonly machineLabel: null;
  readonly projectId: string;
  readonly name: string;
  readonly provider: AgentProvider;
  readonly status: AgentStatus;
  readonly waitingKind: WaitingKind | null;
  readonly statusSince: string;
  readonly activity: null;
  readonly turnSeq: number;
  readonly conversationSeq: number;
  readonly parentTerminalId: null;
  readonly roleLabel: null;
  readonly groupLabel: null;
  readonly pinnedAt?: string;
}

export function agentJson(spec: AgentSpec, status: AgentStatus = spec.status, waitingKind: WaitingKind = "answer"): AgentJson {
  return {
    id: spec.id, terminalId: spec.id, machineCode: "m1", machineLabel: null, projectId: spec.project.id,
    name: spec.name, provider: spec.provider ?? "claude_code", status, waitingKind: status === "waiting" ? waitingKind : null,
    statusSince: spec.statusSince ?? "2026-12-20T09:00:00.000Z", activity: null, turnSeq: 2, conversationSeq: 2,
    parentTerminalId: null, roleLabel: null, groupLabel: null,
    ...(spec.pinnedAt !== undefined ? { pinnedAt: spec.pinnedAt } : {}),
  };
}

/** 按 AI 出现的先后把它们归到各自项目里，造一份初始快照。 */
export function boardSnapshot(agents: readonly AgentSpec[]): Segment5BoardEvent {
  const projects = new Map<string, ProjectSpec>();
  for (const agent of agents) projects.set(agent.project.id, agent.project);
  return Segment5BoardEventSchema.parse({
    kind: "snapshot", reason: "initial", seq: 1, serverTime: SERVER_TIME,
    projects: [...projects.values()].map((project) => ({
      kind: "local", id: project.id, machineCode: "m1", name: project.name,
      agents: agents.filter((a) => a.project.id === project.id).map((a) => agentJson(a)), terminals: [],
    })),
  });
}

let durableSeq = 1;

export function resetEventSeq(): void {
  durableSeq = 1;
}

export function agentStatusEvent(spec: AgentSpec, status: AgentStatus, waitingKind?: WaitingKind): Segment5BoardEvent {
  durableSeq += 1;
  return Segment5BoardEventSchema.parse({
    kind: "agent_upserted", seq: durableSeq, serverTime: SERVER_TIME,
    project: { kind: "local", id: spec.project.id, machineCode: "m1", name: spec.project.name },
    agent: { ...agentJson(spec, status, waitingKind), statusSince: SERVER_TIME },
  });
}

/** 这个 AI 的终端被关掉或被收走：它从左栏消失。 */
export function agentRemovedEvent(spec: AgentSpec): Segment5BoardEvent {
  durableSeq += 1;
  return Segment5BoardEventSchema.parse({ kind: "agent_removed", seq: durableSeq, serverTime: SERVER_TIME, agentId: spec.id, projectId: spec.project.id });
}

type AlertSeverity = "waiting" | "error" | "new_reply";

export function alertTriggeredEvent(params: {
  readonly agents: readonly AgentSpec[];
  readonly severity: AlertSeverity;
  readonly questionId?: string;
  readonly waitingKind?: WaitingKind;
  readonly unread?: { readonly waiting: number; readonly error: number; readonly newReply: number };
}): Segment5BoardEvent {
  const unread = params.unread ?? { waiting: 1, error: 1, newReply: 1 };
  const waitingKind = params.severity === "waiting" ? (params.waitingKind ?? "answer") : null;
  const items = params.agents.map((spec) => ({
    agentId: spec.id, agentName: spec.name, provider: spec.provider ?? "claude_code", projectId: spec.project.id,
    projectName: spec.project.name, status: params.severity, waitingKind, questionId: params.questionId ?? null,
  }));
  const merged = items.length > 1;
  return Segment5BoardEventSchema.parse({
    kind: "alert_triggered", seq: durableSeq, serverTime: SERVER_TIME,
    tag: merged ? `merged:${params.severity}` : `agent:${params.agents[0]?.id ?? "none"}`,
    severity: params.severity, waitingKind, merged, agentCount: items.length, items,
    unreadCounts: { total: unread.waiting + unread.error + unread.newReply, ...unread },
  });
}

export function vapidRotatedEvent(vapidPublicKey: string): Segment5BoardEvent {
  return Segment5BoardEventSchema.parse({ kind: "vapid_rotated", seq: durableSeq, serverTime: SERVER_TIME, vapidPublicKey });
}

export function pushDeliveryAlertEvent(params: {
  readonly deviceId: string;
  readonly deviceName: string;
  readonly reason: "expired" | "consecutive_failures";
  readonly consecutiveFailures: number;
}): Segment5BoardEvent {
  return Segment5BoardEventSchema.parse({ kind: "push_delivery_alert", seq: durableSeq, serverTime: SERVER_TIME, ...params });
}

// ---------- VAPID 公钥 ----------

export function bytesOf(length: number, valueAt: (index: number) => number): Uint8Array {
  const out = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) out[index] = valueAt(index) % 256;
  return out;
}

export function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return globalThis.btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

function decodeBase64Url(text: string): Uint8Array {
  const padded = `${text}${"=".repeat((4 - (text.length % 4)) % 4)}`.replace(/-/gu, "+").replace(/_/gu, "/");
  const binary = globalThis.atob(padded);
  return bytesOf(binary.length, (index) => binary.charCodeAt(index));
}

export const VAPID_KEY_OLD = encodeBase64Url(bytesOf(65, (i) => (i === 0 ? 4 : i * 7 + 17)));
export const VAPID_KEY_NEW = encodeBase64Url(bytesOf(65, (i) => (i === 0 ? 4 : i * 11 + 17)));

export function vapidKeyBytes(key: string): readonly number[] {
  return [...decodeBase64Url(key)];
}

/** 把 pushManager.subscribe 收到的 applicationServerKey（字符串 / ArrayBuffer / TypedArray）统一成字节数组。 */
export function toKeyBytes(raw: unknown): readonly number[] | null {
  if (typeof raw === "string") return vapidKeyBytes(raw);
  if (raw instanceof ArrayBuffer) return [...new Uint8Array(raw)];
  if (ArrayBuffer.isView(raw)) return [...new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)];
  return null;
}

interface IndexedDbDumpEntry {
  readonly db: string;
  readonly store: string;
  readonly key: string;
  readonly valueText: string;
}

export interface FakeIndexedDb extends IndexedDbFactoryLike {
  databases(): Promise<readonly { readonly name: string; readonly version: number }[]>;
  dump(): readonly IndexedDbDumpEntry[];
}

function idbKeyOf(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (typeof raw === "number") return String(raw);
  return raw === undefined ? "default" : JSON.stringify(raw);
}

function makeIdbReq(compute: () => unknown, onDone?: () => void): IndexedDbRequestLike {
  const listeners = new Map<string, Array<(ev: Event) => void>>();
  const req: {
    result: unknown; readonly error: Error | null;
    onsuccess: ((ev: Event) => void) | null; onerror: ((ev: Event) => void) | null;
    addEventListener: (type: string, fn: (ev: Event) => void) => void;
  } = {
    result: undefined, error: null, onsuccess: null, onerror: null,
    addEventListener: (type, fn) => { listeners.set(type, [...(listeners.get(type) ?? []), fn]); },
  };
  queueMicrotask(() => {
    req.result = compute();
    onDone?.();
    const ev = new Event("success");
    req.onsuccess?.(ev);
    for (const fn of listeners.get("success") ?? []) fn(ev);
  });
  return req;
}

function makeIdbTx(dbStores: Map<string, Map<string, unknown>>): IndexedDbTransactionLike {
  const completeFns: Array<(ev: Event) => void> = [];
  const tx: {
    readonly error: Error | null;
    oncomplete: ((ev: Event) => void) | null;
    onerror: null;
    onabort: null;
    objectStore: IndexedDbTransactionLike["objectStore"];
    addEventListener: (type: string, fn: (ev: Event) => void) => void;
  } = {
    error: null, oncomplete: null, onerror: null, onabort: null,
    addEventListener: (type, fn) => { if (type === "complete") completeFns.push(fn); },
    objectStore: (name) => {
      const bucket = dbStores.get(name);
      if (bucket === undefined) throw new Error(`NotFoundError: ${name}`);
      const done = (): void => { queueMicrotask(() => { const ev = new Event("complete"); tx.oncomplete?.(ev); for (const fn of completeFns) fn(ev); }); };
      return {
        get: (key: unknown) => makeIdbReq(() => bucket.get(idbKeyOf(key)), done),
        getAll: () => makeIdbReq(() => [...bucket.values()], done),
        put: (val: unknown, key?: unknown) => makeIdbReq(() => { const k = idbKeyOf(key); bucket.set(k, val); return k; }, done),
        add: (val: unknown, key?: unknown) => makeIdbReq(() => { const k = idbKeyOf(key); bucket.set(k, val); return k; }, done),
        delete: (key: unknown) => makeIdbReq(() => { bucket.delete(idbKeyOf(key)); return undefined; }, done),
        clear: () => makeIdbReq(() => { bucket.clear(); return undefined; }, done),
      };
    },
  };
  return tx;
}

export function createFakeIndexedDb(): FakeIndexedDb {
  const dbs = new Map<string, { version: number; readonly stores: Map<string, Map<string, unknown>> }>();
  return {
    open(name: string, version = 1): IndexedDbOpenRequestLike {
      const cur = dbs.get(name);
      const needsUpgrade = cur === undefined || version > cur.version;
      const entry = cur ?? { version, stores: new Map<string, Map<string, unknown>>() };
      if (needsUpgrade) entry.version = version;
      dbs.set(name, entry);
      const db: IndexedDbDatabaseLike = {
        objectStoreNames: { contains: (s: string) => entry.stores.has(s) },
        createObjectStore: (s: string) => { if (!entry.stores.has(s)) entry.stores.set(s, new Map()); return {}; },
        transaction: () => makeIdbTx(entry.stores),
        close: () => undefined,
      };
      const listeners = new Map<string, Array<(ev: Event) => void>>();
      const req: {
        readonly result: IndexedDbDatabaseLike; readonly error: Error | null;
        onupgradeneeded: ((ev: Event) => void) | null; onsuccess: ((ev: Event) => void) | null; onerror: null;
        addEventListener: (type: string, fn: (ev: Event) => void) => void;
      } = {
        result: db, error: null, onupgradeneeded: null, onsuccess: null, onerror: null,
        addEventListener: (type, fn) => { listeners.set(type, [...(listeners.get(type) ?? []), fn]); },
      };
      queueMicrotask(() => {
        if (needsUpgrade) {
          const up = new Event("upgradeneeded");
          req.onupgradeneeded?.(up);
          for (const fn of listeners.get("upgradeneeded") ?? []) fn(up);
        }
        const ok = new Event("success");
        req.onsuccess?.(ok);
        for (const fn of listeners.get("success") ?? []) fn(ok);
      });
      return req;
    },
    databases: () => Promise.resolve([...dbs.entries()].map(([name, info]) => ({ name, version: info.version }))),
    dump: () => [...dbs.entries()].flatMap(([dbName, info]) =>
      [...info.stores.entries()].flatMap(([storeName, map]) =>
        [...map.entries()].map(([key, val]) => ({ db: dbName, store: storeName, key, valueText: JSON.stringify(val) })))),
  };
}
