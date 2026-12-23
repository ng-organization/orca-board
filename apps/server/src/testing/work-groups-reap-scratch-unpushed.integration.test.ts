// 验收测试：删验收临时目录之前，先看里面的 git 目录（登记过的工作目录、独立克隆）有没有没推、内容又不在主干里的提交。
// 按单回收、定时巡检：真后台 + 假 herdr-core + 真 git 仓库，分别由负责人报 done、巡检触发，两条路用同一组断言；解散：不起后台，直接叫工作组服务。该收的对照排在最后，它收掉了才说明回收真的跑过。
// 机器上的 git、find、ls、test、realpath、rm 在测试根目录里真跑，sh -c 之类不真跑（见 work-groups-reap-test-fixture.ts）。
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { LEAD, SETTLE, inboxEntries, runCleanups } from "./work-groups-805-test-fixture.ts";
import { patchRoster } from "./work-groups-gc-orphans-test-fixture.ts";
import { triggerPatrol } from "./work-groups-gc-sweep-test-fixture.ts";
import { collectByIssue, disbandInMemory, openMemoryScene, openScene, type Scene } from "./work-groups-reap-current-branch-test-fixture.ts";
import type { ReapWorld } from "./work-groups-reap-git-test-fixture.ts";
import { FIRST, rosterLists, seedRoster } from "./work-groups-reap-test-fixture.ts";
import { isolatedGitEnv } from "./work-groups-supervisor-git-test-fixture.ts";

afterEach(runCleanups);

const DONE = "feat/101-done";

function git(cwd: string, ...args: readonly string[]): string {
  return execFileSync("git", args, { cwd, env: isolatedGitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** 在 `dir` 里提交一个新文件，不推；返回新提交。 */
function commitOnlyHere(dir: string): string {
  writeFileSync(join(dir, "FINDINGS.md"), "only in this scratch directory\n", "utf8");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "test: never pushed");
  return git(dir, "rev-parse", "HEAD");
}

/** 在验收临时目录的子目录里放一份独立克隆，返回它的路径。 */
function cloneInto(world: ReapWorld, scratch: string): string {
  const clone = join(scratch, "runs", "app");
  git(scratch, "clone", "-q", join(world.root, "remote.git"), clone);
  return clone;
}

const headOf = (dir: string): string | null => (existsSync(dir) ? git(dir, "rev-parse", "HEAD") : null);

function seedScratch(scene: Scene, paths: readonly string[], issueNumber: number): void {
  const { rh, groupId } = scene;
  seedRoster(rh, groupId, { scratchDirs: paths.map((path) => ({ machineCode: "m1", path, repoPath: rh.world.repoPath, issueNumber })) });
}

const EARLIER = 90;
/** 按单收的是刚报 done 的那张单的临时目录；巡检补收的是以前已完结的单漏下的。 */
const TRIGGERS = [
  { way: "按单回收", collect: async (scene: Scene, paths: readonly string[]) => { seedScratch(scene, paths, FIRST); await collectByIssue(scene, [DONE]); } },
  {
    way: "定时巡检",
    collect: async (scene: Scene, paths: readonly string[]) => {
      patchRoster(scene.rh, scene.groupId, { completedIssues: [EARLIER] });
      seedScratch(scene, paths, EARLIER);
      await triggerPatrol(scene.server);
    },
  },
] as const;

/** 等排在最后的对照收掉：这时前面的都已经判过。 */
async function waitForControl(scene: Scene, control: string): Promise<void> {
  await vi.waitFor(() => {
    expect(existsSync(control), "没有要紧提交的临时目录照常收").toBe(false);
    expect(rosterLists(scene.rh, scene.groupId).scratchPaths, "收掉的登记要移除").not.toContain(control);
  }, SETTLE);
}

/** 收件箱里来源为 orca:reap、提到 `path` 的条目，和发给负责人、提到 `path` 的话。 */
function told(scene: Scene, path: string) {
  const entries = inboxEntries(scene.rh, scene.groupId).filter((entry) => entry["from"] === "orca:reap" && String(entry["summary"]).includes(path));
  return { entries, wakes: scene.rh.core.sendsTo(LEAD).filter((send) => send.text.includes(path)) };
}

async function expectToldOnce(scene: Scene, path: string, head: string): Promise<void> {
  await vi.waitFor(() => { expect(told(scene, path).wakes.length, "没收要叫醒负责人").toBeGreaterThan(0); }, SETTLE);
  await triggerPatrol(scene.server);
  const { entries, wakes } = told(scene, path);
  expect(entries, "收件箱里同一个目录、同一个原因只写一条").toHaveLength(1);
  expect(wakes, "同一个目录、同一个原因只叫醒一次").toHaveLength(1);
  expect(entries[0]?.["kind"], "看板拿 done 判整组做没做完").not.toBe("done");
  expect(entries[0]?.["summary"], "写明是哪个提交").toContain(head.slice(0, 7));
}

describe.each(TRIGGERS)("$way：验收临时目录里有没推的提交", ({ collect }) => {
  it("独立克隆里有没推又不在主干里的提交 → 整个临时目录不收，告诉负责人一次；登记过的工作目录里只有没提交的草稿，照常收", async () => {
    const scene = await openScene([{ branch: DONE, kind: "merged" }]);
    const { world } = scene.rh;
    const [kept, control] = [world.makeDir("scratch-clone"), world.makeDir("scratch-control")];
    const clone = cloneInto(scene.rh.world, kept);
    const head = commitOnlyHere(clone);
    writeFileSync(join(world.addNestedWorktree(control), "draft.log"), "left over from a test run\n", "utf8");

    await collect(scene, [kept, control]);

    await waitForControl(scene, control);
    expect(headOf(clone), "独立克隆里没推的提交要在").toBe(head);
    expect(existsSync(join(kept, "notes.md")), "整个临时目录都不动").toBe(true);
    expect(rosterLists(scene.rh, scene.groupId).scratchPaths, "没收的登记要留着").toEqual([kept]);
    await expectToldOnce(scene, kept, head);
  });

  it("登记过的工作目录里有没推又不在主干里的提交 → 整个临时目录不收，告诉负责人一次；独立克隆里没推的提交内容已在主干里，照常收", async () => {
    const scene = await openScene([{ branch: DONE, kind: "merged" }]);
    const { world } = scene.rh;
    const [kept, control] = [world.makeDir("scratch-tree"), world.makeDir("scratch-control")];
    const tree = world.addNestedWorktree(kept);
    const head = commitOnlyHere(tree);
    const landed = cloneInto(scene.rh.world, control);
    git(landed, "switch", "-q", "-c", "redo", "origin/main~1");
    git(landed, "cherry-pick", "origin/main");

    await collect(scene, [kept, control]);

    await waitForControl(scene, control);
    expect(headOf(tree), "登记过的工作目录里没推的提交要在").toBe(head);
    expect(existsSync(join(kept, "notes.md")), "整个临时目录都不动").toBe(true);
    expect(world.worktreeList(), "主仓库里的登记也不能先摘掉").toContain(tree);
    expect(rosterLists(scene.rh, scene.groupId).scratchPaths, "没收的登记要留着").toEqual([kept]);
    await expectToldOnce(scene, kept, head);
  });

  it("里面的 git 目录坏了、查不出有没有没推的提交 → 整个临时目录不收，告诉负责人", async () => {
    const scene = await openScene([{ branch: DONE, kind: "merged" }]);
    const { world } = scene.rh;
    const [broken, control] = [world.makeDir("scratch-broken"), world.makeDir("scratch-control")];
    const clone = cloneInto(scene.rh.world, broken);
    writeFileSync(join(clone, ".git", "HEAD"), "not a ref\n", "utf8");

    await collect(scene, [broken, control]);

    await waitForControl(scene, control);
    expect(existsSync(join(clone, "README.md")), "查不出来，不许删").toBe(true);
    expect(rosterLists(scene.rh, scene.groupId).scratchPaths, "没收的登记要留着").toEqual([broken]);
    await vi.waitFor(() => { expect(told(scene, broken).entries, "没收要告诉负责人").toHaveLength(1); }, SETTLE);
  });
});

const EntriesSchema = z.record(z.string(), z.unknown());
/** 这几个只说收没收、或只是有没提交的改动，不算写明原因。 */
const NOT_A_REASON = new Set(["", "m1", "removed", "already_absent", "dirty_preserved"]);

/** 解散的返回值里提到 `path` 的那一条，除路径外还说了什么（不认字段名）。 */
function reasonsFor(answer: string, path: string): readonly string[] {
  const items = Object.values(parseJson(answer, EntriesSchema)).flatMap((value) => (Array.isArray(value) ? value.map((item) => JSON.stringify(item)) : []));
  const strings = items.filter((item) => item.includes(path)).flatMap((item) => [...item.replaceAll(path, "").matchAll(/:"([^"]*)"/gu)].map((match) => match[1] ?? ""));
  return strings.filter((text) => !NOT_A_REASON.has(text));
}

describe("解散时验收临时目录里有没推的提交", () => {
  it("不带 force → 整个临时目录不收，返回值里写明是哪个目录、为什么；没有要紧提交的照常收", async () => {
    const scene = await openMemoryScene([]);
    const { world } = scene.rh;
    const [kept, control] = [world.makeDir("scratch-clone"), world.makeDir("scratch-control")];
    const clone = cloneInto(world, kept);
    const head = commitOnlyHere(clone);

    const { answer } = await disbandInMemory(scene, { force: false, scratchDirs: [kept, control] });

    expect(headOf(clone), "没推的提交要在").toBe(head);
    expect(existsSync(join(kept, "notes.md")), "整个临时目录都不动").toBe(true);
    expect(existsSync(control), "没有要紧提交的照常收").toBe(false);
    expect(reasonsFor(answer, kept), `返回值要写明哪个目录没收、为什么：${answer}`).not.toEqual([]);
  });

  it("带 force → 照旧删，删之前记一条带目录和提交号的 warn", async () => {
    const scene = await openMemoryScene([]);
    const { world } = scene.rh;
    const scratch = world.makeDir("scratch-tree");
    const head = commitOnlyHere(world.addNestedWorktree(scratch));

    const { warns } = await disbandInMemory(scene, { force: true, scratchDirs: [scratch] });

    expect(existsSync(scratch), "force 照旧删").toBe(false);
    const recorded = warns.filter(({ text, present }) => present.includes(scratch) && [scratch, head.slice(0, 7)].every((part) => text.includes(part)));
    expect(recorded.length, `删之前要留下目录和提交号：${JSON.stringify(warns)}`).toBeGreaterThan(0);
  });
});
