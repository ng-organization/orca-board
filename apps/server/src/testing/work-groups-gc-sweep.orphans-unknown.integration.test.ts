// 验收测试：#1227 标准 4（查不出来、删之前情况变了）、标准 5（默认分支从仓库读）。
import { existsSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { RemoteExecParams } from "../adapters/herdr-types.ts";
import { runCleanups } from "./work-groups-805-test-fixture.ts";
import {
  GAP_SECONDS, SOON, addDetachedWorktree, bootOrphanGroup, createOrphanHarness, inWt, isRemovalOf, isWorktreeList, patrolOnce,
  patrolPastGap, runGit, touches, type OrphanHarness,
} from "./work-groups-gc-orphans-test-fixture.ts";
import { appendRoster } from "./work-groups-gc-sweep-test-fixture.ts";
import { createReapWorld } from "./work-groups-reap-git-test-fixture.ts";
import { FIRST, worktreeRecord } from "./work-groups-reap-test-fixture.ts";

afterEach(runCleanups);

const ANCHOR = "feat/101-anchor";
const isolated = async () => {
  const h = await createOrphanHarness([{ branch: ANCHOR, kind: "open" }]);
  const booted = await bootOrphanGroup(h);
  appendRoster(h.rh, booted.groupId, { worktrees: [worktreeRecord(h.rh, ANCHOR, FIRST)] });
  const orphan = (name: string, ref = "origin/main"): string => addDetachedWorktree(h.rh.world.repoPath, inWt(h.rh, name), ref);
  return { h, ...booted, orphan };
};

async function expectGone(paths: readonly string[], label: string): Promise<void> {
  await vi.waitFor(() => { expect(paths.filter((path) => existsSync(path)), label).toEqual([]); }, SOON);
}

const missing = (paths: readonly string[]): readonly string[] => paths.filter((path) => !existsSync(join(path, ".git")));

/** 除了删除命令，凡是命中 `match` 的都按 `fail` 回。 */
function failChecks(h: OrphanHarness, path: string, match: (params: RemoteExecParams) => boolean, fail: () => ReturnType<typeof fakeHcExecResult>): void {
  h.use((params, next) => (match(params) && !isRemovalOf(params, path) ? Promise.resolve().then(fail) : next()));
}

describe("巡检收孤儿工作目录：查不出来就不动", () => {
  it("标准4：看改动失败、命令发不出去、超时、判不出是不是祖先，各自那一个不动，其余照收", async () => {
    const { h, server, orphan } = await isolated();
    const normal = orphan("normal");
    const [statusFails, throws, timesOut] = [orphan("status-fails"), orphan("throws"), orphan("times-out")];
    const ancestorFails = orphan("ancestor-fails", "origin/main~1");
    const sha = runGit(ancestorFails, "rev-parse", "HEAD");
    failChecks(h, statusFails, (p) => touches(p, statusFails), () => fakeHcExecResult({ code: 128, stderr: "fatal: unable to read index\n" }));
    failChecks(h, throws, (p) => touches(p, throws), () => { throw new Error("machine.exec transport closed"); });
    failChecks(h, timesOut, (p) => touches(p, timesOut), () => fakeHcExecResult({ code: null, timedOut: true }));
    failChecks(h, ancestorFails, (p) => basename(p.argv[0] ?? "") === "git" && !p.argv.includes("status") && (touches(p, ancestorFails) || p.argv.some((arg) => arg.includes(sha))),
      () => fakeHcExecResult({ code: 128, stderr: "fatal: bad object\n" }));

    await patrolPastGap(h, server);

    await expectGone([normal], "查得清楚的孤儿应照收");
    expect(missing([statusFails, throws, timesOut, ancestorFails]), "查不出来的一律不许删").toEqual([]);
  });

  it("标准4：判不出活终端在不在里面时不动，判得出以后再收", async () => {
    const { h, server, orphan } = await isolated();
    const target = orphan("behind-link");
    const link = join(h.rh.world.root, "link-to-target");
    symlinkSync(target, link);
    await h.rh.core.addTerminal("m1:t9", {}, link);
    let blind = true;
    h.use((params, next) => (blind && params.argv.includes(link) ? Promise.resolve(fakeHcExecResult({ code: null, timedOut: true })) : next()));

    await patrolPastGap(h, server);
    expect(missing([target]), "活终端的位置没查出来，不许删").toEqual([]);
    blind = false;
    await h.rh.core.finish("m1:t9");
    await patrolPastGap(h, server);
    await expectGone([target], "终端退出、都查得清楚以后应收掉");
  });

  it("标准4：巡检中途被登记的、中途进了活终端的、删之前刚写进新文件的都不动", async () => {
    const { h, server, groupId, orphan } = await isolated();
    const [normal, registered, entered, written] = [orphan("normal"), orphan("registered"), orphan("entered"), orphan("written")];
    await patrolOnce(server);
    h.advanceSeconds(GAP_SECONDS + 1);
    let changed = false;
    h.use(async (params, next) => {
      if (isRemovalOf(params, written)) writeFileSync(join(written, "just-now.md"), "new work\n", "utf8");
      if (isWorktreeList(params) && !changed) {
        changed = true;
        appendRoster(h.rh, groupId, { worktrees: [{ machineCode: "m1", branch: "feat/late", repoPath: h.rh.world.repoPath, worktreePath: registered, issueNumber: FIRST }] });
        await h.rh.core.addTerminal("m1:t9", {}, entered);
      }
      return next();
    });

    await patrolOnce(server);

    await expectGone([normal], "没变化的孤儿应照收");
    expect(missing([registered]), "删之前已被登记进组文档").toEqual([]);
    expect(missing([entered]), "删之前已有活终端进去").toEqual([]);
    expect(missing([written]), "删之前刚写了新文件").toEqual([]);
    expect(existsSync(join(written, "just-now.md")), "刚写的文件不许丢").toBe(true);
  });
});

describe("巡检收孤儿工作目录：默认分支", () => {
  it("标准5：默认分支叫 trunk 时按 trunk 判，不看 main", async () => {
    const { h, server, orphan } = await isolated();
    const { world } = h.rh;
    const remote = join(world.root, "remote.git");
    runGit(remote, "branch", "trunk", "main~1");
    runGit(remote, "symbolic-ref", "HEAD", "refs/heads/trunk");
    runGit(world.repoPath, "fetch", "-q", "origin");
    runGit(world.repoPath, "remote", "set-head", "origin", "trunk");
    const onTrunk = orphan("on-trunk", "origin/trunk");
    const onlyOnMain = orphan("only-on-main", "origin/main");

    await patrolPastGap(h, server);

    await expectGone([onTrunk], "已在默认分支 trunk 里的孤儿应收掉");
    expect(missing([onlyOnMain]), "只在 main、不在默认分支 trunk 里的不许删").toEqual([]);
  });

  it("标准4：默认分支读不出来的仓库一个都不收，读得出来的照收", async () => {
    const { h, server, groupId, orphan } = await isolated();
    const normal = orphan("normal");
    const other = createReapWorld(join(h.rh.world.root, "headless"), [{ branch: ANCHOR, kind: "open" }]);
    runGit(join(other.root, "remote.git"), "symbolic-ref", "HEAD", "refs/heads/gone");
    runGit(other.repoPath, "remote", "set-head", "origin", "--delete");
    const headless = addDetachedWorktree(other.repoPath, join(other.root, "wt", "headless"), "origin/main");
    appendRoster(h.rh, groupId, {
      worktrees: [{ machineCode: "m1", branch: ANCHOR, repoPath: other.repoPath, worktreePath: other.worktreePath(ANCHOR), issueNumber: FIRST }],
    });

    await patrolPastGap(h, server);

    await expectGone([normal], "默认分支读得出来的仓库里，孤儿应照收");
    expect(missing([headless]), "默认分支读不出来，不许删").toEqual([]);
  });
});
