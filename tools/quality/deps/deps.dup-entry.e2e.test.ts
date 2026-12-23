// #891 验收预写（母单 #888 第 4 条）：package.json 的 check:dup 这一个入口要依次跑两道重复代码检查。
// - AC2：在本仓直接跑 package.json 里真实的 check:dup 那一行：返回 0，输出里非测试代码、测试文件两道都报了结果；
//   本仓跑的时候 origin 改到本地的空裸仓库，不连真远端；
// - AC3：搭一个小样本仓库（拷 package.json 和 tools/ 下全部非测试文件，node_modules 指回本仓），
//   apps/ packages/ 里只放样例，在里面跑同一行 check:dup：非测试样例埋重复必红、测试样例埋重复必红，消除后都变绿。
//   两道各红过一次，说明哪一道都没被跳过。
// 不绑死入口脚本叫什么、放在哪：只认 package.json 里 check:dup 那一行，和 tools/quality 下的两份配置。
// 要起整条检查的子进程，所以放 e2e。
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { stubFreshHome, tryGit } from "../dup-ceiling/dup-ceiling-git-test-fixture.ts";
import {
  REPO_ROOT, buildMirrorRepo, runCheckDup, sampleRows, writeRepoFiles, type ShellRun,
} from "../dup-ceiling/dup-sample-repo-test-fixture.ts";

const CONFIG_PATHS = ["tools/quality/jscpd.json", "tools/quality/jscpd-tests.json"] as const;
// 输出里认得出两道：要么印出各自的配置文件名，要么写明「非测试」和「测试」。
const CODE_GATE_MARK = /jscpd\.json|非测试/u;
const TESTS_GATE_MARK = /jscpd-tests\.json|(?<!非)测试/u;

const SAMPLE_PATHS = {
  appCode: "apps/sample/src/widget.ts",
  appTest: "apps/sample/src/widget.test.ts",
  pkgCode: "packages/sample/src/helper.ts",
  pkgTest: "packages/sample/src/helper.test.ts",
} as const;
type SampleKey = keyof typeof SAMPLE_PATHS;
const SAMPLE_KEYS: readonly SampleKey[] = ["appCode", "appTest", "pkgCode", "pkgTest"];

interface SampleRepo {
  readonly repo: string;
  readonly texts: Readonly<Record<SampleKey, string>>;
}

const LimitsSchema = z.object({
  minLines: z.number().optional(),
  minTokens: z.number().optional(),
});

const workDirs: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  const dirs = workDirs.splice(0);
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

// 样例的行数要同时超过两份配置的 minLines 和 minTokens（每行十来个记号），且不少于 10 行。
async function rowsNeeded(repo: string): Promise<number> {
  const limits = await Promise.all(
    CONFIG_PATHS.map(async (rel) => parseJson(await readFile(join(repo, rel), "utf8"), LimitsSchema)),
  );
  const lineFloor = Math.max(10, ...limits.map((limit) => limit.minLines ?? 0));
  const tokenFloor = Math.max(50, ...limits.map((limit) => limit.minTokens ?? 0));
  return lineFloor + Math.ceil(tokenFloor / 10) + 5;
}

async function writeSamples(repo: string, texts: Partial<Record<SampleKey, string>>): Promise<void> {
  const files = SAMPLE_KEYS.flatMap((key) => {
    const text = texts[key];
    return text === undefined ? [] : [[SAMPLE_PATHS[key], text] as const];
  });
  await writeRepoFiles(repo, Object.fromEntries(files));
}

async function cleanSampleRepo(): Promise<SampleRepo> {
  const { work, repo } = await buildMirrorRepo();
  workDirs.push(work);
  const rows = await rowsNeeded(repo);
  const texts: Record<SampleKey, string> = {
    appCode: sampleRows("widgetRows", rows, 13),
    appTest: sampleRows("widgetCases", rows, 37),
    pkgCode: sampleRows("helperRows", rows, 59),
    pkgTest: sampleRows("helperCases", rows, 83),
  };
  await writeSamples(repo, texts);
  return { repo, texts };
}

interface PlantRuns {
  readonly before: ShellRun;
  readonly planted: ShellRun;
  readonly after: ShellRun;
}

// 干净时跑一次 → 把 copyFrom 整份抄进 target 再跑一次 → 还原后再跑一次。
async function runAroundPlant(
  sample: SampleRepo,
  target: SampleKey,
  copyFrom: SampleKey,
): Promise<PlantRuns> {
  const before = await runCheckDup(sample.repo);
  await writeSamples(sample.repo, { [target]: sample.texts[copyFrom] });
  const planted = await runCheckDup(sample.repo);
  await writeSamples(sample.repo, { [target]: sample.texts[target] });
  const after = await runCheckDup(sample.repo);
  return { before, planted, after };
}

/**
 * 查重会去 origin 读主干最低实测（#1320）。在本仓跑时把 origin 的网址用 git 自己的 insteadOf 改到一个空的
 * 本地裸仓库，不连真远端；空仓库里没有记录，也就不会往本仓的 git 目录里取任何东西。
 */
async function useLocalOrigin(): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), "orca-dup-home-"));
  workDirs.push(home);
  stubFreshHome(home);
  const hub = join(home, "hub.git");
  const created = await tryGit(home, ["init", "-q", "--bare", hub]);
  expect(created.code, created.stderr).toBe(0);
  const origin = await tryGit(REPO_ROOT, ["config", "--get", "remote.origin.url"]);
  const url = origin.stdout.trim();
  await writeFile(join(home, ".gitconfig"), url === "" ? "" : `[url "${hub}"]\n\tinsteadOf = ${url}\n`, "utf8");
}

it("AC2：在本仓跑 package.json 里真实的 check:dup 那一行返回 0，输出里非测试代码、测试文件两道都报了结果", async () => {
  await useLocalOrigin();
  const run = await runCheckDup(REPO_ROOT);
  expect(run.status, run.output).toBe(0);
  expect(run.output, "输出里看不出跑了非测试代码那道").toMatch(CODE_GATE_MARK);
  expect(run.output, "输出里看不出跑了测试文件那道").toMatch(TESTS_GATE_MARK);
  expect(run.output, "本地的假远端是空的，应该说没读到；没说就是没去读，或者连到了真远端").toContain("没读到");
});

it("AC3①：经 check:dup 入口，样本仓库里非测试样例埋 10+ 行重复必红，消除后变绿", async () => {
  const { before, planted, after } = await runAroundPlant(await cleanSampleRepo(), "pkgCode", "appCode");
  expect(before.status, before.output).toBe(0);
  expect(planted.status, `非测试样例埋了重复却没红：\n${planted.output}`).not.toBe(0);
  expect(after.status, after.output).toBe(0);
});

it("AC3②：经 check:dup 入口，样本仓库里测试样例埋超过阈值的重复必红，消除后变绿", async () => {
  const { before, planted, after } = await runAroundPlant(await cleanSampleRepo(), "pkgTest", "appTest");
  expect(before.status, before.output).toBe(0);
  expect(planted.status, `测试样例埋了重复却没红：\n${planted.output}`).not.toBe(0);
  expect(after.status, after.output).toBe(0);
});
