// 验收测试：#1227 标准 10——同一个仓库里，不会有两条删或 prune 工作目录的命令同时在跑。
// 必现的做法：在假执行器里把巡检新加的那条 `git worktree remove` 卡住，再触发另一处清理；
// 等除了被卡住的那条以外再没有命令在跑、事件循环也空转了一阵，这时另一处要么已经撞上（记进 overlaps），要么确实在排队。
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { RemoteExecParams } from "../adapters/herdr-types.ts";
import { addMember, call, okJson, runCleanups } from "./work-groups-805-test-fixture.ts";
import {
  GAP_SECONDS, SOON, addDetachedWorktree, bootOrphanGroup, createOrphanHarness, inWt, isWorktreeChange, patchRoster, patrolOnce,
  startOtherGroup, type OrphanHarness,
} from "./work-groups-gc-orphans-test-fixture.ts";
import { appendRoster } from "./work-groups-gc-sweep-test-fixture.ts";
import { queueState } from "./work-groups-queue-1098-test-fixture.ts";
import { FIRST, SECOND, expectWorktreeReaped, leadDoneFirst, rosterLists, worktreeRecord } from "./work-groups-reap-test-fixture.ts";

afterEach(runCleanups);

const DONE_BRANCH = "feat/101-done";
const OTHER_BRANCH = "feat/201-other";
const IDLE_TURNS = 200;
const DisbandSchema = z.looseObject({ worktrees: z.array(z.looseObject({ worktreePath: z.string(), status: z.string() })) });

const nextTurn = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });

interface HeldRemoval {
  /** 同时在跑的删 / prune 命令，每撞上一次记一条。 */
  readonly overlaps: readonly string[];
  isHeld(): boolean;
  /** 除被卡住的那条以外没有命令在跑，且连着 IDLE_TURNS 轮事件循环都没有新命令。 */
  othersIdle(): Promise<void>;
  release(): void;
}

/** 卡住第一条针对 `path` 的 git worktree remove，直到 release()。 */
function holdRemoval(h: OrphanHarness, path: string): HeldRemoval {
  const overlaps: string[] = [];
  const running = new Set<RemoteExecParams>();
  let started = 0;
  let held = false;
  let open: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  h.use(async (params, next) => {
    started += 1;
    if (isWorktreeChange(params)) {
      for (const other of running) if (isWorktreeChange(other)) overlaps.push(`${other.argv.join(" ")} || ${params.argv.join(" ")}`);
    }
    running.add(params);
    try {
      if (!held && isWorktreeChange(params) && params.argv.includes(path)) {
        held = true;
        await gate;
      }
      return await next();
    } finally {
      running.delete(params);
    }
  });
  return {
    overlaps,
    isHeld: () => held,
    othersIdle: async () => {
      let seen = started;
      for (let idle = 0; idle < IDLE_TURNS; idle += 1) {
        await nextTurn();
        if (running.size > 1 || started !== seen) idle = 0;
        seen = started;
      }
    },
    release: () => { open(); },
  };
}

describe("新加的删除与按单回收不撞车", () => {
  it("标准10：巡检正在删孤儿工作目录时负责人报 done，按单回收要等它删完，两边最后都收干净", async () => {
    const h = await createOrphanHarness([{ branch: DONE_BRANCH, kind: "merged" }]);
    const { world } = h.rh;
    const { server, groupId } = await bootOrphanGroup(h);
    appendRoster(h.rh, groupId, { worktrees: [worktreeRecord(h.rh, DONE_BRANCH, FIRST)] });
    // 先弄脏，免得巡检自己把 101 的工作目录收了；卡住以后再弄干净。
    world.makeDirty(DONE_BRANCH);
    const orphan = addDetachedWorktree(world.repoPath, inWt(h.rh, "orphan"), "origin/main");
    await patrolOnce(server);
    h.advanceSeconds(GAP_SECONDS + 1);
    const held = holdRemoval(h, orphan);
    const patrol = patrolOnce(server);
    try {
      await vi.waitFor(() => { expect(held.isHeld(), "巡检应开始删满间隔的孤儿").toBe(true); }, SOON);
      rmSync(join(world.worktreePath(DONE_BRANCH), "UNCOMMITTED.md"));
      const done = leadDoneFirst(server, h.rh, groupId, DONE_BRANCH);
      await vi.waitFor(() => { expect(queueState(h.rh, groupId).issueNumber, "报 done 应已推进到下一张").toBe(SECOND); }, SOON);
      await held.othersIdle();
      held.release();
      okJson(await done, "lead done #101");
    } finally {
      held.release();
      await patrol;
    }

    await expectWorktreeReaped(h.rh, groupId, DONE_BRANCH);
    expect(existsSync(orphan), "孤儿应收掉").toBe(false);
    expect(held.overlaps, "同一个仓库里不许同时跑两条删 / prune 命令").toEqual([]);
  });
});

describe("新加的删除与解散时的清理不撞车", () => {
  it("标准10：巡检正在摘验收临时目录里的 git 登记时解散另一个组，解散要等它摘完，两边最后都收干净", async () => {
    const h = await createOrphanHarness([{ branch: OTHER_BRANCH, kind: "merged" }]);
    const { world, core } = h.rh;
    const { server, groupId } = await bootOrphanGroup(h);
    const otherGroup = await startOtherGroup(server, h.rh, "m1:t2", 201);
    await addMember(h.rh, "m1:t31", otherGroup);
    appendRoster(h.rh, otherGroup, { worktrees: [worktreeRecord(h.rh, OTHER_BRANCH, 201)] });
    // 先弄脏，免得巡检抢先把 201 的工作目录收了；卡住以后再弄干净，留给解散收。
    world.makeDirty(OTHER_BRANCH);
    const scratch = world.makeDir("scratch-90");
    const nested = world.addNestedWorktree(scratch);
    patchRoster(h.rh, groupId, { completedIssues: [90] });
    appendRoster(h.rh, groupId, { scratchDirs: [{ machineCode: "m1", path: scratch, repoPath: world.repoPath, issueNumber: 90 }] });
    const held = holdRemoval(h, nested);
    const patrol = patrolOnce(server);
    try {
      await vi.waitFor(() => { expect(held.isHeld(), "巡检应开始摘已完结单的临时目录里的 git 登记").toBe(true); }, SOON);
      rmSync(join(world.worktreePath(OTHER_BRANCH), "UNCOMMITTED.md"));
      const disband = call(server, "POST", `/work-groups/${otherGroup}/disband`, {});
      await vi.waitFor(() => { expect(core.kills, "解散应已开始停成员").toContain("t31"); }, SOON);
      await held.othersIdle();
      held.release();
      const answer = await disband;
      okJson(answer, "workGroups.disband");
      expect(parseJson(answer.text, DisbandSchema).worktrees, "工作目录要由解散自己收，不是巡检抢先收掉的")
        .toEqual([expect.objectContaining({ worktreePath: world.worktreePath(OTHER_BRANCH), status: "removed" })]);
    } finally {
      held.release();
      await patrol;
    }

    await vi.waitFor(() => {
      expect(existsSync(scratch), "验收临时目录应收掉").toBe(false);
      expect(rosterLists(h.rh, groupId).scratchPaths, "登记应移出 scratchDirs").toEqual([]);
    }, SOON);
    expect(existsSync(world.worktreePath(OTHER_BRANCH)), "解散的组的工作目录应删掉").toBe(false);
    expect(held.overlaps, "同一个仓库里不许同时跑两条删 / prune 命令").toEqual([]);
  });
});
