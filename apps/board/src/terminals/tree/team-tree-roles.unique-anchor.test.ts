// 对接、调度、某组的负责人不止一个时，左栏谁都不当挂靠点（ADR 0034 第 1 节：正好一个才认，不猜）。
// 这里只看 `buildTerminalTree` 排出来的结果：每个终端、每个组行挂在谁下面；整页和点开对话在 ./team-tree-roles.unique-anchor-board.test.tsx。
// 假数据用「标准一套」：调度 S，g1、g2 两组各有负责人 L、工人 W、审查 R、验收 V，X 是 W1 自己起的，B 是底座（不显示）。
// 同角色的终端故意同名，谁排前面只由各情形写明的那一样决定；一样都没有时编号小的（先起的）排前面。
import { expect, it } from "vitest";
import { buildTerminalTree, type AnyTreeNode } from "../../agents/tree/terminal-tree.ts";
import {
  PROJECT_P,
  spec,
  standardSet,
  teamSnapshot,
  withChanges,
  withoutKeys,
  type TermSpec,
} from "../../testing/agents-tree/team-tree-test-fixture.ts";

type Traits = Pick<TermSpec, "id"> & Partial<Pick<TermSpec, "ai" | "status" | "pinnedAt" | "provider">>;
/** 每一行（终端用 key，组行用 `group:<组名>`）挂在谁下面；null 是直接放在项目下面。 */
type Parents = Readonly<Record<string, string | null>>;

const EARLY = "m1:t2";
const LATE = "m1:t9";
const PINNED_AT = "2026-12-10T10:01:00.000Z";

const liaison = (key: string, traits: Traits): TermSpec => spec(key, traits.id, { name: "对接：主线", role: "liaison", ...traits });
const dispatcher = (key: string, traits: Traits): TermSpec => spec(key, traits.id, { name: "调度", role: "dispatcher", group: "dispatch", ...traits });
const leadOfG1 = (key: string, traits: Traits): TermSpec => spec(key, traits.id, { name: "负责人：g1", role: "lead", group: "g1", ...traits });

/** 这几个对接，加标准一套里除对接以外的，加一个旁活；调度和旁活都是 boss 起的。 */
function teamUnder(boss: string | null, liaisons: readonly TermSpec[]): readonly TermSpec[] {
  return [
    ...liaisons,
    ...withChanges(withoutKeys(standardSet(), "Q"), { S: { parent: boss } }),
    spec("旁活", "m1:t50", { role: "researcher", group: "side", parent: boss }),
  ];
}

function rowsOf(specs: readonly TermSpec[]): ReadonlyArray<readonly [row: string, parent: string | null]> {
  const snapshot = teamSnapshot(specs);
  if (snapshot.kind !== "snapshot") throw new Error("teamSnapshot 应该给出快照");
  const keys = new Map(specs.map((s) => [s.id, s.key]));
  const rows: Array<readonly [string, string | null]> = [];
  const visit = (nodes: readonly AnyTreeNode[], parent: string | null): void => {
    for (const node of nodes) {
      const row = node.item.kind === "group" ? `group:${node.item.groupName}` : (keys.get(node.item.terminalId) ?? node.item.terminalId);
      rows.push([row, parent]);
      visit([...node.visibleChildren, ...node.collapsedPlainChildren], row);
    }
  };
  for (const section of buildTerminalTree(snapshot.projects)) visit([...section.visibleRoots, ...section.collapsedPlainRoots], null);
  return rows;
}

const parentsOf = (specs: readonly TermSpec[]): Parents => Object.fromEntries(rowsOf(specs));

const INSIDE_G1: Parents = { L1: "group:g1", W1: "L1", R1: "L1", V1: "L1", X: "W1" };
const INSIDE_G2: Parents = { L2: "group:g2", W2: "L2", R2: "L2", V2: "L2" };
const INSIDE_GROUPS: Parents = { ...INSIDE_G1, ...INSIDE_G2 };

// ---- 第 1 条 ----

/** 每种情形里，first 都会被「最该看的排前面」排到 second 前面。 */
const RIVALRIES: ReadonlyArray<{ readonly title: string; readonly first: Traits; readonly second: Traits }> = [
  { title: "一个刚有动静、另一个停着", first: { id: LATE, status: "waiting" }, second: { id: EARLY, status: "idle" } },
  { title: "一个被钉住", first: { id: LATE, pinnedAt: PINNED_AT }, second: { id: EARLY } },
  { title: "一个先起", first: { id: EARLY }, second: { id: LATE } },
  { title: "两个都在忙", first: { id: EARLY, status: "working" }, second: { id: LATE, status: "working" } },
  { title: "一个是另一种 AI 程序", first: { id: EARLY, provider: "agy" }, second: { id: LATE, provider: "claude_code" } },
];
const TWO_LIAISONS = RIVALRIES.flatMap(({ title, first, second }) => [
  { title, ahead: "假的", specs: teamUnder(second.id, [liaison("真对接", second), liaison("假对接", first)]) },
  { title, ahead: "真的", specs: teamUnder(first.id, [liaison("真对接", first), liaison("假对接", second)]) },
]);

it.each(TWO_LIAISONS)("第 1 条 两个对接（$title，$ahead 排在前面）：调度、旁活和两个对接都直接放在项目下面，两个组在调度下面，对接下面没有东西", ({ specs }) => {
  expect(parentsOf(specs)).toEqual({
    真对接: null, 假对接: null, S: null, 旁活: null,
    "group:g1": "S", "group:g2": "S", ...INSIDE_GROUPS,
  });
});

// ---- 第 2 条 ----

const OLD: Traits = { id: EARLY };
const NEW: Traits = { id: LATE };
const handover = (...liaisons: readonly TermSpec[]): readonly TermSpec[] => teamUnder(EARLY, liaisons);
const onlyOld = handover(liaison("旧对接", OLD));
const onlyNew = handover(liaison("新对接", NEW));
const BOTH_ALIVE: ReadonlyArray<readonly TermSpec[]> = [
  handover(liaison("旧对接", OLD), liaison("新对接", NEW)),
  handover(liaison("旧对接", OLD), liaison("新对接", { ...NEW, status: "working" })),
  handover(liaison("旧对接", { ...OLD, status: "working" }), liaison("新对接", { ...NEW, status: "waiting" })),
  handover(liaison("旧对接", { ...OLD, status: "waiting" }), liaison("新对接", { ...NEW, status: "new_reply" })),
  handover(liaison("旧对接", OLD), liaison("新对接", { ...NEW, pinnedAt: PINNED_AT })),
  handover(liaison("旧对接", { ...OLD, pinnedAt: PINNED_AT }), liaison("新对接", NEW)),
  handover(liaison("新对接", NEW), liaison("旧对接", OLD)),
];
const allUnder = (anchor: string): Parents => ({
  [anchor]: null, S: anchor, 旁活: anchor, "group:g1": "S", "group:g2": "S", ...INSIDE_GROUPS,
});

it("第 2 条 换对接：只有旧的时全挂旧的下面；新旧都在的每一步都摊平、挂法一次都不变；只剩新的时全挂新的下面，没换成就回到旧的下面", () => {
  expect(parentsOf(onlyOld), "换之前只有旧的").toEqual(allUnder("旧对接"));
  const flat: Parents = {
    旧对接: null, 新对接: null, S: null, 旁活: null,
    "group:g1": "S", "group:g2": "S", ...INSIDE_GROUPS,
  };
  BOTH_ALIVE.forEach((step, index) => {
    expect(parentsOf(step), `新旧都在，第 ${String(index + 1)} 步`).toEqual(flat);
  });
  expect(parentsOf(onlyNew), "换成了，只剩新的").toEqual(allUnder("新对接"));
  expect(parentsOf(onlyOld), "没换成，收掉新的").toEqual(allUnder("旧对接"));
});

// ---- 第 4 条 ----

const S_LATE = "m1:t8";
/** 标准一套里的调度 S 换成两个，后起的那个被钉住，排在前面。 */
const withTwoDispatchers = (specs: readonly TermSpec[]): readonly TermSpec[] => [
  ...withoutKeys(specs, "S"),
  dispatcher("真调度", { id: "m1:t1" }),
  dispatcher("假调度", { id: S_LATE, pinnedAt: PINNED_AT }),
];
const twoLiaisons = [liaison("真对接", { id: EARLY }), liaison("假对接", { id: LATE, status: "waiting" })];
const TWO_DISPATCHERS: ReadonlyArray<{ readonly title: string; readonly specs: readonly TermSpec[]; readonly expected: Parents }> = [
  {
    title: "对接正好一个：两个组挂在对接下面",
    specs: withTwoDispatchers(teamUnder(EARLY, [liaison("真对接", { id: EARLY })])),
    expected: {
      真对接: null, 真调度: "真对接", 假调度: "真对接", 旁活: "真对接",
      "group:g1": "真对接", "group:g2": "真对接", ...INSIDE_GROUPS,
    },
  },
  {
    title: "对接也有两个：两个组直接放在项目下面",
    specs: withTwoDispatchers(teamUnder(EARLY, twoLiaisons)),
    expected: {
      真对接: null, 假对接: null, 真调度: null, 假调度: null, 旁活: null,
      "group:g1": null, "group:g2": null, ...INSIDE_GROUPS,
    },
  },
  {
    title: "没有对接：两个组直接放在项目下面",
    specs: withTwoDispatchers(teamUnder(null, [])),
    expected: { 真调度: null, 假调度: null, 旁活: null, "group:g1": null, "group:g2": null, ...INSIDE_GROUPS },
  },
];

it.each(TWO_DISPATCHERS)("第 4 条 两个调度，$title，哪个调度下面都没有组", ({ specs, expected }) => {
  expect(parentsOf(specs)).toEqual(expected);
});

// ---- 第 5 条 ----

const oneLiaison = teamUnder(EARLY, [liaison("对接", { id: EARLY })]);
const UPPER_LAYERS: Parents = { 对接: null, S: "对接", 旁活: "对接", "group:g1": "S", "group:g2": "S" };
const TWO_LEADS = [
  { title: "后起的被钉住", specs: [...oneLiaison, leadOfG1("L1b", { id: "m1:t70", pinnedAt: PINNED_AT })] },
  { title: "后起的刚有动静", specs: [...oneLiaison, leadOfG1("L1b", { id: "m1:t70", status: "waiting" })] },
  { title: "先起的被钉住", specs: [...withChanges(oneLiaison, { L1: { pinnedAt: PINNED_AT } }), leadOfG1("L1b", { id: "m1:t70" })] },
];
const G1_FLAT: Parents = { L1: "group:g1", L1b: "group:g1", W1: "group:g1", R1: "group:g1", V1: "group:g1", X: "W1" };

it.each(TWO_LEADS)("第 5 条 g1 有两个负责人（$title）：两个负责人和组员都直接在 g1 的行下面，只有一个负责人的 g2 照旧", ({ specs }) => {
  expect(parentsOf(specs)).toEqual({ ...UPPER_LAYERS, ...G1_FLAT, ...INSIDE_G2 });
});

// ---- 数的时候 AI 和普通终端都算（第 1、4、5 条都用得上）----

const PLAIN_RIVALS: ReadonlyArray<{ readonly role: string; readonly specs: readonly TermSpec[]; readonly expected: Parents }> = [
  {
    role: "对接",
    specs: [...oneLiaison, liaison("普通终端", { id: LATE, ai: false })],
    expected: { ...UPPER_LAYERS, 普通终端: null, S: null, 旁活: null, ...INSIDE_GROUPS },
  },
  {
    role: "调度",
    specs: [...oneLiaison, dispatcher("普通终端", { id: S_LATE, ai: false })],
    expected: { ...UPPER_LAYERS, 普通终端: "对接", "group:g1": "对接", "group:g2": "对接", ...INSIDE_GROUPS },
  },
  {
    role: "g1 的负责人",
    specs: [...oneLiaison, leadOfG1("普通终端", { id: "m1:t70", ai: false })],
    expected: {
      ...UPPER_LAYERS, ...INSIDE_G2,
      L1: "group:g1", 普通终端: "group:g1", W1: "group:g1", R1: "group:g1", V1: "group:g1", X: "W1",
    },
  },
];

it.each(PLAIN_RIVALS)("AI 和普通终端都算：一个 AI 加一个普通终端都标着$role，也是不止一个，谁都不当挂靠点", ({ specs, expected }) => {
  expect(parentsOf(specs)).toEqual(expected);
});

// ---- 第 6 条（正好出现一次）----

const EVERY_CASE: ReadonlyArray<readonly TermSpec[]> = [
  ...TWO_LIAISONS, ...TWO_DISPATCHERS, ...TWO_LEADS, ...PLAIN_RIVALS,
].map((c) => c.specs).concat([onlyOld, ...BOTH_ALIVE, onlyNew]);

it("第 6 条 上面每种情形，喂进去的每个终端（底座除外）正好出现一次", () => {
  for (const specs of EVERY_CASE) {
    const shown = rowsOf(specs).map(([row]) => row).filter((row) => !row.startsWith("group:"));
    expect(shown.toSorted()).toEqual(specs.filter((s) => s.role !== "base").map((s) => s.key).toSorted());
  }
});

// ---- 第 7 条 ----

it("第 7 条 一个对接、一个调度、每组一个负责人：层次跟改之前一样；另一个项目里的对接、调度不算进来，各挂各的", () => {
  expect(parentsOf(oneLiaison)).toEqual({ ...UPPER_LAYERS, ...INSIDE_GROUPS });

  const otherProject = [
    spec("P 对接", "m1:t60", { projectId: PROJECT_P, role: "liaison" }),
    spec("P 调度", "m1:t61", { projectId: PROJECT_P, role: "dispatcher", group: "dispatch" }),
    spec("L3", "m1:t62", { projectId: PROJECT_P, role: "lead", group: "g3" }),
    spec("W3", "m1:t63", { projectId: PROJECT_P, role: "worker", group: "g3" }),
  ];
  expect(parentsOf([...oneLiaison, ...otherProject])).toEqual({
    ...UPPER_LAYERS, ...INSIDE_GROUPS,
    "P 对接": null, "P 调度": "P 对接", "group:g3": "P 调度", L3: "group:g3", W3: "L3",
  });
});
