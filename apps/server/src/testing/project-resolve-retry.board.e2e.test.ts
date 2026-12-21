import { join } from "node:path";
import type { Page } from "playwright-core";
import { expect, it, vi } from "vitest";
import { withBoardTools } from "./project-other-group-board-test-fixture.ts";
import { makeRepo } from "./project-other-group-test-fixture.ts";
import { openEveryProject, readRowPlaces, type RowPlace } from "./project-resolve-retry-board-test-fixture.ts";
import { withRetryEnv } from "./project-resolve-retry-test-fixture.ts";

// #1064 验收第 1 条（看板那一半）：真浏览器打开看板（后台 + 假的 herdr-core，PATH 上的 git 换成能卡住不答的替身），
// 读看板上显示着的项目列表（总览 `project-list` 或宽屏左栏 `sidebar-project-list`）里每个 AI 行（`[role="treeitem"][data-terminal-id]`）在哪个项目块
// （`[data-testid="project-section-<项目号>"]`，「其他」块的项目号是 `other`）以及那一块里显示的字。
// 后台启动时本机 git（仓库 alpha）一直不答、远端 git（box2 上的仓库 gamma）一直超时：两个 AI 都要显示「正在识别」
// （中文词典；英文词典是同义的进行态，如 Identifying… / Resolving…），且不在「其他」块里；git 恢复后同一个页面（不刷新）
// 自己把它们挪到各自的项目块下。文字按 docs/ui-copy.md：省略号用 `…` 不用 `...`，中英两份词典各显示各的。

const ALPHA_ORIGIN = "https://example.com/example-org/alpha-repo.git";
const GAMMA_ORIGIN = "https://example.com/example-org/gamma-repo.git";
const ROWS = ["m1:t1", "m2:t2"] as const;
const ZH_RESOLVING = "正在识别";
const EN_RESOLVING_RE = /identif|resolv|detect|recogni/iu;
const OTHER_NAMES: readonly string[] = ["其他", "Other"];
const SETTLE = { interval: 100 } as const;

function dumpPlaces(places: Readonly<Record<string, RowPlace | null>>): string {
  return JSON.stringify(places);
}

/** 两个 AI 行都显示着、都不在「其他」块里，各自所在那块显示着「正在识别」（`matches` 判这一块的字）。 */
async function expectResolvingRows(page: Page, matches: (text: string) => boolean, timeoutMs: number): Promise<void> {
  await vi.waitFor(async () => {
    await openEveryProject(page);
    const places = await readRowPlaces(page, ROWS);
    for (const id of ROWS) {
      const place = places[id] ?? null;
      expect(place, `${id} 的行显示着：${dumpPlaces(places)}`).not.toBeNull();
      expect(place?.section, `${id} 不在「其他」块里：${dumpPlaces(places)}`).not.toBe("other");
      expect(OTHER_NAMES, `${id} 所在块不叫「其他」：${dumpPlaces(places)}`).not.toContain(place?.sectionName);
      expect(matches(place?.aroundText ?? ""), `${id} 所在那块显示「正在识别」：${dumpPlaces(places)}`).toBe(true);
      expect(place?.aroundText ?? "", `省略号用 … 不用 ...：${dumpPlaces(places)}`).not.toContain("...");
    }
  }, { ...SETTLE, timeout: timeoutMs });
}

/** git 恢复后：t1 在 alpha-repo 块、t2 在 gamma-repo 块，所在那块不再显示「正在识别」。 */
async function expectRecoveredRows(page: Page, timeoutMs: number): Promise<void> {
  await vi.waitFor(async () => {
    await openEveryProject(page);
    const places = await readRowPlaces(page, ROWS);
    expect({ t1: places["m1:t1"]?.sectionName, t2: places["m2:t2"]?.sectionName }, `恢复后各归各的项目：${dumpPlaces(places)}`)
      .toEqual({ t1: "alpha-repo", t2: "gamma-repo" });
    for (const id of ROWS) {
      expect(places[id]?.aroundText ?? "", `${id} 所在那块不再显示「正在识别」：${dumpPlaces(places)}`).not.toContain(ZH_RESOLVING);
    }
  }, { ...SETTLE, timeout: timeoutMs });
}

it("#1064 第 1 条 看板显示：git 还没认出来时两个 AI 显示「正在识别」（英文页显示英文同义词），不在「其他」里；git 恢复后同一页面自己归到正确项目", async () => {
  await withBoardTools(async ({ distDir, openBoard }) => {
    await withRetryEnv({
      boardDistDir: distDir,
      machines: { box2: "connected" },
      layout: (root) => [
        { address: "t1", name: "alpha-lead", kind: "claude", cwd: makeRepo(join(root, "work", "alpha-repo"), ALPHA_ORIGIN), parent: null },
        { address: "box2/t2", name: "gamma-remote", kind: "claude", cwd: makeRepo(join(root, "box2-disk", "gamma-repo"), GAMMA_ORIGIN), parent: null },
      ],
    }, async ({ boot, git }) => {
      git.breakLocal("all");
      git.breakRemote("all");
      const server = await boot();
      const pageErrors: string[] = [];
      const zh = await openBoard(server, "zh-CN", { waitForProjectList: false });
      zh.on("pageerror", (err) => { pageErrors.push(err.message); });
      await expectResolvingRows(zh, (text) => text.includes(ZH_RESOLVING), 8_000);
      const en = await openBoard(server, "en-US", { waitForProjectList: false });
      en.on("pageerror", (err) => { pageErrors.push(err.message); });
      await expectResolvingRows(en, (text) => EN_RESOLVING_RE.test(text) && !text.includes(ZH_RESOLVING), 5_000);
      git.heal();
      await expectRecoveredRows(zh, 8_000);
      expect(pageErrors, "页面没有未捕获的报错").toEqual([]);
    });
  });
});
