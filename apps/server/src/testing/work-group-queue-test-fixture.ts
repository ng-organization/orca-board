// 工作组测试共用夹具：编排队列（一组按顺序做几张单）。假 herdr 客户端外包一层会记账的 setTerminalLabels（herdr terminal.label），
// 改动真的落到假 herdr-core 的终端上；负责人终端标签直接从终端列表读。起不起后台由测试自己定。
//
// 测试约定的接口形状：
// - POST /work-groups 可选 issueQueue: number[]（有序、无重复，以 issueNumber 开头）
// - owg-<groupId> 带 issueQueue: number[]（队头 = 当前 issueNumber）与 completedIssues: number[]；老文档缺这两项时按 [] 读
// - POST /work-groups/{groupId}/queue，请求体 { issues: number[] }（至少 1 个、无重复）；交办人 / liaison / 本组
//   can_spawn_children 角色可调，worker 403；同步改负责人终端标签 orca.ticket = String(issues[0])、orca.name 含 #<issues[0]>
// - POST /work-groups/{groupId}/report：负责人终端本身可作 from；done 载荷可选 issueNumber，
//   没传时认 summary 里唯一的 #<号>；队列非空时单号须等于队头，否则 400 INVALID_INPUT，错误里写出当前单号
import { expect, vi } from "vitest";
import { z } from "zod";
import type { HerdrClientPort, HerdrSetTerminalLabelsParams, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ApiResult } from "../device-pairing-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import { PROJECT_ID, findString, report } from "./work-group-api-test-fixture.ts";
import { toAddress, type FakeWorkGroupCore } from "./work-group-core-test-fixture.ts";
import { LEAD, SETTLE, call, createHarness, okJson, type Harness } from "./work-group-server-test-fixture.ts";

/** 等负责人标签换过来的时限：比单条用例的 3 秒短，等不到时报的是在等什么，而不是用例超时。 */
const LABEL_SETTLE = { timeout: 2_000, interval: 20 } as const;
const GROUP_ID = /^wg-\d+-[a-z0-9]{6}$/u;

export interface QueueHarness extends Harness {
  /** 后台对 herdr 发的每一次 setTerminalLabels（terminal.label）。 */
  readonly labelCalls: readonly HerdrSetTerminalLabelsParams[];
  readonly ports: Pick<FakeWorkGroupCore, "client" | "dispatch">;
}

async function findTerminal(client: HerdrClientPort, id: string): Promise<HerdrTerminal> {
  const address = toAddress(id);
  const found = (await client.listTerminals(true)).terminals.find((t) => t.address === address);
  if (found === undefined) throw new Error(`fake core has no terminal ${address}`);
  return found;
}

/** 假 herdr-core + 主控机负责人终端 m1:t1，标签像真负责人那样带 orca.role / orca.ticket / orca.name（#<当前单号>）。 */
export async function createQueueHarness(ticket: number): Promise<QueueHarness> {
  const h = await createHarness();
  await h.core.setLabels(LEAD, { "orca.role": "lead", "orca.ticket": String(ticket), "orca.name": `lead-1098 #${String(ticket)}` });
  const labelCalls: HerdrSetTerminalLabelsParams[] = [];
  const base = h.core.client;
  const client: HerdrClientPort = {
    ...base,
    setTerminalLabels: async (params) => {
      labelCalls.push(params);
      await h.core.setLabels(params.terminal, params.labels);
      return findTerminal(base, params.terminal);
    },
  };
  return { ...h, labelCalls, ports: { client, dispatch: h.core.dispatch } };
}

/** 起组时一次带上整条队列（issueNumber = 队头）。 */
export async function startQueueGroup(server: RunningServer, issues: readonly [number, ...number[]]): Promise<string> {
  const res = await call(server, "POST", "/work-groups", { projectId: PROJECT_ID, issueNumber: issues[0], leadTerminalId: LEAD, issueQueue: issues });
  const groupId = findString(okJson(res, "workGroups.start with issueQueue"), GROUP_ID);
  if (groupId === null) throw new Error(`workGroups.start returned no wg-<issue>-<6 chars> group id: ${res.text}`);
  return groupId;
}

/** 负责人自己报 done；`issueNumber` 给了才放进载荷，否则只靠 summary。 */
export function leadDone(server: RunningServer, groupId: string, seq: number, summary: string, issueNumber?: number): Promise<ApiResult> {
  const tag = String(seq);
  return report(server, groupId, LEAD, seq, {
    kind: "done", summary, links: [`https://example.com/org/repo/pull/${tag}`], evidence: `checks green for seq ${tag}`,
    ...(issueNumber !== undefined ? { issueNumber } : {}),
  });
}

const RosterQueueSchema = z.looseObject({
  issueNumber: z.number().int(),
  issueQueue: z.array(z.number().int()).optional(),
  completedIssues: z.array(z.number().int()).optional(),
});

interface QueueState {
  readonly issueNumber: number;
  /** 文档里没有这一项时为 null。 */
  readonly issueQueue: readonly number[] | null;
  readonly completedIssues: readonly number[] | null;
}

/** owg-<groupId> 里的当前单号、队列与已记完的单。 */
export function queueState(h: Harness, groupId: string): QueueState {
  const roster = RosterQueueSchema.parse(h.core.readDoc(`owg-${groupId}`).value);
  return { issueNumber: roster.issueNumber, issueQueue: roster.issueQueue ?? null, completedIssues: roster.completedIssues ?? null };
}

export async function leadLabels(h: Harness): Promise<Readonly<Record<string, string>>> {
  return (await findTerminal(h.core.client, LEAD)).labels;
}

/** 发给负责人终端、从第 `mark` 条起的话。 */
export function leadTextsSince(h: Harness, mark: number): string[] {
  return h.core.sendsTo(LEAD).slice(mark).map((send) => send.text);
}

/** `text` 里提到 `issue` 这张单（#102 不算提到 #10）。 */
export function issueTag(issue: number): RegExp {
  return new RegExp(`#${String(issue)}(?!\\d)`, "u");
}

/** 负责人终端换到 `issue`：orca.ticket = "<issue>"，orca.name 含 #<issue> 且和换之前不同。 */
export async function expectLeadOn(
  h: Harness, issue: number, previousName: string | undefined, settle: { readonly timeout: number; readonly interval: number } = LABEL_SETTLE,
): Promise<void> {
  await vi.waitFor(async () => {
    const labels = await leadLabels(h);
    expect(labels["orca.ticket"], `lead orca.ticket should switch to ${String(issue)}`).toBe(String(issue));
    expect(labels["orca.name"] ?? "", "lead orca.name should follow the new issue").toMatch(issueTag(issue));
    expect(labels["orca.name"], "lead orca.name should differ from before the switch").not.toBe(previousName);
  }, settle);
}

/** 报 done 推进到 `next` 后：负责人标签换好，且从 `mark` 起有一句提到 #<next> 的话叫它接着做。真后台用，两步各等 3 秒。 */
export async function expectAdvancedTo(h: Harness, mark: number, next: number, previousName: string | undefined): Promise<void> {
  await expectLeadOn(h, next, previousName, SETTLE);
  await vi.waitFor(() => {
    const texts = leadTextsSince(h, mark);
    expect(texts.some((text) => issueTag(next).test(text)), `lead should be told to continue with #${String(next)}; got ${JSON.stringify(texts)}`).toBe(true);
  }, SETTLE);
}

/** 一次操作可能碰到的全部外部状态：owg-/oin- 文档、负责人标签、改标签与发给负责人的次数。 */
export async function sideEffects(qh: QueueHarness, groupId: string): Promise<unknown> {
  return {
    roster: qh.core.readDoc(`owg-${groupId}`).value,
    inbox: qh.core.readDoc(`oin-${groupId}`).value,
    leadLabels: await leadLabels(qh),
    labelCalls: qh.labelCalls.length,
    leadSends: qh.core.sendsTo(LEAD).length,
  };
}
