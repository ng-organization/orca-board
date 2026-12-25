// 验收测试：收孤儿工作目录时，查桌面工人注册表那会儿进了人的目录必须留下（最后一次查活终端以后紧接着删）；
// 仓库登记成符号链接写法时，也要跟真实路径写法排同一条队。
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { runCleanups } from "../testing/work-group-server-test-fixture.ts";
import {
  GAP_SECONDS, SOON, addDetachedWorktree, bootOrphanGroup, createOrphanHarness, inWt, isRemovalOf, isWorktreeList, patrolOnce, patrolPastGap,
} from "../testing/work-groups-gc-orphans-test-fixture.ts";
import { appendRoster } from "../testing/work-groups-gc-sweep-test-fixture.ts";
import { FIRST, worktreeRecord } from "../testing/work-groups-reap-test-fixture.ts";
import { runInRepoQueue } from "./work-group-repo-queue.ts";

afterEach(runCleanups);

const ANCHOR = "feat/101-anchor";
const IDLE_TURNS = 200;
const nextTurn = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });

it("查注册表时有活终端进了孤儿工作目录 → 目录留着；没人进的照收", async () => {
  const h = await createOrphanHarness([{ branch: ANCHOR, kind: "open" }]);
  const { world, core } = h.rh;
  const registryDir = join(world.root, "registry");
  mkdirSync(registryDir);
  const registry = join(registryDir, "gemini-workers.json");
  writeFileSync(registry, `${JSON.stringify({ projects: {} })}\n`, "utf8");
  const entered = addDetachedWorktree(world.repoPath, inWt(h.rh, "entered"), "origin/main");
  const empty = addDetachedWorktree(world.repoPath, inWt(h.rh, "empty"), "origin/main");
  let arrived = false;
  h.use(async (params, next) => {
    if (!arrived && params.argv.includes(registry) && params.argv.includes(entered)) {
      arrived = true;
      await core.addTerminal("m1:t9", {}, entered);
    }
    return next();
  });
  const { server, groupId } = await bootOrphanGroup(h, { desktopRegistryPath: () => registry });
  appendRoster(h.rh, groupId, { worktrees: [worktreeRecord(h.rh, ANCHOR, FIRST)] });

  await patrolPastGap(h, server);

  await vi.waitFor(() => { expect(existsSync(empty), "没人在里面的孤儿应照收").toBe(false); }, SOON);
  expect(arrived, "前提：查注册表那会儿确实进了人").toBe(true);
  expect(existsSync(join(entered, ".git")), "删之前已经有活终端在里面，目录不许删").toBe(true);
});

it("仓库登记成符号链接写法：真实路径那边正占着队时，巡检收孤儿工作目录要等它做完", async () => {
  const h = await createOrphanHarness([{ branch: ANCHOR, kind: "open" }]);
  const { world } = h.rh;
  const repoAlias = join(world.root, "repo-alias");
  symlinkSync(world.repoPath, repoAlias);
  const orphan = addDetachedWorktree(world.repoPath, inWt(h.rh, "orphan"), "origin/main");
  const { server, groupId } = await bootOrphanGroup(h);
  appendRoster(h.rh, groupId, { worktrees: [{ ...worktreeRecord(h.rh, ANCHOR, FIRST), repoPath: repoAlias }] });
  await patrolOnce(server);
  h.advanceSeconds(GAP_SECONDS + 1);

  let started = 0;
  let running = 0;
  let removing = false;
  const gate = Promise.withResolvers<undefined>();
  const holders: Promise<undefined>[] = [];
  h.use(async (params, next) => {
    started += 1;
    running += 1;
    // 登记着的目录先判完，才轮到列孤儿：这时再从真实路径那边占住队。
    if (isWorktreeList(params) && holders.length === 0) holders.push(runInRepoQueue({ machine: LOCAL_MACHINE_CODE, repoPath: world.repoPath }, () => gate.promise));
    removing ||= isRemovalOf(params, orphan);
    try {
      return await next();
    } finally {
      running -= 1;
    }
  });
  const patrol = patrolOnce(server);
  try {
    await vi.waitFor(() => { expect(holders, "前提：巡检列过这个仓库的工作目录，队已占住").toHaveLength(1); }, SOON);
    let seen = started;
    for (let idle = 0; idle < IDLE_TURNS; idle += 1) {
      await nextTurn();
      if (running > 0 || started !== seen) idle = 0;
      seen = started;
    }
    expect(removing, "同一个仓库还有人占着队，不许抢先删").toBe(false);
  } finally {
    gate.resolve(undefined);
    await Promise.all([...holders, patrol]);
  }
  await vi.waitFor(() => { expect(existsSync(orphan), "轮到以后照收").toBe(false); }, SOON);
});
