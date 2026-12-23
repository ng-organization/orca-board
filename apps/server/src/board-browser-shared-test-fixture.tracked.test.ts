import { describe, expect, it } from "vitest";
import {
  createScopedBoardContexts, withTrackedBrowserContexts, type SharedBrowserContextLike,
} from "./board-browser-shared-test-fixture.ts";

interface TrackedContext extends SharedBrowserContextLike {
  readonly id: number;
}

/** 假的共用浏览器：记得住还开着哪些窗口；newPage 跟真的一样，在自己身上调 newContext。 */
class FakeSharedBrowser {
  private readonly open = new Set<TrackedContext>();
  private seq = 0;
  private connected = true;
  /** 开窗口要等它放行，用来演「还没开好」。 */
  openGate: Promise<void> = Promise.resolve();
  /** 关这个编号的窗口时报错。 */
  failCloseId: number | null = null;

  isConnected(): boolean {
    return this.connected;
  }
  contexts(): TrackedContext[] {
    return [...this.open];
  }
  once(): this {
    return this;
  }
  close(): Promise<void> {
    this.connected = false;
    this.open.clear();
    return Promise.resolve();
  }
  async newContext(): Promise<TrackedContext> {
    await this.openGate;
    const id = ++this.seq;
    const context: TrackedContext = {
      id,
      close: () => {
        if (id === this.failCloseId) return Promise.reject(new Error(`close-fail-${String(id)}`));
        this.open.delete(context);
        return Promise.resolve();
      },
    };
    this.open.add(context);
    return context;
  }
  async newPage(): Promise<{ readonly context: TrackedContext }> {
    return { context: await this.newContext() };
  }
  openIds(): number[] {
    return this.contexts().map((context) => context.id);
  }
}

describe("withTrackedBrowserContexts（#1446 每条测试只关自己开的窗口）", () => {
  it("前一条超时后代码还没停，后一条开了窗口，前一条这时才收尾：后一条的窗口还开着，前一条的关掉", async () => {
    const shared = new FakeSharedBrowser();
    const release = Promise.withResolvers<null>();
    const firstOpened = Promise.withResolvers<null>();
    const first = withTrackedBrowserContexts(shared, async (browser) => {
      await browser.newContext();
      firstOpened.resolve(null);
      await release.promise;
      throw new Error("first-timed-out");
    });
    const firstSettled = expect(first).rejects.toThrow("first-timed-out");
    await firstOpened.promise;

    await withTrackedBrowserContexts(shared, async (browser) => {
      const mine = await browser.newContext();
      release.resolve(null);
      await firstSettled;
      expect(shared.openIds(), "只剩后一条自己的窗口").toEqual([mine.id]);
    });
    expect(shared.openIds()).toEqual([]);
  });

  it("原先就开着的、别人在共用浏览器上直接开的都不动，自己开的关掉", async () => {
    const shared = new FakeSharedBrowser();
    await shared.newContext();
    await withTrackedBrowserContexts(shared, async (browser) => {
      await browser.newContext();
      await shared.newContext();
    });
    expect(shared.openIds()).toEqual([1, 3]);
  });

  it("直接在传进去的浏览器上开的（newContext、newPage），正常跑完和中途抛错都一个不漏", async () => {
    const shared = new FakeSharedBrowser();
    const openBoth = async (browser: FakeSharedBrowser): Promise<void> => {
      await browser.newContext();
      await browser.newPage();
      expect(shared.openIds()).toHaveLength(2);
    };
    await withTrackedBrowserContexts(shared, openBoth);
    expect(shared.openIds(), "正常跑完").toEqual([]);
    await expect(
      withTrackedBrowserContexts(shared, async (browser) => {
        await openBoth(browser);
        throw new Error("body-fail");
      }),
    ).rejects.toThrow("body-fail");
    expect(shared.openIds(), "中途抛错").toEqual([]);
  });

  it("把浏览器交给别的底座函数、由它间接开的，也算自己开的", async () => {
    const shared = new FakeSharedBrowser();
    const openThroughHelper = (browser: FakeSharedBrowser): Promise<TrackedContext> => browser.newContext();
    await withTrackedBrowserContexts(shared, async (browser) => {
      await openThroughHelper(browser);
      const scoped = createScopedBoardContexts(browser);
      await scoped.newContext();
      expect(shared.openIds()).toHaveLength(2);
    });
    expect(shared.openIds()).toEqual([]);
  });
});

describe("withTrackedBrowserContexts 收尾碰到意外（#1446）", () => {
  it("抛错时还有窗口没开好：等它开好再关，不漏", async () => {
    const shared = new FakeSharedBrowser();
    const gate = Promise.withResolvers<null>();
    shared.openGate = gate.promise.then(() => undefined);
    const run = withTrackedBrowserContexts(shared, (browser) =>
      Promise.all([browser.newContext(), Promise.reject(new Error("sibling-fail"))]));
    const settled = expect(run).rejects.toThrow("sibling-fail");
    gate.resolve(null);
    await settled;
    expect(shared.openIds()).toEqual([]);
  });

  it("有一个窗口关不掉：其余的照样关，错误照样报出来", async () => {
    const shared = new FakeSharedBrowser();
    shared.failCloseId = 1;
    await expect(
      withTrackedBrowserContexts(shared, async (browser) => {
        await browser.newContext();
        await browser.newContext();
      }),
    ).rejects.toThrow("close-fail-1");
    expect(shared.openIds()).toEqual([1]);
  });

  it("浏览器中途断开：收尾不再去关窗口", async () => {
    const shared = new FakeSharedBrowser();
    shared.failCloseId = 1;
    await withTrackedBrowserContexts(shared, async (browser) => {
      await browser.newContext();
      await browser.close();
    });
    expect(shared.isConnected()).toBe(false);
  });
});
