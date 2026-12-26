// 问远端到了时限、系统又不让收 git 时，推送检查给人看的话：原来那句原因一字不少，收不掉另说，不算成 git 报的错；照旧不放行。
import type { SpawnOptions } from "node:child_process";
import { join } from "node:path";
import { openPublicMainSessionForTree, resolveNonShimGitBinary, resolveRemoteMainTree } from "@orca-board/leak-scan";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRefusedChild } from "../../testing/fixtures/refused-kill-test-fixture.ts";
import { AskAgainRepos } from "./remote-history-ask-again-test-fixture.ts";

const mocks = vi.hoisted(() => ({ spawnRemote: vi.fn() }));

// 只有问远端的 git 单独成组；读本机仓库的照旧用真 git。
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (bin: string, args: readonly string[], options: SpawnOptions): unknown =>
      (options.detached === true ? mocks.spawnRemote(args) : undefined) ?? actual.spawn(bin, args, options),
  };
});

type Refusal = Parameters<typeof createRefusedChild>[0];

let repos: AskAgainRepos;

beforeEach(() => {
  mocks.spawnRemote.mockReset();
  repos = new AskAgainRepos();
});

afterEach(() => {
  vi.restoreAllMocks();
  repos.cleanup();
});

/** 问远端的前 `answered` 次照常答，再下一次卡住、到时限去收，结果照 `refusal`。返回打到终端上的字。 */
function stickAfter(answered: number, refusal: Refusal): () => string {
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  let asked = 0;
  mocks.spawnRemote.mockImplementation(() => {
    asked += 1;
    if (asked <= answered) return undefined;
    queueMicrotask(() => { deadline.abort(); });
    return createRefusedChild(refusal).child;
  });
  const printed = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  return () => printed.mock.calls.map(([text]) => String(text)).join("");
}

/** 查一次推送，返回给人看的全部文字，和说明里讲原因的那一句。 */
async function checkStuckPush(url: string, answered: number, refusal: Refusal) {
  repos.git(repos.local, ["config", "remote.origin.url", url]);
  const readPrinted = stickAfter(answered, refusal);
  const { reasons, notice } = await repos.checkPush(url);
  const shown = notice + readPrinted();
  vi.restoreAllMocks();
  return { reasons, shown, why: /（(.*)），这次改查/u.exec(notice)?.[1] ?? "" };
}

it.each([
  { when: "第一次问就到时限", answered: 0, original: "等到超时，远端也没答完" },
  { when: "git 先报过错、再问时到时限", answered: 2, original: "再问时到了几次合起来的时限" },
])("$when：收不掉时原来那句原因一字不少，另外写明收不掉", async ({ answered, original }) => {
  repos.setUp("main");
  repos.plantOrphan();

  // 同一个网址只问一次、答案留着用；换个写法才会再问。
  const killed = await checkStuckPush(repos.remote, answered, { group: "EPERM", child: "dies" });
  const refused = await checkStuckPush(`file://${repos.remote}`, answered, { group: "EPERM", child: "refused" });

  expect(killed.why).toContain(original);
  expect(refused.shown).toContain(killed.why);
  expect(refused.shown).toContain("EPERM");
  expect(refused.reasons).toEqual(["unaskable"]);
});

it("问远端主干在哪时到时限又收不掉：路径照旧一条不放，并写明收不掉", async () => {
  repos.setUp("main");
  const env = { PATH: process.env["PATH"], HOME: repos.tempDir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = { gitBin: resolveNonShimGitBinary("git", env), repoDir: repos.local, env };
  const tree = await resolveRemoteMainTree({ ...git, remoteName: "origin", pushUrl: repos.remote });
  if (tree.kind !== "found") throw new Error(`没找到远端主干：${tree.kind}`);
  const readPrinted = stickAfter(0, { group: "EPERM", child: "refused" });

  const session = await openPublicMainSessionForTree({ ...git, cacheDir: join(repos.tempDir, "cache"), treeSha: tree.treeSha });
  session.close();

  expect(mocks.spawnRemote).toHaveBeenCalled();
  expect(session.lookupPostings.isPublicPath).toBeUndefined();
  expect(readPrinted()).toContain("EPERM");
});
