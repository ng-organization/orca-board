import { afterEach, expect, it, vi } from "vitest";
import { runSwTakeQuery } from "./draft-reload-take-query.ts";
import type { DraftHandoffSnapshot } from "./sw-draft-handoff.ts";

const SAMPLE_SNAPSHOT: DraftHandoffSnapshot = {
  composers: { "m1:a1": { text: "草稿正文", readyImages: [], droppedImageCount: 0 } },
  quotes: {},
  asks: {},
};

interface PostedRecord {
  readonly data: unknown;
  readonly transfer: readonly MessagePort[] | undefined;
}

class FakeSwContainer extends EventTarget {
  controller: { postMessage: (data: unknown, transfer?: readonly MessagePort[]) => void } | null = null;
  getRegistration: (() => Promise<unknown>) | undefined = undefined;
  readonly listenerCounts = { message: 0, controllerchange: 0 };

  override addEventListener(
    type: string,
    callback: EventListenerOrEventListenerObject | null,
    options?: AddEventListenerOptions | boolean,
  ): void {
    if (type === "message" || type === "controllerchange") this.listenerCounts[type] += 1;
    super.addEventListener(type, callback, options);
  }

  override removeEventListener(
    type: string,
    callback: EventListenerOrEventListenerObject | null,
    options?: EventListenerOptions | boolean,
  ): void {
    if (type === "message" || type === "controllerchange") this.listenerCounts[type] -= 1;
    super.removeEventListener(type, callback, options);
  }

  emitMessage(data: unknown): void {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }

  emitControllerChange(): void {
    this.dispatchEvent(new Event("controllerchange"));
  }
}

interface TrackedChannel {
  readonly port1Closed: () => boolean;
  readonly port2Closed: () => boolean;
  readonly emitToPort1: (data: unknown) => void;
}

function installTrackedMessageChannel(): readonly TrackedChannel[] {
  const created: TrackedChannel[] = [];
  class FakeMessagePort extends EventTarget {
    closed = false;
    start(): void {
      return undefined;
    }
    close(): void {
      this.closed = true;
    }
    postMessage(): void {
      return undefined;
    }
  }
  class FakeMessageChannel {
    readonly port1 = new FakeMessagePort();
    readonly port2 = new FakeMessagePort();
    constructor() {
      const record: TrackedChannel = {
        port1Closed: () => this.port1.closed,
        port2Closed: () => this.port2.closed,
        emitToPort1: (data: unknown) => {
          this.port1.dispatchEvent(new MessageEvent("message", { data }));
        },
      };
      created.push(record);
    }
  }
  vi.stubGlobal("MessageChannel", FakeMessageChannel);
  return created;
}

function installFakeSwEnvironment(): {
  readonly sw: FakeSwContainer;
  readonly posted: readonly PostedRecord[];
} {
  const sw = new FakeSwContainer();
  const posted: PostedRecord[] = [];
  sw.controller = {
    postMessage: (data, transfer) => {
      posted.push({ data, transfer });
    },
  };
  vi.stubGlobal("navigator", { serviceWorker: sw });
  return { sw, posted };
}

function validReply(handoffId: string | null, snapshot: DraftHandoffSnapshot | null): unknown {
  return { type: "orca:unsent-drafts-reply", handoffId, snapshot };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("等不到回复时在 400ms 触发一次超时并收尾清理，之后晚到的回复不再触发", () => {
  vi.useFakeTimers();
  const channels = installTrackedMessageChannel();
  const { sw, posted } = installFakeSwEnvironment();
  const onReply = vi.fn();
  const onTimeout = vi.fn();

  runSwTakeQuery({ onReply, onTimeout });
  expect(posted).toHaveLength(1);
  expect(posted[0]?.data).toEqual({ type: "orca:take-unsent-drafts" });
  expect(sw.listenerCounts).toEqual({ message: 1, controllerchange: 1 });

  vi.advanceTimersByTime(399);
  expect(onTimeout).not.toHaveBeenCalled();

  vi.advanceTimersByTime(1);
  expect(onTimeout).toHaveBeenCalledTimes(1);
  expect(channels[0]?.port1Closed()).toBe(true);
  expect(channels[0]?.port2Closed()).toBe(true);
  expect(sw.listenerCounts).toEqual({ message: 0, controllerchange: 0 });
  expect(vi.getTimerCount()).toBe(0);

  channels[0]?.emitToPort1(validReply("h-late", SAMPLE_SNAPSHOT));
  sw.emitMessage(validReply("h-late", SAMPLE_SNAPSHOT));
  vi.advanceTimersByTime(1_000);
  expect(onReply).not.toHaveBeenCalled();
  expect(onTimeout).toHaveBeenCalledTimes(1);
});

it("收到合法回复后立即清理定时器、端口与监听，重复回复只认第一次", () => {
  vi.useFakeTimers();
  const channels = installTrackedMessageChannel();
  const { sw } = installFakeSwEnvironment();
  const onReply = vi.fn();
  const onTimeout = vi.fn();

  runSwTakeQuery({ onReply, onTimeout });
  channels[0]?.emitToPort1(validReply("h-1", SAMPLE_SNAPSHOT));
  channels[0]?.emitToPort1(validReply("h-2", null));
  sw.emitMessage(validReply("h-3", null));

  expect(onReply).toHaveBeenCalledTimes(1);
  expect(onReply).toHaveBeenCalledWith("h-1", SAMPLE_SNAPSHOT);
  expect(channels[0]?.port1Closed()).toBe(true);
  expect(channels[0]?.port2Closed()).toBe(true);
  expect(sw.listenerCounts).toEqual({ message: 0, controllerchange: 0 });
  expect(vi.getTimerCount()).toBe(0);

  vi.advanceTimersByTime(1_000);
  expect(onTimeout).not.toHaveBeenCalled();
});

it("主动 dispose 后停止定时器、关闭端口、退订监听，晚到消息不再回调", () => {
  vi.useFakeTimers();
  const channels = installTrackedMessageChannel();
  const { sw } = installFakeSwEnvironment();
  const onReply = vi.fn();
  const onTimeout = vi.fn();

  const dispose = runSwTakeQuery({ onReply, onTimeout });
  dispose();

  expect(channels[0]?.port1Closed()).toBe(true);
  expect(channels[0]?.port2Closed()).toBe(true);
  expect(sw.listenerCounts).toEqual({ message: 0, controllerchange: 0 });
  expect(vi.getTimerCount()).toBe(0);

  channels[0]?.emitToPort1(validReply("h-after-dispose", SAMPLE_SNAPSHOT));
  sw.emitMessage(validReply("h-after-dispose", SAMPLE_SNAPSHOT));
  vi.advanceTimersByTime(1_000);
  expect(onReply).not.toHaveBeenCalled();
  expect(onTimeout).not.toHaveBeenCalled();
});

it("浏览器没有 MessageChannel 时退回容器消息通道仍能拿回草稿和超时", () => {
  vi.useFakeTimers();
  vi.stubGlobal("MessageChannel", undefined);
  const { sw, posted } = installFakeSwEnvironment();
  const onReply = vi.fn();
  const onTimeout = vi.fn();

  runSwTakeQuery({ onReply, onTimeout });
  expect(posted).toHaveLength(1);
  expect(posted[0]?.transfer).toBeUndefined();

  sw.emitMessage(validReply("h-no-channel", SAMPLE_SNAPSHOT));
  expect(onReply).toHaveBeenCalledTimes(1);
  expect(onReply).toHaveBeenCalledWith("h-no-channel", SAMPLE_SNAPSHOT);

  const onTimeoutOnly = vi.fn();
  runSwTakeQuery({ onReply: vi.fn(), onTimeout: onTimeoutOnly });
  vi.advanceTimersByTime(400);
  expect(onTimeoutOnly).toHaveBeenCalledTimes(1);
});

it("换了后台脚本后忽略旧端口的过期回复，并忽略格式不对的回复", () => {
  vi.useFakeTimers();
  const channels = installTrackedMessageChannel();
  const { sw, posted } = installFakeSwEnvironment();
  const onReply = vi.fn();
  const onTimeout = vi.fn();

  runSwTakeQuery({ onReply, onTimeout });
  expect(posted).toHaveLength(1);
  expect(channels).toHaveLength(1);

  sw.emitControllerChange();
  expect(posted).toHaveLength(2);
  expect(channels).toHaveLength(2);
  expect(channels[0]?.port1Closed()).toBe(true);
  expect(channels[0]?.port2Closed()).toBe(true);
  expect(vi.getTimerCount()).toBe(1);

  channels[0]?.emitToPort1(validReply("h-stale", SAMPLE_SNAPSHOT));
  expect(onReply).not.toHaveBeenCalled();

  channels[1]?.emitToPort1({ type: "orca:wrong-reply", handoffId: "h-bad", snapshot: null });
  channels[1]?.emitToPort1({ type: "orca:unsent-drafts-reply", handoffId: "", snapshot: null });
  expect(onReply).not.toHaveBeenCalled();
  expect(onTimeout).not.toHaveBeenCalled();

  channels[1]?.emitToPort1(validReply("h-fresh", SAMPLE_SNAPSHOT));
  expect(onReply).toHaveBeenCalledTimes(1);
  expect(onReply).toHaveBeenCalledWith("h-fresh", SAMPLE_SNAPSHOT);
});

it("已换新请求或已结算后，之前延迟拿到的注册对象不会再发过期请求", async () => {
  vi.useFakeTimers();
  installTrackedMessageChannel();
  const sw = new FakeSwContainer();
  const posted: PostedRecord[] = [];
  const worker = {
    state: "activated",
    postMessage: (data: unknown, transfer?: readonly MessagePort[]) => {
      posted.push({ data, transfer });
    },
  };
  const firstReg = Promise.withResolvers<unknown>();
  const secondReg = Promise.withResolvers<unknown>();
  let callCount = 0;
  sw.getRegistration = () => {
    callCount += 1;
    return callCount === 1 ? firstReg.promise : secondReg.promise;
  };
  vi.stubGlobal("navigator", { serviceWorker: sw });

  const onReply = vi.fn();
  const onTimeout = vi.fn();
  const dispose = runSwTakeQuery({ onReply, onTimeout });
  sw.emitControllerChange();
  expect(callCount).toBe(2);

  firstReg.resolve({ active: worker });
  await Promise.resolve();
  await Promise.resolve();
  expect(posted).toHaveLength(0);

  dispose();
  secondReg.resolve({ active: worker });
  await Promise.resolve();
  await Promise.resolve();
  expect(posted).toHaveLength(0);
});

it.each([
  { when: "超时前拿到注册对象，请求发得出去", waitMs: 0, posts: 1, timeouts: 0 },
  { when: "超时结算以后才拿到注册对象，不再发请求", waitMs: 400, posts: 0, timeouts: 1 },
])("$when", async ({ waitMs, posts, timeouts }) => {
  vi.useFakeTimers();
  installTrackedMessageChannel();
  const sw = new FakeSwContainer();
  const postMessage = vi.fn();
  const registration = Promise.withResolvers<unknown>();
  sw.getRegistration = () => registration.promise;
  vi.stubGlobal("navigator", { serviceWorker: sw });
  const onTimeout = vi.fn();

  const dispose = runSwTakeQuery({ onReply: vi.fn(), onTimeout });
  vi.advanceTimersByTime(waitMs);
  expect(onTimeout).toHaveBeenCalledTimes(timeouts);

  registration.resolve({ active: { state: "activated", postMessage } });
  await Promise.resolve();
  await Promise.resolve();
  expect(postMessage).toHaveBeenCalledTimes(posts);
  dispose();
});
