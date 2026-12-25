// 验收测试：#1127（#1010 子单 1）标准 3（两步上报的命令一侧）与标准 5（thin-cli 可用）——单文件轻量 orca 真跑子进程。
//
// 对 thin-cli 的最小约定（见小单补充评论，工人照此接）：
// - `orca work-group start`：不传 --lead / --lead-terminal-id、带 --lead-role 时走直起模式，转发 POST /work-groups
//   { projectId, issueNumber, leadRole?, machine?, name?, cwd?, prompt? }，不把 HC_TERMINAL_ID 塞成 leadTerminalId；原样打印 JSON。
// - `orca work-group dispatch`：--project / --project-id、--event、--role、--machine、--name、--cwd，转发 POST /work-groups/dispatch。
// - `orca work-group report <done|decide|stuck>`：环境里有 ORCA_DISPATCH_ID（且没有 ORCA_WORK_GROUP_ID）时走调度两步写法：
//   先 `hc label <HC_TERMINAL_ID> orca.report=<kind> orca.report.seq=<n> [orca.report.ref=<首个链接>]`，
//   再 POST /work-groups/dispatch/report { from, seq, report }，写进主控机 oin-dispatch。
// 直起与起调度用 buildThinOrcaCliScript() 生成的脚本 + 交办人凭证；上报用后台投放给调度终端的脚本与凭证（经 file.write 拦下），
// PATH 最前面放一个只记参数的假 hc。
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WorkGroupRosterDocSchema, parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import type { RunningServer } from "../index.ts";
import { buildThinOrcaCliScript } from "../service/work-group-thin-cli.ts";
import { PROJECT_ID, inboxEntries } from "./work-groups-805-test-fixture.ts";
import {
  EVENT, baseRuns, bootLaunch, createLaunchHarness, dispatchOk, launchAssets, launchedNamed, launchedRole,
  runLaunchCleanups, sameTerminal, startDispatch, type LaunchHarness,
} from "./work-groups-start-dispatch-1127-test-fixture.ts";

afterEach(runLaunchCleanups);

const LINK = "https://example.com/org/repo/pull/11270";
const StartPrintedSchema = z.looseObject({ groupId: z.string(), leadLaunched: z.literal(true), baseTerminalId: z.string().min(1) });
const DispatchPrintedSchema = z.looseObject({ inboxDocName: z.literal("oin-dispatch"), address: z.string().min(1) });

interface ThinRun {
  readonly code: number;
  readonly stdout: string;
  readonly output: string;
}

interface ThinCli {
  readonly script: string;
  readonly hcLog: string;
  readonly env: Readonly<Record<string, string>>;
}

function fakeHc(dir: string): { readonly bin: string; readonly log: string } {
  const bin = join(dir, "fake-bin");
  mkdirSync(bin, { recursive: true });
  const log = join(dir, "hc-calls.log");
  const body = ["#!/bin/sh", `printf '%s ' "$@" >> '${log}'`, `printf '\\n' >> '${log}'`, 'if [ "$1" = get ]; then printf \'{"labels":{}}\\n\'; fi', "exit 0", ""];
  const hcTarget = join(bin, "hc");
  const hcTmp = `${hcTarget}.${String(process.pid)}.tmp`;
  writeFileSync(hcTmp, body.join("\n"), { mode: 0o755 });
  renameSync(hcTmp, hcTarget);
  return { bin, log };
}

function runThin(cli: ThinCli, args: readonly string[]): Promise<ThinRun> {
  return new Promise((done) => {
    execFile(process.execPath, [cli.script, ...args], { env: cli.env, timeout: 6_000 }, (err, stdout, stderr) => {
      done({ code: err === null ? 0 : typeof err.code === "number" ? err.code : 1, stdout, output: `${stdout}\n${stderr}` });
    });
  });
}

/** 交办人手里的轻量 orca：buildThinOrcaCliScript() + 交办人凭证；HC_TERMINAL_ID 指向一个不相干的终端。 */
function ownerThinCli(h: LaunchHarness, server: RunningServer): ThinCli {
  const dir = join(h.root, "owner-thin");
  const hc = fakeHc(dir);
  const script = join(dir, "orca");
  writeFileSync(script, buildThinOrcaCliScript(), { mode: 0o700 });
  const tokenFile = join(dir, "token.json");
  writeFileSync(tokenFile, JSON.stringify({ token: server.ownerToken, backendUrl: `${server.baseUrl}/api` }), { mode: 0o600 });
  const env = { PATH: `${hc.bin}:/usr/bin:/bin`, HOME: dir, HC_TERMINAL_ID: "t1", ORCA_TOKEN_FILE: tokenFile, ORCA_API_URL: `${server.baseUrl}/api` };
  return { script, hcLog: hc.log, env };
}

function rebase(url: string, origin: string): string {
  return `${origin}${new URL(url).pathname.replace(/\/$/u, "")}`;
}

/** 调度终端里的轻量 orca：后台投放的脚本与凭证还原到本机，环境沿用投放时的 env，补 ORCA_DISPATCH_ID、去掉 ORCA_WORK_GROUP_ID。 */
async function dispatcherThinCli(h: LaunchHarness, server: RunningServer): Promise<ThinCli> {
  const output = dispatchOk(await startDispatch(server, { name: "dispatch-thin" }), "workGroups.dispatch");
  const run = launchedRole(h, "dispatcher");
  const assets = launchAssets(h, run);
  const dir = join(h.root, "dispatcher-thin");
  const hc = fakeHc(dir);
  const script = join(dir, "orca");
  writeFileSync(script, assets.script, { mode: 0o700 });
  const credPath = join(dir, "credential.json");
  writeFileSync(credPath, JSON.stringify({ token: assets.token, backendUrl: rebase(assets.backendUrl, server.baseUrl) }), { mode: 0o600 });
  const inherited = Object.fromEntries(Object.entries(assets.env).filter(([key]) => key !== "ORCA_WORK_GROUP_ID"));
  const env = {
    ...inherited, ORCA_DISPATCH_ID: assets.env["ORCA_DISPATCH_ID"] ?? output.dispatchId,
    PATH: `${hc.bin}:/usr/bin:/bin`, HOME: dir, HC_TERMINAL_ID: run.address,
    ORCA_API_URL: rebase(assets.env["ORCA_API_URL"] ?? assets.backendUrl, server.baseUrl), ORCA_TOKEN_FILE: credPath,
  };
  return { script, hcLog: hc.log, env };
}

function hcLabelCalls(cli: ThinCli): readonly string[] {
  if (!existsSync(cli.hcLog)) return [];
  return readFileSync(cli.hcLog, "utf8").split("\n").filter((line) => line.startsWith("label "));
}

it("#1127 标准5：thin-cli `work-group start --lead-role lead`（不传 --lead）直起底座与负责人，不拿 HC_TERMINAL_ID 当负责人，打印 leadLaunched: true", async () => {
  const h = await createLaunchHarness({ existingLead: true });
  const { server } = await bootLaunch(h);
  const cli = ownerThinCli(h, server);
  const args = ["work-group", "start", "--project-id", PROJECT_ID, "--issue", "1127", "--lead-role", "lead", "--name", "lead-thin", "--prompt", "Own block T."];
  const res = await runThin(cli, args);
  expect(res.code, res.output).toBe(0);
  const printed = StartPrintedSchema.safeParse(parseJson(res.stdout, z.unknown()));
  expect(printed.success, `应打印直起结果（含 leadLaunched: true、baseTerminalId）：${res.stdout.slice(0, 400)}`).toBe(true);
  expect(baseRuns(h), "应建一个底座").toHaveLength(1);
  const lead = launchedNamed(h, "lead-thin");
  const roster = WorkGroupRosterDocSchema.parse(h.core.readDoc(`owg-${printed.data?.groupId ?? ""}`).value);
  expect(sameTerminal(roster.leadTerminalId, lead.address), `leadTerminalId=${roster.leadTerminalId} 应是新起的 ${lead.address}，不是 HC_TERMINAL_ID`).toBe(true);
});

it("#1127 标准5：thin-cli `work-group dispatch --project <项目> --event <事件> --name <名>` 转发 POST /work-groups/dispatch，起调度并打印 oin-dispatch", async () => {
  const h = await createLaunchHarness();
  const { server } = await bootLaunch(h);
  const cli = ownerThinCli(h, server);
  const res = await runThin(cli, ["work-group", "dispatch", "--project", PROJECT_ID, "--event", EVENT, "--name", "dispatch-thin"]);
  expect(res.code, res.output).toBe(0);
  const printed = parseJson(res.stdout, DispatchPrintedSchema);
  const run = launchedNamed(h, "dispatch-thin");
  expect(run.params.labels?.["orca.role"]).toBe("dispatcher");
  expect(sameTerminal(printed.address, run.address)).toBe(true);
});

it("#1127 标准3：调度终端里 `orca work-group report done` 走两步写法——先贴本机 orca.report / seq / ref 标签，再写进 oin-dispatch", async () => {
  const h = await createLaunchHarness();
  const { server } = await bootLaunch(h);
  const cli = await dispatcherThinCli(h, server);
  const labelledAtInboxWrite: boolean[] = [];
  h.launch.spawn.beforeDocSet = (name) => {
    if (name === "oin-dispatch") labelledAtInboxWrite.push(hcLabelCalls(cli).length > 0);
  };
  const res = await runThin(cli, ["work-group", "report", "done", "--summary", "Blocks dispatched for 1127", "--link", LINK, "--evidence", "two groups started"]);
  expect(res.code, res.output).toBe(0);
  const labels = hcLabelCalls(cli).map((line) => line.trim().split(" "));
  expect(labels).toEqual([["label", cli.env["HC_TERMINAL_ID"], "orca.report=done", "orca.report.seq=1", `orca.report.ref=${LINK}`]]);
  expect(labelledAtInboxWrite.length, "须写进 oin-dispatch").toBeGreaterThan(0);
  expect(labelledAtInboxWrite.every(Boolean), "写 oin-dispatch 时本机标签须已贴好").toBe(true);
  expect(inboxEntries(h, "dispatch").map((e) => ({ seq: e["seq"], kind: e["kind"], links: e["links"] }))).toEqual([{ seq: 1, kind: "done", links: [LINK] }]);
});
