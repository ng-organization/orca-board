import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { runJscpd } from "jscpd";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { measureTestDup } from "../check-dup.ts";
import {
  createRecordHub, git, linkOrigin, plantRecord, recordOid, recordOnHub, recordText, type RecordHub,
} from "./dup-ceiling-git-test-fixture.ts";
import {
  buildMirrorRepo, runCheckDup, runShellLine, sampleRows, writeRepoFiles,
} from "./dup-sample-repo-test-fixture.ts";

const RECORD_LINE = "node tools/quality/dup-ceiling/record-lowest-dup.ts";
const PUSH_TO_MAIN = { GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main" };
const FIRST_TEST = "apps/sample/src/widget.test.ts";
const SECOND_TEST = "packages/sample/src/helper.test.ts";
const LOOSE_FILE_THRESHOLD = 5;
const STRICT_FILE_THRESHOLD = 0.1;
const RECORDED_LOWEST = 0.5;

const ReportSchema = z.object({ statistics: z.object({ total: z.object({ percentage: z.number() }) }) });
const RecordSchema = z.object({ percentage: z.number() });

let box: RecordHub;
let repo: string;
const workDirs: string[] = [];

async function writeTestThreshold(threshold: number): Promise<void> {
  const configPath = join(repo, "tools/quality/jscpd-tests.json");
  const config = parseJson(await readFile(configPath, "utf8"), z.record(z.string(), z.unknown()));
  await writeFile(configPath, JSON.stringify({ ...config, threshold }), "utf8");
}

beforeEach(async () => {
  box = await createRecordHub();
  const mirror = await buildMirrorRepo();
  workDirs.push(box.root, mirror.work);
  repo = mirror.repo;
  await git(repo, ["init", "-q", "-b", "main"]);
  await linkOrigin(repo, box.hub);
  await writeTestThreshold(LOOSE_FILE_THRESHOLD);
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

function testSamples(seeds: readonly number[]): Readonly<Record<string, string>> {
  const copied = seeds.map((seed) => sampleRows(`shared${String(seed)}`, 20, seed)).join("");
  return {
    [FIRST_TEST]: sampleRows("widgetCases", 900, 13) + copied,
    [SECOND_TEST]: sampleRows("helperCases", 900, 37) + copied,
  };
}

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

it("实测超过 jscpd-tests.json 阈值导致 measureTestDup 退出码非 0 时，只要不更低仍退出 0 且不推送", async () => {
  await writeTestThreshold(STRICT_FILE_THRESHOLD);
  const direct = measureTestDup(repo);
  expect(direct.status).not.toBe(0);
  expect(direct.measurement).toBeDefined();
  expect(direct.measurement?.percentage).toBeGreaterThan(STRICT_FILE_THRESHOLD);
  expect(direct.measurement?.percentage).toBeGreaterThan(RECORDED_LOWEST);

  await plantRecord(box.hub, recordText(RECORDED_LOWEST));
  const beforeOid = await recordOid(box.hub);
  const result = runShellLine(RECORD_LINE, repo, PUSH_TO_MAIN);
  expect(result.status, result.output).toBe(0);
  expect(result.output).toContain(`这次实测 ${String(direct.measurement?.percentage)}%`);
  expect(result.output).toContain(`不比记录里的 ${String(RECORDED_LOWEST)}% 低，记录不动。`);
  expect(await recordOid(box.hub)).toBe(beforeOid);
  expect(parseJson(await recordOnHub(box.hub), RecordSchema)).toEqual({ percentage: RECORDED_LOWEST });
});
