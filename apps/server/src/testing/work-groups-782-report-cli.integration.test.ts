// 验收测试：#782 标准 4（命令这一侧）——投放出的单文件轻量 orca 往上报前先核字段和证据链接，不齐就拒收。
// 真跑：把 file.write 拦下的 orca 脚本与凭证还原进本机临时目录，PATH 最前面放一个记参数的假 hc，用 node 跑（所以是 integration）。
//
// #782 新增约定（工人照此实现；后台一侧见 work-groups-782-report.test.ts，规则相同）：
// - orca work-group report <done|decide|stuck> 在做任何事之前先核：
//     done    --summary、--evidence 去空白后不能为空；--link 至少一个合法证据链接（http:// 或 https:// 开头、能解析的网址）；
//     decide  --question、--recommendation、--reason 去空白后不能为空，去掉空白项后有效 --option 至少 2 个；
//     stuck   --where、--tried、--needs 去空白后不能为空。
// - 不过就非零退出并在输出里点名出问题的项（summary / evidence / link / option / where …），
//   而且不贴本机标签（不调 hc label，免得对账把坏汇报从标签补进收件箱）、不发 HTTPS 上报、收件箱不动。
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { inboxEntries, runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import {
  bootSpawn, createSpawnHarness, spawn, spawnOk, stagedAssets, startedRun, workerBody, type SpawnHarness,
} from "./work-groups-855-test-fixture.ts";

afterEach(runCleanups);

const LINK = "https://example.com/org/repo/pull/782";

interface LocalCli {
  readonly script: string;
  readonly hcLog: string;
  readonly env: Readonly<Record<string, string>>;
}

interface CliRun {
  readonly code: number;
  readonly output: string;
}

function rebase(url: string, origin: string): string {
  return `${origin}${new URL(url).pathname.replace(/\/$/u, "")}`;
}

/** 起一个远端工人，把投放给它的 orca 脚本与凭证（后台地址换成测试后台）还原到本机，配一个只记参数的假 hc。 */
async function stageRemoteWorkerCli(h: SpawnHarness) {
  const { server } = await bootSpawn(h);
  const { groupId } = await startGroup(server);
  spawnOk(await spawn(server, groupId, workerBody({ name: "wk-782", ticket: 782 })), "spawn worker → box2");
  const run = startedRun(h);
  const assets = stagedAssets(h, run);
  const dir = join(h.root, "remote-role-782");
  const fakeBin = join(dir, "fake-bin");
  mkdirSync(fakeBin, { recursive: true });
  const hcLog = join(dir, "hc-calls.log");
  writeFileSync(join(fakeBin, "hc"), [
    "#!/bin/sh",
    `printf '%s ' "$@" >> '${hcLog}'`,
    `printf '\\n' >> '${hcLog}'`,
    'if [ "$1" = get ]; then printf \'{"labels":{}}\\n\'; fi',
    "exit 0",
    "",
  ].join("\n"), { mode: 0o755 });
  const script = join(dir, "orca");
  writeFileSync(script, assets.script.data, { mode: 0o700 });
  const credential = parseJson(assets.credential.data.toString("utf8"), z.looseObject({ backendUrl: z.string() }));
  const credPath = join(dir, "credential.json");
  writeFileSync(credPath, JSON.stringify({ ...credential, backendUrl: rebase(credential.backendUrl, server.baseUrl) }), { mode: 0o600 });
  const env = {
    ...(run.params.env ?? {}), PATH: `${fakeBin}:/usr/bin:/bin`, HOME: dir, HC_TERMINAL_ID: run.address.slice(run.address.indexOf("/") + 1),
    ORCA_API_URL: rebase(assets.env.ORCA_API_URL, server.baseUrl), ORCA_TOKEN_FILE: credPath,
  };
  const cli: LocalCli = { script, hcLog, env };
  return { groupId, cli };
}

function runOrca(cli: LocalCli, args: readonly string[]): Promise<CliRun> {
  return new Promise((resolveRun) => {
    execFile(process.execPath, [cli.script, "work-group", "report", ...args], { env: cli.env, timeout: 4_000 }, (err, stdout, stderr) => {
      resolveRun({ code: err === null ? 0 : typeof err.code === "number" ? err.code : 1, output: `${stdout}${stderr}` });
    });
  });
}

function hcLabelCalls(cli: LocalCli): readonly string[] {
  if (!existsSync(cli.hcLog)) return [];
  return readFileSync(cli.hcLog, "utf8").split("\n").filter((line) => line.startsWith("label "));
}

interface BadCli {
  readonly label: string;
  readonly args: readonly string[];
  readonly names: RegExp;
}

const BAD_CLI_REPORTS: readonly BadCli[] = [
  { label: "done --link no-link", names: /link/iu, args: ["done", "--summary", "Finished 782", "--link", "no-link", "--evidence", "tests green"] },
  { label: "done --link 全是空白", names: /link/iu, args: ["done", "--summary", "Finished 782", "--link", "   ", "--evidence", "tests green"] },
  { label: "done --summary 全是空白", names: /summary/iu, args: ["done", "--summary", "   ", "--link", LINK, "--evidence", "tests green"] },
  { label: "done --evidence 全是空白", names: /evidence/iu, args: ["done", "--summary", "Finished 782", "--link", LINK, "--evidence", " \t "] },
  {
    label: "decide 只有 1 个有效 --option", names: /option/iu,
    args: ["decide", "--question", "Merge how?", "--option", "rebase", "--option", "  ", "--recommendation", "rebase", "--reason", "linear"],
  },
  { label: "stuck --where 全是空白", names: /where/iu, args: ["stuck", "--where", "  ", "--tried", "reran", "--needs", "owner login"] },
];

it(`#782 标准4：轻量 orca 拒收不合格汇报（${BAD_CLI_REPORTS.map((b) => b.label).join("、")}）——非零退出、点名问题、不贴标签不上报`, async () => {
  const h = await createSpawnHarness();
  const { groupId, cli } = await stageRemoteWorkerCli(h);
  const outcomes: { readonly label: string; readonly rejected: boolean; readonly namesIt: boolean }[] = [];
  for (const bad of BAD_CLI_REPORTS) {
    const result = await runOrca(cli, bad.args);
    outcomes.push({ label: bad.label, rejected: result.code !== 0, namesIt: bad.names.test(result.output) });
  }
  expect(outcomes).toEqual(BAD_CLI_REPORTS.map((bad) => ({ label: bad.label, rejected: true, namesIt: true })));
  expect(hcLabelCalls(cli), "拒收前不能先贴 orca.report 标签").toEqual([]);
  expect(inboxEntries(h, groupId), "拒收的汇报不能进收件箱").toEqual([]);
});

it("#782 标准4：轻量 orca 收下字段齐全、带合法证据链接的 done，照常先贴标签再进收件箱", async () => {
  const h = await createSpawnHarness();
  const { groupId, cli } = await stageRemoteWorkerCli(h);
  const result = await runOrca(cli, ["done", "--summary", "Finished 782", "--link", LINK, "--evidence", "pnpm test green"]);
  expect(result.code, result.output).toBe(0);
  expect(hcLabelCalls(cli).length).toBeGreaterThan(0);
  expect(inboxEntries(h, groupId).map((entry) => entry["links"])).toEqual([[LINK]]);
});
