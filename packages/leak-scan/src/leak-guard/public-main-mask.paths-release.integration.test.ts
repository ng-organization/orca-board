/**
 * 推送时，公开主干上现在有、或历史上出现过的完整文件路径不算交办人原话；`gh` 和手动预查一条不变。
 * 原话、路径、仓库全是现造的；交办人那一侧「说过」这些路径，所以不放行就一定被拦。
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ALL_PASSED,
  PUSH_ONLY_PASSED,
  cloneRepo,
  commitPaths,
  createRepo,
  createWorld,
  hitsWithoutPublicMain,
  judge,
  ownerSaid,
  pushBranch,
  removePaths,
  type Repo,
  type World,
} from "../testing/public-main-paths-test-fixture.ts";

const DIR = "packages/relay-station/src/inbound-queue/retry-policy/dead-letter";
const CURRENT = `${DIR}/backoff-window-handler-for-poison-message-replay-budget-guard.ts`;
const OLD_NAME = `${DIR}/jitter-schedule-planner-for-delayed-redelivery-attempt-counter-table.ts`;
const NEW_NAME = `${DIR}/spread-schedule-planner-for-delayed-redelivery-attempt-counter-table.ts`;
const DELETED = `${DIR}/legacy-visibility-timeout-extender-with-heartbeat-lease-renewal-loop.ts`;
const CHINESE = "docs/rollout-notes/夜间批量任务失败以后的重试节奏与告警分级处理手册和复盘记录模板.md";
const CHINESE_DELETED = "docs/rollout-notes/周末值守期间对账脚本卡住时的回退步骤与通知顺序说明旧版存档.md";
const MERGE_ONLY = `${DIR}/dedupe-ledger-for-ordered-partition-consumer-offsets-checkpoint-store.ts`;

const EVERY_PUBLIC_PATH = [CURRENT, OLD_NAME, NEW_NAME, DELETED, CHINESE, CHINESE_DELETED, MERGE_ONLY];
const LISTED = [CURRENT, NEW_NAME, DELETED];
/** 公开文件里的一句话（文件内容，不是路径）。 */
const PUBLIC_SENTENCE = "每回出新版以前先把改动按模块分组列清楚，模块名字写在最前头";
/** 34 条短路径：单独一条不够线，几条挨着才够。 */
const ADJACENT = [
  "amber", "birch", "cedar", "dune", "ember", "fjord", "glade", "heron", "iris", "jetty", "kelp", "larch",
  "moss", "nectar", "osier", "plume", "quartz", "reed", "slate", "thorn", "umber", "vetch", "willow", "xylem",
  "yarrow", "zinc", "aster", "briar", "clove", "delta", "elder", "flint", "grove", "hazel",
].map((word) => `kit/depot/${word}/intake-ledger.ts`);

function jsonList(paths: readonly string[]): string {
  return `[\n${paths.map((path) => `  "${path}"`).join(",\n")}\n]`;
}

let world: World;
let repo: Repo;

/** origin/main 的历史：先建文件，再改名、删除，最后一个合并提交里带进一个新文件。 */
function buildHistory(): void {
  repo = createRepo(world, "shared");
  const { repoDir } = repo;
  writeFileSync(join(repoDir, "notes.md"), `${PUBLIC_SENTENCE}\n`, "utf8");
  world.git(repoDir, ["add", "--", "notes.md"]);
  commitPaths(world, repoDir, [CURRENT, OLD_NAME, DELETED, CHINESE, CHINESE_DELETED, ...ADJACENT]);
  world.git(repoDir, ["mv", OLD_NAME, NEW_NAME]);
  world.git(repoDir, ["commit", "-q", "-m", "rename"]);
  removePaths(world, repoDir, [DELETED, CHINESE_DELETED]);
  world.git(repoDir, ["checkout", "-q", "-b", "side"]);
  commitPaths(world, repoDir, ["side/unrelated.txt"]);
  world.git(repoDir, ["checkout", "-q", "main"]);
  world.git(repoDir, ["merge", "-q", "--no-ff", "--no-commit", "side"]);
  commitPaths(world, repoDir, [MERGE_ONLY]);
  pushBranch(world, repoDir);
}

beforeAll(() => {
  world = createWorld();
  buildHistory();
});

afterAll(() => {
  world.dispose();
});

describe("推送：公开路径放行", () => {
  it("一份只列公开路径的清单能过（现在有的、改名前后的、删掉的、中文文件名、合并提交带进来的）", async () => {
    const list = EVERY_PUBLIC_PATH.join("\n");
    const owner = ownerSaid(world, [list]);
    expect(hitsWithoutPublicMain(owner, list)).toBe(true);

    expect(await judge(world, owner, repo.repoDir, list)).toEqual(PUSH_ONLY_PASSED);
  });

  it.each([
    ["现在仍在的", CURRENT],
    ["改名前的旧路径", OLD_NAME],
    ["改名后的新路径", NEW_NAME],
    ["已经删掉的", DELETED],
    ["现在仍在的中文文件名", CHINESE],
    ["已经删掉的中文文件名", CHINESE_DELETED],
    ["只在合并提交里带进来的", MERGE_ONLY],
  ])("单独一条也能过：%s", async (label, path) => {
    const owner = ownerSaid(world, [path]);
    expect(hitsWithoutPublicMain(owner, path)).toBe(true);

    expect(await judge(world, owner, repo.repoDir, path), label).toEqual(PUSH_ONLY_PASSED);
  });

  it.each([2, 3, 5, 7, 34])("命中一段跨 %i 条相邻路径的清单能过", async (count) => {
    const list = jsonList(ADJACENT.slice(0, count));
    const owner = ownerSaid(world, [list]);
    expect(hitsWithoutPublicMain(owner, list)).toBe(true);

    expect(await judge(world, owner, repo.repoDir, list)).toEqual(PUSH_ONLY_PASSED);
  });
});

describe("推送：路径之间只隔引号、逗号、空格、换行", () => {
  it.each([
    ["分行", LISTED.join("\n")],
    ["回车换行", LISTED.join("\r\n")],
    ["空行", LISTED.join("\n\n")],
    ["空格", LISTED.join(" ")],
    ["英文逗号", LISTED.join(", ")],
    ["中文逗号", LISTED.join("，")],
    ["双引号", LISTED.map((path) => `"${path}"`).join(", ")],
    ["单引号", LISTED.map((path) => `'${path}'`).join(" ")],
    ["中文引号", LISTED.map((path) => `“${path}”`).join("\n")],
    ["JSON 数组", jsonList(LISTED)],
  ])("这样分隔的清单能过：%s", async (label, text) => {
    const owner = ownerSaid(world, [LISTED.join("\n")]);
    expect(hitsWithoutPublicMain(owner, text)).toBe(true);

    expect(await judge(world, owner, repo.repoDir, text), label).toEqual(PUSH_ONLY_PASSED);
  });

  it("清单前面带一行交办人没说过的标题，也能过", async () => {
    const owner = ownerSaid(world, [LISTED.join("\n")]);
    const text = `本次改动的文件：\n${LISTED.join("\n")}`;
    expect(hitsWithoutPublicMain(owner, text)).toBe(true);

    expect(await judge(world, owner, repo.repoDir, text)).toEqual(PUSH_ONLY_PASSED);
  });

  it("主干往前走以后，新上主干又删掉的路径在同一个缓存上也能过", async () => {
    const advancing = createRepo(world, "advancing");
    commitPaths(world, advancing.repoDir, [CURRENT]);
    pushBranch(world, advancing.repoDir);
    const owner = ownerSaid(world, [`${CURRENT}\n${DELETED}`]);
    const before = await judge(world, owner, advancing.repoDir, CURRENT);

    commitPaths(world, advancing.repoDir, [DELETED]);
    removePaths(world, advancing.repoDir, [DELETED]);
    pushBranch(world, advancing.repoDir);
    const fresh = cloneRepo(world, advancing, "advancing-clone");
    const after = await judge(world, owner, fresh, `${CURRENT}\n${DELETED}`);

    expect([before, after]).toEqual([PUSH_ONLY_PASSED, PUSH_ONLY_PASSED]);
  });
});

describe("缓存里不存路径原文", () => {
  it("放行过一次以后，缓存目录任何文件里都搜不到整条路径和文件名", async () => {
    const paths = [CURRENT, DELETED, CHINESE_DELETED];
    const list = paths.join("\n");
    const owner = ownerSaid(world, [list]);
    // 只看推送：放行了就说明历史读过、记进了缓存。
    expect((await judge(world, owner, repo.repoDir, list)).push).toBe("passed");

    const files = readdirSync(owner.cacheDir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => ({ name: entry.name, bytes: readFileSync(join(entry.parentPath, entry.name)) }));
    const needles = [...paths, ...paths.map((path) => basename(path))];
    const found = files.flatMap(({ name, bytes }) =>
      needles.filter((needle) => bytes.includes(needle, 0, "utf8") || bytes.includes(needle, 0, "utf16le")).map((needle) => `${name}: ${needle}`),
    );

    expect(files.map((file) => file.name)).toContain("public-main.sqlite");
    expect(found).toEqual([]);
  });
});

describe("gh 发出去的文字和手动预查：一条不变", () => {
  it.each([
    ["一条路径", CURRENT],
    ["一份清单", EVERY_PUBLIC_PATH.join("\n")],
    ["34 条的 JSON 数组", jsonList(ADJACENT)],
  ])("只列公开路径也照旧拦，推送先查过、缓存里记过也一样：%s", async (label, text) => {
    const owner = ownerSaid(world, [text]);
    expect(hitsWithoutPublicMain(owner, text)).toBe(true);

    const { gh, manual } = await judge(world, owner, repo.repoDir, text);

    expect([gh, manual], label).toEqual(["blocked", "blocked"]);
  });

  it("公开文件里原有的那句话照旧放行", async () => {
    const owner = ownerSaid(world, [PUBLIC_SENTENCE]);
    expect(hitsWithoutPublicMain(owner, PUBLIC_SENTENCE)).toBe(true);

    expect(await judge(world, owner, repo.repoDir, PUBLIC_SENTENCE)).toEqual(ALL_PASSED);
  });
});
