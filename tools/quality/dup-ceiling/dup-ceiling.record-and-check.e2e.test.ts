// 从头到尾走一遍（#1320）：小样本仓库里真跑 jscpd，量出来的数真的写进记录、真的被下一次 check:dup 读到。
// 远端是本地裸仓库。要起整条命令，所以放 e2e，只留两条；分支都在旁边的单测和集成测试里。
//
// 【给实现的人：接口】tools/quality/dup-ceiling/record-lowest-dup.ts，命令行不带参数
//   仓库根按脚本自己的位置定（跟 check-dup.ts 一样）。先看环境变量 GITHUB_EVENT_NAME、GITHUB_REF，不是推到 main 就
//   写明原因、非 0 退出，不量也不连远端；是的话用 jscpd-tests.json 量一遍测试文件，再调 writeLowestRecord。
//   量的时候不管过没过上限：实测比文件里的数高也只是「不更低」，不许因此失败。写不成就非 0 退出。
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { runJscpd } from "jscpd";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createRecordHub, git, linkOrigin, recordOid, recordOnHub, type RecordHub,
} from "./dup-ceiling-git-test-fixture.ts";
import {
  buildMirrorRepo, runCheckDup, runShellLine, sampleRows, writeRepoFiles,
} from "./dup-sample-repo-test-fixture.ts";

const RECORD_LINE = "node tools/quality/dup-ceiling/record-lowest-dup.ts";
const PUSH_TO_MAIN = { GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main" };
const FIRST_TEST = "apps/sample/src/widget.test.ts";
const SECOND_TEST = "packages/sample/src/helper.test.ts";
// 文件里的数放得很宽，红只可能是记录那边收紧的。
const LOOSE_FILE_THRESHOLD = 5;

const ReportSchema = z.object({ statistics: z.object({ total: z.object({ percentage: z.number() }) }) });
const RecordSchema = z.object({ percentage: z.number() });

let box: RecordHub;
let repo: string;
const workDirs: string[] = [];

beforeEach(async () => {
  box = await createRecordHub();
  const mirror = await buildMirrorRepo();
  workDirs.push(box.root, mirror.work);
  repo = mirror.repo;
  await git(repo, ["init", "-q", "-b", "main"]);
  await linkOrigin(repo, box.hub);
  const configPath = join(repo, "tools/quality/jscpd-tests.json");
  const config = parseJson(await readFile(configPath, "utf8"), z.record(z.string(), z.unknown()));
  await writeFile(configPath, JSON.stringify({ ...config, threshold: LOOSE_FILE_THRESHOLD }), "utf8");
  await writeRepoFiles(repo, {
    "apps/sample/src/widget.ts": sampleRows("widgetRows", 20, 3),
    "packages/sample/src/helper.ts": sampleRows("helperRows", 20, 5),
    ...testSamples([91]),
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(workDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** 两份各九百来行的测试，互相不重复；seeds 里每个数多一段两边照抄的 20 行，约占 1.3%。 */
function testSamples(seeds: readonly number[]): Readonly<Record<string, string>> {
  const copied = seeds.map((seed) => sampleRows(`shared${String(seed)}`, 20, seed)).join("");
  return {
    [FIRST_TEST]: sampleRows("widgetCases", 900, 13) + copied,
    [SECOND_TEST]: sampleRows("helperCases", 900, 37) + copied,
  };
}

/** 不经过被测代码，自己跑一遍 jscpd 量出来的数。 */
async function measureByHand(): Promise<number> {
  const outDir = join(box.root, "report");
  const args = ["--config", "tools/quality/jscpd-tests.json", "--reporters", "json", "--output", outDir];
  const run = runJscpd([...args, "apps", "packages", "tools"], { cwd: repo, encoding: "utf8" });
  if (run.error !== undefined) throw run.error;
  const text = await readFile(join(outDir, "jscpd-report.json"), "utf8");
  return parseJson(text, ReportSchema).statistics.total.percentage;
}

it("标准 4、2：推到 main 时量出来的数写进记录，下一次 check:dup 就按它收紧——没多加重复的过，多加了的红，哪怕没到文件里的数", async () => {
  const measured = await measureByHand();
  expect(measured).toBeGreaterThan(1);
  const recorded = runShellLine(RECORD_LINE, repo, PUSH_TO_MAIN);
  expect(recorded.status, recorded.output).toBe(0);
  expect(parseJson(await recordOnHub(box.hub), RecordSchema)).toEqual({ percentage: measured });

  const unchanged = await runCheckDup(repo);
  expect(unchanged.status, unchanged.output).toBe(0);
  expect(unchanged.output).not.toContain("没读到");

  await writeRepoFiles(repo, testSamples([91, 92]));
  const raised = await measureByHand();
  expect(raised).toBeGreaterThan(measured + 0.5);
  expect(raised).toBeLessThan(LOOSE_FILE_THRESHOLD);
  const planted = await runCheckDup(repo);
  expect(planted.status, planted.output).not.toBe(0);
  expect(planted.output).toMatch(/跟上主干/u);
});

it("标准 6：PR 里跑写记录的命令，命令自己拒绝：非 0 退出、说明原因，远端没多出记录", async () => {
  const env = { GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: "refs/pull/12/merge" };
  const refused = runShellLine(RECORD_LINE, repo, env);
  expect(refused.status, refused.output).not.toBe(0);
  expect(refused.output).toContain("pull_request");
  expect(await recordOid(box.hub)).toBe("");
});

it("扫到 0 个测试文件时拒绝写记录：非 0 退出、说明原因，远端没多出记录", async () => {
  await rm(join(repo, FIRST_TEST));
  await rm(join(repo, SECOND_TEST));
  const refused = runShellLine(RECORD_LINE, repo, PUSH_TO_MAIN);
  expect(refused.status, refused.output).not.toBe(0);
  expect(refused.output).toContain("一个测试文件都没扫到");
  expect(await recordOid(box.hub)).toBe("");
});
