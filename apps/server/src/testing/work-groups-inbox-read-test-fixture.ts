// 收件箱「已读」的夹具：真后台（startServer）+ #1098 排队夹具的假 herdr-core，时间全由假时钟拨动，不真等。
// 上报、等待走后台对外的工作组服务，标签走假 herdr-core 的事件；能让某句话送不出去、把推给对接的话压在半路、重启后台。
import { ReportWorkGroupInputSchema, WaitAllWorkGroupsInputSchema, WaitWorkGroupInputSchema, type Identity } from "@orca-board/contract";
import { vi } from "vitest";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { RunningServer } from "../index.ts";
import { toAddress } from "./work-groups-805-core-test-fixture.ts";
import { LEAD, boot, donePayload, inboxEntries } from "./work-groups-805-test-fixture.ts";
import { createQueueHarness, startQueueGroup, type QueueHarness } from "./work-groups-queue-1098-test-fixture.ts";
import { reportLabels } from "./work-groups-queue-label-order-test-fixture.ts";

const OWNER: Identity = { kind: "owner" };
export const MEMBER = "m1:t5";
export const OTHER = "m1:t6";
export const LIAISON = "m1:t9";
const PATROL_MS = 1_000;
const WAIT_ALL_MS = 300;
/** 只有标签时等多久才叫醒负责人：够在到点之前巡检好几轮。 */
export const WAKE_DELAY_MS = 10_000;
const TOML = "[limits]\nsupervisor_interval_seconds = 1\n";

export function useSceneClock(): void {
  // setImmediate 留着真的：settle 靠它让已经排上的 Promise 跑完。
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
}

/** 假 herdr-core 全在内存里：让出几轮事件循环，后台手上的事就都做完了。 */
export async function settle(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => { setImmediate(resolve); });
}

export async function advance(ms: number): Promise<void> {
  await settle();
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
}

/** 往终端发的话：指定的那句发不出去，或者压在半路。发成了的才记进假 herdr-core 的 `sends`。 */
class SendControl {
  private readonly refused: { readonly to: string; readonly text: string }[] = [];
  private held: { readonly to: string; readonly gate: Promise<void> } | null = null;

  wrap(base: HerdrDispatchPort): HerdrDispatchPort {
    return {
      ...base,
      sendToTerminal: async (params) => {
        const to = toAddress(params.terminal);
        if (this.refused.some((rule) => rule.to === to && params.text.includes(rule.text))) throw new Error("terminal is gone");
        if (this.held?.to === to) await this.held.gate;
        return base.sendToTerminal(params);
      },
    };
  }

  refuse(to: string, text: string): void {
    this.refused.push({ to: toAddress(to), text });
  }

  hold(to: string): () => void {
    const gate = Promise.withResolvers<undefined>();
    this.held = { to: toAddress(to), gate: gate.promise };
    return () => { this.held = null; gate.resolve(undefined); };
  }

  reset(): void {
    this.refused.length = 0;
  }
}

function bootBackend(qh: QueueHarness, sends: SendControl): Promise<{ readonly server: RunningServer }> {
  return boot(qh, TOML, { client: qh.ports.client, dispatch: sends.wrap(qh.ports.dispatch) }, { reportLabelWakeDelayMs: WAKE_DELAY_MS });
}

export type ReportOutcome = Awaited<ReturnType<RunningServer["workGroupService"]["reportWorkGroup"]>>;

export class InboxScene {
  readonly qh: QueueHarness;
  readonly groupId: string;
  readonly sends: SendControl;
  server: RunningServer;
  private readonly waited: string[] = [];

  constructor(parts: { readonly qh: QueueHarness; readonly groupId: string; readonly sends: SendControl; readonly server: RunningServer }) {
    this.qh = parts.qh;
    this.groupId = parts.groupId;
    this.sends = parts.sends;
    this.server = parts.server;
  }

  get inboxDoc(): string {
    return `oin-${this.groupId}`;
  }

  async liaisonComesOnline(): Promise<void> {
    await this.qh.core.addTerminal(LIAISON, { "orca.role": "liaison" });
    await settle();
  }

  async labelArrives(from: string, seq: number): Promise<void> {
    await this.qh.core.setLabels(from, reportLabels("done", seq));
    await settle();
  }

  /** 正式上报；内容里带 `tag`，之后靠它认是哪一次。 */
  async report(from: string, seq: number, tag: string, issueNumber?: number, groupId: string = this.groupId): Promise<ReportOutcome> {
    const payload = { ...donePayload(tag), ...(issueNumber !== undefined ? { issueNumber } : {}) };
    const outcome = await this.server.workGroupService.reportWorkGroup(OWNER, ReportWorkGroupInputSchema.parse({ groupId, from, seq, report: payload }));
    await settle();
    return outcome;
  }

  /** 调一次 wait-all 等到它返回，拿到的上报记下来；`signal` 断开就是等的一方走了。返回这次拿到几条提醒。 */
  async waitAll(signal?: AbortSignal): Promise<number> {
    const input = WaitAllWorkGroupsInputSchema.parse({ timeoutSeconds: WAIT_ALL_MS / 1_000, includeMainAhead: false });
    const wait = { returned: false };
    const pending = this.server.workGroupService.waitAllWorkGroups(OWNER, input, signal).finally(() => { wait.returned = true; });
    await settle();
    while (!wait.returned) await advance(WAIT_ALL_MS);
    const result = await pending;
    if (!result.ok) throw new Error(`wait-all failed: ${result.code}`);
    this.waited.push(...result.output.notices.filter((notice) => notice.kind === "report").map((notice) => notice.summary));
    return result.output.notices.length;
  }

  async patrol(rounds = 2): Promise<void> {
    await advance(PATROL_MS * rounds);
  }

  /** wait-all 到现在为止拿到的每一条上报，重启也不清。 */
  heardByWaitAll(): readonly string[] {
    return this.waited;
  }

  /** 对接到现在为止真收下的每一条上报推送，重启也不清。 */
  heardByLiaison(): readonly string[] {
    return this.qh.core.sendsTo(LIAISON).map((send) => send.text).filter((text) => text.includes("] report ["));
  }

  leadTexts(): readonly string[] {
    return this.qh.core.sendsTo(LEAD).map((send) => send.text);
  }

  /** 收件箱里的条目，写成「谁#第几号」。 */
  entryIds(): readonly string[] {
    return inboxEntries(this.qh, this.groupId).map((entry) => `${String(entry["from"])}#${String(entry["seq"])}`);
  }

  async unreadCount(): Promise<number> {
    const input = WaitWorkGroupInputSchema.parse({ groupId: this.groupId, timeoutSeconds: 1 });
    const result = await this.server.workGroupService.waitWorkGroup(OWNER, input);
    if (!result.ok) throw new Error(`wait failed: ${result.code}`);
    return result.output.unreadCount;
  }

  /** 后台停掉再起一个空数据目录的，状态只能从 herdr-core 来；`whileDown` 在停着的时候做。之前发不出去的话重新发得出去。 */
  async restart(whileDown?: () => void | Promise<void>): Promise<void> {
    await this.server.stop();
    this.qh.core.detach();
    this.sends.reset();
    await whileDown?.();
    this.server = (await bootBackend(this.qh, this.sends)).server;
    await settle();
  }
}

/** 一个排着 #101、#102 的组，负责人和两个组员都在。 */
export async function openScene(liaisonOnline: boolean): Promise<InboxScene> {
  const qh = await createQueueHarness(101);
  const sends = new SendControl();
  const { server } = await bootBackend(qh, sends);
  const groupId = await startQueueGroup(server, [101, 102]);
  await qh.core.setLabels(LEAD, { group: groupId });
  for (const id of [MEMBER, OTHER]) await qh.core.addTerminal(id, { group: groupId, "orca.role": "worker" });
  const scene = new InboxScene({ qh, groupId, sends, server });
  if (liaisonOnline) await scene.liaisonComesOnline();
  await settle();
  return scene;
}
