// 验收测试：#1227 标准 6（受管根目录以外只记日志）、标准 7（一个仓库或一台机器查失败不影响其余）。
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { runCleanups } from "./work-groups-805-test-fixture.ts";
import {
  GAP_SECONDS, SOON, addDetachedWorktree, bootOrphanGroup, createOrphanHarness, inWt, patrolOnce, patrolPastGap, touches, type LogRecord,
} from "./work-groups-gc-orphans-test-fixture.ts";
import { appendRoster } from "./work-groups-gc-sweep-test-fixture.ts";
import { createReapWorld } from "./work-groups-reap-git-test-fixture.ts";
import { FIRST, worktreeRecord } from "./work-groups-reap-test-fixture.ts";

afterEach(runCleanups);

const ANCHOR = "feat/101-anchor";
const MS_PER_SECOND = 1_000;

/** 字段值（可嵌套）里有没有正好等于 `wanted` 的字符串。 */
function holds(value: unknown, wanted: string): boolean {
  if (typeof value === "string") return value === wanted;
  return typeof value === "object" && value !== null && Object.values(value).some((child) => holds(child, wanted));
}

const about = (logs: readonly LogRecord[], path: string): readonly LogRecord[] => logs.filter((log) => holds(log.fields, path));

describe("巡检收孤儿工作目录：范围", () => {
  it("标准6：受管根目录以外的未登记工作目录只记一条带机器、仓库、路径的日志，冷却间隔内不重复记，绝不删", async () => {
    const h = await createOrphanHarness([{ branch: ANCHOR, kind: "open" }]);
    const { world } = h.rh;
    const { server, groupId } = await bootOrphanGroup(h);
    appendRoster(h.rh, groupId, { worktrees: [worktreeRecord(h.rh, ANCHOR, FIRST)] });
    const outside = addDetachedWorktree(world.repoPath, join(world.root, "elsewhere", "leftover"), "origin/main");
    // 名字以受管根目录开头、但不在它下面。
    const lookalike = addDetachedWorktree(world.repoPath, join(world.root, "wt-old", "leftover"), "origin/main");

    for (let round = 0; round < 5; round += 1) {
      await patrolOnce(server);
      h.advanceSeconds(GAP_SECONDS / 2 - 1);
    }

    for (const path of [outside, lookalike]) {
      const found = about(h.logs, path);
      expect(found.length, `应记下 ${basename(join(path, ".."))} 下没登记的工作目录`).toBeGreaterThan(0);
      expect(found.filter((log) => !holds(log.fields, "m1") || !holds(log.fields, world.repoPath)), "日志要带机器和仓库").toEqual([]);
      const gaps = found.slice(1).map((log, index) => log.atMs - (found[index]?.atMs ?? 0));
      expect(gaps.filter((ms) => ms < GAP_SECONDS * MS_PER_SECOND), "冷却间隔内不许重复记").toEqual([]);
      expect(existsSync(join(path, ".git")), "受管根目录以外的绝不删").toBe(true);
      expect(world.worktreeList(), "git 登记也不许摘").toContain(path);
    }
  });

  it("标准7：排在前面的一个仓库查失败、一台机器整个连不上，排在后面的仓库照收", async () => {
    const h = await createOrphanHarness([{ branch: ANCHOR, kind: "open" }]);
    const { world } = h.rh;
    const { server, groupId } = await bootOrphanGroup(h);
    const broken = createReapWorld(join(world.root, "broken"), [{ branch: ANCHOR, kind: "open" }]);
    const inBroken = addDetachedWorktree(broken.repoPath, join(broken.root, "wt", "orphan"), "origin/main");
    const healthy = addDetachedWorktree(world.repoPath, inWt(h.rh, "orphan"), "origin/main");
    const remoteRepo = "/srv/repos/widgets";
    appendRoster(h.rh, groupId, {
      worktrees: [
        { machineCode: "m2", branch: ANCHOR, repoPath: remoteRepo, worktreePath: "/srv/worktrees/anchor", issueNumber: FIRST },
        { machineCode: "m1", branch: ANCHOR, repoPath: broken.repoPath, worktreePath: broken.worktreePath(ANCHOR), issueNumber: FIRST },
        worktreeRecord(h.rh, ANCHOR, FIRST),
      ],
    });
    h.use((params, next) => {
      if (params.onLocalCore !== true) return Promise.reject(new Error("machine box2 is unreachable"));
      return params.argv.includes("worktree") && touches(params, broken.repoPath)
        ? Promise.resolve(fakeHcExecResult({ code: 128, stderr: "fatal: not a git repository\n" }))
        : next();
    });

    await patrolPastGap(h, server);

    await vi.waitFor(() => { expect(existsSync(healthy), "没出错的仓库里，孤儿应照收").toBe(false); }, SOON);
    expect(existsSync(join(inBroken, ".git")), "查失败的仓库不许删").toBe(true);
  });
});
