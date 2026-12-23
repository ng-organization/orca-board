// 轻量命令 `orca work-group report <done|decide|stuck>`：先核字段和证据链接，不齐就非 0 退出、点名问题，
// 而且不贴本机标签（不调 hc label，免得对账把坏汇报从标签补进收件箱）、不上报。规则跟后台一致，见 api/work-groups-http.report-validation.test.ts。
// 真跑：派一个远端工人，把投放给它的脚本与凭证还原进本机临时目录，PATH 最前面放一个只记参数的假 hc，用 node 跑。
import { join } from "node:path";
import { updateOwnerQuoteCache } from "@orca-board/leak-scan";
import { afterEach, expect, it } from "vitest";
import { inboxEntries, startGroup } from "./work-group-api-test-fixture.ts";
import { REMOTE_ID } from "./work-group-core-test-fixture.ts";
import { AGY_MODELS, binding, createIsolatedHome, runCleanups, startIsolatedServer } from "./work-group-server-test-fixture.ts";
import { createSpawnHarness, spawn, spawnOk, stagedAssets, startedRun, workerBody, type SpawnHarness } from "./work-group-spawn-test-fixture.ts";
import { restoreStagedCli, runThinCli, type StagedCli } from "./work-group-thin-cli-test-fixture.ts";

afterEach(runCleanups);

const LINK = "https://example.com/org/repo/pull/782";

/** 起后台、派一个远端工人，把投放给它的 orca 脚本与凭证（后台地址换成测试后台）还原到本机。 */
async function stageRemoteWorkerCli(h: SpawnHarness) {
  const { home, cacheHome } = createIsolatedHome(h, `${AGY_MODELS}\n${binding(REMOTE_ID, "agy-helium", "agy_swap", "1")}\n`);
  updateOwnerQuoteCache({ cacheDir: join(cacheHome, "orca-board", "owner-quote"), roots: [] });
  // 测试不碰本机的 Tailscale：指到一个不存在的命令。
  const server = await startIsolatedServer(home, h.spawn, { ORCA_TAILSCALE_BIN: join(h.root, "no-tailscale") });
  const { groupId } = await startGroup(server);
  spawnOk(await spawn(server, groupId, workerBody({ name: "wk-782", ticket: 782 })), "spawn worker → box2");
  const run = startedRun(h);
  const cli = restoreStagedCli(join(h.root, "remote-role"), stagedAssets(h, run), run.address, server.baseUrl);
  return { groupId, cli };
}

async function runReport(cli: StagedCli, args: readonly string[]): Promise<{ readonly code: number; readonly output: string }> {
  const run = await runThinCli(cli, ["work-group", "report", ...args]);
  return { code: run.code, output: `${run.stdout}${run.stderr}` };
}

function hcLabelCalls(cli: StagedCli): readonly (readonly string[])[] {
  return cli.hc.calls().filter((args) => args[0] === "label");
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

it("不合格的汇报非 0 退出、点名问题、不贴标签不上报；字段齐全、带合法证据链接的先贴标签再进收件箱", async () => {
  const h = await createSpawnHarness();
  const { groupId, cli } = await stageRemoteWorkerCli(h);
  const outcomes: { readonly label: string; readonly rejected: boolean; readonly namesIt: boolean }[] = [];
  for (const bad of BAD_CLI_REPORTS) {
    const result = await runReport(cli, bad.args);
    outcomes.push({ label: bad.label, rejected: result.code !== 0, namesIt: bad.names.test(result.output) });
  }
  expect.soft(outcomes).toEqual(BAD_CLI_REPORTS.map((bad) => ({ label: bad.label, rejected: true, namesIt: true })));
  const labelsAfterBad = hcLabelCalls(cli).length;
  const entriesAfterBad = inboxEntries(h, groupId).length;
  expect.soft(labelsAfterBad, "拒收前不能先贴 orca.report 标签").toBe(0);
  expect.soft(entriesAfterBad, "拒收的汇报不能进收件箱").toBe(0);

  const result = await runReport(cli, ["done", "--summary", "Finished 782", "--link", LINK, "--evidence", "pnpm test green"]);
  expect.soft(result.code, result.output).toBe(0);
  expect.soft(hcLabelCalls(cli).length).toBeGreaterThan(labelsAfterBad);
  expect(inboxEntries(h, groupId).slice(entriesAfterBad).map((entry) => entry["links"])).toEqual([[LINK]]);
});
