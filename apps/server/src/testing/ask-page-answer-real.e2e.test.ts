import { workGroupInboxDocName } from "@orca-board/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bootWithBoardClock,
  bootWithDistCleanup,
  mintBoardPairingCode,
  resolvePrebuiltBoardDist,
  withBoardBrowserContext,
} from "../board-browser-test-fixture.ts";
import { IPHONE_DEVICE, openAskPageFromOverview } from "./ask-page-answer-test-fixture.ts";
import { PROJECT_ID, startGroup } from "./work-group-api-test-fixture.ts";
import { boot, call, createHarness, runCleanups } from "./work-group-server-test-fixture.ts";

const WAIT = { timeout: 5_000, interval: 100 } as const;
const viewAllName = (count: number): RegExp => new RegExp(`查看全部\\s*${String(count)}\\s*件|View all\\s*${String(count)}`, "u");

afterEach(async () => {
  await runCleanups();
});

function makeAskEntry(id: string, question: string, options: readonly string[], recommendation: string): Record<string, unknown> {
  const since = new Date().toISOString();
  return {
    id,
    seq: Number(id.split("#")[1] ?? "1"),
    time: since,
    from: "m1:t1",
    role: "lead",
    kind: "decide",
    summary: `${question} -> ${recommendation}`,
    links: [],
    read: false,
    ask: {
      question,
      options,
      recommendation,
      reason: "Lower risk",
      ifUndecided: "Waiting for answer",
      needs: "decide",
      optionEffects: options.map(() => ({ costsMoney: false, sendsOut: false, irreversible: false })),
      version: 1,
      since,
      fromLead: true,
      issueNumber: 123456,
      projectId: PROJECT_ID,
    },
  };
}

async function bootRealAskServer() {
  const h = await createHarness();
  const dist = await resolvePrebuiltBoardDist();
  const server = await bootWithDistCleanup(dist, (boardDistDir) =>
    bootWithBoardClock(async (now) => {
      const booted = await boot(h, "[limits]\nanswer_undo_seconds = 1\n", h.core, { boardDistDir, now });
      return booted.server;
    }),
  );
  const { groupId } = await startGroup(server);
  return { h, server, groupId };
}

describe("#1844 等你定页真实后台浏览器用例（不拦接口）", () => {
  it("点完马上关页面，到点后真实后台照样送达", async () => {
    const { h, server, groupId } = await bootRealAskServer();
    h.core.writeDocDirect(workGroupInboxDocName(groupId), {
      groupId,
      entries: [makeAskEntry("t1#1", "关页面测试问题", ["直接走", "等等"], "直接走")],
    });

    const press = (target: Parameters<typeof openAskPageFromOverview>[2] extends (t: infer T, d: never) => unknown ? T : never) => target.tap();
    await withBoardBrowserContext(IPHONE_DEVICE.context, async (context) => {
      const page = await context.newPage();
      await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(await mintBoardPairingCode(server))}`);
      await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"], [data-testid="board-empty"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
      await openAskPageFromOverview(page, IPHONE_DEVICE, press, viewAllName(1));
      await press(page.getByRole("button", { name: /直接走/u }).filter({ visible: true }).first());
      await page.getByTestId("ask-card-pending").waitFor({ state: "visible", ...WAIT });
      await page.close();
    });

    await vi.waitFor(() => {
      expect(h.core.sendsTo("m1:t1").some((send) => send.text.includes("直接走"))).toBe(true);
    }, { timeout: 3_000, interval: 50 });
  });

  it("两台设备同时打开：一台答了另一台当场收走，本机留着已送达一行直到离开这页", async () => {
    const { h, server, groupId } = await bootRealAskServer();
    h.core.writeDocDirect(workGroupInboxDocName(groupId), {
      groupId,
      entries: [makeAskEntry("t1#1", "双设备同步问题", ["确认A", "确认B"], "确认A")],
    });

    await withBoardBrowserContext(IPHONE_DEVICE.context, async (firstCtx) => {
      await withBoardBrowserContext(IPHONE_DEVICE.context, async (secondCtx) => {
        const first = await firstCtx.newPage();
        const second = await secondCtx.newPage();
        const press = (target: Parameters<typeof openAskPageFromOverview>[2] extends (t: infer T, d: never) => unknown ? T : never) => target.tap();
        for (const page of [first, second]) {
          await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(await mintBoardPairingCode(server))}`);
          await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"], [data-testid="board-empty"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
          await openAskPageFromOverview(page, IPHONE_DEVICE, press, viewAllName(1));
        }

        await press(first.getByRole("button", { name: /确认A/u }).filter({ visible: true }).first());
        await first.getByTestId("ask-card-pending").waitFor({ state: "visible", ...WAIT });
        await second.getByTestId("ask-card-pending").waitFor({ state: "visible", ...WAIT });

        await vi.waitFor(() => {
          expect(h.core.sendsTo("m1:t1").filter((send) => send.text.includes("确认A")).length).toBe(1);
        }, { timeout: 3_000, interval: 50 });

        await first.getByTestId("ask-card-delivered").waitFor({ state: "visible", ...WAIT });
        await expect.poll(() => second.getByTestId("ask-card").count(), WAIT).toBe(0);
        await expect.poll(() => second.getByTestId("ask-card-delivered").count(), WAIT).toBe(0);

        await openAskPageFromOverview(first, IPHONE_DEVICE, press, viewAllName(0));
        await first.getByText("暂无等你定的事").filter({ visible: true }).first().waitFor({ state: "visible", ...WAIT });
        expect(await first.getByTestId("ask-card-delivered").count()).toBe(0);
      });
    });
  });

  it("标为已回答后，对话里核到（received: true）卡片不用刷新自己收走", async () => {
    const { h, server, groupId } = await bootRealAskServer();
    h.core.writeDocDirect(workGroupInboxDocName(groupId), {
      groupId,
      entries: [makeAskEntry("t1#1", "对话核对问题", ["已答", "未答"], "已答")],
    });

    await withBoardBrowserContext(IPHONE_DEVICE.context, async (context) => {
      const page = await context.newPage();
      const press = (target: Parameters<typeof openAskPageFromOverview>[2] extends (t: infer T, d: never) => unknown ? T : never) => target.tap();
      await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(await mintBoardPairingCode(server))}`);
      await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"], [data-testid="board-empty"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
      await openAskPageFromOverview(page, IPHONE_DEVICE, press, viewAllName(1));
      await press(page.getByRole("button", { name: "标为已回答" }).filter({ visible: true }).first());
      await page.getByText("正在核对对话…").filter({ visible: true }).first().waitFor({ state: "visible", ...WAIT });

      const reply = await call(server, "POST", "/work-groups/answer", {
        groupId, entryId: "t1#1", text: "already answered in chat", received: true,
      });
      expect(reply.status).toBe(200);
      await expect.poll(() => page.getByTestId("ask-card").count(), WAIT).toBe(0);
      await expect.poll(() => page.getByTestId("ask-card-delivered").count(), WAIT).toBe(0);
    });
  });

  it("没送出的原因照实写：AI 关了写已关闭，后台一时读不到终端不写已关闭", async () => {
    const { h, server, groupId } = await bootRealAskServer();
    h.core.writeDocDirect(workGroupInboxDocName(groupId), {
      groupId,
      entries: [makeAskEntry("t1#1", "原因测试问题", ["照做", "先不做"], "照做")],
    });

    await withBoardBrowserContext(IPHONE_DEVICE.context, async (context) => {
      const page = await context.newPage();
      const press = (target: Parameters<typeof openAskPageFromOverview>[2] extends (t: infer T, d: never) => unknown ? T : never) => target.tap();
      await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(await mintBoardPairingCode(server))}`);
      await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"], [data-testid="board-empty"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
      await openAskPageFromOverview(page, IPHONE_DEVICE, press, viewAllName(1));
      const card = page.getByTestId("ask-card").filter({ visible: true }).first();
      const option = card.getByRole("button", { name: /照做/u }).first();

      const unreadable = vi.spyOn(h.core.client, "listTerminals").mockRejectedValue(new Error("terminals unreadable"));
      await press(option);
      await card.getByText(/你的回答：「照做」/u).waitFor({ state: "visible", ...WAIT });
      const whileUnreadable = await card.innerText();
      unreadable.mockRestore();

      await h.core.remove("t1");
      await press(card.getByRole("button", { name: "重试发送" }));
      await card.getByText(/这个 AI 已关闭/u).waitFor({ state: "visible", ...WAIT });
      expect(whileUnreadable).not.toContain("已关闭");
      expect(h.core.sendsTo("m1:t1").filter((send) => send.text.includes("Answer:"))).toHaveLength(0);
    });
  });

  it("转交对接时没有对接在，不写成提问的 AI 已关闭", async () => {
    const { h, server, groupId } = await bootRealAskServer();
    h.core.writeDocDirect(workGroupInboxDocName(groupId), {
      groupId,
      entries: [{
        ...makeAskEntry("t1#1", "转交测试问题", ["照做", "先不做"], "照做"),
        unsent: { text: "照做", acceptedAt: new Date().toISOString(), reason: "send_failed" },
      }],
    });

    await withBoardBrowserContext(IPHONE_DEVICE.context, async (context) => {
      const page = await context.newPage();
      const press = (target: Parameters<typeof openAskPageFromOverview>[2] extends (t: infer T, d: never) => unknown ? T : never) => target.tap();
      await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(await mintBoardPairingCode(server))}`);
      await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"], [data-testid="board-empty"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
      await openAskPageFromOverview(page, IPHONE_DEVICE, press, viewAllName(1));
      const card = page.getByTestId("ask-card").filter({ visible: true }).first();
      const replied = page.waitForResponse((response) => response.url().endsWith("/work-groups/answer"));
      await press(card.getByRole("button", { name: "转交对接" }));
      expect((await replied).status()).toBe(503);
      await page.getByRole("alert").filter({ hasText: "未送出" }).first().waitFor({ state: "visible", ...WAIT });
      expect(await card.innerText()).not.toContain("这个 AI 已关闭");
    });
  });
});
