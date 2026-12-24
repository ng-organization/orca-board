// 换号重起「新的起好、接手提示送到了才停旧的」的夹具：在 work-groups-lead-relaunch-test-fixture.ts 上面搭。
// 假 herdr-core 打开 herdrRules（上级结束带走下级、活终端不许重名、给结束了的终端发话被拒），负责人用 claude_code，
// 组里有本机、远端（box2）各一个手下和一个活着的对接。可以让新负责人停在信任框上、第一句话送不进去，
// 也可以在换到一半时插进来办一件事。
import { WorkGroupRosterDocSchema } from "@orca-board/contract";
import { expect, vi } from "vitest";
import { z } from "zod";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { createFakeClock, type FakeClock } from "./work-groups-supervisor-core-test-fixture.ts";
import { renderDialog, trustDialog } from "./claude-startup-dialogs-test-fixture.ts";
import { toAddress } from "./work-groups-805-core-test-fixture.ts";
import { FakeRepos } from "./work-groups-close-members-git-test-fixture.ts";
import { call, okJson, report } from "./work-groups-805-test-fixture.ts";
import type { RunRecord } from "./work-groups-855-core-test-fixture.ts";
import { spawn, spawnOk, stagedAssets, startedRun, tokenStatus, workerBody, type StagedAssets } from "./work-groups-855-test-fixture.ts";
import {
  bootRelaunch, relaunchLead, startLaunchedLead, type LeadRun, type RelaunchOptions, type RelaunchRig,
} from "./work-groups-lead-relaunch-test-fixture.ts";
import { RELAUNCH_GAP_MINUTES, drainWaitAll, noticesOf, waitAll, type Notice } from "./work-groups-supervisor-test-fixture.ts";

export const TAKEOVER_HEADING = "# Lead Takeover Context";
const LIAISON_TERMINAL = "m1:t9";
/** 插进来的请求最多等这么久；超过就先往下走，免得跟重起互相等死。 */
const HOOK_PATIENCE_MS = 1_500;
const TRUST = trustDialog({ directory: "/srv/another-checkout" });
const PAST_COOLDOWN_MINUTES = RELAUNCH_GAP_MINUTES + 1;
const REPO_ROOT = "/srv/handover";
const TREE_NAME = "merged";
/** 这一组认领的单号（起组夹具里定的），手下也派在这张单上。 */
export const GROUP_ISSUE = 1127;

export interface Faults {
  /** 之后起的负责人停在信任框上。 */
  stuckAtTrust: boolean;
  /** 之后起的负责人收不到话。 */
  refuseNewLead: boolean;
  /** 之后起的负责人只有接手说明送不进去，别的话照收。 */
  refuseTakeover: boolean;
  /** 之后起的手下收不到话。 */
  refuseNewMembers: boolean;
}

interface Hooks {
  /** 起新负责人终端之前办一次。 */
  onNewLeadStart: (() => Promise<unknown>) | null;
  /** 第一次给新负责人发话之前办一次；参数是它的地址。 */
  onFirstMessage: ((address: string) => Promise<unknown>) | null;
}

export interface Handover extends RelaunchRig {
  readonly clock: FakeClock;
  readonly faults: Faults;
  readonly hooks: Hooks;
  readonly repos: FakeRepos;
}

/** 办插进来的那件事。办成没办成由调用方记结果、测试里断言；这里只管不让它卡住重起。 */
async function patiently(work: Promise<unknown>): Promise<unknown> {
  const outcome: { settled: boolean; value: unknown } = { settled: false, value: undefined };
  const settle = (value: unknown): void => {
    outcome.settled = true;
    outcome.value = value;
  };
  void work.then(settle, settle);
  const deadline = Date.now() + HOOK_PATIENCE_MS;
  await vi.waitUntil(() => outcome.settled || Date.now() > deadline, { timeout: HOOK_PATIENCE_MS * 2, interval: 5 });
  return outcome.value;
}

const isLeadRun = (run: RunRecord): boolean => run.params.labels?.["orca.role"] === "lead";

/** 说的是假仓库里的东西的命令，交给假 git。 */
const aboutRepo = (argv: readonly string[]): boolean => argv.some((arg) => arg.startsWith(REPO_ROOT)) || (argv[0] === "gh" && argv.includes(`feat/${TREE_NAME}`));

function faultyPorts(faults: Faults, hooks: Hooks, repos: FakeRepos): NonNullable<RelaunchOptions["wrap"]> {
  return ({ client, dispatch }, h) => {
    const newLeads = (): readonly (string | null)[] => h.spawn.started().filter(isLeadRun).slice(1).map((run) => run.address);
    const isNewMember = (address: string): boolean => h.spawn.started().some((run) => run.address === address && run.params.labels?.["orca.role"] === "worker");
    const atTrust = (address: string): boolean => faults.stuckAtTrust && newLeads().includes(address);
    const patch = (t: HerdrTerminal): HerdrTerminal => (atTrust(t.address) && t.state === "live" && TRUST.status !== null ? { ...t, status: TRUST.status } : t);
    return {
      client: {
        ...client,
        execOnMachine: (params) => (aboutRepo(params.argv) ? Promise.resolve(repos.exec(params)) : client.execOnMachine(params)),
        listTerminals: async (all) => {
          const listed = await client.listTerminals(all);
          return { ...listed, terminals: listed.terminals.map(patch) };
        },
        readTerminalScreen: async (params) => {
          if (atTrust(toAddress(params.terminal))) return { text: renderDialog(TRUST, TRUST.initialCursor), complete: true, how: "fake-tail", why: null };
          if (client.readTerminalScreen === undefined) throw new Error("the relaunch core always reads screens");
          return client.readTerminalScreen(params);
        },
      },
      dispatch: {
        ...dispatch,
        runTerminal: async (params) => {
          const hook = params.labels?.["orca.role"] === "lead" && h.spawn.runs.some(isLeadRun) ? hooks.onNewLeadStart : null;
          if (hook !== null) {
            hooks.onNewLeadStart = null;
            await patiently(hook());
          }
          return dispatch.runTerminal(params);
        },
        sendToTerminal: async (params) => {
          const address = toAddress(params.terminal);
          const isNewLead = newLeads().includes(address);
          const hook = isNewLead ? hooks.onFirstMessage : null;
          if (hook !== null) {
            hooks.onFirstMessage = null;
            await patiently(hook(address));
          }
          const refusedByLead = isNewLead && (faults.refuseNewLead || (faults.refuseTakeover && params.text.startsWith(TAKEOVER_HEADING)));
          if (refusedByLead || (faults.refuseNewMembers && isNewMember(address))) {
            throw new Error("fake core refused terminal.send");
          }
          return dispatch.sendToTerminal(params);
        },
      },
    };
  };
}

/** 负责人换成 claude_code：信任框的规则只认它。 */
const claudeLead = (toml: string): string => toml.replace(
  "[roles.lead]\n", '[roles.lead]\nai_program = "claude_code"\nmodel = "claude-sonnet-5-5"\neffort = "low"\nmin_model_tier = "light"\n',
);

export async function bootHandover(editToml: (toml: string) => string = (toml) => toml): Promise<Handover> {
  const clock = createFakeClock();
  const faults: Faults = { stuckAtTrust: false, refuseNewLead: false, refuseTakeover: false, refuseNewMembers: false };
  const hooks: Hooks = { onNewLeadStart: null, onFirstMessage: null };
  const repos = new FakeRepos(REPO_ROOT, () => undefined);
  const rig = await bootRelaunch({ wrap: faultyPorts(faults, hooks, repos), toml: (toml) => editToml(claudeLead(toml)), now: clock.now });
  rig.h.core.herdrRules = true;
  return { ...rig, clock, faults, hooks, repos };
}

/** 给这个组登记一个已合入、干净、都推了的工作目录：按单收靠它证明单子合入了。 */
export function registerMergedTree(rig: Handover, groupId: string): void {
  const name = `owg-${groupId}`;
  const roster = WorkGroupRosterDocSchema.parse(rig.h.core.readDoc(name).value);
  rig.h.core.writeDocDirect(name, { ...roster, worktrees: [rig.repos.record(rig.repos.add(TREE_NAME, GROUP_ISSUE))] });
}

export interface Hand {
  readonly address: string;
  /** 上报时用的编号。 */
  readonly from: string;
  readonly assets: StagedAssets;
}

function handOf(rig: Handover, run: RunRecord & { readonly address: string }): Hand {
  const [machine, local] = run.address.includes("/") ? ["m2", run.address.split("/")[1] ?? ""] : ["m1", run.address];
  return { address: run.address, from: `${machine}:${local}`, assets: stagedAssets(rig.h, run) };
}

/** 派一个工人；`machine` 是 `m1` 或远端设备名。 */
export async function hireHand(rig: Handover, groupId: string, machine: "m1" | "box2", name: string): Promise<Hand> {
  const before = rig.h.spawn.started().length;
  spawnOk(await spawn(rig.server, groupId, workerBody({ machine, name, ticket: GROUP_ISSUE })), `spawn ${name}`);
  return handOf(rig, startedRun(rig.h, before));
}

export interface Group {
  readonly groupId: string;
  readonly lead: LeadRun;
}

/** 后台起组和第一任负责人，再放一个活着的对接。 */
export async function startGroupWithLiaison(rig: Handover): Promise<Group> {
  const started = await startLaunchedLead(rig);
  await rig.h.core.addTerminal(LIAISON_TERMINAL, { "orca.role": "liaison" });
  return started;
}

export async function startGroupWithHands(rig: Handover): Promise<Group & { readonly near: Hand; readonly far: Hand }> {
  const group = await startGroupWithLiaison(rig);
  const near = await hireHand(rig, group.groupId, "m1", "wk-near");
  const far = await hireHand(rig, group.groupId, "box2", "wk-far");
  return { ...group, near, far };
}

async function terminals(rig: Handover): Promise<readonly HerdrTerminal[]> {
  return (await rig.h.core.client.listTerminals(true)).terminals;
}

export async function liveAddresses(rig: Handover): Promise<readonly string[]> {
  return (await terminals(rig)).filter((t) => t.state === "live").map((t) => t.address);
}

export async function isLive(rig: Handover, address: string): Promise<boolean> {
  return (await liveAddresses(rig)).includes(toAddress(address));
}

/** 这个组眼下活着的负责人终端。 */
export async function liveLeads(rig: Handover, groupId: string): Promise<readonly string[]> {
  return (await terminals(rig))
    .filter((t) => t.state === "live" && t.labels["group"] === groupId && t.labels["orca.role"] === "lead")
    .map((t) => t.address);
}

const RosterSchema = z.looseObject({ leadTerminalId: z.string() });

export function rosterLead(rig: Handover, groupId: string): string {
  return toAddress(RosterSchema.parse(rig.h.core.readDoc(`owg-${groupId}`).value).leadTerminalId);
}

/** 发进这个终端的全部文字。 */
export function heardBy(rig: Handover, address: string): string {
  return rig.h.core.sendsTo(address).map((send) => send.text).join("\n");
}

export function toldLiaison(rig: Handover, kind: string): readonly string[] {
  return rig.h.core.sendsTo(LIAISON_TERMINAL).map((send) => send.text).filter((text) => text.includes(kind));
}

/** 这只手的终端还在不在、凭证还能不能用、目录还在不在。 */
export async function traces(rig: Handover, hand: Hand): Promise<{ readonly live: boolean; readonly token: number; readonly files: readonly string[] }> {
  return {
    live: await isLive(rig, hand.address),
    token: await tokenStatus(rig.server, hand.assets.token),
    files: rig.h.spawn.leftovers(hand.assets.machine, hand.assets.dir),
  };
}

export const GONE = { live: false, token: 401, files: [] } as const;

export async function disband(rig: Handover, groupId: string): Promise<void> {
  okJson(await call(rig.server, "POST", `/work-groups/${groupId}/disband`, { force: false }), "disband");
}

/** 停过额度框的负责人换号失败一次：等到后台把这一轮做完。 */
export async function failOnce(rig: Handover, leadAddress: string): Promise<Notice> {
  rig.core.exhaust(leadAddress);
  const seen: Notice[] = [];
  for (let round = 0; round < 10 && noticesOf({ timedOut: false, reason: "notices", notices: [...seen] }, "quota_relaunch_failed").length === 0; round += 1) {
    seen.push(...(await waitAll(rig.server)).notices);
  }
  const failed = seen.find((notice) => notice.kind === "quota_relaunch_failed");
  expect(failed, `no quota_relaunch_failed notice; seen ${JSON.stringify(seen.map((n) => n.kind))}`).toBeDefined();
  await rig.core.settleEvents();
  if (failed === undefined) throw new Error("unreachable");
  return failed;
}

/** 过了冷却时间再让巡检走几轮（每次调 wait-all，后台进门就扫一遍）。 */
export async function patrolAfterCooldown(rig: Handover): Promise<void> {
  rig.clock.advanceMinutes(PAST_COOLDOWN_MINUTES);
  await drainWaitAll(rig.server);
  await rig.core.settleEvents();
}

/** 故障过去以后：过了冷却时间，后台自己换上一个。 */
export async function relaunchAfterCooldown(rig: Handover, leadAddress: string): Promise<LeadRun> {
  rig.clock.advanceMinutes(PAST_COOLDOWN_MINUTES);
  return relaunchLead(rig, leadAddress);
}

const EntrySchema = z.looseObject({ entryId: z.string() });

/** 负责人 `leadAddress` 问一件要你定的事，返回收件箱编号。 */
export async function leadAsks(rig: Handover, groupId: string, leadAddress: string): Promise<string> {
  const ask = { kind: "decide", question: "ship-it-or-wait", options: ["ship", "wait"], recommendation: "wait", reason: "safer" };
  return EntrySchema.parse(okJson(await report(rig.server, groupId, `m1:${leadAddress}`, 1, ask), "lead ask")).entryId;
}

export interface Answered {
  status: number | null;
}

/** 交办人答这一条；`into` 记下接口回了什么。 */
export async function answer(rig: Handover, groupId: string, entryId: string, text: string, into: Answered = { status: null }): Promise<Answered> {
  into.status = (await call(rig.server, "POST", "/work-groups/answer", { groupId, entryId, text })).status;
  return into;
}

/** 手下报一句卡住了，`mark` 是认得出来的那几个字。 */
export async function reportStuck(rig: Handover, groupId: string, hand: Hand, mark: string): Promise<void> {
  const stuck = { kind: "stuck", where: mark, tried: "once", needs: "a look" };
  okJson(await report(rig.server, groupId, hand.from, 1, stuck), `report from ${hand.address}`);
}
