// 验收测试：#855（#746 M1c-2）标准 5——真跑投放出的单文件轻量 orca 做两步上报（ADR 0026「往上报两步防丢」）。
// 把 file.write 拦下的 orca 脚本与凭证写进本机临时目录，在 PATH 最前面放一个记参数的假 hc，用 node 跑：
//   orca work-group report done --summary <文本> --link <网址> [--link <网址>...] --evidence <文本>
//   （decide：--question、--option ×N、--recommendation、--reason；stuck：--where、--tried、--needs）
// 脚本约定：自身终端取 HC_TERMINAL_ID；凭证取 ORCA_TOKEN_FILE；后台地址取 ORCA_API_URL（缺省用凭证里的 backendUrl）；
// seq 由脚本自己递增（从 1 起）。第①步 `hc label <自身终端> orca.report=… orca.report.seq=… orca.report.ref=<第一个链接>`，
// 第②步带凭证 POST <后台>/work-groups/{groupId}/report；第②步失败时保留第①步的本地标签、非零退出并说清楚。
// 测试环境没有 Tailscale：只把投放地址的主机部分换成测试后台（或一个已关闭的端口），路径前缀保持投放时的样子。
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { inboxEntries, runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import { toAddress } from "./work-groups-805-core-test-fixture.ts";
import {
  bootSpawn, createSpawnHarness, spawn, spawnOk, stagedAssets, startedRun, workerBody, type SpawnHarness, type StagedAssets,
} from "./work-groups-855-test-fixture.ts";

afterEach(runCleanups);

const LINK = "https://example.com/org/repo/pull/855";
const SUMMARY = "Finished step 1 of issue 855";
const REPORT_ARGS: readonly string[] = ["work-group", "report", "done", "--summary", SUMMARY, "--link", LINK, "--evidence", "unit tests green"];
const UNIT_SEP = "\u001f";

interface LocalCli {
  readonly script: string;
  readonly hcLog: string;
  readonly terminal: string;
  readonly env: Readonly<Record<string, string>>;
}

interface CliRun {
  readonly code: number;
  readonly output: string;
}

function rebase(url: string, origin: string): string {
  return `${origin}${new URL(url).pathname.replace(/\/$/u, "")}`;
}

/** 在本机临时目录里还原远端角色私有目录：orca 脚本、凭证（后台地址换成 `origin`）、记参数的假 hc。 */
function prepareLocalCli(h: SpawnHarness, assets: StagedAssets, runEnv: Readonly<Record<string, string>>, address: string, origin: string): LocalCli {
  const root = join(h.root, "remote-role");
  const fakeBin = join(root, "fake-bin");
  mkdirSync(fakeBin, { recursive: true });
  const hcLog = join(root, "hc-calls.log");
  writeFileSync(join(fakeBin, "hc"), [
    "#!/bin/sh",
    `printf '%s\\037' "$@" >> '${hcLog}'`,
    `printf '\\n' >> '${hcLog}'`,
    'if [ "$1" = get ]; then printf \'{"labels":{}}\\n\'; fi',
    "exit 0",
    "",
  ].join("\n"), { mode: 0o755 });
  const script = join(root, "orca");
  writeFileSync(script, assets.script.data, { mode: 0o700 });
  const credential = parseJson(assets.credential.data.toString("utf8"), z.looseObject({ backendUrl: z.string() }));
  const credPath = join(root, "credential.json");
  writeFileSync(credPath, JSON.stringify({ ...credential, backendUrl: rebase(credential.backendUrl, origin) }), { mode: 0o600 });
  const terminal = address.slice(address.indexOf("/") + 1);
  const env = {
    ...runEnv, PATH: `${fakeBin}:/usr/bin:/bin`, HOME: root, HC_TERMINAL_ID: terminal,
    ORCA_API_URL: rebase(assets.env.ORCA_API_URL, origin), ORCA_TOKEN_FILE: credPath,
  };
  return { script, hcLog, terminal, env };
}

function exitCodeOf(err: { readonly code?: string | number | null | undefined } | null): number {
  if (err === null) return 0;
  return typeof err.code === "number" ? err.code : 1;
}

function runOrca(cli: LocalCli): Promise<CliRun> {
  return new Promise((resolveRun) => {
    execFile(process.execPath, [cli.script, ...REPORT_ARGS], { env: cli.env, timeout: 4_000 }, (err, stdout, stderr) => {
      resolveRun({ code: exitCodeOf(err), output: `${stdout}${stderr}` });
    });
  });
}

/** 假 hc 记下的 `hc label <自身终端> k=v...` 合起来贴了哪些标签。 */
function labelsSet(cli: LocalCli): Readonly<Record<string, string>> {
  if (!existsSync(cli.hcLog)) return {};
  const calls = readFileSync(cli.hcLog, "utf8").split("\n").filter((line) => line.length > 0)
    .map((line) => line.split(UNIT_SEP).filter((arg) => arg.length > 0));
  const labels: Record<string, string> = {};
  for (const args of calls.filter((a) => a[0] === "label" && a.includes(cli.terminal))) {
    for (const pair of args.filter((a) => /^orca\.[a-z.]+=/u.test(a))) {
      const eq = pair.indexOf("=");
      labels[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
  }
  return labels;
}

async function closedPortOrigin(): Promise<string> {
  const probe = createServer();
  await new Promise<void>((resolveListen) => { probe.listen(0, "127.0.0.1", resolveListen); });
  const address = probe.address();
  const port = typeof address === "object" && address !== null ? address.port : 9;
  await new Promise<void>((resolveClose) => { probe.close(() => { resolveClose(); }); });
  return `http://127.0.0.1:${String(port)}`;
}

async function spawnRemoteWorker(h: SpawnHarness) {
  const { server } = await bootSpawn(h);
  const { groupId } = await startGroup(server);
  spawnOk(await spawn(server, groupId, workerBody()), "spawn worker → box2");
  const run = startedRun(h);
  return { server, groupId, run, assets: stagedAssets(h, run) };
}

it("#855 标准5：在线时投放出的 orca 先用本机 hc label 贴 orca.report / .seq / .ref，再带投放凭证 POST 进收件箱", async () => {
  const h = await createSpawnHarness();
  const { server, groupId, run, assets } = await spawnRemoteWorker(h);
  const cli = prepareLocalCli(h, assets, run.params.env ?? {}, run.address, server.baseUrl);
  let labelledBeforeInbox: boolean | null = null;
  h.spawn.beforeDocSet = (name) => {
    if (name === `oin-${groupId}` && labelledBeforeInbox === null) labelledBeforeInbox = "orca.report" in labelsSet(cli);
  };
  const result = await runOrca(cli);
  expect(result.code, result.output).toBe(0);
  const labels = labelsSet(cli);
  expect(labels).toMatchObject({ "orca.report": "done", "orca.report.ref": LINK });
  expect(labels["orca.report.seq"] ?? "").toMatch(/^[1-9][0-9]*$/u);
  const entries = inboxEntries(h, groupId);
  expect(entries.map((e) => ({ kind: e["kind"], seq: e["seq"], links: e["links"] }))).toEqual([
    { kind: "done", seq: Number(labels["orca.report.seq"]), links: [LINK] },
  ]);
  expect(String(entries[0]?.["summary"])).toContain(SUMMARY);
  expect(toAddress(String(entries[0]?.["from"])), "汇报记在这个角色终端名下").toBe(run.address);
  expect(labelledBeforeInbox, "收件箱落盘前本地标签须已贴上（先①后②）").toBe(true);
});

it("#855 标准5：主控机不可达时 orca 仍先贴好本机标签，然后非零退出并说明本地标签已写入、HTTPS 上报失败", async () => {
  const h = await createSpawnHarness();
  const { groupId, run, assets } = await spawnRemoteWorker(h);
  const cli = prepareLocalCli(h, assets, run.params.env ?? {}, run.address, await closedPortOrigin());
  const result = await runOrca(cli);
  expect(result.code, `应非零退出：${result.output}`).not.toBe(0);
  const labels = labelsSet(cli);
  expect(labels).toMatchObject({ "orca.report": "done", "orca.report.ref": LINK });
  expect(labels["orca.report.seq"] ?? "").toMatch(/^[1-9][0-9]*$/u);
  expect(result.output, "须说明本地标签已写入").toMatch(/label|标签/iu);
  expect(result.output, "须说明上报失败").toMatch(/fail|失败|error|错误|unreachable|不可达|refused/iu);
  expect(inboxEntries(h, groupId)).toEqual([]);
});
