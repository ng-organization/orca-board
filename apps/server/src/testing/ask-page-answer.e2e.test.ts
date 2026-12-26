import type { Locator, Page } from "playwright-core";
import { describe, expect, it } from "vitest";
import {
  APPROVAL_TERMINAL_PREFIX,
  DESKTOP_DEVICE,
  DISPATCH_GROUP,
  EFFECTS,
  GROUP_A,
  IPHONE_DEVICE,
  SERVER_START_MS,
  SMALL_PHONE_DEVICE,
  UNDO_SECONDS,
  makeAskItem,
  openAskPageFromOverview,
  readElementOverflow,
  readHorizontalOverflow,
  readInputFontSizePx,
  readPlaceholderOverflow,
  readTouchTargetMinPx,
  withAskPageBoard,
  type AskDevice,
} from "./ask-page-answer-test-fixture.ts";

const WAIT = { timeout: 5_000, interval: 100 } as const;

interface TapPoint {
  readonly x: number;
  readonly y: number;
}

async function readTapPoint(target: Locator): Promise<TapPoint> {
  await target.waitFor({ state: "visible", ...WAIT });
  await target.scrollIntoViewIfNeeded();
  const box = await target.boundingBox();
  if (box === null) throw new Error("button has no bounding box");
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

function tapAtPoint(page: Page, device: AskDevice, point: TapPoint): Promise<void> {
  return device.touch ? page.touchscreen.tap(point.x, point.y) : page.mouse.click(point.x, point.y);
}

function readAnswerTexts(requests: readonly { readonly path: string; readonly body: unknown }[]): readonly unknown[] {
  return requests
    .filter((request) => request.path === "/work-groups/answer")
    .map((request) => (typeof request.body === "object" && request.body !== null && "text" in request.body ? request.body.text : undefined));
}
const viewAllName = (count: number): RegExp => new RegExp(`查看全部\\s*${String(count)}\\s*件|View all\\s*${String(count)}`, "u");
const entryFallbackName = /^(?:等你定|Waiting on you)$/u;
const approvalAiName = new RegExp(APPROVAL_TERMINAL_PREFIX, "u");

describe("#1844 等你定页（iPhone 390×844 触屏 .tap()）", () => {
  it("入口「查看全部 N 件」打开页面且底栏不变，分「要回答」「要操作」两段，推荐项排最前", async () => {
    const items = [
      makeAskItem("t1#1", {
        question: "数据库迁移窗口怎么定？",
        options: ["立即迁移", "等今晚低峰"],
        recommendation: "等今晚低峰",
        ifUndecided: "迁移会暂停等待",
        needs: "decide",
        optionEffects: [EFFECTS.safe, EFFECTS.safe],
        time: "2026-12-25T09:40:00.000Z",
      }),
      makeAskItem("t1#2", {
        question: "请确认手机端登录态",
        options: ["已完成", "有异常"],
        recommendation: "已完成",
        ifUndecided: "真机测试无法继续",
        needs: "act",
        steps: ["打开设置", "点重新登录"],
        device: "phone",
        optionEffects: [EFFECTS.safe, EFFECTS.safe],
        time: "2026-12-25T09:45:00.000Z",
      }),
    ];
    await withAskPageBoard(items, async ({ withPage, press }) => {
      await withPage(IPHONE_DEVICE, async (page) => {
        const navBefore = await page.getByRole("navigation").filter({ visible: true }).first().innerText();
        await openAskPageFromOverview(page, IPHONE_DEVICE, press, viewAllName(2));
        const navAfter = await page.getByRole("navigation").filter({ visible: true }).first().innerText();
        expect(navAfter, "打开等你定页不动底栏").toBe(navBefore);

        const answerHeading = page.getByRole("heading", { name: "要回答" }).filter({ visible: true }).first();
        const actionHeading = page.getByRole("heading", { name: "要操作" }).filter({ visible: true }).first();
        await answerHeading.waitFor({ state: "visible", ...WAIT });
        await actionHeading.waitFor({ state: "visible", ...WAIT });

        const answerBox = await answerHeading.boundingBox();
        const actionBox = await actionHeading.boundingBox();
        expect(answerBox?.y ?? 0, "手机竖屏「要回答」在「要操作」上方").toBeLessThan(actionBox?.y ?? 0);

        const optBtns = page.getByRole("button", { name: /等今晚低峰|立即迁移/u }).filter({ visible: true });
        expect(await optBtns.first().innerText(), "推荐选项排最前").toContain("等今晚低峰");
        expect(await page.getByText(/不回答的影响：/u).count()).toBeGreaterThan(0);
        expect(await page.getByText(/不操作的影响：/u).count()).toBeGreaterThan(0);
        expect(await page.getByText(/等你\s/u).count()).toBeGreaterThanOrEqual(2);

        const overflow = await readHorizontalOverflow(page);
        expect(overflow.scrollWidth, "iPhone 390 宽无横向滚动").toBeLessThanOrEqual(overflow.clientWidth + 1);
      });
    });
  });

  it("点安全选项直接答、10 秒内能撤回；计时用后台 now，答完收成一行留在原处，离开这页才收走", async () => {
    const item = makeAskItem("t1#1", {
      question: "日志级别先开哪档？",
      options: ["info", "debug"],
      recommendation: "info",
      optionEffects: [EFFECTS.safe, EFFECTS.safe],
    });
    await withAskPageBoard([item], async ({ backend, withPage, press }) => {
      await withPage(IPHONE_DEVICE, async (page) => {
        await openAskPageFromOverview(page, IPHONE_DEVICE, press, viewAllName(1));
        const opt = page.getByRole("button", { name: /info/u }).filter({ visible: true }).first();
        const target = await readTouchTargetMinPx(opt);
        expect(target.height, "选项热区不小于 44px").toBeGreaterThanOrEqual(44);

        await press(opt, IPHONE_DEVICE);
        const undoBtn = page.getByRole("button", { name: "撤回" }).filter({ visible: true }).first();
        await undoBtn.waitFor({ state: "visible", ...WAIT });
        expect(await page.getByText(new RegExp(`${String(UNDO_SECONDS)}\\s*秒后发送`, "u")).count()).toBeGreaterThan(0);
        expect(backend.sentDeliveries.length, "10 秒内尚未真正送出").toBe(0);

        await press(undoBtn, IPHONE_DEVICE);
        await expect.poll(() => undoBtn.count(), WAIT).toBe(0);
        backend.advance(UNDO_SECONDS * 1_000 + 500);
        await page.clock.fastForward(UNDO_SECONDS * 1_000 + 500);
        expect(backend.sentDeliveries.length, "撤回后到点也不送出").toBe(0);

        await press(page.getByRole("button", { name: /info/u }).filter({ visible: true }).first(), IPHONE_DEVICE);
        await page.getByTestId("ask-card-pending").waitFor({ state: "visible", ...WAIT });
        backend.advance(UNDO_SECONDS * 1_000 + 500);
        await page.clock.fastForward(UNDO_SECONDS * 1_000 + 500);
        await expect.poll(() => backend.sentDeliveries.length, WAIT).toBe(1);
        expect(backend.sentDeliveries[0]?.text).toBe("info");

        const deliveredRow = page.getByTestId("ask-card-delivered").filter({ visible: true }).first();
        await deliveredRow.waitFor({ state: "visible", ...WAIT });
        expect(await deliveredRow.innerText()).toContain("日志级别先开哪档？");
        expect(await deliveredRow.innerText()).toContain("已送达");

        await press(page.getByRole("button", { name: /返回总览|Back to overview/u }).filter({ visible: true }).first(), IPHONE_DEVICE);
        await page.clock.fastForward(60_000);
        const viewAllZero = page.getByRole("button", { name: viewAllName(0) }).filter({ visible: true }).first();
        await viewAllZero.waitFor({ state: "visible", ...WAIT });
        await press(viewAllZero, IPHONE_DEVICE);
        await page.getByRole("heading", { name: /等你定|Waiting on you/u }).filter({ visible: true }).first().waitFor({ state: "visible", ...WAIT });
        await page.getByText("暂无等你定的事").filter({ visible: true }).first().waitFor({ state: "visible", ...WAIT });
        expect(await page.getByTestId("ask-card-delivered").count(), "离开这页再回来应已收走").toBe(0);
      }, { installClock: true });
    });
  });

  it("花钱、往外发、无法恢复和没写清影响的选项，点了多确认一次", async () => {
    const item = makeAskItem("t1#1", {
      question: "选择执行动作",
      options: ["升级套餐", "发公告", "删旧表", "未知影响"],
      recommendation: "升级套餐",
      optionEffects: [EFFECTS.cost, EFFECTS.external, EFFECTS.irreversible, null],
    });
    await withAskPageBoard([item], async ({ backend, withPage, press }) => {
      await withPage(IPHONE_DEVICE, async (page) => {
        await openAskPageFromOverview(page, IPHONE_DEVICE, press, viewAllName(1));
        for (const label of ["升级套餐", "发公告", "删旧表", "未知影响"]) {
          await press(page.getByRole("button", { name: new RegExp(label, "u") }).filter({ visible: true }).first(), IPHONE_DEVICE);
          const confirmBtn = page.getByRole("button", { name: new RegExp(`确认：.*${label}`, "u") }).filter({ visible: true }).first();
          await confirmBtn.waitFor({ state: "visible", ...WAIT });
          expect(backend.requests.filter((r) => r.path === "/work-groups/answer").length, `${label} 首次点击不应提交`).toBe(0);
        }
        expect(await page.getByText("产生费用").count()).toBeGreaterThan(0);
        expect(await page.getByText("对外发送").count()).toBeGreaterThan(0);
        expect(await page.getByText("无法恢复").count()).toBeGreaterThan(0);
      });
    });
  });

  it("「其他」能自己写，输入框字号不小于 16px（防 iOS 自动放大）", async () => {
    const item = makeAskItem("t1#1", { question: "重试间隔用多少？", options: ["5 秒", "30 秒"], recommendation: "5 秒" });
    await withAskPageBoard([item], async ({ backend, withPage, press }) => {
      await withPage(IPHONE_DEVICE, async (page) => {
        await openAskPageFromOverview(page, IPHONE_DEVICE, press, viewAllName(1));
        const input = page.getByPlaceholder("输入其他回答…").filter({ visible: true }).first();
        await input.waitFor({ state: "visible", ...WAIT });
        expect(await readInputFontSizePx(input), "输入框字号 >= 16px").toBeGreaterThanOrEqual(16);

        await input.fill("15 秒");
        await press(page.getByRole("button", { name: "提交" }).filter({ visible: true }).first(), IPHONE_DEVICE);
        await page.getByRole("button", { name: "撤回" }).filter({ visible: true }).first().waitFor({ state: "visible", ...WAIT });
        const lastAnswer = backend.requests.filter((r) => r.path === "/work-groups/answer").at(-1);
        expect(lastAnswer?.body).toMatchObject({ entryId: "t1#1", text: "15 秒", undoable: true });
      });
    });
  });

  it("「要操作」卡片点「标为已完成」和「反馈异常」提交对应答复", async () => {
    const doneItem = makeAskItem("t1#1", {
      question: "在手机上确认登录态",
      needs: "act",
      steps: ["打开设置", "检查账号"],
      device: "phone",
      time: "2026-12-25T09:40:00.000Z",
    });
    const reportItem = makeAskItem("t1#2", {
      question: "在电脑上重启服务",
      needs: "act",
      steps: ["点重启"],
      device: "computer",
      time: "2026-12-25T09:45:00.000Z",
    });
    await withAskPageBoard([doneItem, reportItem], async ({ backend, withPage, press }) => {
      await withPage(IPHONE_DEVICE, async (page) => {
        await openAskPageFromOverview(page, IPHONE_DEVICE, press, viewAllName(2));
        const cards = page.getByTestId("ask-card").filter({ visible: true });
        await press(cards.nth(0).getByRole("button", { name: "标为已完成" }), IPHONE_DEVICE);
        await page.getByTestId("ask-card-pending").waitFor({ state: "visible", ...WAIT });
        expect(backend.requests.filter((r) => r.path === "/work-groups/answer").at(-1)?.body).toMatchObject({
          entryId: "t1#1", text: "标为已完成", undoable: true,
        });

        await page.clock.fastForward(400);
        const secondCard = page.getByTestId("ask-card").filter({ visible: true }).first();
        await press(secondCard.getByRole("button", { name: "反馈异常" }), IPHONE_DEVICE);
        const reportInput = secondCard.getByPlaceholder("输入异常情况…");
        await reportInput.waitFor({ state: "visible", ...WAIT });
        await reportInput.fill("端口被占用");
        await press(secondCard.getByRole("button", { name: "提交" }), IPHONE_DEVICE);
        await expect.poll(() => backend.requests.filter((r) => r.path === "/work-groups/answer").length, WAIT).toBe(2);
        expect(backend.requests.filter((r) => r.path === "/work-groups/answer").at(-1)?.body).toMatchObject({
          entryId: "t1#2", text: "异常：端口被占用", undoable: true,
        });
      }, { installClock: true });
    });
  });

  it("「标为已回答」只请 AI 去核，显示正在核对对话；AI 回没找到时照实说明", async () => {
    const item = makeAskItem("t1#1", { question: "是否保留兼容字段？", options: ["保留", "删除"], recommendation: "保留" });
    await withAskPageBoard([item], async ({ backend, withPage, press }) => {
      await withPage(IPHONE_DEVICE, async (page) => {
        await openAskPageFromOverview(page, IPHONE_DEVICE, press, viewAllName(1));
        const markBtn = page.getByRole("button", { name: "标为已回答" }).filter({ visible: true }).first();
        await press(markBtn, IPHONE_DEVICE);
        await page.getByText("正在核对对话…").filter({ visible: true }).first().waitFor({ state: "visible", ...WAIT });
        expect(backend.requests.some((r) => r.path === "/work-groups/answer/check")).toBe(true);
        expect(backend.sentDeliveries.length, "核对不会送出新回答").toBe(0);

        const target = backend.items[0];
        if (target === undefined) throw new Error("missing item");
        target.entry.check = {
          askedAt: new Date(SERVER_START_MS).toISOString(),
          notFoundAt: new Date(SERVER_START_MS + 5_000).toISOString(),
          notFoundText: "对话里没找到你的回答",
        };
        await page.reload();
        await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"], [data-testid="board-empty"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
        await openAskPageFromOverview(page, IPHONE_DEVICE, press, viewAllName(1));
        await page.getByText("对话里没找到你的回答").filter({ visible: true }).first().waitFor({ state: "visible", ...WAIT });
      });
    });
  });

  it("刚收起的 0.35 秒内不认下一次点选项，过期后恢复响应", async () => {
    const first = makeAskItem("t1#1", { question: "第一题", options: ["选甲", "选乙"], recommendation: "选甲", time: "2026-12-25T09:40:00.000Z" });
    const second = makeAskItem("t1#2", { question: "第二题", options: ["选丙", "选丁"], recommendation: "选丙", time: "2026-12-25T09:45:00.000Z" });
    await withAskPageBoard([first, second], async ({ backend, withPage, press }) => {
      await withPage(IPHONE_DEVICE, async (page) => {
        await openAskPageFromOverview(page, IPHONE_DEVICE, press, viewAllName(2));
        await press(page.getByRole("button", { name: /选甲/u }).filter({ visible: true }).first(), IPHONE_DEVICE);
        await page.getByTestId("ask-card-pending").waitFor({ state: "visible", ...WAIT });
        await page.clock.fastForward(100);
        await press(page.getByRole("button", { name: /选丙/u }).filter({ visible: true }).first(), IPHONE_DEVICE);
        expect(backend.requests.filter((r) => r.path === "/work-groups/answer").length, "0.35 秒保护期内第二次点击不应误答下一张").toBe(1);

        await page.clock.fastForward(300);
        await press(page.getByRole("button", { name: /选丙/u }).filter({ visible: true }).first(), IPHONE_DEVICE);
        await expect.poll(() => backend.requests.filter((r) => r.path === "/work-groups/answer").length, WAIT).toBe(2);
      }, { installClock: true });
    });
  });

  it("question_changed 不给重试发送和转交对接；nobody_left 给这两个按钮", async () => {
    const updated = makeAskItem("t1#2", {
      question: "新版问题：还继续部署吗？",
      options: ["继续", "暂停"],
      recommendation: "暂停",
      time: "2026-12-25T09:40:00.000Z",
      entryFields: { unsent: { text: "旧回答", acceptedAt: new Date(SERVER_START_MS - 30_000).toISOString(), reason: "question_changed" } },
    });
    const closedAi = makeAskItem("t2#1", {
      from: "t2",
      question: "旧负责人已关闭",
      options: ["已知道", "转交"],
      recommendation: "转交",
      time: "2026-12-25T09:45:00.000Z",
      entryFields: { unsent: { text: "我的答复", acceptedAt: new Date(SERVER_START_MS - 20_000).toISOString(), reason: "nobody_left" } },
    });
    await withAskPageBoard([updated, closedAi], async ({ backend, withPage, press }) => {
      backend.aliveTerminals.delete("t2");
      await withPage(IPHONE_DEVICE, async (page) => {
        await openAskPageFromOverview(page, IPHONE_DEVICE, press, viewAllName(2));
        const cards = page.getByTestId("ask-card").filter({ visible: true });
        await cards.nth(1).waitFor({ state: "visible", ...WAIT });

        const updatedCard = cards.nth(0);
        expect(await updatedCard.innerText()).toContain("问题已更新");
        expect(await updatedCard.innerText()).toContain("未送出");
        expect(await updatedCard.getByRole("button", { name: "重试发送" }).count()).toBe(0);
        expect(await updatedCard.getByRole("button", { name: "转交对接" }).count()).toBe(0);

        const closedCard = cards.nth(1);
        expect(await closedCard.innerText()).toContain("未送出");
        expect(await closedCard.getByRole("button", { name: "重试发送" }).isVisible()).toBe(true);
        expect(await closedCard.getByRole("button", { name: "转交对接" }).isVisible()).toBe(true);
      });
    });
  });

  it("页尾写 N 个 AI 等你批准（不合并），读不出来时总览入口写「等你定」且页面不写暂无", async () => {
    await withAskPageBoard([], async ({ backend, withPage, press }) => {
      await withPage(IPHONE_DEVICE, async (page) => {
        await openAskPageFromOverview(page, IPHONE_DEVICE, press, viewAllName(0));
        await page.getByText("暂无等你定的事").filter({ visible: true }).first().waitFor({ state: "visible", ...WAIT });
        await page.getByText("2 个 AI 等你批准").filter({ visible: true }).first().waitFor({ state: "visible", ...WAIT });
        expect(await page.getByText(approvalAiName).count(), "停在批准框/选择题上的 AI 不进这页卡片").toBe(0);

        backend.overviewWaitingMode = "gaps";
        backend.unreadable = [{ groupId: GROUP_A, doc: "inbox" }];
        await page.reload();
        await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"], [data-testid="board-empty"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
        await openAskPageFromOverview(page, IPHONE_DEVICE, press, entryFallbackName);
        await page.getByRole("alert").filter({ visible: true }).first().waitFor({ state: "visible", ...WAIT });
        expect(await page.getByText("暂无等你定的事").count(), "unreadable 不为空时不许写暂无").toBe(0);
        expect(await page.getByRole("alert").count()).toBeGreaterThan(0);

        backend.overviewWaitingMode = "unavailable";
        await page.reload();
        await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"], [data-testid="board-empty"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
        await openAskPageFromOverview(page, IPHONE_DEVICE, press, entryFallbackName);
        await page.getByRole("alert").filter({ visible: true }).first().waitFor({ state: "visible", ...WAIT });
        expect(await page.getByText("暂无等你定的事").count()).toBe(0);
      });
    }, { approvalCount: 2 });
  });

  it("页尾的数不算要登录的 AI，点了打开等批准的那个 AI 的对话", async () => {
    await withAskPageBoard([], async ({ withPage, press }) => {
      await withPage(IPHONE_DEVICE, async (page) => {
        await openAskPageFromOverview(page, IPHONE_DEVICE, press, viewAllName(0));
        await press(page.getByRole("button", { name: "1 个 AI 等你批准" }).filter({ visible: true }).first(), IPHONE_DEVICE);
        await page.getByText(approvalAiName).filter({ visible: true }).first().waitFor({ state: "visible", ...WAIT });
        expect(await page.getByText("暂无等你定的事").filter({ visible: true }).count()).toBe(0);
      });
    }, { approvalCount: 1, hasLoginAi: true });
  });

  it("不做的东西（延后、已处理、更改、一键全答）页面上没有这些按钮、没有空位", async () => {
    const item = makeAskItem("t1#1", { question: "核对不做的按钮", options: ["好", "不好"], recommendation: "好" });
    await withAskPageBoard([item], async ({ withPage, press }) => {
      await withPage(IPHONE_DEVICE, async (page) => {
        await openAskPageFromOverview(page, IPHONE_DEVICE, press, viewAllName(1));
        await page.getByTestId("ask-card").filter({ visible: true }).first().waitFor({ state: "visible", ...WAIT });
        for (const forbidden of [/延后|Snooze/u, /已处理|Handled/u, /更改|Change/u, /一键全答|Answer all/u]) {
          expect(await page.getByRole("button", { name: forbidden }).count(), `不应存在按钮 ${String(forbidden)}`).toBe(0);
        }
      });
    });
  });
});

describe("#1844 英文与 320px 小屏适配", () => {
  it("320px 宽英文无横向滚动、按钮点按区 >= 44px、英文不被截断", async () => {
    const items = [
      makeAskItem("t1#1", {
        question: "Choose deployment window",
        options: ["Upgrade billing plan", "Deploy tonight"],
        recommendation: "Deploy tonight",
        ifUndecided: "Release stays paused",
        needs: "decide",
        optionEffects: [EFFECTS.cost, EFFECTS.safe],
        time: "2026-12-25T09:40:00.000Z",
      }),
      makeAskItem("t1#2", {
        question: "Verify mobile sign-in",
        needs: "act",
        steps: ["Open settings", "Check account"],
        device: "phone",
        time: "2026-12-25T09:45:00.000Z",
      }),
    ];
    await withAskPageBoard(items, async ({ withPage, press }) => {
      await withPage(SMALL_PHONE_DEVICE, async (page) => {
        await openAskPageFromOverview(page, SMALL_PHONE_DEVICE, press, viewAllName(2));
        await page.getByRole("heading", { name: "Answer" }).filter({ visible: true }).first().waitFor({ state: "visible", ...WAIT });
        await page.getByRole("heading", { name: "Action" }).filter({ visible: true }).first().waitFor({ state: "visible", ...WAIT });

        const overflow = await readHorizontalOverflow(page);
        expect(overflow.scrollWidth, "320px 宽英文无横向滚动").toBeLessThanOrEqual(overflow.clientWidth + 1);

        const buttons = page.getByTestId("ask-card").getByRole("button").filter({ visible: true });
        const count = await buttons.count();
        expect(count).toBeGreaterThanOrEqual(4);
        for (let i = 0; i < count; i += 1) {
          const btn = buttons.nth(i);
          const size = await readTouchTargetMinPx(btn);
          expect(size.height, `按钮 ${String(i)} 高度 >= 44px`).toBeGreaterThanOrEqual(44);
          const textOverflow = await readElementOverflow(btn);
          expect(textOverflow.scrollWidth, `按钮 ${String(i)} 英文不被截断`).toBeLessThanOrEqual(textOverflow.clientWidth + 1);
        }
        const placeholder = await readPlaceholderOverflow(page);
        expect(placeholder.scrollWidth, "「其他」输入框的英文提示不被截断").toBeLessThanOrEqual(placeholder.clientWidth);
      }, { locale: "en" });
    });
  });

  it("320px 宽英文：三种风险都有的选项在确认时，卡片区也不能横着滚", async () => {
    const item = makeAskItem("t1#1", {
      question: "Which plan should we take?",
      options: ["Upgrade the billing plan", "Stay on this plan"],
      recommendation: "Stay on this plan",
      optionEffects: [{ costsMoney: true, sendsOut: true, irreversible: true }, EFFECTS.safe],
    });
    await withAskPageBoard([item], async ({ withPage, press }) => {
      await withPage(SMALL_PHONE_DEVICE, async (page) => {
        await openAskPageFromOverview(page, SMALL_PHONE_DEVICE, press, viewAllName(1));
        await press(page.getByRole("button", { name: /Upgrade the billing plan/u }).filter({ visible: true }).first(), SMALL_PHONE_DEVICE);
        await page.getByRole("button", { name: /Confirm:/u }).filter({ visible: true }).first().waitFor({ state: "visible", ...WAIT });
        const scroller = await readElementOverflow(page.locator(".main-subpage-scroll"));
        expect(scroller.scrollWidth).toBeLessThanOrEqual(scroller.clientWidth);
      }, { locale: "en" });
    });
  });
});

describe("#1844 等着发送的那一行看得清要送什么、卡片看得清谁在等", () => {
  it.each([
    { name: "320px 手机", device: SMALL_PHONE_DEVICE },
    { name: "1280px 电脑", device: DESKTOP_DEVICE },
  ])("$name：英文答案在等着发送和已送达那两行都不被截断", async ({ device }) => {
    const answer = "Wait for the quiet window tonight";
    const item = makeAskItem("t1#1", {
      question: "Which deployment window should we take for the database migration tonight?",
      options: [answer, "Migrate right away"],
      recommendation: answer,
    });
    await withAskPageBoard([item], async ({ backend, withPage, press }) => {
      await withPage(device, async (page) => {
        await openAskPageFromOverview(page, device, press, viewAllName(1));
        await press(page.getByRole("button", { name: new RegExp(answer, "u") }).filter({ visible: true }).first(), device);
        await page.getByTestId("ask-card-pending").waitFor({ state: "visible", ...WAIT });
        for (const row of ["ask-card-pending", "ask-card-delivered"]) {
          const text = page.getByTestId(row).getByText(answer);
          await text.waitFor({ state: "visible", ...WAIT });
          const overflow = await readElementOverflow(text);
          expect(overflow.scrollWidth, row).toBeLessThanOrEqual(overflow.clientWidth);
          backend.advance(UNDO_SECONDS * 1_000 + 500);
          await page.clock.fastForward(UNDO_SECONDS * 1_000 + 500);
        }
      }, { locale: "en", installClock: true });
    });
  });

  it("卡片写的是提问的 AI 的名字，不是终端编号", async () => {
    await withAskPageBoard([makeAskItem("t1#1", { from: "m1:t1", fromLead: true })], async ({ withPage, press }) => {
      await withPage(IPHONE_DEVICE, async (page) => {
        await openAskPageFromOverview(page, IPHONE_DEVICE, press, viewAllName(1));
        const card = page.getByTestId("ask-card").filter({ visible: true }).first();
        await card.waitFor({ state: "visible", ...WAIT });
        expect(await card.innerText()).toContain("lead-t1");
      });
    });
  });
});

describe("#1844 电脑宽屏 1280×800 鼠标对照", () => {
  it("「要回答」「要操作」两段在 1280 宽下左右并排，鼠标点击正常作答", async () => {
    const items = [
      makeAskItem("t1#1", { question: "桌面端回答卡", options: ["同意", "暂缓"], recommendation: "同意", needs: "decide" }),
      makeAskItem("t1#2", { question: "桌面端操作卡", options: ["已完成", "反馈异常"], recommendation: "已完成", needs: "act", steps: ["点检查"], device: "computer" }),
    ];
    await withAskPageBoard(items, async ({ backend, withPage, press }) => {
      await withPage(DESKTOP_DEVICE, async (page) => {
        await openAskPageFromOverview(page, DESKTOP_DEVICE, press, viewAllName(2));
        const answerBox = await page.getByRole("heading", { name: "要回答" }).filter({ visible: true }).first().boundingBox();
        const actionBox = await page.getByRole("heading", { name: "要操作" }).filter({ visible: true }).first().boundingBox();
        expect(answerBox?.x ?? 0, "1280 宽下两段左右并排").toBeLessThan(actionBox?.x ?? 0);

        await press(page.getByRole("button", { name: /同意/u }).filter({ visible: true }).first(), DESKTOP_DEVICE);
        await page.getByRole("button", { name: "撤回" }).filter({ visible: true }).first().waitFor({ state: "visible", ...WAIT });
        expect(backend.requests.filter((r) => r.path === "/work-groups/answer").length).toBe(1);
      });
    });
  });
});

describe("#1844 永远成立：一次点击最多送出一句，只送给卡片上的问题和 AI，撤回的一句不送", () => {
  it("连点同一选项收下并正好送出一句", async () => {
    const item = makeAskItem("t1#1", { groupId: DISPATCH_GROUP, from: "t9", question: "防连点", options: ["执行", "取消"], recommendation: "执行" });
    await withAskPageBoard([item], async ({ backend, withPage, press }) => {
      await withPage(IPHONE_DEVICE, async (page) => {
        await openAskPageFromOverview(page, IPHONE_DEVICE, press, viewAllName(1));
        const btn = page.getByRole("button", { name: /执行/u }).filter({ visible: true }).first();
        const point = await readTapPoint(btn);
        await Promise.all([tapAtPoint(page, IPHONE_DEVICE, point), tapAtPoint(page, IPHONE_DEVICE, point)]);
        await page.getByTestId("ask-card-pending").waitFor({ state: "visible", ...WAIT });
        backend.advance(UNDO_SECONDS * 1_000 + 500);
        expect(readAnswerTexts(backend.requests).length).toBe(1);
        expect(backend.sentDeliveries.length).toBe(1);
        expect(backend.sentDeliveries[0]).toMatchObject({ entryId: "t1#1", to: "m1:t9", text: "执行" });
      });
    });
  });

  it("两台设备同时点同一张卡，总共正好送出一句", async () => {
    const item = makeAskItem("t1#1", { question: "双设备并发", options: ["选项一", "选项二"], recommendation: "选项一" });
    await withAskPageBoard([item], async ({ backend, withTwoPages, press }) => {
      await withTwoPages(IPHONE_DEVICE, async (first, second) => {
        await openAskPageFromOverview(first, IPHONE_DEVICE, press, viewAllName(1));
        await openAskPageFromOverview(second, IPHONE_DEVICE, press, viewAllName(1));
        const firstPoint = await readTapPoint(first.getByRole("button", { name: /选项一/u }).filter({ visible: true }).first());
        const secondPoint = await readTapPoint(second.getByRole("button", { name: /选项二/u }).filter({ visible: true }).first());
        await Promise.all([
          tapAtPoint(first, IPHONE_DEVICE, firstPoint),
          tapAtPoint(second, IPHONE_DEVICE, secondPoint),
        ]);
        await expect.poll(() => readAnswerTexts(backend.requests).length, WAIT).toBe(2);
        expect(readAnswerTexts(backend.requests)).toEqual(expect.arrayContaining(["选项一", "选项二"]));
        await expect.poll(() => backend.items[0]?.entry.pending !== undefined, WAIT).toBe(true);
        backend.advance(UNDO_SECONDS * 1_000 + 500);
        expect(backend.sentDeliveries.length).toBe(1);
      });
    });
  });

  it("两张卡先后收下后遇到问题更新和 AI 关闭，一句都不送", async () => {
    const updating = makeAskItem("t1#1", { question: "旧版问题", options: ["A", "B"], recommendation: "A", time: "2026-12-25T09:40:00.000Z" });
    const closing = makeAskItem("t2#1", { from: "t2", question: "即将关闭的 AI", options: ["C", "D"], recommendation: "C", time: "2026-12-25T09:45:00.000Z" });
    await withAskPageBoard([updating, closing], async ({ backend, withPage, press }) => {
      await withPage(IPHONE_DEVICE, async (page) => {
        await openAskPageFromOverview(page, IPHONE_DEVICE, press, viewAllName(2));
        await press(page.getByRole("button", { name: /A/u }).filter({ visible: true }).first(), IPHONE_DEVICE);
        await page.getByTestId("ask-card-pending").first().waitFor({ state: "visible", ...WAIT });
        await page.clock.fastForward(400);
        await press(page.getByRole("button", { name: /C/u }).filter({ visible: true }).first(), IPHONE_DEVICE);
        await expect.poll(() => backend.requests.filter((r) => r.path === "/work-groups/answer").length, WAIT).toBe(2);
        backend.supersede("t1#1", makeAskItem("t1#2", { question: "新版问题", options: ["A", "B"], recommendation: "B", version: 2 }));
        backend.aliveTerminals.delete("t2");
        backend.advance(UNDO_SECONDS * 1_000 + 500);
        expect(backend.sentDeliveries.length).toBe(0);
      }, { installClock: true });
    });
  });
});
