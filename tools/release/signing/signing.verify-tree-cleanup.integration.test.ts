// #1323 验收：盖章前核对时，做参照应用目录先失败、取 node 还没结束，报的得是前者的错，临时目录也不能留下。
// 全走真函数：stageApp 等取 node 建好第二个目标的目录才失败，这时后面几个目标还没写完，先后由测试定，不靠碰运气。
// localNodeBin 用小文件：换成大文件，删目录会抢在复制完之前全删掉，取 node 随后自己停下，反而造不出 ENOTEMPTY。
// 每轮的系统临时目录换成本测试自己的空目录，别的任务留下的 orca-sign-repro-* 不会算进来。
import { existsSync, readdirSync } from "node:fs";
import { access, readFile, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { RELEASE_TARGETS, ReleaseManifestSchema, parseJson } from "@orca-board/contract";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { parseEd25519SpkiPublicKey } from "./crypto.ts";
import { makeTempDir, removeAll } from "./install-script-signature.e2e-helper.ts";
import { packLightRelease } from "./light-release.integration-helper.ts";
import { verifyArtifactsMatchCleanCommitBuild } from "./verify-tree.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const STAGE_ERROR = "acceptance-1323：参照应用目录做不出来";
const ROUNDS = 5;
/** 等的上限按文件操作次数算，不按时间：取 node 全程只有几十次。 */
const MAX_FS_TURNS = 2_000;
const SETTLE_FS_TURNS = 50;

interface FailedRound {
  readonly error: string;
  /** 做应用目录失败那一刻，取 node 已经开写、还没写完。 */
  readonly nodeStillWriting: boolean;
  readonly leftovers: readonly string[];
}

const tempDirs: string[] = [];
let roundsPromise: Promise<readonly FailedRound[]> | undefined;

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await removeAll(tempDirs);
});

function countNodeTargets(cacheDir: string): { readonly started: number; readonly finished: number } {
  const dirs = existsSync(cacheDir) ? readdirSync(cacheDir) : [];
  return {
    started: dirs.length,
    finished: dirs.filter((name) => existsSync(join(cacheDir, name, "LICENSE"))).length,
  };
}

async function runFailedRounds(): Promise<readonly FailedRound[]> {
  const fx = await packLightRelease({
    repoRoot: REPO_ROOT,
    passphrase: "acceptance-1323-cleanup-pass",
    version: "0.1.0",
    bucket: tempDirs,
  });
  const manifest = parseJson(await readFile(fx.packed.manifestPath, "utf8"), ReleaseManifestSchema);
  const pinnedPublicKey = { ...parseEd25519SpkiPublicKey(await readFile(fx.pubPath, "utf8")), filePath: fx.pubPath };
  const roundDirs: string[] = [];
  for (let i = 0; i < ROUNDS; i += 1) roundDirs.push(await makeTempDir("orca-1323-cleanup-", tempDirs));

  const rounds: FailedRound[] = [];
  for (const roundTmp of roundDirs) {
    vi.stubEnv("TMPDIR", roundTmp);
    let nodeStillWriting = false;
    const error = await verifyArtifactsMatchCleanCommitBuild({
      repoRoot: REPO_ROOT,
      artifactsDir: fx.packedDir,
      manifest,
      pinnedPublicKey,
      hasExplicitPublicKeyOverride: true,
      localNodeBin: fx.nodeShim,
      stageApp: async ({ stagingAppDir }) => {
        const workDir = dirname(stagingAppDir);
        const cacheDir = join(workDir, "node-cache");
        let seen = countNodeTargets(cacheDir);
        for (let turn = 0; turn < MAX_FS_TURNS && seen.started < 2; turn += 1) {
          await access(workDir);
          seen = countNodeTargets(cacheDir);
        }
        nodeStillWriting = seen.started >= 2 && seen.finished < RELEASE_TARGETS.length;
        throw new Error(STAGE_ERROR);
      },
    }).then(
      () => "没有报错，核对通过了",
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );
    // 没等取 node 就返回的话，它还会接着写一小会儿，写完再看留下了什么。
    for (let turn = 0; turn < SETTLE_FS_TURNS; turn += 1) await access(roundTmp);
    const leftovers = (await readdir(roundTmp)).filter((name) => name.startsWith("orca-sign-repro-"));
    rounds.push({ error, nodeStillWriting, leftovers });
  }
  return rounds;
}

async function getFailedRounds(): Promise<readonly FailedRound[]> {
  roundsPromise ??= runFailedRounds();
  const rounds = await roundsPromise;
  expect(
    rounds.some((round) => round.nodeStillWriting),
    "没造出「做应用目录失败时取 node 还在写」的局面，下面的结论不算数",
  ).toBe(true);
  return rounds;
}

describe("#1323 盖章前核对：做参照应用目录失败时取 node 还没结束", () => {
  it("标准 1：报出来的是做应用目录的错，不是删临时目录的 ENOTEMPTY", async () => {
    const errors = (await getFailedRounds()).map((round) => round.error);
    expect(errors.filter((error) => !error.includes(STAGE_ERROR))).toEqual([]);
  });

  it("标准 2：失败后不残留 orca-sign-repro-* 临时目录", async () => {
    const leftovers = (await getFailedRounds()).flatMap((round) => round.leftovers);
    expect(leftovers).toEqual([]);
  });
});
