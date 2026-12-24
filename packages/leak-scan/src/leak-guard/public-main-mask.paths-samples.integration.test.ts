/**
 * 公开路径放行的现造样本：走真仓库、真推送的判定。原话、路径、仓库全是现造的。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ALL_BLOCKED,
  PUSH_ONLY_PASSED,
  commitPaths,
  createRepo,
  createWorld,
  judge,
  ownerSaid,
  pushBranch,
  type Repo,
  type World,
} from "../testing/public-main-paths-test-fixture.ts";

const A = "kit/depot/amber/intake-ledger.ts";
const B = "kit/depot/birch/intake-ledger.ts";
const LONG = "tools/relay/queue/retry/backoff-window-handler-for-poison.ts";
const ERASED = "packages/relay-station/src/inbound-queue/shadow-ledger/exporter-for-quarantined-envelope-audit.ts";
const CJK = "这个先别动";
const WORDS = "never touch before launch day please";
const LISTING = `\`\`\`json\n["${A}", "${B}"]\n\`\`\``;

function codeBlock(body: string): string {
  return `\`\`\`ts\n${body}\n\`\`\``;
}

let world: World;
let repo: Repo;

beforeAll(() => {
  world = createWorld();
  repo = createRepo(world, "shared");
  commitPaths(world, repo.repoDir, [A, B, LONG]);
  pushBranch(world, repo.repoDir);
});

afterAll(() => {
  world.dispose();
});

describe("推送：放行不带出路径以外的原话", () => {
  it.each([
    ["样本 1", `${A} ${CJK} ${B}`, `${A} \`${CJK}\` ${B}\n\n${LISTING}`],
    ["样本 2", `${A} never touch before the launch ${B}`,
      `${A}\n${codeBlock("never touch before the launch")}\n${B}\n\n${LISTING}`],
    ["样本 3", `${A} ${CJK} ${B}`, `${A}\n${codeBlock(CJK)}\n${B}\n\n${LISTING}`],
    ["样本 4", `${A} ${CJK} ${B}`, `${A} \`${CJK}\` ${B}`],
    ["样本 5", `${LONG} ${CJK}`, `${LONG} \`${CJK}\``],
    ["样本 6", `${LONG} ${CJK}等我看过再`, `${LONG} \`${CJK}\` \`等我看过再\``],
    ["样本 7", `${LONG} ${WORDS}`, `${LONG} \`${WORDS}\``],
    ["样本 8", `${WORDS} ${LONG}`, `\`${WORDS}\` ${LONG}`],
    ["样本 9", `${LONG} ${WORDS}`, `${LONG}\n${codeBlock(WORDS)}`],
    ["样本 10", `${A} ${CJK} ${B}`, `${A}\n> ${CJK}\n${B}\n\n${LISTING}`],
    ["样本 11", `${A}\n${B}`, `> ${A}\n> ${B}\n\n${LISTING}`],
    ["样本 12", `${LONG} \`${CJK}\``, `${LONG} \`${CJK}\``],
    ["样本 13", `${LONG} ${CJK}`, `${LONG} ${CJK}`],
    ["样本 14", `${LONG} \`${CJK}\``, `${LONG} ${CJK}`],
    ["样本 15", `${LONG} \`${WORDS}\``, `${LONG} ${WORDS}`],
    ["样本 16", `\`${WORDS}\` ${LONG}`, `${WORDS} ${LONG}`],
    ["样本 17", `${LONG}\n${codeBlock(WORDS)}`, `${LONG}\n${WORDS}`],
    ["样本 18", `${LONG}\n${codeBlock(WORDS)}`, `${LONG}\n${codeBlock(WORDS)}`],
    ["样本 19", `${A} \`${CJK}\` ${B}`, `${A} ${CJK} ${B}`],
    ["样本 20", `${A}\n${codeBlock(CJK)}\n${B}`, `${A} ${CJK} ${B}`],
  ])("%s", async (label, said, sent) => {
    const owner = ownerSaid(world, [said]);

    expect(await judge(world, owner, repo.repoDir, sent), label).toEqual(ALL_BLOCKED);
  });
});

describe("推送：放行的边界", () => {
  it("边界样本 2", async () => {
    const own = createRepo(world, "rewritten");
    const kept = commitPaths(world, own.repoDir, [A]);
    commitPaths(world, own.repoDir, [ERASED]);
    pushBranch(world, own.repoDir);
    const owner = ownerSaid(world, [ERASED]);
    expect(await judge(world, owner, own.repoDir, ERASED)).toEqual(PUSH_ONLY_PASSED);

    world.git(own.repoDir, ["reset", "-q", "--hard", kept]);
    commitPaths(world, own.repoDir, ["notes/unrelated.txt"]);
    world.git(own.repoDir, ["push", "-q", "--force", "origin", "main"]);
    // 每次推送是一个新进程；测试在同一进程里，换个写法指同一个远端，免得沿用上次问到的答复。
    world.git(own.repoDir, ["remote", "set-url", "origin", `file://${own.remoteDir}`]);

    expect(await judge(world, owner, own.repoDir, ERASED)).toEqual(ALL_BLOCKED);
  });

  it("边界样本 1", async () => {
    const sentence = "周五之前不要动账单那套对账脚本等我回来再定";
    const owner = ownerSaid(world, [`${A}\n${B}\n${sentence}`]);
    const sent = `${A}\n${B}\none two three four five six seven eight nine\n${sentence}`;

    expect(await judge(world, owner, repo.repoDir, sent)).toEqual(ALL_BLOCKED);
  });
});
