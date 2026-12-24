// 验收测试：负责人额度用完、后台换号重起以后，除了账号，新负责人跟第一次起的一样：
// 标准 1 启动命令（模型、思考档位、其他启动参数）；标准 2 `orca.*` 标签；标准 3 终端名与上级终端；标准 4 重起失败时不留下半截终端。
// 真后台 + 假 herdr-core。对照物一律是同一份角色配置第一次起负责人的那次 terminal.run，不写死哪家程序的参数名。
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { toAddress } from "./work-groups-805-core-test-fixture.ts";
import { LEAD, boot, runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import {
  bootRelaunch, failToRelaunch, relaunchLead, startLaunchedLead, type LeadRun, type RelaunchRig,
} from "./work-groups-lead-relaunch-test-fixture.ts";
import { runMergeCleanups } from "./work-groups-merge-1056-test-fixture.ts";
import { ALTERNATE_ACCOUNTS, LEAD_ACCOUNT, supervisorToml } from "./work-groups-supervisor-test-fixture.ts";

const scratchDirs: string[] = [];

// 后台一启动就会按 PATH 去找 tailscale 来问本机域名：把假的放在最前面，不去碰本机真的那个。假的只会报失败，跟没装时一样。
beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "orca-fake-tailscale-"));
  scratchDirs.push(dir);
  writeFileSync(join(dir, "tailscale"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  vi.stubEnv("PATH", `${dir}${delimiter}${process.env["PATH"] ?? ""}`);
});

afterEach(async () => {
  await runCleanups();
  await runMergeCleanups();
  vi.unstubAllEnvs();
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 两家程序各一份负责人配置：模型、思考档位都不是自带角色表里的默认值，碰巧相同也看得出来。 */
const LEAD_CONFIGS = [
  { program: "claude_code", model: "claude-sonnet-5-5", effort: "low" },
  { program: "agy", model: "gemini-helium", effort: "medium" },
] as const;
type LeadConfig = (typeof LEAD_CONFIGS)[number];

/** 内置的分级表只认 `gemini-helium-` 开头的；补上不带档位的 `gemini-helium`，后台才收这份配置。 */
const MODEL_TIERS = ["[model_tiers]", 'light = ["claude-haiku-", "gemini-4-helium-", "gemini-helium"]'];

/** 在同一台假 herdr-core 上，换成 `config` 这份负责人配置重新起后台。 */
async function bootWithLead(config: LeadConfig): Promise<RelaunchRig> {
  const rig = await bootRelaunch();
  await rig.server.stop();
  rig.h.core.detach();
  const toml = [
    ...MODEL_TIERS,
    supervisorToml().replaceAll('machine_id = "m1"', 'machine_id = "hub-core-id"'),
    "[roles.lead]", `ai_program = "${config.program}"`, `model = "${config.model}"`, `effort = "${config.effort}"`,
    'min_model_tier = "light"', `account_alias = "${LEAD_ACCOUNT}"`, "",
  ].join("\n");
  const { server } = await boot(rig.h, toml, rig.core);
  return { ...rig, server };
}

/** 真的 herdr-core 会在终端列表和事件里报出终端名与上级，#805 的假核心不报；这里补上，并推一条事件让后台也看到。 */
async function reportPlacement(rig: RelaunchRig, id: string, placement: { readonly name: string; readonly parent: string | null }): Promise<void> {
  const { terminals } = await rig.h.core.client.listTerminals(true);
  const record = terminals.find((t) => t.address === toAddress(id));
  if (record === undefined) throw new Error(`fake core has no terminal ${id}`);
  Object.assign(record, placement);
  await rig.h.core.setLabels(id, {});
}

/** 后台直接起组，底座与第一任负责人按起的时候给的终端名、上级报出来。 */
async function startPlacedLead(rig: RelaunchRig): Promise<{ readonly groupId: string; readonly lead: LeadRun }> {
  const started = await startLaunchedLead(rig);
  for (const { address, params } of rig.h.spawn.started()) {
    await reportPlacement(rig, address, { name: params.name ?? address, parent: params.parent ?? null });
  }
  return started;
}

function accountOf(run: LeadRun): string {
  const account = run.params.labels?.["orca.account"];
  if (account === undefined) throw new Error("the lead terminal has no orca.account label");
  return account;
}

/** 启动命令里只有账号短名和这次的投放目录该不一样：各换成占位符，剩下的逐项可比。 */
function comparableCommand(run: LeadRun): readonly string[] {
  const roleDir = run.params.env?.["PATH"]?.split(":")[0];
  return run.params.argv.map((arg) => {
    const withoutAccount = arg.replaceAll(accountOf(run), "<account>");
    return roleDir === undefined ? withoutAccount : withoutAccount.replaceAll(roleDir, "<role-dir>");
  });
}

function orcaLabels(run: LeadRun): Readonly<Record<string, string>> {
  return Object.fromEntries(Object.entries(run.params.labels ?? {}).filter(([key]) => key.startsWith("orca.")));
}

describe.each(LEAD_CONFIGS)("负责人用 $program，模型 $model，思考档位 $effort", (config) => {
  it("标准 1：换号重起的启动命令跟第一次起的一致，只有账号不同", async () => {
    const rig = await bootWithLead(config);
    const { lead } = await startPlacedLead(rig);
    expect(lead.params.argv, "对照物本身要带着配置里的模型和思考档位").toEqual(expect.arrayContaining([config.model, config.effort]));
    const next = await relaunchLead(rig, lead.address);
    expect(ALTERNATE_ACCOUNTS).toContain(accountOf(next));
    expect(comparableCommand(next)).toEqual(comparableCommand(lead));
  });

  it("标准 2：第一次起时有的 orca.* 标签都在，只有账号换成新的", async () => {
    const rig = await bootWithLead(config);
    const { lead } = await startPlacedLead(rig);
    const next = await relaunchLead(rig, lead.address);
    expect(ALTERNATE_ACCOUNTS).toContain(accountOf(next));
    expect(orcaLabels(next)).toEqual({ ...orcaLabels(lead), "orca.account": accountOf(next) });
  });
});

it("标准 2：登记进来的负责人原来没有的 orca.* 标签，重起后不多出来", async () => {
  const rig = await bootRelaunch();
  const { groupId } = await startGroup(rig.server);
  const own = { "orca.role": "lead", "orca.name": "lead-registered", "orca.account": LEAD_ACCOUNT };
  await rig.h.core.setLabels(LEAD, { group: groupId, ...own });
  const next = await relaunchLead(rig, LEAD);
  expect(orcaLabels(next)).toEqual({ ...own, "orca.account": accountOf(next) });
});

describe("标准 3：新终端有终端名，挂在旧负责人原来的上级下面", () => {
  it("后台起的负责人：上级跟第一次起的一样，终端名是旧名加 -r2（旧的还活着，占着原名）", async () => {
    const rig = await bootRelaunch();
    const { lead } = await startPlacedLead(rig);
    expect([typeof lead.params.name, typeof lead.params.parent], "第一次起时就有终端名和上级").toEqual(["string", "string"]);
    const next = await relaunchLead(rig, lead.address);
    expect({ name: next.params.name, parent: next.params.parent }).toEqual({ name: `${String(lead.params.name)}-r2`, parent: lead.params.parent });
  });

  it("登记进来的负责人：挂回它自己原来的上级，不是后台的底座", async () => {
    const rig = await bootRelaunch();
    const { groupId } = await startGroup(rig.server);
    await rig.h.core.addTerminal("m1:t7");
    await rig.h.core.setLabels(LEAD, { group: groupId, "orca.role": "lead", "orca.name": "lead-registered", "orca.account": LEAD_ACCOUNT });
    await reportPlacement(rig, LEAD, { name: "lead-registered", parent: "t7" });
    const next = await relaunchLead(rig, LEAD);
    expect(next.params.parent).toBe("t7");
    expect(next.params.name ?? "", "新终端要有终端名").not.toBe("");
  });
});

const RosterSchema = z.looseObject({ leadTerminalId: z.string() });

interface FailedRelaunch {
  readonly where: string;
  readonly arrange: (rig: RelaunchRig, rosterDoc: string) => void;
  /** 失败以后组里登记的负责人：默认还是旧的那位。 */
  readonly leadAfter?: string;
}

const FAILURES: readonly FailedRelaunch[] = [
  { where: "新终端起不来", arrange: (rig) => { rig.h.spawn.failRuns = true; } },
  { where: "接手说明发不过去", arrange: (rig) => { rig.core.failSendsToNew = true; } },
  {
    where: "负责人已被别人换掉",
    arrange: (rig, rosterDoc) => {
      rig.h.core.injectConcurrentWrite(rosterDoc, ({ value }) => ({ ...RosterSchema.parse(value), leadTerminalId: LEAD }));
    },
    leadAfter: LEAD,
  },
];

it.each(FAILURES)("标准 4：重起失败（$where）不留下半截终端，组里登记的负责人照旧", async ({ arrange, leadAfter }) => {
  const rig = await bootRelaunch();
  const { groupId, lead } = await startPlacedLead(rig);
  const addresses = async (): Promise<readonly string[]> => (await rig.h.core.client.listTerminals(true)).terminals.map((t) => t.address);
  const before = await addresses();
  const rosterDoc = `owg-${groupId}`;
  arrange(rig, rosterDoc);
  await failToRelaunch(rig, lead.address);
  expect((await addresses()).filter((address) => !before.includes(address)), "没起成的终端要收干净").toEqual([]);
  expect(toAddress(RosterSchema.parse(rig.h.core.readDoc(rosterDoc).value).leadTerminalId)).toBe(toAddress(leadAfter ?? lead.address));
});
