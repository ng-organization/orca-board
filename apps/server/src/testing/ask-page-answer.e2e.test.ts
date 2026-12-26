import { describe, expect, it } from "vitest";
import {
  APPROVAL_TERMINAL_PREFIX,
  DESKTOP_DEVICE,
  DISPATCH_GROUP,
  EFFECTS,
  GROUP_A,
  IPHONE_DEVICE,
  SERVER_START_MS,
  UNDO_SECONDS,
  makeAskItem,
  openAskPageFromOverview,
  readHorizontalOverflow,
  readInputFontSizePx,
  readTouchTargetMinPx,
  withAskPageBoard,
} from "./ask-page-answer-test-fixture.ts";

// #1844（「等你定」页先做能答的）浏览器验收测试。
// 全程使用真实看板 + Playwright route 拦截假后台数据；
// iPhone 竖屏 390×844 开启 hasTouch/isMobile，全程 .tap()；另加 1280×800 鼠标对照。
// 不测也不放延后、已处理、更改、一键全答，并断言页面上不存在这些按钮和空位。

const WAIT = { timeout: 5_000, interval: 100 } as const;
const viewAllName = (count: number): RegExp => new RegExp(`查看全部\\s*${String(count)}\\s*件|View all\\s*${String(count)}`, "u");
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

  it("点安全选项直接答、10 秒内能撤回；计时用后台 now，答完收成一行留在原处", async () => {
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
        await page.clock.fastForward(UNDO_SECONDS * 1_000 + 500);
        backend.advance(UNDO_SECONDS * 1_000 + 500);
        expect(backend.sentDeliveries.length, "撤回后到点也不送出").toBe(0);

        await press(page.getByRole("button", { name: /info/u }).filter({ visible: true }).first(), IPHONE_DEVICE);
        await page.getByRole("button", { name: "撤回" }).filter({ visible: true }).first().waitFor({ state: "visible", ...WAIT });
        await page.clock.fastForward(UNDO_SECONDS * 1_000 + 500);
        backend.advance(UNDO_SECONDS * 1_000 + 500);
        await expect.poll(() => backend.sentDeliveries.length, WAIT).toBe(1);
        expect(backend.sentDeliveries[0]?.text).toBe("info");
        expect(await page.getByText("日志级别先开哪档？").count(), "答完收成一行留在原处").toBeGreaterThan(0);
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

  it("「标为已回答」只请 AI 去核，显示正在核对对话，仍算没答", async () => {
    const item = makeAskItem("t1#1", { question: "是否保留兼容字段？", options: ["保留", "删除"], recommendation: "保留" });
    await withAskPageBoard([item], async ({ backend, withPage, press }) => {
      await withPage(IPHONE_DEVICE, async (page) => {
        await openAskPageFromOverview(page, IPHONE_DEVICE, press, viewAllName(1));
        const markBtn = page.getByRole("button", { name: "标为已回答" }).filter({ visible: true }).first();
        await press(markBtn, IPHONE_DEVICE);
        await page.getByText("正在核对对话…").filter({ visible: true }).first().waitFor({ state: "visible", ...WAIT });
        expect(backend.requests.some((r) => r.path === "/work-groups/answer/check")).toBe(true);
        expect(backend.sentDeliveries.length, "核对不会送出新回答").toBe(0);
      });
    });
  });

  it("刚收起的 0.35 秒内不认下一次点选项，免得连点误答下一张", async () => {
    const first = makeAskItem("t1#1", { question: "第一题", options: ["选甲", "选乙"], recommendation: "选甲", time: "2026-12-25T09:40:00.000Z" });
    const second = makeAskItem("t1#2", { question: "第二题", options: ["选丙", "选丁"], recommendation: "选丙", time: "2026-12-25T09:45:00.000Z" });
    await withAskPageBoard([first, second], async ({ backend, withPage, press }) => {
      await withPage(IPHONE_DEVICE, async (page) => {
        await openAskPageFromOverview(page, IPHONE_DEVICE, press, viewAllName(2));
        await press(page.getByRole("button", { name: /选甲/u }).filter({ visible: true }).first(), IPHONE_DEVICE);
        await page.clock.fastForward(100);
        await press(page.getByRole("button", { name: /选丙/u }).filter({ visible: true }).first(), IPHONE_DEVICE);
        const answerCalls = backend.requests.filter((r) => r.path === "/work-groups/answer");
        expect(answerCalls.length, "0.35 秒保护期内第二次点击不应误答下一张").toBe(1);
      }, { installClock: true });
    });
  });

  it("送不出去（question_changed 与 nobody_left）显示原因，提供重试发送和转交对接", async () => {
    const updated = makeAskItem("t1#2", {
      question: "新版问题：还继续部署吗？",
      options: ["继续", "暂停"],
      recommendation: "暂停",
      entryFields: { unsent: { text: "旧回答", acceptedAt: new Date(SERVER_START_MS - 30_000).toISOString(), reason: "question_changed" } },
    });
    const closedAi = makeAskItem("t2#1", {
      from: "t2",
      question: "旧负责人已关闭",
      options: ["已知道", "转交"],
      recommendation: "转交",
      entryFields: { unsent: { text: "我的答复", acceptedAt: new Date(SERVER_START_MS - 20_000).toISOString(), reason: "nobody_left" } },
    });
    await withAskPageBoard([updated, closedAi], async ({ backend, withPage, press }) => {
      backend.aliveTerminals.delete("t2");
      await withPage(IPHONE_DEVICE, async (page) => {
        await openAskPageFromOverview(page, IPHONE_DEVICE, press, viewAllName(2));
        const updatedNotice = page.getByText("问题已更新").filter({ visible: true }).first();
        const unsentNotice = page.getByText(/未送出/u).filter({ visible: true }).first();
        const retryBtn = page.getByRole("button", { name: "重试发送" }).filter({ visible: true }).first();
        const forwardBtn = page.getByRole("button", { name: "转交对接" }).filter({ visible: true }).first();
        await updatedNotice.waitFor({ state: "visible", ...WAIT });
        await unsentNotice.waitFor({ state: "visible", ...WAIT });
        await retryBtn.waitFor({ state: "visible", ...WAIT });
        await forwardBtn.waitFor({ state: "visible", ...WAIT });
        expect(await updatedNotice.isVisible()).toBe(true);
        expect(await unsentNotice.isVisible()).toBe(true);
        expect(await retryBtn.isVisible()).toBe(true);
        expect(await forwardBtn.isVisible()).toBe(true);
      });
    });
  });

  it("页尾写 N 个 AI 等你批准（不和卡片数合并），真的没有和读不出来分开写", async () => {
    await withAskPageBoard([], async ({ backend, withPage, press }) => {
      await withPage(IPHONE_DEVICE, async (page) => {
        await openAskPageFromOverview(page, IPHONE_DEVICE, press, viewAllName(0));
        await page.getByText("暂无等你定的事").filter({ visible: true }).first().waitFor({ state: "visible", ...WAIT });
        await page.getByText("2 个 AI 等你批准").filter({ visible: true }).first().waitFor({ state: "visible", ...WAIT });
        expect(await page.getByText(approvalAiName).count(), "停在批准框/选择题上的 AI 不进这页卡片").toBe(0);

        backend.unreadable = [GROUP_A];
        await page.reload();
        await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"], [data-testid="board-empty"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
        await openAskPageFromOverview(page, IPHONE_DEVICE, press, viewAllName(0));
        expect(await page.getByText("暂无等你定的事").count(), "unreadable 不为空时不许写暂无").toBe(0);
      });
    }, { approvalCount: 2 });
  });

  it("不做的东西（延后、已处理、更改、一键全答）页面上没有这些按钮、没有空位", async () => {
    const item = makeAskItem("t1#1", { question: "核对不做的按钮", options: ["好", "不好"], recommendation: "好" });
    await withAskPageBoard([item], async ({ withPage, press }) => {
      await withPage(IPHONE_DEVICE, async (page) => {
        await openAskPageFromOverview(page, IPHONE_DEVICE, press, viewAllName(1));
        for (const forbidden of [/延后|Snooze/u, /已处理|Handled/u, /更改|Change/u, /一键全答|Answer all/u]) {
          expect(await page.getByRole("button", { name: forbidden }).count(), `不应存在按钮 ${String(forbidden)}`).toBe(0);
        }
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
  it("连点同一选项最多收下并送出一句", async () => {
    const item = makeAskItem("t1#1", { groupId: DISPATCH_GROUP, from: "t9", question: "防连点", options: ["执行", "取消"], recommendation: "执行" });
    await withAskPageBoard([item], async ({ backend, withPage, press }) => {
      await withPage(IPHONE_DEVICE, async (page) => {
        await openAskPageFromOverview(page, IPHONE_DEVICE, press, viewAllName(1));
        const btn = page.getByRole("button", { name: /执行/u }).filter({ visible: true }).first();
        await Promise.all([press(btn, IPHONE_DEVICE), press(btn, IPHONE_DEVICE)]);
        backend.advance(UNDO_SECONDS * 1_000 + 500);
        expect(backend.sentDeliveries.length, "连点最多送出一句").toBeLessThanOrEqual(1);
        const deliveredTargets = backend.sentDeliveries.map((d) => ({ entryId: d.entryId, to: d.to }));
        expect(deliveredTargets).toEqual(backend.sentDeliveries.map(() => ({ entryId: "t1#1", to: "m1:t9" })));
      });
    });
  });

  it("两台设备同时点同一张卡，总共最多送出一句", async () => {
    const item = makeAskItem("t1#1", { question: "双设备并发", options: ["选项一", "选项二"], recommendation: "选项一" });
    await withAskPageBoard([item], async ({ backend, withTwoPages, press }) => {
      await withTwoPages(IPHONE_DEVICE, async (first, second) => {
        await openAskPageFromOverview(first, IPHONE_DEVICE, press, viewAllName(1));
        await openAskPageFromOverview(second, IPHONE_DEVICE, press, viewAllName(1));
        await Promise.all([
          press(first.getByRole("button", { name: /选项一/u }).filter({ visible: true }).first(), IPHONE_DEVICE),
          press(second.getByRole("button", { name: /选项二/u }).filter({ visible: true }).first(), IPHONE_DEVICE),
        ]);
        backend.advance(UNDO_SECONDS * 1_000 + 500);
        expect(backend.sentDeliveries.length, "两台设备同时点最多送出一句").toBeLessThanOrEqual(1);
      });
    });
  });

  it("问题更新或 AI 关闭后，等着的回答一句都不送", async () => {
    const updating = makeAskItem("t1#1", { question: "旧版问题", options: ["A", "B"], recommendation: "A" });
    const closing = makeAskItem("t2#1", { from: "t2", question: "即将关闭的 AI", options: ["C", "D"], recommendation: "C" });
    await withAskPageBoard([updating, closing], async ({ backend, withPage, press }) => {
      await withPage(IPHONE_DEVICE, async (page) => {
        await openAskPageFromOverview(page, IPHONE_DEVICE, press, viewAllName(2));
        await press(page.getByRole("button", { name: /A/u }).filter({ visible: true }).first(), IPHONE_DEVICE);
        await press(page.getByRole("button", { name: /C/u }).filter({ visible: true }).first(), IPHONE_DEVICE);
        backend.supersede("t1#1", makeAskItem("t1#2", { question: "新版问题", options: ["A", "B"], recommendation: "B", version: 2 }));
        backend.aliveTerminals.delete("t2");
        backend.advance(UNDO_SECONDS * 1_000 + 500);
        expect(backend.sentDeliveries.length, "问题更新和 AI 关闭的一句都不送").toBe(0);
      });
    });
  });
});
