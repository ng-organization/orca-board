// 验收测试：#1186、#1188——报 done 或合入后，巡检清扫和按单收会同时收同一个工作目录，两条 git worktree remove 互踩、都失败，
// 目录删了但本地分支和组文档登记留着。这里把两张单各自的触发方式都做成必现。
// 黑盒：真后台 + 假 herdr-core + 真 git 仓库 + 假 GitHub，只经 HTTP 调用；约定见 work-groups-reap-test-fixture.ts 开头。
// 卡法：第一条 worktree remove 先不跑，直到第二条改动类命令（worktree remove / prune、branch -D）出现，或到 HOLD 上限才放行。
// 清理会排队时第二条不会出现，到点放行后照常收完；不排队时第二条一定在第一条结束前开始。
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { SETTLE, call, okJson, runCleanups } from "./work-groups-805-test-fixture.ts";
import { isMutating } from "./work-groups-reap-queue-1186-test-fixture.ts";
import {
  FIRST, bootReapGroup, createReapHarness, expectWorktreeKept, expectWorktreeReaped, leadDoneFirst, seedRoster, worktreeRecord,
  type ReapHarness,
} from "./work-groups-reap-test-fixture.ts";

afterEach(runCleanups);

const HOLD = { timeout: 800, interval: 10 } as const;
const DONE_BRANCH = "feat/101-done";
const FRESH_BRANCH = "feat/101-fresh";

interface MutationSpan {
  readonly command: string;
  readonly startedAt: number;
  endedAt: number | null;
}

interface HeldHarness {
  readonly rh: ReapHarness;
  readonly spans: readonly MutationSpan[];
}

/** 在夹具的 machine.exec 外包一层：记下改动类命令的起止次序，并按上面的卡法卡住第一条 worktree remove。 */
function holdFirstRemove(rh: ReapHarness): HeldHarness {
  const spans: MutationSpan[] = [];
  let step = 0;
  let held = false;
  const base = rh.ports.client;
  const execOnMachine: HerdrClientPort["execOnMachine"] = async (params) => {
    if (!isMutating(params.argv)) return base.execOnMachine(params);
    const span: MutationSpan = { command: params.argv.join(" "), startedAt: (step += 1), endedAt: null };
    spans.push(span);
    if (!held && params.argv.includes("remove")) {
      held = true;
      // 到上限还没等到第二条也放行：会排队的实现就是这样，所以这里不看等没等到。
      await Promise.allSettled([vi.waitFor(() => { expect(spans.length).toBeGreaterThan(1); }, HOLD)]);
    }
    try {
      return await base.execOnMachine(params);
    } finally {
      span.endedAt = step += 1;
    }
  };
  return { rh: { ...rh, ports: { ...rh.ports, client: { ...base, execOnMachine } } }, spans };
}

/** 等第一条放行、已发出的改动类命令都跑完，再看有没有起止重叠的。 */
async function expectNoOverlap(spans: readonly MutationSpan[]): Promise<void> {
  await vi.waitFor(() => {
    expect(spans.length, "应该动手收过工作目录").toBeGreaterThan(0);
    expect(spans.filter((s) => s.endedAt === null).map((s) => s.command), "命令应该都跑完").toEqual([]);
  }, SETTLE);
  const overlapping = spans.flatMap((a, i) => spans.slice(i + 1).filter((b) => a.endedAt === null || b.startedAt < a.endedAt).map((b) => [a.command, b.command]));
  expect(overlapping, "删目录、清登记、删分支这几类 git 命令，在一个仓库里必须前一条跑完才开始下一条").toEqual([]);
}

async function expectFullyReaped(held: HeldHarness, groupId: string): Promise<void> {
  await expectNoOverlap(held.spans);
  await expectWorktreeReaped(held.rh, groupId, DONE_BRANCH);
  await expectNoOverlap(held.spans);
}

describe("#1186 / #1188 同一仓库的工作目录清理要排队", () => {
  it("标准1（#1186）：负责人报 done #101 同时触发巡检清扫和按单收 → 改动类 git 命令不重叠，目录、本地分支、登记三样都没了", async () => {
    const held = holdFirstRemove(await createReapHarness([{ branch: DONE_BRANCH, kind: "merged" }]));
    const { server, groupId } = await bootReapGroup(held.rh);
    seedRoster(held.rh, groupId, { worktrees: [worktreeRecord(held.rh, DONE_BRANCH, FIRST)] });

    okJson(await leadDoneFirst(server, held.rh, groupId, DONE_BRANCH), "lead done #101");

    await expectFullyReaped(held, groupId);
    expect(held.rh.world.worktreeList(), "主仓库不应留下已收工作目录的登记").not.toContain(held.rh.world.worktreePath(DONE_BRANCH));
  });

  it("标准2（#1188）：POST /work-groups/{groupId}/merge 回 merged 同时触发巡检清扫和按单收 → 改动类 git 命令不重叠，目录、本地分支、登记三样都没了；同单没有 PR 的新分支保留", async () => {
    const held = holdFirstRemove(await createReapHarness([{ branch: FRESH_BRANCH, kind: "fresh" }, { branch: DONE_BRANCH, kind: "merged" }]));
    const { server, groupId } = await bootReapGroup(held.rh);
    seedRoster(held.rh, groupId, { worktrees: [worktreeRecord(held.rh, FRESH_BRANCH, FIRST), worktreeRecord(held.rh, DONE_BRANCH, FIRST)] });
    const pr = held.rh.github.prOf(DONE_BRANCH);

    const merged = okJson(await call(server, "POST", `/work-groups/${groupId}/merge`, { pr: pr.number, headCommit: pr.headRefOid }), "workGroups.merge");
    expect(merged).toMatchObject({ status: "merged" });

    await expectFullyReaped(held, groupId);
    expect(held.rh.world.worktreeList(), "主仓库不应留下已收工作目录的登记").not.toContain(held.rh.world.worktreePath(DONE_BRANCH));
    expectWorktreeKept(held.rh, groupId, FRESH_BRANCH, "0 提交新分支、没有已合入 PR");
  });
});
