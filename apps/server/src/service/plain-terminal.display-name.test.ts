import { MAX_AGENT_NAME_LENGTH, PlainTerminalSummarySchema, type PlainTerminalSummary } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { HERDR_WHERE_LABEL, ORCA_NAME_LABEL } from "./board-helpers.ts";
import { FakeHerdrClient, createClock, startBoard } from "./board-service-agent-writes-test-fixture.ts";
import type { BoardService } from "./board-service.ts";
import { extractPlainTerminalDisplayName } from "./status-calculator.ts";

// 普通终端在看板上叫什么：`orca.name` 标签 > `title` 标签 > `where` 标签的标题部分 > 终端自己的名字 > 终端短 ID。
// 前两组直接问取名的结果；最后一组从外面看：真的看板服务收到终端和标签事件后，列表和推送里的名字。

const TITLE_LABEL = "title";
const CHINESE_NAME = "工人：统一卡住判定引擎";

type Labels = Readonly<Record<string, string>>;

function shellTerminal(labels: Labels, overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address: "t9", name: "dev-shell", parent: null, labels: { ...labels }, argv: ["zsh"],
    cwd: "/work/alpha", state: "live", created_ms: Date.parse("2026-12-20T08:00:00.000Z"),
    title: "窗口自己报的标题", turn: 0, reported: false, status: null,
    foreground: { pid: 4100, name: "zsh", argv: ["zsh"], cwd: "/work/alpha" },
    ...overrides,
  };
}

function nameOf(labels: Labels, overrides: Partial<HerdrTerminal> = {}): string {
  return extractPlainTerminalDisplayName(shellTerminal(labels, overrides));
}

const where = (value: string): Labels => ({ [HERDR_WHERE_LABEL]: value });

describe("标准1 中文标签优先展示", () => {
  it("三个标签都有时用 orca.name", () => {
    expect(nameOf({
      [ORCA_NAME_LABEL]: "我起的名", [TITLE_LABEL]: "标签标题", ...where("orca-board / 位置标题"),
    })).toBe("我起的名");
  });

  it("没有 orca.name 时用 title 标签，排在 where 前面", () => {
    expect(nameOf({ [TITLE_LABEL]: "标签标题", ...where("orca-board / 位置标题") })).toBe("标签标题");
  });

  it("只有 where 时用斜杠后的标题，排在终端自己的名字前面", () => {
    expect(nameOf(where(`orca-board / ${CHINESE_NAME}`))).toBe(CHINESE_NAME);
  });

  it("orca.name 和 title 标签整个照用，里面的「 / 」不拆", () => {
    expect(nameOf({ [ORCA_NAME_LABEL]: "orca-board / 我起的名" })).toBe("orca-board / 我起的名");
    expect(nameOf({ [TITLE_LABEL]: "orca-board / 标签标题" })).toBe("orca-board / 标签标题");
  });

  it.each([
    ["只拆第一个「空格 / 空格」，后面的斜杠照留", "orca-board / A / B", "A / B"],
    ["不带空格的斜杠不拆", "前端/后端", "前端/后端"],
    ["标题里不带空格的斜杠照留", "orca-board / 前端/后端", "前端/后端"],
    ["没有分隔就用整个值", "修复登录页", "修复登录页"],
    ["标题里有数字但不只是数字", "orca-board / 4 号机巡检", "4 号机巡检"],
  ])("where：%s（%j）", (...[, value, expected]) => {
    expect(nameOf(where(value))).toBe(expected);
  });

  it.each(["orca-board / ", "orca-board /    ", "orca-board / \t ", "orca-board / 4", "orca-board / 18", "4", " 4 "])(
    "where 分隔后面是空的或只是标签页序号时当作没设置，名字还是 dev-shell（%j）",
    (value) => {
      expect(nameOf(where(value))).toBe("dev-shell");
      expect(nameOf(where(value), { name: null }), "终端也没名字时到短 ID").toBe("t9");
    },
  );

  it("先取 where 的标题再截到长度上限，orca.name 和 title 标签也守同一个上限", () => {
    const fits = "长".repeat(MAX_AGENT_NAME_LENGTH);
    expect(nameOf(where(`orca-board / ${fits}`))).toBe(fits);
    expect(nameOf(where(`${"p".repeat(MAX_AGENT_NAME_LENGTH)} / 位置标题`))).toBe("位置标题");
    for (const labels of [where(`orca-board / ${fits}多`), { [ORCA_NAME_LABEL]: `${fits}多` }, { [TITLE_LABEL]: `${fits}多` }]) {
      expect(nameOf(labels)).toBe(fits);
    }
  });
});

describe("标准2 前后空白与控制字符清理", () => {
  it.each([
    ["orca.name", (value: string): Labels => ({ [ORCA_NAME_LABEL]: value })],
    ["title", (value: string): Labels => ({ [TITLE_LABEL]: value })],
    ["where", (value: string): Labels => where(`orca-board / ${value}`)],
  ] as const)("%s 标签去掉首尾空白和控制字符，夹在中间的控制字符也不留", (...[, labelsWith]) => {
    expect(nameOf(labelsWith(`  ${CHINESE_NAME} \t`))).toBe(CHINESE_NAME);
    expect(nameOf(labelsWith(`\u0007${CHINESE_NAME}\u001B\u0000\n`))).toBe(CHINESE_NAME);
    expect(nameOf(labelsWith("修复\u0007登录页"))).toMatch(/^修复 ?登录页$/u);
  });

  it.each(["", "   ", "\t\n", "\u0000\u0007 \u001B"])("标签值是空的或清完什么都不剩（%j）时逐级往下找", (blank) => {
    expect(nameOf({ [ORCA_NAME_LABEL]: blank, [TITLE_LABEL]: "标签标题", ...where("orca-board / 位置标题") })).toBe("标签标题");
    expect(nameOf({ [ORCA_NAME_LABEL]: blank, [TITLE_LABEL]: blank, ...where("orca-board / 位置标题") })).toBe("位置标题");
    const allBlank = { [ORCA_NAME_LABEL]: blank, [TITLE_LABEL]: blank, ...where(blank) };
    expect(nameOf(allBlank)).toBe("dev-shell");
    expect(nameOf(allBlank, { name: "   " })).toBe("t9");
  });
});

describe("标准3 没有可用标签的普通终端保持原有显示", () => {
  it.each([
    ["终端自己的名字，不用窗口标题", {}, "dev-shell"],
    ["名字去首尾空白", { name: "  dev-shell  " }, "dev-shell"],
    ["名字是纯数字也照旧", { name: "4" }, "4"],
    ["名字长得像终端地址也照旧", { name: "t13p" }, "t13p"],
    ["名字超长照旧截断", { name: "n".repeat(MAX_AGENT_NAME_LENGTH + 5) }, "n".repeat(MAX_AGENT_NAME_LENGTH)],
    ["没有名字用短 ID", { name: null }, "t9"],
    ["名字只剩空白、终端在别的机器上，短 ID 不带机器名", { address: "box2/t9", name: "   " }, "t9"],
  ] as const)("%s", (...[, overrides, expected]) => {
    expect(nameOf({}, overrides)).toBe(expected);
    expect(nameOf({ purpose: "ci-watch" }, overrides), "别的标签不参与取名").toBe(expected);
  });
});

function listedShell(board: BoardService): PlainTerminalSummary {
  const [shell, ...others] = board.listAgents({ kind: "owner" }).projects.flatMap((project) => project.terminals ?? []);
  expect(others).toEqual([]);
  return PlainTerminalSummarySchema.parse(shell);
}

async function withShellBoard(
  labels: Labels,
  run: (board: BoardService, herdr: FakeHerdrClient) => Promise<void> | void,
): Promise<void> {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const herdr = new FakeHerdrClient([], [shellTerminal(labels)]);
  const board = await startBoard({ store, herdr, clock: createClock() });
  try {
    await run(board, herdr);
  } finally {
    await board.stop();
    store.close();
  }
}

describe("标准3 看板服务给出的普通终端名字", () => {
  it.each([
    ["orca.name", { [ORCA_NAME_LABEL]: CHINESE_NAME }],
    ["where=<项目> / <中文名>", where(`orca-board / ${CHINESE_NAME}`)],
  ])("挂了 %s 的普通终端，列表里的名字是中文，窗口标题仍是另一个字段，整条过契约校验", async (...[, labels]) => {
    await withShellBoard(labels, (board) => {
      expect(listedShell(board)).toMatchObject({ id: "m1:t9", name: CHINESE_NAME, title: "窗口自己报的标题", command: "zsh" });
    });
  });

  it("没有标签的普通终端，列表里还是原来的名字", async () => {
    await withShellBoard({}, (board) => {
      expect(listedShell(board).name).toBe("dev-shell");
    });
  });

  it("标签中途改了，列表和推送里的名字都跟着变；标签全去掉后回到原来的名字", async () => {
    await withShellBoard(where("orca-board / 4"), async (board, herdr) => {
      expect(listedShell(board).name).toBe("dev-shell");
      const abort = new AbortController();
      const events = board.subscribeEvents(undefined, abort.signal);
      try {
        expect((await events.next()).value?.kind).toBe("snapshot");
        for (const [labels, expected] of [
          [where(`orca-board / ${CHINESE_NAME}`), CHINESE_NAME],
          [{ ...where(`orca-board / ${CHINESE_NAME}`), [ORCA_NAME_LABEL]: "我起的名" }, "我起的名"],
          [{}, "dev-shell"],
        ] as const) {
          await herdr.emit("labels", "t9", { labels });
          expect(listedShell(board).name).toBe(expected);
          expect((await events.next()).value).toMatchObject({ kind: "terminal_upserted", terminal: { id: "m1:t9", name: expected } });
        }
      } finally {
        abort.abort();
      }
    });
  });
});
