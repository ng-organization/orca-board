// 验收测试：按单回收、巡检（含孤儿工作目录）收掉工作目录以后，桌面工人注册表里指向它的死条目也被剔掉；
// 删前解开符号链接，且目录已删但删分支失败（branch_delete_failed）的结果也要剔除。
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrExecResult, RemoteExecParams } from "../adapters/herdr-types.ts";
import { okJson, runCleanups } from "../testing/work-group-server-test-fixture.ts";
import {
  SOON, addDetachedWorktree, bootOrphanGroup, createOrphanHarness, inWt, isRemovalOf, patrolOnce, patrolPastGap, type OrphanHarness,
} from "../testing/work-groups-gc-orphans-test-fixture.ts";
import { appendRoster, runLocalCommand } from "../testing/work-groups-gc-sweep-test-fixture.ts";
import { FIRST, leadDoneFirst, worktreeRecord } from "../testing/work-groups-reap-test-fixture.ts";

afterEach(runCleanups);

const DONE_BRANCH = "feat/101-done";
const OPEN_BRANCH = "feat/101-open";
const UNRELATED = "/srv/gone/long-ago";
const HEADER = { version: 3, future_field: { nested: ["keep", null] } } as const;
const RegistrySchema = z.looseObject({ projects: z.record(z.string(), z.unknown()) });

function runRegistryCommand(
  root: string,
  registryDir: string,
  params: RemoteExecParams,
  next: () => Promise<HerdrExecResult>,
): Promise<HerdrExecResult> {
  const stdinText = params.inputBase64 === undefined ? "" : Buffer.from(params.inputBase64, "base64").toString("utf8");
  if (![...params.argv, stdinText].some((text) => text.includes(registryDir))) return next();
  if (params.onLocalCore !== true) return Promise.resolve(fakeHcExecResult({ code: 1, stderr: "the registry lives on m1\n" }));
  const argv = ["env", `HOME=${root}`, `TMPDIR=${root}`, ...params.argv];
  if (params.inputBase64 === undefined) return runLocalCommand(argv, params.cwd ?? root, params.timeoutSeconds);
  const input = join(root, "registry-stdin");
  writeFileSync(input, Buffer.from(params.inputBase64, "base64"));
  return runLocalCommand(["sh", "-c", 'input=$1; shift; exec "$@" <"$input"', "sh", input, ...argv], params.cwd ?? root, params.timeoutSeconds);
}

function useRegistry(h: OrphanHarness, paths: readonly string[]) {
  const { root } = h.rh.world;
  const file = join(root, "registry", "gemini-workers.json");
  const registryDir = dirname(file);
  mkdirSync(registryDir, { recursive: true });
  const projects = Object.fromEntries([...paths, UNRELATED].map((path, index) => [path, { window_id: index + 7 }]));
  writeFileSync(file, `${JSON.stringify({ ...HEADER, updated_at: "2026-12-01T00:00:00Z", projects }, null, 2)}\n`, "utf8");
  h.use((params, next) => runRegistryCommand(root, registryDir, params, next));
  return {
    inject: { desktopRegistryPath: (): string => file },
    keys: (): readonly string[] => Object.keys(parseJson(readFileSync(file, "utf8"), RegistrySchema).projects).sort(),
    read: () => parseJson(readFileSync(file, "utf8"), RegistrySchema),
  };
}

async function triggerReapByRoute(
  route: "巡检" | "按单回收",
  h: OrphanHarness,
  server: Awaited<ReturnType<OrphanHarness["boot"]>>,
  groupId: string,
  donePath: string,
): Promise<void> {
  if (route === "巡检") {
    await patrolOnce(server);
    return;
  }
  h.rh.world.makeDirty(DONE_BRANCH);
  await patrolOnce(server);
  rmSync(join(donePath, "UNCOMMITTED.md"));
  okJson(await leadDoneFirst(server, h.rh, groupId, DONE_BRANCH), "lead done #101");
}

describe("收掉工作目录以后剔除桌面工人注册表里的死条目", () => {
  it("巡检收掉登记的工作目录和孤儿工作目录，注册表里这两条去掉，还在的目录、无关死条目与未知字段原样保留", async () => {
    const h = await createOrphanHarness([{ branch: DONE_BRANCH, kind: "merged" }, { branch: OPEN_BRANCH, kind: "open" }]);
    const { world } = h.rh;
    const done = world.worktreePath(DONE_BRANCH);
    const open = world.worktreePath(OPEN_BRANCH);
    const orphan = addDetachedWorktree(world.repoPath, inWt(h.rh, "orphan"), "origin/main");
    const registry = useRegistry(h, [done, open, orphan]);
    const { server, groupId } = await bootOrphanGroup(h, registry.inject);
    appendRoster(h.rh, groupId, { worktrees: [worktreeRecord(h.rh, DONE_BRANCH, FIRST), worktreeRecord(h.rh, OPEN_BRANCH, FIRST)] });

    await patrolPastGap(h, server);

    await vi.waitFor(() => {
      expect([done, orphan].filter((path) => existsSync(path)), "两个工作目录都应收掉").toEqual([]);
      expect(registry.keys(), "只去掉这次收掉的两条").toEqual([open, UNRELATED].sort());
    }, SOON);
    expect(registry.read(), "其它字段原样保留").toMatchObject(HEADER);
  });

  it("负责人报 done 按单收掉工作目录，注册表里这一条也去掉", async () => {
    const h = await createOrphanHarness([{ branch: DONE_BRANCH, kind: "merged" }, { branch: OPEN_BRANCH, kind: "open" }]);
    const { world } = h.rh;
    const done = world.worktreePath(DONE_BRANCH);
    const open = world.worktreePath(OPEN_BRANCH);
    const registry = useRegistry(h, [done, open]);
    const { server, groupId } = await bootOrphanGroup(h, registry.inject);
    appendRoster(h.rh, groupId, { worktrees: [worktreeRecord(h.rh, DONE_BRANCH, FIRST), worktreeRecord(h.rh, OPEN_BRANCH, FIRST)] });

    await triggerReapByRoute("按单回收", h, server, groupId, done);

    await vi.waitFor(() => {
      expect(existsSync(done), "按单回收应收掉工作目录").toBe(false);
      expect(registry.keys(), "只去掉这次收掉的一条").toEqual([open, UNRELATED].sort());
    }, SOON);
  });

  it("登记路径经过符号链接、注册表存真实路径：删目录后符号链接一并消失也能剔除", async () => {
    const h = await createOrphanHarness([{ branch: DONE_BRANCH, kind: "merged" }, { branch: OPEN_BRANCH, kind: "open" }]);
    const { world } = h.rh;
    const done = world.worktreePath(DONE_BRANCH);
    const open = world.worktreePath(OPEN_BRANCH);
    const alias = join(world.root, "wt-alias");
    symlinkSync(dirname(done), alias);
    const viaAlias = join(alias, basename(done));
    h.use(async (params, next) => {
      const res = await next();
      if (res.code === 0 && isRemovalOf(params, viaAlias) && existsSync(alias)) rmSync(alias);
      return res;
    });
    const registry = useRegistry(h, [done, open]);
    const { server, groupId } = await bootOrphanGroup(h, registry.inject);
    appendRoster(h.rh, groupId, {
      worktrees: [{ ...worktreeRecord(h.rh, DONE_BRANCH, FIRST), worktreePath: viaAlias }, worktreeRecord(h.rh, OPEN_BRANCH, FIRST)],
    });

    await patrolOnce(server);

    await vi.waitFor(() => {
      expect(existsSync(done), "工作目录应收掉").toBe(false);
      expect(existsSync(alias), "前提：删完后符号链接已不在").toBe(false);
      expect(registry.keys(), "删前解析过真实路径，注册表里的真实路径条目应被剔掉").toEqual([open, UNRELATED].sort());
    }, SOON);
  });

  it.each(["巡检", "按单回收"] as const)("%s时目录已删但删本地分支失败（branch_delete_failed），注册表条目照样剔除", async (route) => {
    const h = await createOrphanHarness([{ branch: DONE_BRANCH, kind: "merged" }, { branch: OPEN_BRANCH, kind: "open" }]);
    const { world } = h.rh;
    const done = world.worktreePath(DONE_BRANCH);
    const open = world.worktreePath(OPEN_BRANCH);
    h.use((params, next) => {
      if (basename(params.argv[0] ?? "") === "git" && params.argv.includes("branch") && params.argv.includes("-D")) {
        return Promise.resolve(fakeHcExecResult({ code: 1, stderr: "error: failed to delete branch\n" }));
      }
      return next();
    });
    const registry = useRegistry(h, [done, open]);
    const { server, groupId } = await bootOrphanGroup(h, registry.inject);
    appendRoster(h.rh, groupId, { worktrees: [worktreeRecord(h.rh, DONE_BRANCH, FIRST), worktreeRecord(h.rh, OPEN_BRANCH, FIRST)] });

    await triggerReapByRoute(route, h, server, groupId, done);

    await vi.waitFor(() => {
      expect(existsSync(done), "目录已删").toBe(false);
      expect(world.branchExists(DONE_BRANCH), "前提：删分支失败，本地分支还在").toBe(true);
      expect(registry.keys(), "目录已不在，注册表死条目应立即剔除").toEqual([open, UNRELATED].sort());
    }, SOON);
  });
});
