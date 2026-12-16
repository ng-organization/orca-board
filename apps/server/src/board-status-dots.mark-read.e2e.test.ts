import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { terminalId, withDotBoard, type DotBoard, type DotTerminal } from "./board-status-dots-test-fixture.ts";

// #386 验收标准 3、4：「干完没看」的那一行可以只标为已查看、不打开（鼠标点彩点，键盘按空格）。
// 在真浏览器里打开看板：先点「空着」的 quiet-ai 打开左栏（它的对话开着、它是选中项，不会顺手标看过），
// `agents.markRead` 按看板发出的 `POST …/agents/<agentId>/read` 请求记，对话开着谁按对话区的标题看。
//
// 造的快照（本机 m1、一个项目 demo-repo，全是树根）：t1 等人（要批准）、t2 出错、t3 干活、
// t4 和 t8 干完没看（unseen）、t5 空着（打开左栏时点的）、t6 不报状态、t7 普通终端。
const TERMINALS: readonly DotTerminal[] = [
  { address: "t1", name: "approve-ai", status: "blocked" },
  { address: "t2", name: "broken-ai", status: "error" },
  { address: "t3", name: "busy-ai", status: "working" },
  { address: "t4", name: "reply-ai", status: "done" },
  { address: "t5", name: "quiet-ai", status: "idle" },
  { address: "t6", name: "silent-ai", status: "unreported" },
  { address: "t7", name: "plain-shell", status: "shell" },
  { address: "t8", name: "reply2-ai", status: "done" },
];
const OPEN_BY = "quiet-ai";
const OTHER_STATUS_ROWS = ["t1", "t2", "t3", "t5", "t6", "t7"] as const;
const INITIALLY_OPEN = { conversationOf: "quiet-ai", selected: [terminalId("t5")] };

interface OpenedState {
  readonly conversationOf: string | null;
  readonly selected: readonly string[];
}

/** Whose conversation is open (its title), and which left-column rows are selected. */
async function openedState(page: Page): Promise<OpenedState> {
  const view = page.getByTestId("conversation-view");
  const title = view.getByRole("heading", { level: 2 }).first();
  const conversationOf = (await view.count()) === 1 && (await title.count()) === 1 ? ((await title.textContent()) ?? "").trim() : null;
  const selected = z.array(z.string()).parse(await page.evaluate(
    `Array.from(document.querySelectorAll('aside.board-sidebar [role="treeitem"][aria-selected="true"]')).map((row) => row.getAttribute("data-terminal-id") ?? "")`,
  ));
  return { conversationOf, selected };
}

function calledNames(board: DotBoard): string[] {
  const nameOf = new Map(TERMINALS.filter((t) => t.status !== "shell").map((t) => [board.agentIdOf(t.name), t.name]));
  return board.markReadCalls().map((id) => nameOf.get(id) ?? id);
}

const dotsIn = (address: string): string =>
  `Array.from(document.querySelectorAll('aside.board-sidebar [role="treeitem"][data-terminal-id="${terminalId(address)}"] [data-status-dot]'))`;

async function dotsOf(board: DotBoard, address: string): Promise<string[]> {
  return z.array(z.string()).parse(await board.page.evaluate(`${dotsIn(address)}.map((dot) => dot.getAttribute("data-status-dot") ?? "")`));
}

it("#386 标准 3 只标看过（鼠标）：点 unseen 那一行的彩点，agents.markRead 被调一次、带的是这个 AI；对话没打开；左栏选中项没变；后台回来后这一行的彩点变 seen", async () => {
  await withDotBoard(TERMINALS, { locales: ["zh-CN"], openByName: OPEN_BY }, async (board) => {
    await expect.poll(() => dotsOf(board, "t4"), { message: "点之前 reply-ai 那一行是 unseen 彩点", timeout: 5_000 }).toEqual(["unseen"]);
    expect(await openedState(board.page), "点之前：开着 quiet-ai 的对话，选中的是它").toEqual(INITIALLY_OPEN);
    expect(calledNames(board), "点之前没调过 agents.markRead").toEqual([]);

    await board.dot("t4").click();

    await expect.poll(() => calledNames(board), { message: "agents.markRead 被调、带的是 reply-ai", timeout: 5_000 }).toEqual(["reply-ai"]);
    expect(await openedState(board.page), "对话没打开（还是 quiet-ai 的），左栏选中项没变").toEqual(INITIALLY_OPEN);
    await expect.poll(() => dotsOf(board, "t4"), { message: "后台回来后 reply-ai 那一行的彩点变 seen", timeout: 5_000 }).toEqual(["seen"]);
    expect(calledNames(board), "agents.markRead 只被调了一次").toEqual(["reply-ai"]);
    expect(await openedState(board.page), "彩点变了以后，对话和选中项仍然没变").toEqual(INITIALLY_OPEN);
  });
});

// 彩点自己或它里面的元素：有按钮的角色（读屏当按钮念），或 Tab 能停上去（tabIndex >= 0 且没禁用）。
const BUTTONISH_INSIDE = `(dots) => dots.flatMap((dot) => [dot, ...dot.querySelectorAll("*")]).flatMap((el) => {
  const found = [];
  const role = (el.getAttribute("role") ?? "").split(/\\s+/u)[0];
  const tag = el.tagName.toLowerCase();
  const inputButton = tag === "input" && ["button", "submit", "reset", "image"].includes((el.getAttribute("type") ?? "").toLowerCase());
  if (role === "button" || (role === "" && (tag === "button" || inputButton))) found.push("有按钮角色：" + el.outerHTML.slice(0, 80));
  if (el.tabIndex >= 0 && el.disabled !== true) found.push("Tab 到得了：" + el.outerHTML.slice(0, 80));
  return found;
})`;

it("#386 标准 3 别的状态的彩点不是按钮：等人、出错、干活、空着、不报状态、普通终端那几行的彩点没有按钮的角色，读屏和 Tab 都到不了", async () => {
  await withDotBoard(TERMINALS, { locales: ["zh-CN"], openByName: OPEN_BY }, async (board) => {
    const values = async (): Promise<Record<string, string[]>> =>
      Object.fromEntries(await Promise.all(OTHER_STATUS_ROWS.map(async (address) => [address, await dotsOf(board, address)] as const)));
    await expect.poll(values, { message: "这几行各有一个彩点", timeout: 5_000 })
      .toEqual({ t1: ["waiting"], t2: ["error"], t3: ["working"], t5: ["seen"], t6: ["unreported"], t7: ["seen"] });
    const buttonish: Record<string, string[]> = {};
    for (const address of OTHER_STATUS_ROWS) {
      buttonish[address] = z.array(z.string()).parse(await board.page.evaluate(`(${BUTTONISH_INSIDE})(${dotsIn(address)})`));
    }
    expect(buttonish, "别的状态的彩点不是按钮").toEqual({ t1: [], t2: [], t3: [], t5: [], t6: [], t7: [] });
  });
});

const FOCUS_STATE = `(() => {
  const rows = Array.from(document.querySelectorAll('aside.board-sidebar [role="treeitem"]'));
  const active = document.activeElement;
  const row = active === null ? null : active.closest('[role="treeitem"]');
  return { ids: rows.map((r) => r.getAttribute("data-terminal-id") ?? ""), focused: row === null ? -1 : rows.indexOf(row) };
})()`;

// 只用键盘之前的准备：把焦点放到左栏前面最后一个能 Tab 到的东西上（没有就让焦点离开），之后只按键。
const FOCUS_BEFORE_SIDEBAR = `(() => {
  const aside = document.querySelector("aside.board-sidebar");
  const before = Array.from(document.querySelectorAll("a[href], button, input, select, textarea, [tabindex]")).filter((el) =>
    el.tabIndex >= 0 && el.disabled !== true && el.getClientRects().length > 0 && !el.contains(aside) &&
    (aside.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_PRECEDING) !== 0);
  const last = before[before.length - 1];
  if (last !== undefined) last.focus();
  else if (document.activeElement !== null) document.activeElement.blur();
})()`;

const FocusStateSchema = z.object({ ids: z.array(z.string()), focused: z.number() });

async function focusState(page: Page): Promise<z.infer<typeof FocusStateSchema>> {
  return FocusStateSchema.parse(await page.evaluate(FOCUS_STATE));
}

async function tabIntoSidebar(page: Page): Promise<void> {
  await page.evaluate(FOCUS_BEFORE_SIDEBAR);
  for (let i = 0; i < 20; i += 1) {
    await page.keyboard.press("Tab");
    if ((await focusState(page)).focused >= 0) return;
  }
  throw new Error("按 Tab 进不了左栏的树");
}

/** Moves focus with ArrowUp / ArrowDown only, until the row of `address` has it. */
async function arrowTo(page: Page, address: string): Promise<void> {
  for (let i = 0; i < 30; i += 1) {
    const { ids, focused } = await focusState(page);
    const target = ids.indexOf(terminalId(address));
    if (target < 0) throw new Error(`左栏没有 ${address} 这一行`);
    if (focused < 0) throw new Error("焦点不在左栏的行上了");
    if (focused === target) return;
    await page.keyboard.press(focused < target ? "ArrowDown" : "ArrowUp");
  }
  throw new Error(`方向键移不到 ${address} 那一行`);
}

it("#386 标准 4 只标看过（键盘）：Tab 进左栏、方向键移到 unseen 那一行按空格，agents.markRead 被调一次、对话没打开；在别的状态的行上按空格不调、不打开；另一行 unseen 按 Enter 照旧打开", async () => {
  await withDotBoard(TERMINALS, { locales: ["zh-CN"], openByName: OPEN_BY }, async (board) => {
    const { page } = board;
    await expect.poll(async () => (await focusState(page)).ids.filter((id) => id !== "").length, { message: "左栏 8 行都在", timeout: 5_000 }).toBe(8);
    expect(await openedState(page), "开始时：开着 quiet-ai 的对话，选中的是它").toEqual(INITIALLY_OPEN);

    await tabIntoSidebar(page);
    for (const address of OTHER_STATUS_ROWS) {
      await arrowTo(page, address);
      await page.keyboard.press("Space");
    }
    expect(calledNames(board), "在等人、出错、干活、空着、不报状态、普通终端的行上按空格：不调 agents.markRead").toEqual([]);

    await arrowTo(page, "t4");
    await page.keyboard.press("Space");
    await expect.poll(() => calledNames(board), {
      message: "在 reply-ai（unseen）上按空格：agents.markRead 被调一次、带的是 reply-ai（之前那些空格一次都没调）",
      timeout: 5_000,
    }).toEqual(["reply-ai"]);
    expect(await openedState(page), "按了这些空格以后：对话没打开（还是 quiet-ai 的），选中项没变").toEqual(INITIALLY_OPEN);

    await arrowTo(page, "t8");
    await page.keyboard.press("Enter");
    await expect.poll(() => openedState(page), { message: "在另一行 unseen（reply2-ai）上按 Enter：照旧打开它的对话", timeout: 5_000 })
      .toEqual({ conversationOf: "reply2-ai", selected: [terminalId("t8")] });
  });
});
