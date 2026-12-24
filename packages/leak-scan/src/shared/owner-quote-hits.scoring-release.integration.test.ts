/**
 * #1686 验收预写：算分改严。原话、路径、仓库全是现造的。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ALL_BLOCKED,
  commitPaths,
  createRepo,
  createWorld,
  hitsWithoutPublicMain,
  judge,
  ownerSaid,
  pushBranch,
  type Repo,
  type World,
} from "../testing/public-main-paths-test-fixture.ts";

const DIR = "packages/relay-station/src/inbound-queue/retry-policy/dead-letter";
const PATHS = [
  `${DIR}/backoff-window-handler-for-poison-message-replay-budget-guard.ts`,
  `${DIR}/spread-schedule-planner-for-delayed-redelivery-attempt-counter-table.ts`,
].join("\n");
const S1 = "阳台那盆薄荷先别换盆，等新芽长出来再说，土也别动";
const S2 = "这一炉面包出来先放凉别切别装袋等我看过颜色再说";
const S3 = "周三下午院子里的落叶扫成堆以后顺手把工具收回棚里";
const S4 = "书架第二层那几本旧杂志周末挑一挑，不要的捆起来";

let world: World;
let repo: Repo;

beforeAll(() => {
  world = createWorld();
  repo = createRepo(world, "shared");
  commitPaths(world, repo.repoDir, PATHS.split("\n"));
  pushBranch(world, repo.repoDir);
});

afterAll(() => {
  world.dispose();
});

describe("算分改严", () => {
  it.each([
    ["样本一", [PATHS, S1], S1, `${PATHS}\n${S3}\n${S1}`],
    ["样本二", [PATHS, S1], S1, `${S1}\n${S3}\n${PATHS}`],
    ["样本三", [`${PATHS}\n${S4}\n${S1}`], S1, `${PATHS}\n${S3}\n${S1}`],
    ["样本四", [PATHS, `${S2}；${S2}`], S2, `${PATHS}\n${S3}\n${S2}`],
    ["样本五", [PATHS, `${S2}；${S2}`], S2, `${S2}\n${S3}\n${PATHS}`],
  ])("%s", async (label, said, sentence, text) => {
    const owner = ownerSaid(world, said);
    expect(hitsWithoutPublicMain(owner, sentence), label).toBe(true);
    expect(await judge(world, owner, repo.repoDir, text), label).toEqual(ALL_BLOCKED);
  });
});
