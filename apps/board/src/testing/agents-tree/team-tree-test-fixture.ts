// #461 验收测试共用：团队终端的假数据、把左栏读成「每行在第几层、挂在谁下面」的办法。
// 只从外面看：左栏（`sidebar-project-list`）里每个项目块（`project-section-<项目 id>`）中 role="treeitem" 的行，
// 按文档顺序读 aria-level。一行的上级 = 它前面最近的、层数正好小一层的行（WAI-ARIA 树的先序展开）。
// 行怎么认：
// - 终端行：带 `data-terminal-id`（AI 行和普通终端行现在都有），用终端名字当行名；
// - 收起的普通终端那行：里面有 `plain-terminals-toggle-<id>` 按钮，行名 `toggle@<项目或终端名>`；
// - 组行：不是上面两种、行上文字里单独出现某个 `group` 值（如 g1），行名 `group:g1`；
// - 别的行（比如以后项目行也做成 treeitem）不算进层次。
// 层数从该项目里认出来的行中最小的 aria-level 算起记作第 1 层，项目行以后若也进了树不影响结论。
import {
  BoardEventSchema,
  type ConversationEvent,
  type Segment3BoardEvent,
} from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { expect } from "vitest";
import type { EventStreamAdapter } from "../../agents/state/event-stream.ts";
import type { BoardAppProps } from "../../BoardApp.tsx";
import type { ConversationStreamAdapter } from "../../conversation/session/conversation-stream.ts";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { QueueStream, createFakeSeg3Fetch, createMemoryStorage } from "../conversation/board-conversation-test-fixture.ts";

export const PROJECT_A = "local:m1:aaaaaaaaaaaaaaaa";
export const PROJECT_P = "local:m1:bbbbbbbbbbbbbbbb";
const PROJECT_NAMES: Readonly<Record<string, string>> = {
  [PROJECT_A]: "alpha-team",
  [PROJECT_P]: "beta-team",
};
const SERVER_TIME = "2026-12-10T10:10:00.000Z";
const KNOWN_GROUPS = ["g1", "g2", "g3", "dispatch"] as const;

type AgentStatus = "idle" | "waiting" | "working" | "new_reply";

export interface TermSpec {
  readonly key: string;
  readonly id: string;
  readonly name: string;
  readonly projectId: string;
  readonly ai: boolean;
  readonly parent: string | null;
  readonly role: string | null;
  readonly group: string | null;
  readonly status?: AgentStatus;
  readonly pinnedAt?: string;
  /** 哪种 AI 程序，不写就是 claude_code。 */
  readonly provider?: "claude_code" | "agy" | "codex";
}

// S 用 m1:t1：假后台只给 m1:t1 回带内容的对话（"All done!"）。
export const IDS = {
  Q: "m1:t2", S: "m1:t1", B: "m1:t20",
  L1: "m1:t11", W1: "m1:t12", R1: "m1:t13", V1: "m1:t14",
  L2: "m1:t15", W2: "m1:t16", R2: "m1:t17", V2: "m1:t18",
  X: "m1:t19",
} as const;

export function spec(
  key: string,
  id: string,
  fields: Partial<Omit<TermSpec, "key" | "id" | "name">> & { readonly name?: string },
): TermSpec {
  return {
    key, id, name: fields.name ?? `agent-${key.toLowerCase()}`,
    projectId: fields.projectId ?? PROJECT_A, ai: fields.ai ?? true,
    parent: fields.parent ?? null, role: fields.role ?? null, group: fields.group ?? null,
    ...(fields.status !== undefined ? { status: fields.status } : {}),
    ...(fields.pinnedAt !== undefined ? { pinnedAt: fields.pinnedAt } : {}),
    ...(fields.provider !== undefined ? { provider: fields.provider } : {}),
  };
}

function groupSet(n: "1" | "2"): readonly TermSpec[] {
  const g = `g${n}`;
  const lead = n === "1" ? IDS.L1 : IDS.L2;
  return [
    spec(`L${n}`, lead, { role: "lead", group: g, parent: IDS.B }),
    spec(`W${n}`, n === "1" ? IDS.W1 : IDS.W2, { role: "worker.simple", group: g, parent: lead }),
    spec(`R${n}`, n === "1" ? IDS.R1 : IDS.R2, { role: "reviewer", group: g, parent: lead }),
    spec(`V${n}`, n === "1" ? IDS.V1 : IDS.V2, { role: "verifier", group: g, parent: lead }),
  ];
}

/** 小单 #461「验收标准」里的「标准一套」。 */
export function standardSet(): readonly TermSpec[] {
  return [
    spec("Q", IDS.Q, { role: "liaison" }),
    spec("S", IDS.S, { role: "dispatcher", group: "dispatch", parent: IDS.Q }),
    spec("B", IDS.B, { ai: false, role: "base", name: "pipe-base" }),
    ...groupSet("1"),
    ...groupSet("2"),
    spec("X", IDS.X, { parent: IDS.W1 }),
  ];
}

export function withoutKeys(specs: readonly TermSpec[], ...keys: readonly string[]): readonly TermSpec[] {
  return specs.filter((s) => !keys.includes(s.key));
}

export function withChanges(
  specs: readonly TermSpec[],
  changes: Readonly<Record<string, Partial<Omit<TermSpec, "key" | "id">>>>,
): readonly TermSpec[] {
  return specs.map((s) => ({ ...s, ...(changes[s.key] ?? {}) }));
}

function agentJson(s: TermSpec) {
  const status = s.status ?? "idle";
  return {
    id: s.id, terminalId: s.id, machineCode: "m1", machineLabel: null, projectId: s.projectId,
    name: s.name, provider: s.provider ?? "claude_code", status, waitingKind: status === "waiting" ? "answer" : null,
    statusSince: "2026-12-10T10:00:00.000Z", activity: "Ready", turnSeq: 2, conversationSeq: 2,
    parentTerminalId: s.parent, roleLabel: s.role, groupLabel: s.group,
    ...(s.pinnedAt !== undefined ? { pinnedAt: s.pinnedAt } : {}),
  };
}

function plainJson(s: TermSpec) {
  return {
    id: s.id, machineCode: "m1", machineLabel: null, projectId: s.projectId, name: s.name,
    command: "bash", title: null, startedAt: "2026-12-10T09:50:00.000Z",
    parentTerminalId: s.parent, roleLabel: s.role, groupLabel: s.group,
    ...(s.pinnedAt !== undefined ? { pinnedAt: s.pinnedAt } : {}),
  };
}

/** 这份团队的看板快照（看板订阅事件流时先收到的那一条）。 */
export function teamSnapshot(specs: readonly TermSpec[]): Segment3BoardEvent {
  const projectIds = [...new Set(specs.map((s) => s.projectId))];
  return BoardEventSchema.parse({
    kind: "snapshot", reason: "initial", seq: 1, serverTime: SERVER_TIME,
    projects: projectIds.map((id) => ({
      kind: "local", id, machineCode: "m1", name: PROJECT_NAMES[id] ?? id,
      agents: specs.filter((s) => s.projectId === id && s.ai).map(agentJson),
      terminals: specs.filter((s) => s.projectId === id && !s.ai).map(plainJson),
    })),
  });
}

interface OutlineRow {
  readonly label: string;
  readonly level: number;
  readonly layer: number;
  readonly parent: string | null;
  readonly element: HTMLElement;
}

function hasToken(text: string, token: string): boolean {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`(^|[^A-Za-z0-9_.-])${escaped}($|[^A-Za-z0-9_.-])`, "u").test(text);
}

export function textHasGroupTag(element: HTMLElement, group: string): boolean {
  return hasToken(element.textContent, group);
}

function classifyRow(element: HTMLElement, names: ReadonlyMap<string, string>): string | null {
  const terminalId = element.getAttribute("data-terminal-id");
  if (terminalId !== null) return names.get(terminalId) ?? `unknown:${terminalId}`;
  const toggle = element.querySelector('[data-testid^="plain-terminals-toggle-"]');
  if (toggle !== null) {
    const toggleId = (toggle.getAttribute("data-testid") ?? "").slice("plain-terminals-toggle-".length);
    return `toggle@${toggleId.startsWith("local:") ? "project" : (names.get(toggleId) ?? toggleId)}`;
  }
  const group = KNOWN_GROUPS.find((g) => textHasGroupTag(element, g));
  return group === undefined ? null : `group:${group}`;
}

export function sidebarSection(projectId: string): HTMLElement {
  return within(screen.getByTestId("sidebar-project-list")).getByTestId(`project-section-${projectId}`);
}

/** 读出一个项目块里的层次，每行带层数和上级的行名。 */
function readOutline(section: HTMLElement, specs: readonly TermSpec[]): readonly OutlineRow[] {
  const names = new Map(specs.map((s) => [s.id, s.name]));
  const raw = within(section).getAllByRole("treeitem")
    .map((element) => ({ element, label: classifyRow(element, names), level: Number.parseInt(element.getAttribute("aria-level") ?? "", 10) }))
    .filter((r): r is { element: HTMLElement; label: string; level: number } => r.label !== null);
  const base = Math.min(...raw.map((r) => r.level));
  const out: OutlineRow[] = [];
  for (const r of raw) {
    const layer = r.level - base + 1;
    const parent = [...out].reverse().find((p) => p.layer === layer - 1);
    out.push({ label: r.label, level: r.level, layer, parent: layer > 1 ? (parent?.label ?? null) : null, element: r.element });
  }
  return out;
}

export type Shape = Readonly<Record<string, readonly [layer: number, parent: string | null]>>;

/**
 * 左栏这个项目里每行「第几层、挂在谁下面」，连同一份缩进清单（断言失败时显示）；
 * 用法 `expect(...shapeOf(id, specs)).toEqual(期望)`：不多不少、同级先后不管。同一行名出现两次直接报错。
 */
export function shapeOf(projectId: string, specs: readonly TermSpec[]): readonly [shape: Shape, message: string] {
  return shapeIn(screen.getByTestId("sidebar-project-list"), projectId, specs);
}

/** 跟 `shapeOf` 一样，读的是指定的那份项目列表（iPhone 首页和抽屉里的 `project-list`）。 */
export function shapeIn(list: HTMLElement, projectId: string, specs: readonly TermSpec[]): readonly [shape: Shape, message: string] {
  const outline = readOutline(within(list).getByTestId(`project-section-${projectId}`), specs);
  const listing = outline.map((r) => `${"  ".repeat(Math.max(0, r.layer - 1))}${r.label} (aria-level ${String(r.level)})`).join("\n");
  const shape: Record<string, readonly [number, string | null]> = {};
  for (const r of outline) {
    if (r.label in shape) throw new Error(`row ${r.label} appears twice in ${projectId}:\n${listing}`);
    shape[r.label] = [r.layer, r.parent];
  }
  return [shape, `${list.dataset["testid"] ?? "list"} outline was:\n${listing}`];
}

export function findRow(projectId: string, specs: readonly TermSpec[], label: string): HTMLElement {
  const row = readOutline(sidebarSection(projectId), specs).find((r) => r.label === label);
  if (row === undefined) throw new Error(`row ${label} not found in ${projectId}`);
  return row.element;
}

/** 按「标准一套」的规则推出期望层次：可去掉 Q、S，或某组的负责人。 */
export function teamShape(opts: { readonly q: boolean; readonly s: boolean; readonly leadless?: readonly string[] }): Shape {
  const shape: Record<string, readonly [number, string | null]> = {};
  let top: string | null = null;
  let layer = 0;
  if (opts.q) { layer += 1; shape["agent-q"] = [layer, top]; top = "agent-q"; }
  if (opts.s) { layer += 1; shape["agent-s"] = [layer, top]; top = "agent-s"; }
  for (const n of ["1", "2"] as const) {
    const groupRow = `group:g${n}`;
    shape[groupRow] = [layer + 1, top];
    const hasLead = !(opts.leadless ?? []).includes(`g${n}`);
    if (hasLead) shape[`agent-l${n}`] = [layer + 2, groupRow];
    const memberParent = hasLead ? `agent-l${n}` : groupRow;
    const memberLayer = layer + (hasLead ? 3 : 2);
    for (const m of ["w", "r", "v"]) shape[`agent-${m}${n}`] = [memberLayer, memberParent];
    if (n === "1") shape["agent-x"] = [memberLayer + 1, "agent-w1"];
  }
  return shape;
}

interface TeamBoard {
  readonly props: BoardAppProps;
  /** 看板拉过哪些 AI 的对话（`/api/agents/<id>/conversation` 的 <id>，按先后）。 */
  readonly conversationRequests: readonly string[];
  /** 看板开着时再推一条事件。 */
  readonly pushEvent: (event: Segment3BoardEvent) => void;
}

/** 备好看板入参：订阅实时事件流时先收到这份团队快照；渲染由测试自己做。 */
export function teamBoardProps(specs: readonly TermSpec[], locale: Locale = "zh-CN"): TeamBoard {
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-owner");
  const boardStream = new QueueStream<Segment3BoardEvent>();
  const convStream = new QueueStream<ConversationEvent>();
  const conversationRequests: string[] = [];
  const baseFetch = createFakeSeg3Fetch({ sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 }, convStream);
  const recordingFetch: typeof globalThis.fetch = (input, init) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const match = /\/api\/agents\/([^/?]+)\/conversation(?:\?|$)/u.exec(decodeURIComponent(new URL(href).pathname));
    if (match?.[1] !== undefined) conversationRequests.push(match[1]);
    return baseFetch(input, init);
  };
  const apiBundle = createBoardApiClient({ baseUrl: "http://127.0.0.1:47130", getToken: () => credentialStore.read(), fetch: recordingFetch });
  const eventStreamAdapter: EventStreamAdapter = { subscribeEvents: (...args) => Promise.resolve(boardStream.toIterable(args[1].signal)) };
  const conversationStreamAdapter: ConversationStreamAdapter = { subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)) };
  boardStream.push(teamSnapshot(specs));
  const props: BoardAppProps = {
    apiBundle, eventStreamAdapter, conversationStreamAdapter, credentialStore,
    initialLocale: locale, now: () => Date.parse(SERVER_TIME),
    locationHistory: { location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } },
  };
  return { props, conversationRequests, pushEvent: (event) => { boardStream.push(event); } };
}

/**
 * 等左栏里这几个项目块都出来、各有至少一行。
 * #457 起左栏项目一行一行、默认收起：先点项目行（`project-row-<项目 id>`）上 aria-expanded="false" 的展开按钮，
 * 点开后才有里面的树（找法照 #457 改过的看板测试）。
 */
export async function waitForSidebar(projectIds: readonly string[] = [PROJECT_A]): Promise<void> {
  const sidebar = await screen.findByTestId("sidebar-project-list");
  const user = userEvent.setup();
  for (const id of projectIds) {
    const toggle = (await within(sidebar).findByTestId(`project-row-${id}`)).querySelector('[aria-expanded="false"]');
    if (toggle instanceof HTMLElement) await user.click(toggle);
  }
  await waitFor(() => {
    for (const id of projectIds) expect(within(sidebarSection(id)).getAllByRole("treeitem").length).toBeGreaterThan(0);
  });
}
