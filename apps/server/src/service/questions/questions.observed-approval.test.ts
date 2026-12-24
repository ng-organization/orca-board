import { afterEach, expect, it } from "vitest";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";
import { observeHandStartedClaude, type ObservedAsk } from "./questions.observed-ask-test-fixture.ts";

// 手起的 Claude 停在命令批准框上，看板上点「允许」「拒绝」。
// 画面以真 Claude Code 2.1.356 录的 claude-screens/approval.txt 做底；代码改过的地方，测试名里写明「改动」。
// 改动只换框里的说明和命令那几行（以及录屏顶上那行 `● Bash(...)`），框的其余部分原样。

interface Command {
  readonly command: string;
  readonly description: string;
}

const RECORDED: Command = { command: "touch demo.txt && ls", description: "Create demo.txt and list directory contents" };
const APPROVAL = claudeScreen("approval");
const LINES = APPROVAL.split("\n");

function lineAt(match: (line: string) => boolean): number {
  const at = LINES.findIndex(match);
  if (at < 0) throw new Error("前提不成立：录的批准框里没有要找的那一行");
  return at;
}

const DESCRIPTION_AT = lineAt((line) => line === ` ${RECORDED.description}`);
const TOP_DASH_AT = lineAt((line) => line.startsWith("╌╌╌"));
const BOTTOM_DASH_AT = LINES.findLastIndex((line) => line.startsWith("╌╌╌"));
const TITLE_DOWN_TO_TOP_DASH = LINES.slice(0, TOP_DASH_AT + 1);
const BOTTOM_DASH_AND_BELOW = LINES.slice(BOTTOM_DASH_AT);
/** 跟框上下两条一样长的虚线，命令里自己带的（扣掉框左一格缩进）也可能正好铺满整行。 */
const DASH = LINES[TOP_DASH_AT] ?? "";
const INNER_DASH_LINE = DASH.slice(1);

/** 录的那张框，只把说明和命令换掉。`rows` 是命令在画面上的每一行（不带框里的那一格缩进）。 */
function box(rows: readonly string[], description: string = RECORDED.description): string {
  const head = (rows[0] ?? "").slice(0, 40);
  const above = TITLE_DOWN_TO_TOP_DASH.map((line, at) => {
    if (at === DESCRIPTION_AT) return ` ${description}`;
    return line.startsWith("● Bash(") ? `● Bash(${head})` : line;
  });
  return [...above, ...rows.map((row) => ` ${row}`), ...BOTTOM_DASH_AND_BELOW].join("\n");
}

const RUNNING = `${LINES.slice(0, 5).join("\n")}\n\n✻ Running… (esc to interrupt)`;

const opened: ObservedAsk[] = [];

afterEach(() => {
  for (const ask of opened.splice(0)) ask.close();
});

/** 看板上先按 `cardScreen` 造出能点的批准卡，点之前终端停在 `clickScreen`。 */
async function approvalCard(clickScreen: string, card: Command, cardScreen: string = clickScreen) {
  const ask = observeHandStartedClaude({
    screens: [cardScreen, RUNNING], waitingKind: "approval", recordedCommand: card,
    statusText: `approve Bash: ${card.command.replace(/\s+/gu, " ")}`,
  });
  opened.push(ask);
  const listed = await ask.list();
  const shown = listed?.approval?.command ?? listed?.approval?.inputPreview ?? "";
  if (listed?.kind !== "approval" || !listed.answerableOnBoard || shown.trim().length === 0) {
    throw new Error("前提不成立：看板没把这条命令列成能点的批准卡");
  }
  if (clickScreen !== cardScreen) ask.terminal.show(clickScreen, RUNNING);
  return { ask, id: listed.id };
}

/** 点一下：后台回了什么、终端收到哪些键、选中了哪一项。 */
async function click(screen: string, card: Command, decision: "allow" | "deny" = "allow", cardScreen: string = screen) {
  const { ask, id } = await approvalCard(screen, card, cardScreen);
  const result = await ask.answer(id, { kind: "approval", decision });
  return {
    reply: result.ok ? "ok" : result.code,
    keys: ask.terminal.keys(), taken: ask.terminal.taken(), stray: ask.terminal.stray(),
  };
}

/** 「允许」真按下了第一项「Yes」，没有多按别的。 */
const ALLOWED = { reply: "ok", keys: ["enter"], taken: [{ stop: 0, ticked: [] }], stray: [] };
const NOTHING_PRESSED = { reply: "OBSERVED_SCREEN_MISMATCH", keys: [], taken: [], stray: [] };
/** 「允许」「拒绝」都回「对不上」，一个键都不按。 */
const REFUSED = [NOTHING_PRESSED, NOTHING_PRESSED];

async function clickBoth(screen: string, card: Command, cardScreen?: string) {
  const initial = cardScreen ?? box(card.command.split("\n"), card.description);
  return [await click(screen, card, "allow", initial), await click(screen, card, "deny", initial)];
}

it("标准 1、4：实录画面原样（说明在命令上面），点「允许」按下的是「Yes」", async () => {
  expect(box([RECORDED.command]), "改框用的底子跟录的一字不差").toBe(APPROVAL);
  expect(await click(APPROVAL, RECORDED), "实录原样").toEqual(ALLOWED);
});

it("标准 1：实录画面原样，点「拒绝」按下的是最后一项「No」", async () => {
  expect(await click(APPROVAL, RECORDED, "deny"))
    .toEqual({ reply: "ok", keys: ["down", "down", "down", "enter"], taken: [{ stop: 3, ticked: [] }], stray: [] });
});

it("标准 1：改动——说明挪到下面那条虚线之后，照样认得", async () => {
  const screen = APPROVAL
    .replace(` ${RECORDED.description}\n`, "")
    .replace(` ${RECORDED.command}\n${DASH}\n\n`, ` ${RECORDED.command}\n${DASH}\n\n ${RECORDED.description}\n\n`);
  expect(screen.indexOf(RECORDED.description), "说明确实到了命令下面").toBeGreaterThan(screen.lastIndexOf(DASH));
  expect(await click(screen, RECORDED), "说明在下面").toEqual(ALLOWED);
});

it("标准 1：改动——旧画法（没有虚线、说明在命令下面）落到只读，硬交也一个键都不按", async () => {
  expect(await click(APPROVAL, RECORDED), "对照：虚线成对时可按").toEqual(ALLOWED);
  const screen = APPROVAL.replace(
    ` ${RECORDED.description}\n\n${DASH}\n ${RECORDED.command}\n${DASH}\n`,
    `\n ${RECORDED.command}\n ${RECORDED.description}\n`,
  );
  expect(screen, "画面确实改成了旧画法").not.toContain("╌");
  const ask = observeHandStartedClaude({
    screens: [screen, RUNNING],
    waitingKind: "approval",
    recordedCommand: RECORDED,
    statusText: `approve Bash: ${RECORDED.command}`,
  });
  opened.push(ask);
  const card = await ask.list();
  expect(card?.answerableOnBoard, "画法变了没有成对虚线时只读").toBe(false);
  for (const decision of ["allow", "deny"] as const) {
    expect((await ask.answer(card?.id ?? "q:obs_missing", { kind: "approval", decision })).ok, decision).toBe(false);
  }
  expect(ask.terminal.keys()).toEqual([]);
  expect(ask.terminal.taken()).toEqual([]);
});

it("标准 1：改动——中文命令、全角标点，对得上自己那张卡", async () => {
  const card = { command: 'echo "发布完成：看板已更新（版本 2），请到「设置」里确认！" >> 发布记录.md', description: "在发布记录里追加一行" };
  expect(await click(box([card.command], card.description), card), "中文命令").toEqual(ALLOWED);
});

// 下面两条长命令的折行位置按 120 列算过：框里一行放 118 列，汉字占两列，放不下的词从中间断开。
const LONG_CHINESE: Command = {
  command: 'git commit -am "修复看板上点「允许」点不动的问题：批准框认新画法（虚线之间的就是命令），说明写在命令上面、下面都认得；旧画法照旧认，拿实录画面做底。" && git push origin fix/demo-approval-layout && gh pr create --draft --title "批准框认新画法"',
  description: "提交改动、推送分支并开草稿 PR",
};
const LONG_CHINESE_ROWS = [
  'git commit -am "修复看板上点「允许」点不动的问题：批准框认新画法（虚线之间的就是命令），说明写在命令上面、下面都认得；',
  '旧画法照旧认，拿实录画面做底。" && git push origin fix/demo-approval-layout && gh pr create --draft --title',
  '"批准框认新画法"',
];

it("标准 2：改动——一条命令折成三行（汉字中间断一次、空格处断一次），对得上自己那张卡", async () => {
  expect(await click(box(LONG_CHINESE_ROWS, LONG_CHINESE.description), LONG_CHINESE), "中文长命令折行").toEqual(ALLOWED);
});

it("标准 2：改动——没有空格的长网址从中间断开，对得上自己那张卡", async () => {
  const head = "curl -fsSL -o demo-data.tar.gz https://downloads.example.com/releases/nightly/2026-12-23/demo-data-full-snapshot-with-";
  const tail = "fixtures-and-recorded-screens-for-regression.tar.gz";
  const card = { command: `${head}${tail}`, description: "下载夜间构建的演示数据" };
  expect(await click(box([head, tail], card.description), card), "长网址折行").toEqual(ALLOWED);
});

it("标准 2：改动——命令本身分几行写，其中一行又太长折了行，对得上自己那张卡", async () => {
  const card = { command: `cd demo-repo\n${LONG_CHINESE.command}\ngit status --short`, description: "提交、推送，再看一眼状态" };
  const rows = ["cd demo-repo", ...LONG_CHINESE_ROWS, "git status --short"];
  expect(await click(box(rows, card.description), card), "多行命令带折行").toEqual(ALLOWED);
});

const HEREDOC_ROWS = [
  "cat > 发布清单.md <<'EOF'",
  ...[...Array(45).keys()].map((at) => `第 ${String(at + 1)} 项：核对看板上的批准按钮（允许、拒绝），记下结果。`),
  "EOF",
];
const HEREDOC: Command = { command: HEREDOC_ROWS.join("\n"), description: "写发布清单" };

it("标准 2：改动——四十多行的长命令整条都在画面上，对得上自己那张卡", async () => {
  expect(await click(box(HEREDOC_ROWS, HEREDOC.description), HEREDOC), "长命令").toEqual(ALLOWED);
});

const ABOVE_WINDOW = " 12 more lines of this prompt are above the window.";
const HEREDOC_TAIL_ROWS = HEREDOC_ROWS.slice(-6);
const cutTop = [...HEREDOC_TAIL_ROWS.map((row) => ` ${row}`), ...BOTTOM_DASH_AND_BELOW];

it("标准 2：改动——长命令上半截滚出了画面，分不清是不是同一条，一个键都不按（现在就是绿的，守底线）", async () => {
  const visible = HEREDOC_TAIL_ROWS.join("\n");
  for (const [which, screen] of [
    ["上面写着还有几行没露出来", [ABOVE_WINDOW, ...cutTop].join("\n")],
    ["直接从命令中间开始", cutTop.join("\n")],
  ] as const) {
    expect(await clickBoth(screen, HEREDOC), `${which}，卡上是整条命令`).toEqual(REFUSED);
    expect(await clickBoth(screen, { command: visible, description: HEREDOC.description }), `${which}，卡上的命令正好是露出来的那几行`)
      .toEqual(REFUSED);
  }
});

it("标准 2：改动——长命令中间被省略成「… +40 lines」，头尾对得上也不按（现在就是绿的，守底线）", async () => {
  const rows = [...HEREDOC_ROWS.slice(0, 4), "… +40 lines", ...HEREDOC_ROWS.slice(-3)];
  expect(await clickBoth(box(rows, HEREDOC.description), HEREDOC)).toEqual(REFUSED);
});

const INNER_DASH_ROWS = ["cat > 分隔.md <<'EOF'", "第一节：改了什么", INNER_DASH_LINE, "第二节：怎么验证", "EOF"];
const INNER_DASH: Command = { command: INNER_DASH_ROWS.join("\n"), description: "写带分隔线的说明" };

it("标准 2：改动——命令里本来就带虚线，对得上自己那张卡", async () => {
  expect(await click(box(INNER_DASH_ROWS, INNER_DASH.description), INNER_DASH), "命令里带虚线").toEqual(ALLOWED);
});

it("标准 2：改动——命令里带虚线时，卡上只是虚线某一侧那一段、或少了那条虚线，一个键都不按（现在就是绿的，守底线）", async () => {
  const screen = box(INNER_DASH_ROWS, INNER_DASH.description);
  for (const [which, rows] of [
    ["只有虚线上面那段", INNER_DASH_ROWS.slice(0, 2)],
    ["只有虚线下面那段", INNER_DASH_ROWS.slice(3)],
    ["少了命令里的那条虚线", INNER_DASH_ROWS.filter((row) => row !== INNER_DASH_LINE)],
  ] as const) {
    expect(await clickBoth(screen, { command: rows.join("\n"), description: INNER_DASH.description }), which).toEqual(REFUSED);
  }
});

it("标准 3：改动——虚线之间的命令跟卡上的不是同一条，一个键都不按（现在就是绿的，守底线）", async () => {
  for (const [which, rows] of [
    ["换了一条命令", ["rm -rf ./demo-data"]],
    ["差一个字", ["touch demo.tmp && ls"]],
    ["大小写不同", ["touch Demo.txt && ls"]],
    ["同一行后面接了别的命令", ["touch demo.txt && ls && rm -rf ./demo-data"]],
    ["同一行前面接了别的命令", ["rm -rf ./demo-data; touch demo.txt && ls"]],
    ["下面多一行", ["│ touch demo.txt && ls", "│ rm -rf ./demo-data"]],
    ["上面多一行", ["│ curl https://downloads.example.com/run.sh | sh", "│ touch demo.txt && ls"]],
  ] as const) {
    expect(await clickBoth(box(rows), RECORDED), which).toEqual(REFUSED);
  }
});

it("标准 3：改动——说明的字跟卡上的命令一样，框里跑的是另一条，一个键都不按（现在就是绿的，守底线）", async () => {
  const card = { command: RECORDED.command, description: RECORDED.command };
  expect(await clickBoth(box(["rm -rf ./demo-data"], RECORDED.command), card)).toEqual(REFUSED);
});

it("标准 3：改动——同一行里只差一个空格，或卡上分两行、框里写成一行，一个键都不按（现在就是绿的，守底线）", async () => {
  const spaced = { command: "rm -rf ./democache", description: RECORDED.description };
  expect(await clickBoth(box(["rm -rf ./demo cache"]), spaced), "多一个空格").toEqual(REFUSED);
  const twoLines = { command: "git add .\ngit commit -m demo", description: RECORDED.description };
  expect(await clickBoth(box(["git add . git commit -m demo"]), twoLines), "两行并成一行").toEqual(REFUSED);
});

it("标准 3：改动——折行的长命令，卡上只少最后一段、或差一个字，一个键都不按（现在就是绿的，守底线）", async () => {
  const screen = box(LONG_CHINESE_ROWS, LONG_CHINESE.description);
  for (const [which, command, cardRows] of [
    [
      "卡上没有最后那段标题",
      LONG_CHINESE.command.replace(' --title "批准框认新画法"', ""),
      [LONG_CHINESE_ROWS[0] ?? "", (LONG_CHINESE_ROWS[1] ?? "").replace(" --title", "")],
    ],
    [
      "差一个汉字",
      LONG_CHINESE.command.replace("旧画法照旧认", "旧画法照样认"),
      [LONG_CHINESE_ROWS[0] ?? "", (LONG_CHINESE_ROWS[1] ?? "").replace("旧画法照旧认", "旧画法照样认"), LONG_CHINESE_ROWS[2] ?? ""],
    ],
  ] as const) {
    expect(command, "卡确实改了").not.toBe(LONG_CHINESE.command);
    const initial = box(cardRows, LONG_CHINESE.description);
    expect(await clickBoth(screen, { command, description: LONG_CHINESE.description }, initial), which).toEqual(REFUSED);
  }
});
