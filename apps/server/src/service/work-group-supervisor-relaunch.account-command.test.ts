// 换号重起负责人时，绑了换号账号的命令第一个词对不上换号工具会起的程序：不起新的，也不停旧的。
// 直接调换号重起；起终端那几步用真的（跟第一次起负责人同一套），核心和设备是内存里的。
import { WorkGroupRosterDocSchema, workGroupRosterDocName, type AiProgramEntry, type RoleEntry } from "@orca-board/contract";
import { expect, it } from "vitest";
import { createHerdrWire } from "../adapters/herdr/herdr-wire-test-fixture.ts";
import { AGY, CLAUDE, bound } from "../testing/work-group-account-test-fixture.ts";
import { FakeWorkGroupCore } from "../testing/work-group-core-test-fixture.ts";
import { relaunchHostInput } from "../testing/work-group-relaunch-host-test-fixture.ts";
import { QuotaRelaunchThrottle, relaunchQuotaExhaustedLead } from "./work-group-supervisor-relaunch.ts";

const GROUP = "wg-501-demo01";
const ALIASES = ["acct-alpha", "acct-bravo"];
const REF_PREFIX = "ref-77";
const EXTRA_ARG = "--extra-9922";
const WRONG_DIR = "/opt/orca-wrong";
const TAIL_ARG = "--tail-6610";

interface Swap {
  readonly adapter: "agy_swap" | "cswap";
  readonly program: AiProgramEntry;
  readonly executable: "agy" | "claude";
  readonly model: string;
}
const AGY_SWAP: Swap = { adapter: "agy_swap", program: AGY, executable: "agy", model: "gemini-4-neon-high" };
const CSWAP: Swap = { adapter: "cswap", program: CLAUDE, executable: "claude", model: "claude-opus-5-5" };

type Item = "model_check_command" | "command";
const CASES = [AGY_SWAP, CSWAP].flatMap((swap) =>
  (["model_check_command", "command"] as const).map((item: Item) => ({ swap, item, word: "my-tool", name: `${swap.adapter} 的 ${item}` })));
const LOOK_ALIKES: readonly { readonly swap: Swap; readonly item: Item; readonly word: string; readonly name: string }[] = [
  { swap: AGY_SWAP, item: "command", word: "agy-helper", name: "agy_swap 的 command 写成 agy-helper" },
  { swap: CSWAP, item: "model_check_command", word: "my-claude", name: "cswap 的 model_check_command 写成 my-claude" },
];

const commandsOf = (first: string): Pick<AiProgramEntry, "command" | "modelCheckCommand"> =>
  ({ command: [first], modelCheckCommand: [first, "models"] });

async function relaunch(swap: Swap, commands: Pick<AiProgramEntry, "command" | "modelCheckCommand">) {
  const core = new FakeWorkGroupCore("/tmp/orca-relaunch-command");
  const wire = createHerdrWire();
  await core.addTerminal("t1", { group: GROUP, "orca.role": "lead", "orca.account": "acct-alpha" });
  const roster = WorkGroupRosterDocSchema.parse({
    groupId: GROUP, projectId: "repo:0123456789abcdef", issueNumber: 501, leadTerminalId: "t1", configVersion: "a".repeat(64),
    createdAt: "2026-12-20T07:00:00.000Z", members: [], worktrees: [],
  });
  core.writeDocDirect(workGroupRosterDocName(GROUP), roster);
  const { terminals } = await core.client.listTerminals(true);
  const leadTerminal = terminals[0];
  if (leadTerminal === undefined) throw new Error("fake core has no lead terminal");
  const leadRole: RoleEntry = {
    id: "lead", layer: 1, displayName: "Lead", summary: "Leads the group.", invocation: "cli", aiProgram: swap.program.id, model: swap.model,
    accountAlias: ALIASES, machine: "m1", canSpawnChildren: true, mustDifferVendorFrom: [], escalateQuestionsToParent: false, toolPolicy: "worker",
  };
  const res = await relaunchQuotaExhaustedLead({
    roster, inbox: [], leadTerminal, leadRole, aiProgram: { ...swap.program, ...commands }, machineId: "m1", terminals,
    accountBindings: ALIASES.map((alias, i) => bound(alias, `${REF_PREFIX}${String(i)}`, swap.adapter, { extraArgs: [EXTRA_ARG] })),
    throttle: new QuotaRelaunchThrottle({ gapMinutes: 30 }), ...relaunchHostInput(core, wire), reason: "plan limit reached",
  });
  const live = (await core.client.listTerminals(false)).terminals.map((terminal) => terminal.address);
  return { core, wire, res, live };
}

const wholeWord = (word: string): RegExp => new RegExp(`(?<![\\w-])${word}(?![\\w-])`, "u");

it.each([...CASES, ...LOOK_ALIKES])("判法 4、6 换号重起拒绝，旧负责人不停：$name", async ({ swap, item, word }) => {
  const wrong = [`${WRONG_DIR}/${word}`, "models", TAIL_ARG];
  const commands = commandsOf(swap.executable);
  const { core, wire, res, live } = await relaunch(swap, { ...commands, [item === "command" ? "command" : "modelCheckCommand"]: wrong });

  expect.soft(res.ok).toBe(false);
  const reason = res.ok ? "" : res.reason;
  expect.soft(reason, "哪一项配置").toMatch(wholeWord(item));
  expect.soft(reason, "哪个程序").toContain(swap.program.id);
  expect.soft(reason, "哪个账号短名").toMatch(/acct-(?:alpha|bravo)/u);
  expect.soft(reason, "写了什么").toContain(word);
  expect.soft(reason, "应该写什么").toMatch(wholeWord(swap.executable));
  expect.soft(reason, "或者改用 custom").toMatch(/\bcustom\b/u);
  for (const hidden of [WRONG_DIR, TAIL_ARG, REF_PREFIX, EXTRA_ARG]) expect.soft(reason, "不带目录、参数和账号编号").not.toContain(hidden);

  expect.soft([...core.kills, ...core.removes], "旧负责人不停").toEqual([]);
  expect.soft(live, "没起新终端").toEqual(["t1"]);
  expect.soft(wire.sentTexts()).toEqual([]);
});

it.each([
  { swap: AGY_SWAP, written: "只写程序名", first: "agy" }, { swap: AGY_SWAP, written: "写完整路径", first: "/opt/x/agy" },
  { swap: CSWAP, written: "只写程序名", first: "claude" }, { swap: CSWAP, written: "写完整路径", first: "/opt/x/claude" },
])("照旧能用：$swap.adapter 的命令$written，换号重起照常", async ({ swap, first }) => {
  const { res, live } = await relaunch(swap, commandsOf(first));
  expect(res).toMatchObject({ ok: true, newAccountAlias: "acct-bravo" });
  expect(live).toHaveLength(1);
  expect(live).not.toEqual(["t1"]);
});
