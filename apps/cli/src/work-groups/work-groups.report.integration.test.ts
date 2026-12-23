// orca work-groups report 的真协作：起子进程给本终端贴 hc 标签，再经 HTTP 上报。
// 假 hc 只把每次收到的参数记下来，经注入的 env 交给命令行；进程自己的 PATH / ORCA_HC_BIN 指向另一个「不该被调用」的假 hc，
// 保证不碰真实终端。参数合不合格在 report-command.test.ts 测，单复数写法在 work-groups.commands.test.ts 测。
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { GROUP, failureOf, makeTempDir, runCli, type CliRun } from "./work-groups-test-fixture.ts";

const LINK = "https://example.com/evidence/42";
const DONE = { kind: "done", summary: "实现完成", links: [LINK, "http://example.com/evidence/43"], evidence: "全部测试通过" };
const STUCK = { kind: "stuck", where: "接入后台", tried: "重试三次", needs: "需要后台权限" };
const DONE_LABELS = ["label", "t7", "orca.report=done", "orca.report.seq=3", `orca.report.ref=${LINK}`];
const STUCK_LABELS = ["label", "t7", "orca.report=stuck", "orca.report.seq=3", "orca.report.ref="];
const ENDPOINT = `POST /api/work-groups/${GROUP}/report`;
const REPLY = { groupId: GROUP, seq: 3, deliveredReportSeq: 3, deduplicated: false };

type HcCalls = readonly (readonly string[])[];

interface ReportRun extends CliRun {
  readonly hcCalls: HcCalls;
  /** 每次请求到达时，hc 已经收到过的调用。 */
  readonly hcCallsBeforeRequest: readonly HcCalls[];
  readonly strayHcCalls: HcCalls;
}

afterEach(() => { vi.unstubAllEnvs(); });

/** 每次调用记一行，参数之间用制表符隔开。 */
async function writeFakeHc(dir: string): Promise<{ readonly bin: string; readonly calls: () => Promise<HcCalls> }> {
  await mkdir(dir);
  const log = join(dir, "calls.log");
  const bin = join(dir, "hc");
  await writeFile(log, "");
  await writeFile(bin, `#!/bin/sh\nIFS='\t'\nprintf '%s\\n' "$*" >> '${log}'\n`, { mode: 0o755 });
  return {
    bin,
    calls: async () => (await readFile(log, "utf8")).split("\n").slice(0, -1).map((line) => line.split("\t")),
  };
}

async function runReport(
  report: unknown,
  options: { readonly terminal: boolean; readonly networkDown?: boolean },
): Promise<ReportRun> {
  const root = await makeTempDir();
  const hc = await writeFakeHc(join(root, "bin"));
  const stray = await writeFakeHc(join(root, "stray-bin"));
  vi.stubEnv("PATH", join(root, "stray-bin"));
  vi.stubEnv("ORCA_HC_BIN", stray.bin);
  vi.stubEnv("HC_SESSION", "orca-stray-session");
  vi.stubEnv("HC_TERMINAL_ID", undefined);
  const hcCallsBeforeRequest: HcCalls[] = [];
  const run = await runCli(
    ["work-groups", "report", "--input-json", JSON.stringify({ groupId: GROUP, from: "t7", seq: 3, report })],
    {
      env: { PATH: join(root, "bin"), ORCA_HC_BIN: hc.bin, ...(options.terminal ? { HC_TERMINAL_ID: "t7" } : {}) },
      replies: { [ENDPOINT]: REPLY },
      networkDown: options.networkDown === true,
      onRequest: async () => { hcCallsBeforeRequest.push(await hc.calls()); },
    },
  );
  return { ...run, hcCalls: await hc.calls(), hcCallsBeforeRequest, strayHcCalls: await stray.calls() };
}

it.each([
  { kind: "done", report: DONE, labels: DONE_LABELS },
  { kind: "stuck", report: STUCK, labels: STUCK_LABELS },
])("有终端编号时，报 $kind 先贴本机标签，再上报后台", async ({ report, labels }) => {
  const run = await runReport(report, { terminal: true });
  expect.soft({ code: run.code, stderr: run.stderr, strayHcCalls: run.strayHcCalls }).toEqual({ code: 0, stderr: "", strayHcCalls: [] });
  expect.soft(run.hcCallsBeforeRequest).toEqual([[labels]]);
  expect.soft(run.hcCalls).toEqual([labels]);
  expect.soft(run.requests.map((seen) => [seen.endpoint, seen.body])).toEqual([[ENDPOINT, { from: "t7", seq: 3, report }]]);
  expect.soft(run.stdout).toBe(`${JSON.stringify(REPLY, null, 2)}\n`);
});

it("没有终端编号时不贴标签，直接上报后台", async () => {
  const run = await runReport(DONE, { terminal: false });
  expect.soft({ code: run.code, stderr: run.stderr }).toEqual({ code: 0, stderr: "" });
  expect.soft({ hcCalls: run.hcCalls, strayHcCalls: run.strayHcCalls }).toEqual({ hcCalls: [], strayHcCalls: [] });
  expect.soft(run.requests.map((seen) => [seen.endpoint, seen.body])).toEqual([[ENDPOINT, { from: "t7", seq: 3, report: DONE }]]);
});

it("标签贴好了、后台连不上时报可重试并提到标签，贴好的标签不清掉", async () => {
  const run = await runReport(DONE, { terminal: true, networkDown: true });
  expect.soft(run.hcCallsBeforeRequest[0]).toEqual([DONE_LABELS]);
  expect.soft({ hcCalls: run.hcCalls, strayHcCalls: run.strayHcCalls }).toEqual({ hcCalls: [DONE_LABELS], strayHcCalls: [] });
  expect.soft(run.stderr).toMatch(/标签|label/iu);
  expect.soft(failureOf(run)).toEqual({
    exit: 5, stdout: "", code: "BACKEND_UNAVAILABLE", retryable: true, detailKey: "cli.error.report_label_preserved", field: undefined,
  });
});
