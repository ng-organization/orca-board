import { describe, expect, it } from "vitest";
import {
  judgeFileClaim,
  type FileClaimBlocker,
  type FileClaimState,
  type FileClaimTicket,
  type FileClaimVerdict,
  type TicketChanges,
} from "./file-claims.ts";

const X = "src/service/x.ts";
const PASS: FileClaimVerdict = { state: "pass" };

const ticket = (issueNumber: number, over: Partial<FileClaimTicket> = {}): FileClaimTicket => ({
  issueNumber, holds: null, wants: [], machineCodes: [], openDependencies: [], after: [], jumpsQueue: false, requested: true, ...over,
});

const stateOf = (tickets: readonly FileClaimTicket[], over: Partial<FileClaimState> = {}): FileClaimState => ({
  tickets, changes: [], unreachable: [], generatedFiles: [], ...over,
});

const changed = (issueNumber: number | null, ...paths: readonly string[]): TicketChanges => ({
  issueNumber, machineCode: "m1", worktreePath: "/work/wt-1", paths,
});

const waitFor = (...blockers: readonly FileClaimBlocker[]): FileClaimVerdict => ({ state: "wait", blockers });
const claimed = (issueNumber: number, path: string): FileClaimBlocker => ({ kind: "claimed", issueNumber, path });
const reserved = (issueNumber: number, path: string): FileClaimBlocker => ({ kind: "reserved", issueNumber, path });

/** 20 号想占 `wants`，10 号已经占着 `holds`。 */
const against = (holds: readonly string[], wants: readonly string[], generatedFiles: readonly string[] = []): FileClaimVerdict =>
  judgeFileClaim(stateOf([ticket(10, { holds }), ticket(20, { wants })], { generatedFiles }), 20);

describe("跟别人占着的比（标准 1）", () => {
  it.each([
    ["同一个文件", X, X, X],
    ["别人占着上级文件夹", "src/service", X, X],
    ["自己要的是上级文件夹", X, "src/service", X],
    ["上级只差大小写，报更具体的那条、写法不变", "SRC/Service", "src/service/X.ts", "src/service/X.ts"],
    ["中文、带空格", "docs/设计 稿", "docs/设计 稿/文件清单.md", "docs/设计 稿/文件清单.md"],
    ["带方括号", "app/users", "app/users/[id].tsx", "app/users/[id].tsx"],
  ])("撞：%s", (name, holds, wants, path) => {
    expect(against([holds], [wants]), name).toEqual(waitFor(claimed(10, path)));
  });

  it("名字开头一样的不撞", () => {
    expect(against(["a/b"], ["a/bc.ts"])).toEqual(PASS);
  });

  it("排在后面的单已经占着，照样挡前面的", () => {
    expect(judgeFileClaim(stateOf([ticket(10, { wants: [X] }), ticket(20, { holds: [X] })]), 10)).toEqual(waitFor(claimed(20, X)));
  });

  it("别人也只是想占、没占到，普通的单不预留", () => {
    expect(judgeFileClaim(stateOf([ticket(10, { wants: [X] }), ticket(20, { wants: [X] })]), 20)).toEqual(PASS);
  });

  it("问一张不在里面的单就抛错", () => {
    expect(() => judgeFileClaim(stateOf([ticket(10)]), 11)).toThrow();
  });
});

describe("撞上时列什么（标准 1）", () => {
  it("撞了几处列几处，按单号、路径排好，输入里别的次序不影响", () => {
    const wants = ["src", "docs/设计稿.md"];
    const tickets = [ticket(1200, { holds: ["src/b.ts", "src/a.ts"] }), ticket(99, { holds: ["src/z.ts", "docs"] }), ticket(1300, { wants })];
    const expected = waitFor(claimed(99, "docs/设计稿.md"), claimed(99, "src/z.ts"), claimed(1200, "src/a.ts"), claimed(1200, "src/b.ts"));
    expect(judgeFileClaim(stateOf(tickets), 1300)).toEqual(expected);
    const flipped = tickets.map((entry) => ({ ...entry, wants: entry.wants.toReversed(), holds: entry.holds?.toReversed() ?? null }));
    expect(judgeFileClaim(stateOf(flipped), 1300)).toEqual(expected);
  });

  it("文件夹和里面的文件都写了，同一处只列一次", () => {
    expect(against([X], ["src/service", X])).toEqual(waitFor(claimed(10, X)));
  });

  it.each([
    ["大小写", "docs/README.md", "docs/readme.md"],
    ["大小写（反过来）", "docs/readme.md", "docs/README.md"],
    ["Unicode 写法", "docs/caf\u00e9.md", "docs/cafe\u0301.md"],
  ])("同一个文件只差%s：报要占的这张单自己的写法", (name, theirs, mine) => {
    expect(against([theirs], [mine]), name).toEqual(waitFor(claimed(10, mine)));
    const touched = stateOf([ticket(20, { wants: [mine] })], { changes: [changed(10, theirs)] });
    expect(judgeFileClaim(touched, 20), name).toMatchObject({ state: "wait", blockers: [{ kind: "changed", path: mine }] });
    const queued = stateOf([ticket(30, { jumpsQueue: true, wants: [theirs] }), ticket(20, { wants: [mine] })]);
    expect(judgeFileClaim(queued, 20), name).toEqual(waitFor(reserved(30, mine)));
  });

  it.each([X, "src/service"])("同一张单对同一处既占着（%s）又真改过：只报一条 claimed", (held) => {
    const state = stateOf([ticket(10, { holds: [held] }), ticket(20, { wants: [X] })], { changes: [changed(10, X)] });
    expect(judgeFileClaim(state, 20)).toEqual(waitFor(claimed(10, X)));
  });

  it("没单号的改动排在有单号的后面", () => {
    const state = stateOf([ticket(1200, { holds: ["src/b.ts"] }), ticket(1300, { wants: ["src"] })], { changes: [changed(null, "src/a.ts"), changed(99, "src/c.ts")] });
    expect(judgeFileClaim(state, 1300)).toMatchObject({
      state: "wait", blockers: [{ issueNumber: 99, path: "src/c.ts" }, { issueNumber: 1200, path: "src/b.ts" }, { issueNumber: null, path: "src/a.ts" }],
    });
  });
});

describe("跟真改过的比（标准 1、4）", () => {
  const wanting = (changes: readonly TicketChanges[]): FileClaimState => stateOf([ticket(10, { holds: [] }), ticket(20, { wants: ["src/service"] })], { changes });

  it.each([10, null])("别人真改过就撞，写明哪台机器、哪个目录（单号 %s）", (issueNumber) => {
    expect(judgeFileClaim(wanting([changed(issueNumber, X, "docs/a.md")]), 20)).toEqual(
      waitFor({ kind: "changed", issueNumber, machineCode: "m1", worktreePath: "/work/wt-1", path: X }),
    );
  });

  it("自己改过的不挡自己", () => {
    expect(judgeFileClaim(wanting([changed(20, X)]), 20)).toEqual(PASS);
  });

  it("自己占着的不挡自己再加", () => {
    const own = ticket(20, { holds: ["src/service"], wants: [X] });
    expect(judgeFileClaim(stateOf([own], { changes: [changed(20, X)] }), 20)).toEqual(PASS);
  });
});

describe("给插队的单预留（标准 5）", () => {
  const jumper = (over: Partial<FileClaimTicket> = {}): FileClaimTicket => ticket(30, { jumpsQueue: true, wants: ["src/service", "src/busy.ts"], ...over });
  const busy = ticket(40, { holds: ["src/busy.ts"] });
  const later = ticket(20, { wants: [X] });

  it("排在它后面、还没占的单等它，写明在等谁", () => {
    expect(judgeFileClaim(stateOf([busy, jumper(), later]), 20)).toEqual(waitFor(reserved(30, X)));
  });

  it("插队的那张自己只等占着的", () => {
    expect(judgeFileClaim(stateOf([busy, jumper(), later]), 30)).toEqual(waitFor(claimed(40, "src/busy.ts")));
  });

  it.each<readonly [string, Partial<FileClaimTicket>]>([
    ["没插队", { jumpsQueue: false }],
    ["依赖没做完", { openDependencies: [40] }],
    ["请求没交", { requested: false }],
    ["已经占过，现在是要加文件", { holds: ["docs/a.md"] }],
  ])("%s就不预留", (name, over) => {
    expect(judgeFileClaim(stateOf([busy, jumper(over), later]), 20), name).toEqual(PASS);
  });

  it("不挡排在它前面的", () => {
    expect(judgeFileClaim(stateOf([busy, later, jumper()]), 20)).toEqual(PASS);
  });

  it.each([[["docs/b.md"]], [[]]])("不挡已经占过的单加文件（手里有 %j）", (holds) => {
    expect(judgeFileClaim(stateOf([busy, jumper(), { ...later, holds }]), 20)).toEqual(PASS);
  });

  it("两张都插队：前面那张先占，后面那张等它", () => {
    const state = stateOf([ticket(30, { jumpsQueue: true, wants: [X] }), ticket(20, { jumpsQueue: true, wants: [X] })]);
    expect([judgeFileClaim(state, 30), judgeFileClaim(state, 20)]).toEqual([PASS, waitFor(reserved(30, X))]);
  });
});

describe("有机器查不到（标准 7）", () => {
  const down = [{ machineCode: "m2", reason: "ssh timeout" }, { machineCode: "m9", reason: "no route" }];
  const other = ticket(10, { holds: ["docs/a.md"], machineCodes: ["m1", "m2"] });
  const asking = ticket(20, { wants: [X] });

  it("占用表里有单子在那台上：查不到，写明哪台、为什么，没关系的机器不列", () => {
    const third = ticket(15, { holds: ["docs/b.md"], machineCodes: ["m2"] });
    expect(judgeFileClaim(stateOf([other, third, asking], { unreachable: down }), 20)).toEqual({
      state: "unknown", machines: [{ machineCode: "m2", reason: "ssh timeout" }],
    });
  });

  it("连不上的机器上只有要占的这张单自己：也是查不到", () => {
    const own = ticket(20, { wants: [X], machineCodes: ["m2"] });
    expect(judgeFileClaim(stateOf([own], { unreachable: down }), 20)).toEqual({
      state: "unknown", machines: [{ machineCode: "m2", reason: "ssh timeout" }],
    });
  });

  it("占用表里没有那台：不影响", () => {
    expect(judgeFileClaim(stateOf([{ ...other, machineCodes: ["m1"] }, asking], { unreachable: down }), 20)).toEqual(PASS);
  });

  it("确实撞了的先报撞", () => {
    const holding = stateOf([{ ...other, holds: [X] }, asking], { unreachable: down });
    expect(judgeFileClaim(holding, 20)).toEqual(waitFor(claimed(10, X)));
    const touching = stateOf([other, asking], { unreachable: down, changes: [changed(null, X)] });
    expect(judgeFileClaim(touching, 20)).toMatchObject({ state: "wait", blockers: [{ kind: "changed", path: X }] });
  });
});

describe("程序生成的文件（标准 8）", () => {
  const OPENAPI = "docs/reference/openapi.json";

  it("列了的，两张都写也不撞；没列的照算", () => {
    expect(against([OPENAPI], [OPENAPI], [OPENAPI])).toEqual(PASS);
    expect(against([OPENAPI, X], [OPENAPI, X], [OPENAPI])).toEqual(waitFor(claimed(10, X)));
    expect(against([OPENAPI], [OPENAPI], ["docs/reference/other.json"])).toEqual(waitFor(claimed(10, OPENAPI)));
  });

  it("列的是文件夹，里面的也算；名字开头一样的不算", () => {
    expect(against(["src/generated/a.ts"], ["src/generated/a.ts"], ["src/generated"])).toEqual(PASS);
    expect(against(["src/generated-by-hand.ts"], ["src/generated-by-hand.ts"], ["src/generated"])).toEqual(waitFor(claimed(10, "src/generated-by-hand.ts")));
  });

  it("一边写的是上级文件夹：只碰上生成的文件不撞，文件夹里别的照撞", () => {
    expect(against([OPENAPI], ["docs"], [OPENAPI])).toEqual(PASS);
    expect(against(["docs"], [OPENAPI], [OPENAPI])).toEqual(PASS);
    expect(against([OPENAPI, "docs/a.md"], ["docs"], [OPENAPI])).toEqual(waitFor(claimed(10, "docs/a.md")));
  });

  it("真改过的一样去掉", () => {
    const state = stateOf([ticket(20, { wants: ["docs"] })], { changes: [changed(10, OPENAPI)], generatedFiles: [OPENAPI] });
    expect(judgeFileClaim(state, 20)).toEqual(PASS);
  });

  it("预留的一样去掉", () => {
    const state = stateOf([ticket(30, { jumpsQueue: true, wants: [OPENAPI] }), ticket(20, { wants: [OPENAPI] })], { generatedFiles: [OPENAPI] });
    expect(judgeFileClaim(state, 20)).toEqual(PASS);
  });
});
