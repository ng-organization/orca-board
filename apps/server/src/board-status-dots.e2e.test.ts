import { expect, it } from "vitest";
import { compareDots, pictureOfDot, readSidebarRows, type DotPicture } from "./board-status-dots-measure-test-fixture.ts";
import { terminalId, withDotBoard, type BoardLocale, type DotBoard, type DotTerminal } from "./board-status-dots-test-fixture.ts";

// #386 验收标准 1、2：左栏一行右侧的状态文字换成状态彩点，读屏念得到完整状态。
// 在真浏览器里打开看板（点「空着」的 quiet-ai 打开左栏，不会顺手标看过），收起的地方都点开，再从页面外面读：
// 彩点按 `data-status-dot` 找，读屏按可读名字（accessible name）找，看得见的文字按真正画出来的文字找。
//
// 造的快照（本机 m1、一个项目 demo-repo，全是树根）：
//   t1 approve-ai  AI  blocked（要批准）→ waiting      t5 quiet-ai    AI  idle       → seen（打开左栏时点的就是它）
//   t2 broken-ai   AI  error            → error        t6 silent-ai   AI  不报状态    → unreported
//   t3 busy-ai     AI  working          → working      t7 plain-shell 普通终端       → seen
//   t4 reply-ai    AI  done、没看过      → unseen
const STATUS_TERMINALS: readonly DotTerminal[] = [
  { address: "t1", name: "approve-ai", status: "blocked" },
  { address: "t2", name: "broken-ai", status: "error" },
  { address: "t3", name: "busy-ai", status: "working" },
  { address: "t4", name: "reply-ai", status: "done" },
  { address: "t5", name: "quiet-ai", status: "idle" },
  { address: "t6", name: "silent-ai", status: "unreported" },
  { address: "t7", name: "plain-shell", status: "shell" },
];
const OPEN_BY = "quiet-ai";

const EXPECTED_DOTS: Readonly<Record<string, readonly string[]>> = {
  [terminalId("t1")]: ["waiting"],
  [terminalId("t2")]: ["error"],
  [terminalId("t3")]: ["working"],
  [terminalId("t4")]: ["unseen"],
  [terminalId("t5")]: ["seen"],
  [terminalId("t6")]: ["unreported"],
  [terminalId("t7")]: ["seen"],
};

// 整页总览里显示的状态文字（现有中英文文案）；普通终端已支持直接输入，读屏念「普通终端 / Plain terminal」，不再带「只读」。
const FULL_STATUS_TEXT: Readonly<Record<BoardLocale, Readonly<Record<string, string>>>> = {
  "zh-CN": { t1: "等你 · 要批准", t2: "出错", t3: "处理中", t4: "待查看", t5: "完成", t6: "未知", t7: "普通终端" },
  en: { t1: "Waiting · Approval", t2: "Error", t3: "Processing", t4: "To review", t5: "Done", t6: "Unknown", t7: "Plain terminal" },
};
const READ_ONLY_WORD: Readonly<Record<BoardLocale, string>> = { "zh-CN": "只读", en: "Read-only" };

// 左栏行里不该看得到的字：所有状态文字（含另两种「等你」）和「只读」。比较时不分大小写；终端名都避开了这些词。
const STATUS_WORDS: Readonly<Record<BoardLocale, readonly string[]>> = {
  "zh-CN": ["等你 · 要批准", "等你 · 要回答", "等你 · 要登录", "处理中", "待查看", "出错", "完成", "未知", "只读"],
  en: ["Waiting · Approval", "Waiting · Answer", "Waiting · Login", "Processing", "To review", "Error", "Done", "Unknown", "Read-only"],
};

const BOTH_LOCALES: readonly BoardLocale[] = ["zh-CN", "en"];

async function dotsByRow(board: DotBoard): Promise<Record<string, readonly string[]>> {
  return Object.fromEntries((await readSidebarRows(board.page)).map((row) => [row.id, row.dots]));
}

async function waitForExpectedDots(board: DotBoard, locale: BoardLocale): Promise<void> {
  await expect.poll(() => dotsByRow(board), {
    message: `${locale}：左栏每一行有且只有一个 data-status-dot，waiting 是 waiting，error 是 error，working 是 working，new_reply 是 unseen，idle/普通终端是 seen，不报状态是 unreported`,
    timeout: 5_000,
  }).toEqual(EXPECTED_DOTS);
}

it("#386 标准 1 六种彩点：中、英文下左栏每一行有且只有一个 data-status-dot、取值按状态分对；左栏行里看不到状态文字和「只读」字样", async () => {
  await withDotBoard(STATUS_TERMINALS, { locales: BOTH_LOCALES, openByName: OPEN_BY }, async (board, locale) => {
    await waitForExpectedDots(board, locale);
    const rows = await readSidebarRows(board.page);
    const statusWordsSeen = Object.fromEntries(rows.map((row) => [
      row.id,
      STATUS_WORDS[locale].filter((word) => row.visibleText.some((text) => text.toLowerCase().includes(word.toLowerCase()))),
    ]));
    const none = Object.fromEntries(Object.keys(EXPECTED_DOTS).map((id) => [id, []]));
    expect(statusWordsSeen, `${locale}：左栏每一行看得见的文字里没有状态文字和「只读」（看得见的文字：${JSON.stringify(rows.map((r) => r.visibleText))}）`).toEqual(none);
  });
});

type DotKind = "waiting" | "error" | "working" | "unseen" | "seen" | "unreported";
const KINDS: readonly DotKind[] = ["waiting", "error", "working", "unseen", "seen", "unreported"];
// 每种取一个没被选中、没被悬停的行来截图（t5 是选中的那行，不用；t7 普通终端也是 seen）。
const SAMPLE_ROW: Readonly<Record<DotKind, string>> = {
  waiting: "t1",
  error: "t2",
  working: "t3",
  unseen: "t4",
  seen: "t7",
  unreported: "t6",
};

it("#386 标准 1 六种彩点的样子两两不同；unseen 和 seen 除颜色外，填充或边框也不同（按截图比）", async () => {
  await withDotBoard(STATUS_TERMINALS, { locales: ["zh-CN"], openByName: OPEN_BY }, async (board, locale) => {
    await waitForExpectedDots(board, locale);
    const shoot = (kind: DotKind): Promise<DotPicture> => pictureOfDot(board.page, board.dot(SAMPLE_ROW[kind]));
    const pictures: Record<DotKind, DotPicture> = {
      waiting: await shoot("waiting"),
      error: await shoot("error"),
      working: await shoot("working"),
      unseen: await shoot("unseen"),
      seen: await shoot("seen"),
      unreported: await shoot("unreported"),
    };
    const sizes = Object.fromEntries(KINDS.map((kind) => [kind, `${String(pictures[kind].width)}x${String(pictures[kind].height)}`]));
    expect(KINDS.filter((kind) => pictures[kind].width === 0), `每种彩点都画出来了（${JSON.stringify(sizes)}）`).toEqual([]);

    const sameLooking: string[] = [];
    KINDS.forEach((a, i) => {
      for (const b of KINDS.slice(i + 1)) {
        const diff = compareDots(pictures[a], pictures[b]);
        if (!diff.color && !diff.fill && !diff.outline && !diff.size) sameLooking.push(`${a} 和 ${b}`);
      }
    });
    expect(sameLooking, "六种彩点两两看得出不同（颜色、填充、形状或大小）").toEqual([]);

    const unseenVsSeen = compareDots(pictures.unseen, pictures.seen);
    expect(
      { 填充或边框不同: unseenVsSeen.fill || unseenVsSeen.outline, 比较: unseenVsSeen, 大小: sizes },
      "unseen 和 seen 除颜色外，填充（中间实不实）或边框（同样大小下轮廓）也不同",
    ).toMatchObject({ 填充或边框不同: true });
  });
});

async function rowsMissingStatusInName(board: DotBoard, locale: BoardLocale): Promise<string[]> {
  const missing: string[] = [];
  for (const terminal of STATUS_TERMINALS) {
    const text = FULL_STATUS_TEXT[locale][terminal.address] ?? "";
    const row = board.row(terminal.address);
    if ((await row.count()) !== 1) {
      missing.push(`${terminal.name}：左栏没有这一行`);
      continue;
    }
    if (terminal.address === "t7") {
      const ariaName = (await row.ariaSnapshot()).split("\n")[0] ?? "";
      if (ariaName.toLowerCase().includes(READ_ONLY_WORD[locale].toLowerCase())) {
        missing.push(`${terminal.name} 不应再带「${READ_ONLY_WORD[locale]}」，读屏读到：${ariaName}`);
        continue;
      }
    }
    if ((await row.and(board.page.getByRole("treeitem", { name: text })).count()) === 1) continue;
    missing.push(`${terminal.name} 缺「${text}」，读屏读到：${(await row.ariaSnapshot()).split("\n")[0] ?? ""}`);
  }
  return missing;
}

it("#386 标准 2 读屏：中、英文各一遍，左栏每一行的可读名字里有它的完整状态文字（跟总览一样），普通终端念「普通终端 / Plain terminal」且不再带「只读」", async () => {
  await withDotBoard(STATUS_TERMINALS, { locales: BOTH_LOCALES, openByName: OPEN_BY }, async (board, locale) => {
    await expect.poll(() => rowsMissingStatusInName(board, locale), {
      message: `${locale}：每一行（treeitem）的可读名字里含完整状态文字`,
      timeout: 5_000,
    }).toEqual([]);
  });
});
