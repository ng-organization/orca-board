import { describe, expect, it } from "vitest";
import { findWaitCycles, judgeFileClaim, type FileClaimState, type FileClaimTicket, type WaitEdge } from "./file-claims.ts";

const A = "src/service/甲 文件.ts";
const B = "app/users/[id].tsx";
const C = "docs/c.md";

const ticket = (issueNumber: number, over: Partial<FileClaimTicket> = {}): FileClaimTicket => ({
  issueNumber, holds: null, wants: [], machineCodes: [], openDependencies: [], after: [], jumpsQueue: false, requested: true, ...over,
});

const stateOf = (tickets: readonly FileClaimTicket[], over: Partial<FileClaimState> = {}): FileClaimState => ({
  tickets, changes: [], unreachable: [], generatedFiles: [], ...over,
});

const change = (issueNumber: number, path: string): FileClaimState["changes"][number] => ({
  issueNumber, machineCode: "m1", worktreePath: `/work/wt-${String(issueNumber)}`, paths: [path],
});

/** 把其中一张单改掉几项，别的不动。 */
const patched = (state: FileClaimState, issueNumber: number, over: Partial<FileClaimTicket>): FileClaimState => ({
  ...state, tickets: state.tickets.map((entry) => (entry.issueNumber === issueNumber ? { ...entry, ...over } : entry)),
});

const file = (from: number, to: number, path: string): WaitEdge => ({ from, to, kind: "file", path });
const reservedBy = (from: number, to: number, path: string): WaitEdge => ({ from, to, kind: "reserved", path });
const dependsOn = (from: number, to: number): WaitEdge => ({ from, to, kind: "dependency", path: null });
const comesAfter = (from: number, to: number): WaitEdge => ({ from, to, kind: "after", path: null });

interface SeenCycle { readonly walk: readonly number[]; readonly edges: readonly string[] }

/** walk：一路走过的单；edges：排好序的等待，两张单之间有几条时谁先谁后不管。 */
const cycleOf = (edges: readonly WaitEdge[]): SeenCycle => ({
  walk: [...new Set(edges.map(({ from }) => from))],
  edges: edges.map(({ from, to, kind, path }) => `${String(from)}>${String(to)} ${kind} ${path ?? "-"}`).sort(),
});

/** 圈跟圈之间谁先谁后没有规定，按起头的单号排好再比。 */
const cyclesOf = (state: FileClaimState): readonly SeenCycle[] =>
  findWaitCycles(state).map(({ edges }) => cycleOf(edges)).sort((a, b) => (a.walk[0] ?? 0) - (b.walk[0] ?? 0));

interface CycleCase {
  readonly name: string;
  readonly state: FileClaimState;
  /** 从单号最小的那张写起，按走的次序。 */
  readonly edges: readonly WaitEdge[];
  readonly broken: Readonly<Record<string, FileClaimState>>;
}

const bothRework = stateOf([ticket(20, { holds: [B], wants: [A] }), ticket(10, { holds: [A], wants: [B] })]);
const threeFiles = stateOf([ticket(1200, { holds: [A], wants: [B] }), ticket(99, { holds: [C], wants: ["src/service"] }), ticket(300, { holds: ["app"], wants: [C] })]);
const bothTouched = stateOf([ticket(10, { holds: [], wants: [B] }), ticket(20, { holds: [], wants: [A] })], { changes: [change(10, A), change(20, B)] });
const lateDependency = stateOf([ticket(10, { holds: [A], openDependencies: [20] }), ticket(20, { holds: [B], wants: [A] })]);
const unclaimedDependency = stateOf([ticket(10, { holds: [A], openDependencies: [20] }), ticket(20, { wants: [A] })]);
const reservedDependency = stateOf([
  ticket(30, { jumpsQueue: true, wants: [A, B] }), ticket(10, { holds: [A], openDependencies: [20] }), ticket(20, { wants: [B] }),
]);
const followerWriting = stateOf([ticket(20, { holds: [A], wants: [B] }), ticket(10, { holds: [B], after: [20] })]);
const followerStopped = patched(followerWriting, 10, { wants: [A] });
const allFour = stateOf([
  ticket(40, { jumpsQueue: true, wants: [A, B] }), ticket(10, { holds: [A], after: [20] }), ticket(20, { holds: [C], openDependencies: [30] }), ticket(30, { wants: [B] }),
]);

const CASES: readonly CycleCase[] = [
  {
    name: "两张都占着，返工各要对方一份", state: bothRework, edges: [file(10, 20, B), file(20, 10, A)],
    broken: { "一张不要了": patched(bothRework, 20, { wants: [] }), "一张放掉了": patched(bothRework, 10, { holds: [] }) },
  },
  {
    name: "三张转一圈，文件夹对文件", state: threeFiles, edges: [file(99, 1200, A), file(1200, 300, B), file(300, 99, C)],
    broken: { "中间那张不要了": patched(threeFiles, 300, { wants: [] }), "中间那张只占名字开头一样的": patched(threeFiles, 300, { holds: ["app/user"] }) },
  },
  {
    name: "中途撞上：各改了一份没占的，又要对方那份", state: bothTouched, edges: [file(10, 20, B), file(20, 10, A)],
    broken: { "一张撤回了改动": { ...bothTouched, changes: [change(10, A)] } },
  },
  {
    name: "后来登记的依赖，对方等它的文件", state: lateDependency, edges: [dependsOn(10, 20), file(20, 10, A)],
    broken: { "依赖做完了": patched(lateDependency, 10, { openDependencies: [] }), "对方不要那份": patched(lateDependency, 20, { wants: [] }) },
  },
  {
    name: "依赖的那张还没占过，在等它的文件", state: unclaimedDependency, edges: [dependsOn(10, 20), file(20, 10, A)],
    broken: { "依赖做完了": patched(unclaimedDependency, 10, { openDependencies: [] }) },
  },
  {
    name: "占着的等依赖，依赖被插队的预留挡着，插队的等占着的", state: reservedDependency,
    edges: [dependsOn(10, 20), reservedBy(20, 30, B), file(30, 10, A)],
    broken: {
      "依赖做完了": patched(reservedDependency, 10, { openDependencies: [] }),
      "那张没插队": patched(reservedDependency, 30, { jumpsQueue: false }),
      "插队的请求没交": patched(reservedDependency, 30, { requested: false }),
      "被挡的已经占过，预留不挡它": patched(reservedDependency, 20, { holds: [C] }),
      "插队的排在后面": { ...reservedDependency, tickets: reservedDependency.tickets.toReversed() },
      "占着的放掉了": patched(reservedDependency, 10, { holds: [] }),
    },
  },
  {
    name: "前一张返工要后一张占着的，后一张没停", state: followerWriting, edges: [comesAfter(10, 20), file(20, 10, B)],
    broken: { "前一张合入了": patched(followerWriting, 10, { after: [] }), "前一张不多要": patched(followerWriting, 20, { wants: [] }) },
  },
  {
    name: "前一张返工要后一张占着的，后一张停着、还要前一张的", state: followerStopped,
    edges: [comesAfter(10, 20), file(10, 20, A), file(20, 10, B)],
    broken: { "前一张不多要": patched(followerStopped, 20, { wants: [] }) },
  },
  {
    name: "四样混在一个圈里", state: allFour, edges: [comesAfter(10, 20), dependsOn(20, 30), reservedBy(30, 40, B), file(40, 10, A)],
    broken: {
      "前一张合入了": patched(allFour, 10, { after: [] }), "依赖做完了": patched(allFour, 20, { openDependencies: [] }),
      "那张没插队": patched(allFour, 40, { jumpsQueue: false }), "插队的不要占着的那份": patched(allFour, 40, { wants: [B] }),
    },
  },
];

describe("谁在等谁绕成圈（标准 6）", () => {
  it.each(CASES)("报出单和文件：$name", ({ state, edges }) => {
    expect(cyclesOf(state)).toEqual([cycleOf(edges)]);
  });

  it.each(CASES.flatMap(({ name, broken }) => Object.entries(broken).map(([how, state]) => ({ name, how, state }))))(
    "断掉一环就不报：$name——$how",
    ({ state }) => {
      expect(findWaitCycles(state)).toEqual([]);
    },
  );

  it("两张之间卡着几份文件，都写出来，还是一个圈", () => {
    const state = patched(patched(bothRework, 10, { wants: [B, C] }), 20, { holds: [B, C] });
    expect(cyclesOf(state)).toEqual([cycleOf([file(10, 20, B), file(10, 20, C), file(20, 10, A)])]);
  });

  it("两个不相干的圈各报各的", () => {
    const others = [ticket(5, { holds: [C], openDependencies: [7] }), ticket(7, { wants: [C] })];
    expect(cyclesOf(stateOf([...bothRework.tickets, ...others]))).toEqual([
      cycleOf([dependsOn(5, 7), file(7, 5, C)]), cycleOf([file(10, 20, B), file(20, 10, A)]),
    ]);
  });

  it("从哪张单走进来都是同一个圈，圈外等着的不算进去", () => {
    const outside = [ticket(5, { wants: [C] }), ticket(7, { openDependencies: [300] }), ticket(9, { holds: ["x.md"], after: [1200] })];
    const tickets = [...outside, ...threeFiles.tickets];
    const expected = [cycleOf([file(99, 1200, A), file(1200, 300, B), file(300, 99, C)])];
    const turned = [...tickets.keys()].map((index) => stateOf([...tickets.slice(index), ...tickets.slice(0, index)]));
    expect(turned.map(cyclesOf)).toEqual(tickets.map(() => expected));
  });
});

/** 合成一组的圈里怎么走没有规定，只认从单号最小的那张写起、组里的等待一条不少。 */
const groupsOf = (state: FileClaimState): readonly { readonly first: number | undefined; readonly edges: readonly string[] }[] =>
  findWaitCycles(state)
    .map(({ edges }) => ({ first: edges[0]?.from, edges: cycleOf(edges).edges }))
    .sort((a, b) => (a.first ?? 0) - (b.first ?? 0));

const groupOf = (...edges: readonly WaitEdge[]): ReturnType<typeof groupsOf>[number] => ({
  first: Math.min(...edges.map(({ from }) => from)), edges: cycleOf(edges).edges,
});

describe("几个圈共用单子，合成一组只报一条（标准 6）", () => {
  it("两个圈共用一张单，单号最小的不是共用的那张，从哪张走进来都一样", () => {
    const tickets = [ticket(50, { holds: [B], wants: [A, C] }), ticket(30, { holds: [A], wants: [B] }), ticket(10, { holds: [C], wants: [B] })];
    const expected = [groupOf(file(10, 50, B), file(30, 50, B), file(50, 30, A), file(50, 10, C))];
    const turned = [...tickets.keys()].map((index) => stateOf([...tickets.slice(index), ...tickets.slice(0, index)]));
    expect(turned.map(groupsOf)).toEqual(tickets.map(() => expected));
  });

  it("两组之间只有单向的等待：各报各的，中间那条不算进去", () => {
    const state = stateOf([
      ticket(10, { holds: [A], wants: [B] }), ticket(20, { holds: [B], wants: [A, C] }),
      ticket(30, { holds: [C], wants: ["docs/d.md"] }), ticket(40, { holds: ["docs/d.md"], wants: [C] }),
    ]);
    expect(groupsOf(state)).toEqual([
      groupOf(file(10, 20, B), file(20, 10, A)), groupOf(file(30, 40, "docs/d.md"), file(40, 30, C)),
    ]);
  });
});

describe("不该报成圈的（标准 4、5、6、8）", () => {
  it.each([
    ["自己占着的又写进想占的", stateOf([ticket(10, { holds: ["src/service"], wants: [A] })], { changes: [change(10, A)] })],
    ["只是排成一串", stateOf([ticket(10, { holds: [A], wants: [B] }), ticket(20, { holds: [B], wants: [C] }), ticket(30, { holds: [C] })])],
    ["等的单不在队里", stateOf([ticket(10, { holds: [A], openDependencies: [999], after: [998] })])],
    ["两张插队的要同一个文件", stateOf([ticket(10, { jumpsQueue: true, wants: [A] }), ticket(20, { jumpsQueue: true, wants: [A] })])],
    ["只差生成的文件", { ...bothRework, generatedFiles: [B] }],
  ])("%s", (name, state) => {
    expect(findWaitCycles(state), name).toEqual([]);
  });
});

/** 跑几遍取最快的一遍：机器忙的时候不误报。 */
const fastestMs = (run: () => unknown): number =>
  Math.min(...Array.from({ length: 5 }, () => {
    const startMs = performance.now();
    run();
    return performance.now() - startMs;
  }));

describe("一次不超过 100 毫秒", () => {
  const owned = (issueNumber: number): readonly string[] => [...Array(15).keys()].map((index) => `src/part-${String(issueNumber)}/file-${String(index)}.ts`);

  it("三百张单、几千个文件", () => {
    const numbers = [...Array(300).keys()].map((index) => index + 1);
    const tickets = numbers.map((n) => ticket(n, { holds: owned(n), wants: n === 300 ? [C] : owned(n + 1) }));
    const state = stateOf(tickets, { changes: numbers.map((n) => ({ ...change(n, ""), paths: owned(n) })) });
    expect(judgeFileClaim(state, 1).state).toBe("wait");
    expect(findWaitCycles(state)).toEqual([]);
    expect(fastestMs(() => judgeFileClaim(state, 1))).toBeLessThan(100);
    expect(fastestMs(() => findWaitCycles(state))).toBeLessThan(100);
  });

  it("依赖铺得很密、但没有圈", () => {
    const numbers = [...Array(24).keys()].map((index) => index + 1);
    const state = stateOf(numbers.map((n) => ticket(n, { openDependencies: numbers.slice(n) })));
    expect(findWaitCycles(state)).toEqual([]);
    expect(fastestMs(() => findWaitCycles(state))).toBeLessThan(100);
  });

  it("几十张互相全等：合成一组一条，不逐个拆圈", () => {
    const numbers = [...Array(24).keys()].map((index) => index + 1);
    const state = stateOf(numbers.map((n) => ticket(n, { openDependencies: numbers.filter((other) => other !== n) })));
    expect(findWaitCycles(state).map(({ edges }) => edges.length)).toEqual([24 * 23]);
    expect(fastestMs(() => findWaitCycles(state))).toBeLessThan(100);
  });
});
