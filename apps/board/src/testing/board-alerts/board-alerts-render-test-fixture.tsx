// 提醒测试共用：把整个看板（BoardApp）跑起来。事件流每次连上给一条新流；可以让当前流断网、让重连先失败再恢复。
import type { ConversationEvent, Segment5BoardEvent } from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { cleanup, render } from "@testing-library/react";
import type { userEvent } from "@testing-library/user-event";
import type { ReactElement } from "react";
import { afterEach, beforeEach } from "vitest";
import type { EventStreamAdapter } from "../../agents/state/event-stream.ts";
import { BoardApp } from "../../BoardApp.tsx";
import type { ConversationStreamAdapter } from "../../conversation/session/conversation-stream.ts";
import { createBrowserCredentialStore, type LocationHistoryLike } from "../../pairing/shell/auth.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { QueueStream, createMemoryStorage } from "../conversation/board-conversation-test-fixture.ts";
import { deviceEnvironmentFor, type DeviceKind } from "./board-alerts-browser-test-fixture.ts";
import { resetEventSeq } from "./board-alerts-data-test-fixture.ts";
import { API_ORIGIN, type AlertsFakeServer } from "./board-alerts-server-test-fixture.ts";

export const IPHONE_VIEWPORT = { width: 390, height: 844 } as const;
export const DESKTOP_VIEWPORT = { width: 1280, height: 800 } as const;

export function setViewport(width: number, height: number): void {
  const api: unknown = Reflect.get(window, "happyDOM");
  const fn: unknown = typeof api === "object" && api !== null ? Reflect.get(api, "setViewport") : undefined;
  if (typeof fn !== "function") throw new Error("happy-dom viewport API missing");
  Reflect.apply(fn, api, [{ width, height }]);
}

/** 每个测试前后：事件号从头数、地址和左栏展开记录清空、视口复原。 */
export function resetBoardBetweenTests(): void {
  beforeEach(() => {
    resetEventSeq();
    window.history.replaceState(null, "", "/");
    globalThis.localStorage.removeItem("orca-board.expanded-projects");
  });
  afterEach(() => {
    cleanup();
    window.history.replaceState(null, "", "/");
    setViewport(1024, 768);
  });
}

type UserSession = ReturnType<typeof userEvent.setup>;

/** 照 iphone-pitfalls 第 7 条：用触摸指针点按，不用 click() 冒充手指。 */
export async function tap(user: UserSession, target: Element): Promise<void> {
  await user.pointer({ keys: "[TouchA]", target });
}

class FailableStream {
  private readonly queue = new QueueStream<Segment5BoardEvent>();
  private rejectPending: ((err: Error) => void) | null = null;

  push(event: Segment5BoardEvent): void {
    this.queue.push(event);
  }

  fail(err: Error): void {
    const reject = this.rejectPending;
    this.rejectPending = null;
    this.queue.close();
    reject?.(err);
  }

  toIterable(signal: AbortSignal): AsyncIterable<Segment5BoardEvent> {
    const inner = this.queue.toIterable(signal)[Symbol.asyncIterator]();
    return {
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise<IteratorResult<Segment5BoardEvent>>((resolve, reject) => {
          this.rejectPending = reject;
          inner.next().then(resolve, reject);
        }),
      }),
    };
  }
}

export class BoardEventFeed {
  private current: FailableStream | null = null;
  private readonly pending: Segment5BoardEvent[];
  private rejecting = false;
  connectCount = 0;

  constructor(snapshot: Segment5BoardEvent) {
    this.pending = [snapshot];
  }

  push(event: Segment5BoardEvent): void {
    if (this.current === null) this.pending.push(event);
    else this.current.push(event);
  }

  /** 当前流断网，之后的重连都失败，直到 restore()。 */
  dropNetwork(): void {
    this.rejecting = true;
    this.current?.fail(new TypeError("Failed to fetch"));
    this.current = null;
  }

  restore(): void {
    this.rejecting = false;
  }

  toAdapter(): EventStreamAdapter {
    return {
      subscribeEvents: (...args) => {
        if (this.rejecting) return Promise.reject(new TypeError("Failed to fetch"));
        this.connectCount += 1;
        const stream = new FailableStream();
        for (const event of this.pending.splice(0)) stream.push(event);
        this.current = stream;
        return Promise.resolve(stream.toIterable(args[1].signal));
      },
    };
  }
}

function idleLocation(): LocationHistoryLike {
  return { location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } };
}

export function renderAlertsBoard(options: {
  readonly server: AlertsFakeServer;
  readonly device: DeviceKind;
  readonly snapshot: Segment5BoardEvent;
  readonly locale?: Locale;
  readonly locationHistory?: LocationHistoryLike;
}): { readonly feed: BoardEventFeed } {
  const viewport = options.device === "desktop" ? DESKTOP_VIEWPORT : IPHONE_VIEWPORT;
  setViewport(viewport.width, viewport.height);
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-owner");
  const feed = new BoardEventFeed(options.snapshot);
  const convStream = new QueueStream<ConversationEvent>();
  const convAdapter: ConversationStreamAdapter = {
    subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)),
  };
  const apiBundle = createBoardApiClient({ baseUrl: API_ORIGIN, getToken: () => credentialStore.read(), fetch: options.server.fetch });
  const app: ReactElement = (
    <BoardApp
      apiBundle={apiBundle} eventStreamAdapter={feed.toAdapter()} conversationStreamAdapter={convAdapter}
      credentialStore={credentialStore} initialLocale={options.locale ?? "zh-CN"} onReload={() => undefined}
      now={() => Date.now()} deviceEnvironment={deviceEnvironmentFor(options.device)}
      locationHistory={options.locationHistory ?? idleLocation()}
    />
  );
  render(app);
  return { feed };
}
