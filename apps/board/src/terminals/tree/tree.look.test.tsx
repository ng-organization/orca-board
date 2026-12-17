// @vitest-environment happy-dom
// #472 验收测试：第 1、4、6 条（家别图标、拐角连线槽位、不显示分组标签）。
// 第 2、3、5 条（字号行高、按层缩进、连线对比度）要在真实浏览器里量，见 apps/server/src/board-tree-look.e2e.test.ts。
// 假数据照 #461 的「标准一套」（../testing/team-tree-test-fixture.ts，不改它），另加 provider 分别为
// claude_code、agy、codex、other 的 AI 各一个、普通终端一个（都在项目 A 最上层）。
// 只从外面看左栏 role="treeitem" 的行：
// - 「图标」= 行里（不算更深一层的 treeitem）排在名字文字前面的 svg 或 img，不算连线槽位（#461 的 .tree-guides）里的；
//   两个图标「相同」= 去掉 id 和 #id 引用后的 outerHTML 一样；
// - 「对读屏隐藏」= 图标自己或行内某个外层带 aria-hidden="true"（img 也可以 alt=""）；
// - 「无障碍名字或悬停提示」= 行的 aria-label（或 aria-labelledby 指向的文字；都没有时取行里没被隐藏的文字），
//   加上行里所有 title 属性和 <title> 元素的文字；
// - 连线槽位照 #461 已有的 .tree-guide--pipe / tee / elbow / blank 判。
import type { AgentProvider, Segment5BoardEvent } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import type { EventStreamAdapter } from "../../agents/state/event-stream.ts";
import { BoardApp, type BoardAppProps } from "../../BoardApp.tsx";
import {
  PROJECT_A,
  findRow,
  shapeOf,
  spec,
  standardSet,
  teamBoardProps,
  textHasGroupTag,
  waitForSidebar,
  type Shape,
  type TermSpec,
} from "../../testing/agents-tree/team-tree-test-fixture.ts";

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
});

type Family = AgentProvider | "plain";

const FAMILY_AIS: ReadonlyArray<readonly [TermSpec, AgentProvider]> = [
  [spec("PC", "m1:t70", {}), "claude_code"],
  [spec("PA", "m1:t71", {}), "agy"],
  [spec("PX", "m1:t72", {}), "codex"],
  [spec("PO", "m1:t73", {}), "other"],
];
const LOOSE_PLAIN = spec("P", "m1:t74", { ai: false, name: "loose-tty" });
const LOOK_SET: readonly TermSpec[] = [...standardSet(), ...FAMILY_AIS.map(([s]) => s), LOOSE_PLAIN];
const PROVIDERS: ReadonlyMap<string, AgentProvider> = new Map(FAMILY_AIS.map(([s, p]) => [s.id, p]));

const PROVIDER_KEYS = {
  claude_code: "board.provider_claude_code",
  agy: "board.provider_agy",
  codex: "board.provider_codex",
  other: "board.provider_other",
} as const;
// 普通终端的家别名字词典里还没有，按小单的叫法「普通终端」认：中文里有「终端」，英文里有 terminal 或 shell。
const PLAIN_FAMILY_WORD: Readonly<Record<Locale, RegExp>> = { "zh-CN": /终端/u, en: /terminal|shell/iu };

function familyOf(s: TermSpec): Family {
  return s.ai ? (PROVIDERS.get(s.id) ?? "claude_code") : "plain";
}

function hasFamilyName(locale: Locale, family: Family, text: string): boolean {
  return family === "plain" ? PLAIN_FAMILY_WORD[locale].test(text) : text.includes(t(locale, PROVIDER_KEYS[family]));
}

/** 假后台给的快照里，把这几个 AI 的 provider 换掉（#461 的夹具一律给 claude_code）。 */
function withProviders(props: BoardAppProps): BoardAppProps {
  const inner = props.eventStreamAdapter;
  if (inner === undefined) throw new Error("teamBoardProps 没给 eventStreamAdapter");
  const patch = (event: Segment5BoardEvent): Segment5BoardEvent => event.kind !== "snapshot" ? event : {
    ...event,
    projects: event.projects.map((p) => ({ ...p, agents: p.agents.map((a) => ({ ...a, provider: PROVIDERS.get(a.id) ?? a.provider })) })),
  };
  const adapter: EventStreamAdapter = {
    subscribeEvents: async (input, options) => {
      const source = await inner.subscribeEvents(input, options);
      return { async *[Symbol.asyncIterator]() { for await (const event of source) yield patch(event); } };
    },
  };
  return { ...props, eventStreamAdapter: adapter };
}

async function showLookSet(locale: Locale): Promise<void> {
  render(<BoardApp {...withProviders(teamBoardProps(LOOK_SET, locale).props)} />);
  await waitForSidebar();
  const user = userEvent.setup();
  const sidebar = screen.getByTestId("sidebar-project-list");
  for (let round = 0; round < 10; round += 1) {
    const closed = within(sidebar).queryAllByTestId(/^plain-terminals-toggle-/u).find((b) => b.getAttribute("aria-expanded") !== "true");
    if (closed === undefined) break;
    await user.click(closed);
  }
}

const ownedBy = (row: HTMLElement, el: Element): boolean => el.closest('[role="treeitem"]') === row;

function ownTextNode(row: HTMLElement, text: string): Text | null {
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (node instanceof Text && node.data.trim() === text && node.parentElement !== null && ownedBy(row, node.parentElement)) return node;
  }
  return null;
}

/** 行里排在名字前面的家别图标（svg / img，不算连线槽位和状态彩点里的）。 */
function iconsBeforeName(row: HTMLElement, name: string): readonly Element[] {
  const nameNode = ownTextNode(row, name);
  if (nameNode === null) throw new Error(`row has no visible name "${name}"`);
  return Array.from(row.querySelectorAll("svg, img")).filter((el) => ownedBy(row, el)
    && (el.parentElement?.closest("svg") ?? null) === null
    && el.closest(".tree-guides") === null
    && el.closest("[data-status-dot]") === null
    && (el.compareDocumentPosition(nameNode) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0);
}

function hiddenFromReaders(row: HTMLElement, icon: Element): boolean {
  const hiddenBox = icon.closest('[aria-hidden="true"]');
  if (hiddenBox !== null && row.contains(hiddenBox)) return true;
  return icon.tagName.toLowerCase() === "img" && icon.getAttribute("alt") === "";
}

function iconSignature(icon: Element): string {
  return icon.outerHTML
    .replace(/\s(?:id|aria-labelledby)="[^"]*"/gu, "")
    .replace(/url\(#[^)]*\)|(?:xlink:)?href="#[^"]*"/gu, "#ref")
    .replace(/\s+/gu, " ");
}

function visibleOwnText(row: HTMLElement): string {
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  const parts: string[] = [];
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const host = node.parentElement;
    if (host !== null && ownedBy(row, host) && host.closest('[aria-hidden="true"]') === null) parts.push(node.textContent ?? "");
  }
  return parts.join(" ");
}

/** 行的无障碍名字和悬停提示，拼成一段文字。 */
function nameAndTips(row: HTMLElement): string {
  const labelledBy = (row.getAttribute("aria-labelledby") ?? "").split(/\s+/u).filter((id) => id.length > 0);
  const label = row.getAttribute("aria-label")
    ?? (labelledBy.length > 0 ? labelledBy.map((id) => document.getElementById(id)?.textContent ?? "").join(" ") : visibleOwnText(row));
  const titles = [row, ...Array.from(row.querySelectorAll("[title]"))].filter((el) => ownedBy(row, el)).map((el) => el.getAttribute("title") ?? "");
  const titleElements = Array.from(row.querySelectorAll("title")).filter((el) => ownedBy(row, el)).map((el) => el.textContent);
  return [label, ...titles, ...titleElements].join("\n");
}

function terminalRows(): ReadonlyArray<{ readonly s: TermSpec; readonly row: HTMLElement }> {
  return LOOK_SET.filter((s) => s.role !== "base").map((s) => ({ s, row: findRow(PROJECT_A, LOOK_SET, s.name) }));
}

it.each(["zh-CN", "en"] as const)("标准1 家别图标（%s）：每个终端行名字前有一个对读屏隐藏的图标，5 种家别彼此不同、同家别相同，行的无障碍名字或悬停提示里有家别名字；组行没有家别图标", async (locale) => {
  await showLookSet(locale);
  const rows = terminalRows();
  const icons = new Map(rows.map(({ s, row }) => [s.name, iconsBeforeName(row, s.name)]));
  expect(Object.fromEntries([...icons].map(([name, list]) => [name, list.length])), "每个终端行名字前都有一个图标（行名 → 名字前的 svg/img 个数）")
    .toEqual(Object.fromEntries(rows.map(({ s }) => [s.name, 1])));

  const shown = rows.filter(({ s, row }) => !(icons.get(s.name) ?? []).every((icon) => hiddenFromReaders(row, icon))).map(({ s }) => s.name);
  expect(shown, "图标对读屏隐藏（列出的是图标没隐藏的行）").toEqual([]);

  const byFamily = new Map<Family, Set<string>>();
  for (const { s } of rows) {
    const signatures = byFamily.get(familyOf(s)) ?? new Set<string>();
    for (const icon of icons.get(s.name) ?? []) signatures.add(iconSignature(icon));
    byFamily.set(familyOf(s), signatures);
  }
  expect(Object.fromEntries([...byFamily].map(([family, set]) => [family, set.size])), "同一家别的行图标相同（家别 → 不同图标的个数）")
    .toEqual({ claude_code: 1, agy: 1, codex: 1, other: 1, plain: 1 });
  const familyIcons = new Set([...byFamily.values()].flatMap((set) => [...set]));
  expect(familyIcons.size, "5 种家别的图标彼此不同").toBe(5);

  const missingName = rows.filter(({ s, row }) => !hasFamilyName(locale, familyOf(s), nameAndTips(row)))
    .map(({ s, row }) => `${s.name}（${familyOf(s)}）：${nameAndTips(row)}`);
  expect(missingName, "行的无障碍名字或悬停提示里有家别名字（列出的是缺的行和它现在的名字、提示）").toEqual([]);

  for (const group of ["g1", "g2"]) {
    const groupRow = findRow(PROJECT_A, LOOK_SET, `group:${group}`);
    const own = Array.from(groupRow.querySelectorAll("svg, img")).filter((el) => ownedBy(groupRow, el) && familyIcons.has(iconSignature(el)));
    expect(own.length, `组行 ${group} 没有家别图标`).toBe(0);
  }
});

function documentOrder(labels: readonly string[]): readonly string[] {
  const element = new Map(labels.map((label) => [label, findRow(PROJECT_A, standardSet(), label)]));
  return [...labels].sort((a, b) => {
    const [ea, eb] = [element.get(a), element.get(b)];
    if (ea === undefined || eb === undefined || ea === eb) return 0;
    return (ea.compareDocumentPosition(eb) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 ? -1 : 1;
  });
}

/** 照左栏的层次推每个下级行应有的槽位：先是每层上级那一列（还有后续兄弟就画竖线，没有就空），最后一格是丁字口或拐角。 */
function expectedSlots(order: readonly string[], shape: Shape): Record<string, string> {
  const placeOf = (label: string): readonly [number, string | null] => shape[label] ?? [0, null];
  const isLast = (label: string): boolean => order.filter((other) => placeOf(other)[1] === placeOf(label)[1] && placeOf(other)[0] === placeOf(label)[0]).at(-1) === label;
  const out: Record<string, string> = {};
  for (const label of order) {
    const [layer, parent] = placeOf(label);
    if (layer < 2) continue;
    const columns: string[] = [];
    for (let up = parent; up !== null && placeOf(up)[0] >= 2; up = placeOf(up)[1]) columns.unshift(isLast(up) ? "blank" : "pipe");
    out[label] = [...columns, isLast(label) ? "elbow" : "tee"].join(" ");
  }
  return out;
}

function slotsOf(row: HTMLElement): readonly string[] {
  return Array.from(row.querySelectorAll(".tree-guide")).filter((el) => ownedBy(row, el))
    .map((el) => ["pipe", "tee", "elbow", "blank"].find((kind) => el.classList.contains(`tree-guide--${kind}`)) ?? "?");
}

it("标准4 拐角连线：标准一套 6 层里每个下级行前有连到上级的槽位，不是最后一个的是丁字口、最后一个是拐角；上级还有后续兄弟时那一列是竖线，没有就留空", async () => {
  const specs = standardSet();
  render(<BoardApp {...teamBoardProps(specs).props} />);
  await waitForSidebar();
  const [shape, listing] = shapeOf(PROJECT_A, specs);
  const order = documentOrder(Object.keys(shape));
  expect(Math.max(...Object.values(shape).map(([layer]) => layer)), listing).toBe(6);
  const expected = expectedSlots(order, shape);
  const actual = Object.fromEntries(Object.keys(expected).map((label) => {
    const layer = (shape[label] ?? [0])[0];
    return [label, slotsOf(findRow(PROJECT_A, specs, label)).slice(-(layer - 1)).join(" ")];
  }));
  expect(actual, `每个下级行名字前最后 (层数 - 1) 格槽位（行名 → 槽位，pipe 竖线 / blank 留空 / tee 丁字口 / elbow 拐角）\n${listing}`).toEqual(expected);
});

type RoleKey = `board.team_role_${"liaison" | "dispatcher" | "lead" | "worker" | "reviewer" | "verifier"}`;
const ROLE_KEYS: Readonly<Record<string, RoleKey>> = {
  "agent-q": "board.team_role_liaison", "agent-s": "board.team_role_dispatcher",
  "agent-l1": "board.team_role_lead", "agent-l2": "board.team_role_lead",
  "agent-w1": "board.team_role_worker", "agent-w2": "board.team_role_worker",
  "agent-r1": "board.team_role_reviewer", "agent-r2": "board.team_role_reviewer",
  "agent-v1": "board.team_role_verifier", "agent-v2": "board.team_role_verifier",
};

it("标准6 不显示分组标签：标准一套里左栏没有一行显示 g1、g2、dispatch 的分组标签；角色标签照留；组行上照样显示 g1、g2", async () => {
  const specs = standardSet();
  render(<BoardApp {...teamBoardProps(specs).props} />);
  await waitForSidebar();
  const [shape, listing] = shapeOf(PROJECT_A, specs);
  const rowLabels = Object.keys(shape).filter((label) => !label.startsWith("group:"));
  const withGroupTag = Object.fromEntries(rowLabels.flatMap((label) => {
    const tags = ["g1", "g2", "dispatch"].filter((group) => textHasGroupTag(findRow(PROJECT_A, specs, label), group));
    return tags.length > 0 ? [[label, tags]] : [];
  }));
  expect(withGroupTag, `左栏的行上不显示分组标签（行名 → 行上显示出来的组名）\n${listing}`).toEqual({});

  const missingRole = Object.entries(ROLE_KEYS).filter(([label, key]) => !(findRow(PROJECT_A, specs, label).textContent).includes(t("zh-CN", key))).map(([label]) => label);
  expect(missingRole, "团队角色行上照留角色标签（列出的是缺角色标签的行）").toEqual([]);
  for (const group of ["g1", "g2"]) {
    expect(textHasGroupTag(findRow(PROJECT_A, specs, `group:${group}`), group), `组行上照样显示 ${group}`).toBe(true);
  }
});
