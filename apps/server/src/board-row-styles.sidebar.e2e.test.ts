import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { setSidebarWidth } from "./board-status-dots-measure-test-fixture.ts";
import { readSidebarLook, readSidebarProjectFrames, readTokens, type RowLook } from "./board-row-styles-measure-test-fixture.ts";
import { lineCrossings } from "./board-row-styles-pixels-test-fixture.ts";
import { LOCAL_PROJECT, withRowStylesBoard } from "./board-row-styles-test-fixture.ts";

// #399 验收标准 1、2、3（按决定第 81 条与 #647 U10 项目卡口径更新）：
// - 一个项目一块无描边浅底色卡（`--color-bg-subtle`、`--radius-xl`、边框宽 0px），块里不套框（内层容器 0px 描边、0px 圆角、透明背景）；
// - 同一项目内每行无上下分割线（0px 边框），未悬停/未选中的普通终端行与折叠行透出项目卡底色；树竖线连续（断开 <= 1px）；
// - 悬停与选中行加浅底色且圆角等于 `--radius-lg`，无描边；无第二行活动说明的 deep-ai 单行高度不超过 44px。
const OPEN_BY = "quiet-ai";
const MIN_LINE_CROSSINGS = 4;
const MAX_ROW_HEIGHT_PX = 44;

const radiusOk = (radii: readonly number[] | null, want: number): boolean =>
  radii !== null && radii.length === 4 && radii.every((r) => Math.abs(r - want) < 0.01);

it("#399 标准 1（决定第 81 条）左栏无描边项目卡且卡里不套框：每个项目块用 --color-bg-subtle 与 --radius-xl、边框宽 0，内层容器无边框无圆角无嵌套底色", async () => {
  await withRowStylesBoard({ locales: ["zh-CN"] }, async (board) => {
    await board.open(OPEN_BY);
    const { radiusXl, subtle } = await readTokens(board.page);
    const frames = await readSidebarProjectFrames(board.page);
    expect(frames.map((f) => f.project).sort(), "左栏里三个项目都在（各带 data-project-name）").toEqual([LOCAL_PROJECT, "remote-repo", "其他"]);
    expect(
      Object.fromEntries(frames.map((f) => [f.project, { bgOk: f.cardBg === subtle, radiusOk: radiusOk(f.cardRadii, radiusXl), problems: f.problems }])),
      "每个项目卡都是无描边浅底色块（--color-bg-subtle + --radius-xl）且内部不套框",
    ).toEqual(Object.fromEntries(frames.map((f) => [f.project, { bgOk: true, radiusOk: true, problems: [] }])));
  });
});

it("#399 标准 2 左栏无横线：同一项目里每一行（AI 行、普通终端行、折叠行）上下边框宽 0；普通终端的折叠行和行背景透出项目卡底色", async () => {
  await withRowStylesBoard({ locales: ["zh-CN"] }, async (board) => {
    await board.open(OPEN_BY);
    const { subtle } = await readTokens(board.page);
    const look = await readSidebarLook(board.page);
    const lines = Object.fromEntries(look.rows.filter((r) => r.lines.length > 0).map((r) => [`${r.project ?? "?"} / ${r.name}`, r.lines]));
    expect(lines, "左栏没有一行带上边框或下边框（列出的是带横线的行和量到的边框）").toEqual({});

    const plainRows = look.rows.filter((r) => r.isToggle || ["child-shell", "root-shell", "offline-shell"].includes(r.name));
    expect(plainRows.filter((r) => r.isToggle).length, "三个普通终端折叠行都在左栏里").toBe(3);
    const offBackground = Object.fromEntries(plainRows.filter((r) => r.background !== subtle).map((r) => [`${r.project ?? "?"} / ${r.name}`, r.background]));
    expect(offBackground, `普通终端的折叠行和行背景与项目卡底（${subtle}）相同（列出的是不同的行和它的背景）`).toEqual({});
  });
});

async function crossingsOf(page: Page, rows: readonly RowLook[]): Promise<{ pairs: number; gaps: Record<string, number> }> {
  let pairs = 0;
  const gaps: Record<string, number> = {};
  for (let i = 0; i + 1 < rows.length; i += 1) {
    const [upper, lower] = [rows[i], rows[i + 1]];
    if (upper === undefined || lower === undefined || upper.project !== lower.project || upper.selected || lower.selected) continue;
    const crossings = await lineCrossings(page, upper, lower);
    if (crossings.length > 0) pairs += 1;
    for (const c of crossings) gaps[`${upper.name} → ${lower.name} @x=${String(c.x)}`] = c.gapPx;
  }
  return { pairs, gaps };
}

it("#399 标准 2 树线连续：上一行的树竖线下端和下一行的树竖线上端相差不超过 1px（按截图量）", async () => {
  await withRowStylesBoard({ locales: ["zh-CN"] }, async (board) => {
    await board.open(OPEN_BY);
    const look = await readSidebarLook(board.page);
    const { pairs, gaps } = await crossingsOf(board.page, look.rows.filter((r) => r.project === LOCAL_PROJECT));
    expect(pairs, `demo-repo 里树竖线从上一行穿到下一行的相邻两行至少 ${String(MIN_LINE_CROSSINGS)} 处（量到：${JSON.stringify(gaps)}）`).toBeGreaterThanOrEqual(MIN_LINE_CROSSINGS);
    const broken = Object.fromEntries(Object.entries(gaps).filter(([, gap]) => gap > 1));
    expect(broken, "每条穿过上一行的树竖线接到下一行时断开不超过 1px（列出的是断开的像素数）").toEqual({});
  });
});

it("#399 标准 3（决定第 81 条）悬停和选中：左栏 AI 行、普通终端行、折叠行悬停时有底色且圆角等于 --radius-lg；选中的 AI 行和普通终端行有底色、圆角等于 --radius-lg，跟普通行底色不同", async () => {
  await withRowStylesBoard({ locales: ["zh-CN"] }, async (board) => {
    await board.open(OPEN_BY);
    const { page } = board;
    const { radiusLg } = await readTokens(page);
    const rowNamed = async (name: string): Promise<RowLook | undefined> => (await readSidebarLook(page)).rows.find((r) => r.name === name);
    const before = await readSidebarLook(page);
    const resting = before.rows.find((r) => r.name === "silent-ai");
    const restingToggle = before.rows.find((r) => r.isToggle && r.level === 1 && r.project === LOCAL_PROJECT);

    for (const target of [before.rows.find((r) => r.name === "broken-ai"), before.rows.find((r) => r.name === "root-shell"), restingToggle]) {
      expect(target, "要悬停的行在左栏里").toBeDefined();
      if (target === undefined) continue;
      await page.mouse.move(target.left + target.width / 2, target.top + target.height / 2);
      await expect.poll(async () => {
        const now = (await readSidebarLook(page)).rows.find((r) => r.top === target.top);
        return { 悬停后底色变了: now !== undefined && now.background !== target.background, 圆角等于radiusLg: radiusOk(now?.backgroundRadii ?? null, radiusLg), 量到: now };
      }, { message: `悬停「${target.name}」：有底色（跟悬停前 ${target.background} 不同），画底色的元素四角圆角都等于 --radius-lg（${String(radiusLg)}px）`, timeout: 2_000 })
        .toMatchObject({ 悬停后底色变了: true, 圆角等于radiusLg: true });
      await board.parkMouse();
    }

    const selectedAi = await rowNamed(OPEN_BY);
    expect({ 选中: selectedAi?.selected, 圆角等于radiusLg: radiusOk(selectedAi?.backgroundRadii ?? null, radiusLg), 底色跟普通行不同: selectedAi?.background !== resting?.background, 选中行: selectedAi, 普通行: resting },
      `选中的 AI 行 ${OPEN_BY}：有底色，四角圆角等于 --radius-lg（${String(radiusLg)}px），底色跟普通行 silent-ai 不同`).toMatchObject({ 选中: true, 圆角等于radiusLg: true, 底色跟普通行不同: true });

    await board.open("root-shell");
    await expect.poll(async () => {
      const row = await rowNamed("root-shell");
      return { 选中: row?.selected, 圆角等于radiusLg: radiusOk(row?.backgroundRadii ?? null, radiusLg), 底色跟普通行不同: row?.background !== resting?.background, 选中行: row };
    }, { message: `选中的普通终端行 root-shell：有底色，四角圆角等于 --radius-lg（${String(radiusLg)}px），底色跟普通行不同`, timeout: 3_000 })
      .toMatchObject({ 选中: true, 圆角等于radiusLg: true, 底色跟普通行不同: true });
  });
});

it("#399 标准 3 行高单行：左栏 300px、360px 宽时，无第二行活动说明的第 3 层行（deep-ai）保持单行高度（不超过 44px）", async () => {
  await withRowStylesBoard({ locales: ["zh-CN"] }, async (board) => {
    await board.open(OPEN_BY);
    const heights: Record<string, unknown> = {};
    for (const width of [300, 360]) {
      await setSidebarWidth(board.page, width);
      const deep = (await readSidebarLook(board.page)).rows.find((r) => r.name === "deep-ai");
      heights[`${String(width)}px`] = { 层级: deep?.level, 不超过44px: deep !== undefined && deep.height <= MAX_ROW_HEIGHT_PX, 行高: deep?.height };
    }
    expect(heights, "两种宽度下 deep-ai 都在第 3 层、单行高度不超过 44px").toMatchObject({
      "300px": { 层级: 3, 不超过44px: true },
      "360px": { 层级: 3, 不超过44px: true },
    });
  });
});
