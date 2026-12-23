// 换单时「上报标签」与「上报请求」谁先到的夹具：在排队夹具的假 herdr-core 端口外再包一层，
// 能把后台的某一次写入卡住（做必现的交错），也能让后台死在某一次写入前后（做换到一半重启）。
// 标签走假 herdr-core 的标签事件，请求走 HTTP；断点只按外面看得到的写入认，不绑后台内部的函数和先后次序。
import { expect } from "vitest";
import { z } from "zod";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { ApiResult } from "../device-pairing-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import type { FakeWorkGroupCore } from "./work-groups-805-core-test-fixture.ts";
import { LEAD, boot, inboxEntries, okJson, type Booted, type Harness } from "./work-groups-805-test-fixture.ts";
import {
  createQueueHarness, expectAdvancedTo, leadDone, queueState, startQueueGroup, type QueueHarness,
} from "./work-groups-queue-1098-test-fixture.ts";

export const FORMAL_SUMMARY = "Finished #101, PR merged";
const LEAD_NAME = "lead-1098 #101";
/** 长到整条用例里都不会到点：看「等待期间」的样子。 */
const WAKE_PARKED_MS = 60_000;
/** 会真的等到点的用例用这个：比一次本机请求长得多，又不拖慢用例。 */
export const WAKE_SOON_MS = 1_000;
const QueueDocSchema = z.looseObject({ issueQueue: z.array(z.number().int()) });

/** 后台对 herdr-core 的一次写入：写共享文档、改终端标签、给终端发话。 */
type CoreWrite = { readonly kind: "doc"; readonly name: string; readonly value: unknown } | { readonly kind: "label" | "send" };
export type WriteMatcher = (write: CoreWrite) => boolean;

interface Hold {
  readonly match: WriteMatcher;
  readonly reached: PromiseWithResolvers<void>;
  readonly released: PromiseWithResolvers<void>;
}

/** 一个后台进程眼里的 herdr-core。 */
class InterceptedPorts {
  readonly client: HerdrClientPort;
  readonly dispatch: HerdrDispatchPort;
  killed = false;
  private calls = 0;
  private deferred: (() => Promise<void>)[] | null = null;
  private hold: Hold | null = null;
  private kill: { readonly when: "before" | "after"; readonly match: WriteMatcher } | null = null;

  constructor(base: Pick<FakeWorkGroupCore, "client" | "dispatch">) {
    const { client, dispatch } = base;
    this.client = {
      ...client,
      start: (handlers) => client.start({
        ...handlers,
        onEvent: async (event) => {
          if (this.deferred === null) await handlers.onEvent(event);
          else this.deferred.push(async () => { await handlers.onEvent(event); });
        },
      }),
      listTerminals: (all) => this.read(() => client.listTerminals(all)),
      listMachines: () => this.read(() => client.listMachines()),
      getDoc: (params) => this.read(() => required(client.getDoc?.(params))),
      setTerminalLabels: (params) => this.write({ kind: "label" }, () => required(client.setTerminalLabels?.(params))),
    };
    this.dispatch = {
      ...dispatch,
      sendToTerminal: (params) => this.write({ kind: "send" }, () => dispatch.sendToTerminal(params)),
      setDoc: (params) => this.write({ kind: "doc", name: params.name, value: params.value }, () => required(dispatch.setDoc?.(params))),
    };
  }

  /** 卡住下一次符合条件的写入（只卡一次），直到调用 `release`。 */
  holdNext(match: WriteMatcher): { readonly reached: Promise<void>; readonly release: () => void } {
    const hold: Hold = { match, reached: Promise.withResolvers(), released: Promise.withResolvers() };
    this.hold = hold;
    return { reached: hold.reached.promise, release: () => { hold.released.resolve(); } };
  }

  /** 事件先压着不给后台（终端上已经变了，后台还不知道）；调用返回的函数才按次序补给它。 */
  deferEvents(): () => Promise<void> {
    const queue: (() => Promise<void>)[] = [];
    this.deferred = queue;
    return async () => {
      this.deferred = null;
      for (const deliver of queue) await deliver();
    };
  }

  /** 后台死在符合条件的那次写入之前（没写成）或之后（写成了但没来得及往下走）；之后它再也碰不到 herdr-core。 */
  killAt(when: "before" | "after", match: WriteMatcher): void {
    this.kill = { when, match };
  }

  /** 等到后台不再碰 herdr-core。假 herdr-core 全在内存里，两次调用之间不隔真正的读写，一整轮没有新调用就是停了。 */
  async settle(): Promise<void> {
    let seen = -1;
    while (seen !== this.calls) {
      seen = this.calls;
      await nextTurn();
      await nextTurn();
    }
  }

  /** 先等到有一次新调用（请求已经进了后台），再等它停下。 */
  async idleAfterNextCall(): Promise<void> {
    const before = this.calls;
    while (this.calls === before) await nextTurn();
    await this.settle();
  }

  private assertAlive(): void {
    if (this.killed) throw new Error("backend process is gone");
  }

  private async read<T>(run: () => Promise<T>): Promise<T> {
    this.calls += 1;
    this.assertAlive();
    return run();
  }

  private async write<T>(write: CoreWrite, run: () => Promise<T>): Promise<T> {
    this.calls += 1;
    this.assertAlive();
    const hold = this.hold;
    if (hold?.match(write) === true) {
      this.hold = null;
      hold.reached.resolve();
      await hold.released.promise;
      this.assertAlive();
    }
    const dies = this.kill?.match(write) === true ? this.kill.when : null;
    if (dies === "before") this.killed = true;
    this.assertAlive();
    const result = await run();
    if (dies === "after") this.killed = true;
    this.assertAlive();
    return result;
  }
}

/** 端口里可选的方法没有时，`?.()` 得到 undefined，这里直接报错。 */
function required<T>(result: T | undefined): T {
  if (result === undefined) throw new Error("fake core lost a port method");
  return result;
}

/** 让出一轮事件循环：已经排上的 Promise 都跑完再回来，不按时长等。 */
function nextTurn(): Promise<void> {
  return new Promise((resolve) => { setImmediate(resolve); });
}

export interface QueuedGroup {
  readonly qh: QueueHarness;
  readonly groupId: string;
  readonly server: RunningServer;
  readonly ports: InterceptedPorts;
}

/**
 * 只有标签时，占位进了收件箱以后等多久还没等到正式的那条才叫醒负责人：
 * StartServerOptions 的可选注入项 `reportLabelWakeDelayMs`（毫秒，跟 `mergePollIntervalMs` 同一种做法）。
 */
function bootWithWakeDelay(qh: QueueHarness, ports: InterceptedPorts, reportLabelWakeDelayMs: number): Promise<Booted> {
  const options = { boardDistDir: "", reportLabelWakeDelayMs };
  return boot(qh, undefined, ports, options);
}

/** 起一个排着 #101、#102 两张单的组；负责人终端像真的那样带组号标签。 */
export async function startTwoIssueGroup(wakeDelayMs = WAKE_PARKED_MS): Promise<QueuedGroup> {
  const qh = await createQueueHarness(101);
  const ports = new InterceptedPorts(qh.ports);
  const { server } = await bootWithWakeDelay(qh, ports, wakeDelayMs);
  const groupId = await startQueueGroup(server, [101, 102]);
  await qh.core.setLabels(LEAD, { group: groupId });
  await ports.settle();
  return { qh, groupId, server, ports };
}

/** 旧后台彻底停掉，再用空数据目录起一个新的，状态只能从 herdr-core 重建。 */
export async function restartBackend(group: QueuedGroup, wakeDelayMs = WAKE_PARKED_MS): Promise<QueuedGroup> {
  await group.server.stop();
  group.qh.core.detach();
  const ports = new InterceptedPorts(group.qh.ports);
  const { server } = await bootWithWakeDelay(group.qh, ports, wakeDelayMs);
  await ports.settle();
  return { ...group, server, ports };
}

/** `orca work-group report` 往终端上贴的那几个标签。 */
export function reportLabels(kind: "done" | "decide" | "stuck", seq: number): Readonly<Record<string, string>> {
  return {
    "orca.report": kind, "orca.report.seq": String(seq),
    "orca.report.ref": kind === "done" ? `https://example.com/org/repo/pull/${String(seq)}` : "",
  };
}

/** 标签事件先到，后台照它处理完，收件箱里只有占位。 */
export async function labelArrives(group: QueuedGroup, id: string, kind: "done" | "decide" | "stuck", seq: number): Promise<void> {
  await group.qh.core.setLabels(id, reportLabels(kind, seq));
  await group.ports.settle();
  expect(entriesOf(group, seq), "a label seen first should leave one placeholder").toMatchObject([{ kind, recoveredFromLabel: true }]);
}

export function entriesOf(group: QueuedGroup, seq: number): ReturnType<typeof inboxEntries> {
  return inboxEntries(group.qh, group.groupId).filter((entry) => entry["seq"] === seq);
}

/** 负责人对 #101 的那次正式「做完」；重发也是同一份。 */
export function reportFirstDone(group: QueuedGroup): Promise<ApiResult> {
  return leadDone(group.server, group.groupId, 1, FORMAL_SUMMARY, 101);
}

/** 等后台走到卡住的地方；请求要是没走到就先返回了，直接说明白，不等到超时。 */
export async function expectHeld(reached: Promise<void>, response: Promise<ApiResult>): Promise<void> {
  const first = await Promise.race([
    reached.then(() => "held"),
    response.then((res) => `answered HTTP ${String(res.status)} ${res.text}`),
  ]);
  expect(first, "the report must reach the held write instead of answering without advancing the queue").toBe("held");
}

function queueIn(value: unknown): string | null {
  const parsed = QueueDocSchema.safeParse(value);
  return parsed.success ? JSON.stringify(parsed.data.issueQueue) : null;
}

/** 让队列变样的那次组文档写入。 */
export function changesQueue(h: Harness, groupId: string): WriteMatcher {
  const doc = `owg-${groupId}`;
  return (write) => write.kind === "doc" && write.name === doc && queueIn(write.value) !== queueIn(h.core.readDoc(doc).value);
}

/** 把含 `text` 的条目写进收件箱的那次写入。 */
export function putsInInbox(groupId: string, text: string): WriteMatcher {
  return (write) => write.kind === "doc" && write.name === `oin-${groupId}` && JSON.stringify(write.value).includes(text);
}

/** 收件箱里已经有含 `text` 的条目之后的任何一次写入。 */
export function onceInInbox(h: Harness, groupId: string, text: string): WriteMatcher {
  return () => JSON.stringify(h.core.readDoc(`oin-${groupId}`).value).includes(text);
}

/** 组文档历次写成的队列，去掉没变的。 */
function queueHistory(group: QueuedGroup): string[] {
  const queues = group.qh.core.docSets
    .filter((rec) => rec.name === `owg-${group.groupId}` && rec.outcome === "ok")
    .map((rec) => queueIn(rec.value) ?? "null");
  return queues.filter((queue, i) => queue !== queues[i - 1]);
}

/** 队列只从 #101 换到 #102 一次，负责人被叫去做 #102，收件箱里这次上报只有一条而且是正式那句；#102 也还能照常报完。 */
export async function expectAdvancedOnce(group: QueuedGroup): Promise<void> {
  await group.ports.settle();
  expect(queueState(group.qh, group.groupId)).toEqual({ issueNumber: 102, issueQueue: [102], completedIssues: [101] });
  expect(queueHistory(group), "the queue advances exactly once").toEqual(["[101,102]", "[102]"]);
  const entries = entriesOf(group, 1);
  expect(entries, "exactly one inbox entry for this report").toHaveLength(1);
  expect(entries[0]).toMatchObject({ kind: "done", summary: FORMAL_SUMMARY });
  expect(entries[0]?.["recoveredFromLabel"], "the formal entry, not the placeholder").not.toBe(true);
  await expectAdvancedTo(group.qh, 0, 102, LEAD_NAME);

  okJson(await leadDone(group.server, group.groupId, 2, "Finished #102", 102), "lead done #102 after the advance settled");
  expect(queueHistory(group)).toEqual(["[101,102]", "[102]", "[]"]);
}

/** 队列原样停在 #101。 */
export function expectNotAdvanced(group: QueuedGroup): void {
  expect(queueHistory(group)).toEqual(["[101,102]"]);
  expect(queueState(group.qh, group.groupId)).toMatchObject({ issueNumber: 101, completedIssues: [] });
}
