import { expect, it } from "vitest";
import {
  AI_NAMES,
  ALPHA,
  BETA,
  GROUP_NAMES,
  PLAIN_NAMES,
  STANDARD_LAYERS,
  contrastOver,
  readGuideColors,
  readRawRowHeights,
  readTokensCss,
  readTreeLook,
  withLookBoard,
  type LookBlock,
  type LookRow,
} from "./board-tree-look-test-fixture.ts";

// #472 验收测试（按决定第 78 条与 #647 U10 字号更新）：第 2、3、5 条，在真实浏览器里量。
// 看板用 #461 的「标准一套」加两个最上层 AI、一个最上层普通终端、第二个项目 beta-repo 的一个 AI（见夹具开头），
// 点 opener-ai 打开左栏，收起的地方全点开，深色主题，鼠标停在右下角，再从页面外面量。
// 字号按决定第 78 条：项目名为 17px，AI 名、普通终端名、组名为 15px；行高均不小于 34px。
const PROJECT_NAME_FONT_PX = 17;
const ROW_NAME_FONT_PX = 15;
const MIN_ROW_HEIGHT_PX = 34;
const MIN_PROJECT_GAP_PX = 8;
const MIN_LINE_CONTRAST = 3;
const SUBPIXEL = 0.5;

const block = (blocks: readonly LookBlock[], project: string): LookBlock => {
  const found = blocks.find((b) => b.project === project);
  if (found === undefined) throw new Error(`left column has no project ${project} (has: ${blocks.map((b) => b.project).join(", ")})`);
  return found;
};

const rowLabel = (row: LookRow): string =>
  row.group !== null ? `组行 ${row.group}` : (row.name?.text ?? `(无名字 ${row.id ?? "?"})`);

/** 第 2 条要量的行：项目行、AI 行、普通终端行、组行（行名 → 名字字号、行高）。 */
function measuredRows(blocks: readonly LookBlock[]): Record<string, { readonly fontSize: number | null; readonly height: number }> {
  const out: Record<string, { fontSize: number | null; height: number }> = {};
  for (const b of blocks) {
    if (b.head !== null) out[`项目行 ${b.project}`] = { fontSize: b.head.name?.fontSize ?? null, height: b.head.height };
    for (const row of b.rows) {
      const text = row.name?.text ?? "";
      if (row.group !== null || AI_NAMES.has(text) || PLAIN_NAMES.has(text)) out[rowLabel(row)] = { fontSize: row.name?.fontSize ?? null, height: row.height };
    }
  }
  return out;
}

it("标准2 字号行高（决定第 78 条）：左栏项目行名字计算字号为 17px，AI 行、普通终端行、组行名字计算字号为 15px，行高都不小于 34px；相邻两个项目之间不小于 8px", async () => {
  await withLookBoard(async ({ page }) => {
    const blocks = await readTreeLook(page);
    const rows = measuredRows(blocks);
    const expectedLabels = [`项目行 ${ALPHA}`, `项目行 ${BETA}`, ...AI_NAMES, ...PLAIN_NAMES, ...GROUP_NAMES.map((g) => `组行 ${g}`)].sort();
    expect(Object.keys(rows).sort(), "要量的行都在左栏里").toEqual(expectedLabels);
    expect(Object.fromEntries(Object.entries(rows).map(([label, m]) => [label, m.fontSize])), "名字的计算字号（行名 → px）")
      .toEqual(Object.fromEntries(expectedLabels.map((label) => [label, label.startsWith("项目行 ") ? PROJECT_NAME_FONT_PX : ROW_NAME_FONT_PX])));
    expect(Object.fromEntries(Object.entries(rows).filter(([, m]) => m.height < MIN_ROW_HEIGHT_PX).map(([label, m]) => [label, m.height])),
      `行高不小于 ${String(MIN_ROW_HEIGHT_PX)}px（列出的是不够高的行和量到的 px）`).toEqual({});

    const gaps: Record<string, number> = {};
    for (let i = 0; i + 1 < blocks.length; i += 1) {
      const [upper, lower] = [blocks[i], blocks[i + 1]];
      const lowerHead = lower?.head ?? null;
      if (upper === undefined || lower === undefined || lowerHead === null) continue;
      const upperBottom = Math.max(upper.head?.bottom ?? -Infinity, ...upper.rows.map((r) => r.bottom));
      gaps[`${upper.project} → ${lower.project}`] = lowerHead.top - upperBottom;
    }
    expect(Object.keys(gaps).length, "左栏里至少有两个相邻的项目").toBeGreaterThan(0);
    expect(Object.fromEntries(Object.entries(gaps).filter(([, gap]) => gap < MIN_PROJECT_GAP_PX)),
      `相邻项目之间不小于 ${String(MIN_PROJECT_GAP_PX)}px（列出的是不够的两个项目和量到的 px；全部：${JSON.stringify(gaps)}）`).toEqual({});
  });
});

it("标准2 取值在 tokens.css 里：tokens.css 有 17px 与 15px 的字号取值；左栏各行的高度（height、min-height、line-height 等）不写死长度，只用取值表里的取值", async () => {
  const tokens = readTokensCss();
  const seventeen = [...tokens.text.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/gu)]
    .filter((m) => /^(?:17px|1\.0625rem)$/u.test((m[2] ?? "").trim())).map((m) => m[1]);
  const fifteen = [...tokens.text.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/gu)]
    .filter((m) => /^(?:15px|0\.9375rem)$/u.test((m[2] ?? "").trim())).map((m) => m[1]);
  expect(seventeen.length, "tokens.css 里有值为 17px 的取值").toBeGreaterThan(0);
  expect(fifteen.length, "tokens.css 里有值为 15px 的取值").toBeGreaterThan(0);
  await withLookBoard(async ({ page }) => {
    expect(await readRawRowHeights(page), "左栏行（及撑起行高的元素）上写死长度的高度声明（属性: 值 (选择器)）").toEqual([]);
  });
});

function nameLeft(row: LookRow): number {
  if (row.name === null) throw new Error(`row ${row.id ?? row.group ?? "?"} has no visible name`);
  return row.name.left;
}

it("标准3 按层缩进：点开项目后最上层每个 AI 行和「普通终端（N）」行的名字在项目名右侧；标准一套里第 n+1 层名字左边比第 n 层往右，每级差值相同", async () => {
  await withLookBoard(async ({ page }) => {
    const blocks = await readTreeLook(page);
    const offsets: Record<string, number> = {};
    for (const b of blocks.filter((x) => [ALPHA, BETA].includes(x.project))) {
      const projectLeft = b.head?.name?.left;
      if (projectLeft === undefined) throw new Error(`project row ${b.project} has no visible name`);
      const top = Math.min(...b.rows.map((r) => r.level ?? Infinity));
      const isToggle = (r: LookRow): boolean => r.id === null && r.group === null && r.expandable;
      for (const r of b.rows.filter((x) => x.level === top && (AI_NAMES.has(x.name?.text ?? "") || isToggle(x)))) {
        offsets[`${b.project} / ${isToggle(r) ? "普通终端（N）" : rowLabel(r)}`] = nameLeft(r) - projectLeft;
      }
    }
    expect(Object.keys(offsets).sort(), "最上层的 AI 行和「普通终端（N）」行都量到了")
      .toEqual([`${ALPHA} / agy-solo`, `${ALPHA} / liaison-q`, `${ALPHA} / opener-ai`, `${ALPHA} / 普通终端（N）`, `${BETA} / beta-ai`].sort());
    expect(Object.fromEntries(Object.entries(offsets).filter(([, dx]) => dx <= SUBPIXEL)),
      `最上层行的名字左边在项目名左边的右侧（列出的是没缩进去的行：名字左边 - 项目名左边，px；全部：${JSON.stringify(offsets)}）`).toEqual({});

    const alphaRows = block(blocks, ALPHA).rows;
    const standard = alphaRows.filter((r) => STANDARD_LAYERS[r.group ?? r.name?.text ?? ""] !== undefined);
    const q = standard.find((r) => r.name?.text === "liaison-q");
    const levels = Object.fromEntries(standard.map((r) => [r.group ?? r.name?.text ?? "", (r.level ?? 0) - (q?.level ?? 0) + 1]));
    expect(levels, "标准一套的层次照 #461（行名 → 第几层）").toEqual(STANDARD_LAYERS);
    const lefts = new Map<number, number[]>();
    for (const r of standard) lefts.set(STANDARD_LAYERS[r.group ?? r.name?.text ?? ""] ?? 0, [...(lefts.get(STANDARD_LAYERS[r.group ?? r.name?.text ?? ""] ?? 0) ?? []), nameLeft(r)]);
    const layers = [...lefts.keys()].sort((a, b) => a - b);
    const report = JSON.stringify(Object.fromEntries(layers.map((n) => [`第${String(n)}层`, lefts.get(n)])));
    const spread = layers.filter((n) => Math.max(...(lefts.get(n) ?? [])) - Math.min(...(lefts.get(n) ?? [])) > SUBPIXEL);
    expect(spread, `同一层的行名字左边对齐（列出的是没对齐的层；各层名字左边 px：${report}）`).toEqual([]);
    const steps = layers.slice(1).map((n) => (lefts.get(n)?.[0] ?? 0) - (lefts.get(n - 1)?.[0] ?? 0));
    expect(steps.filter((d) => d <= SUBPIXEL), `第 n+1 层比第 n 层往右（每级差值 px：${JSON.stringify(steps)}；各层：${report}）`).toEqual([]);
    expect(Math.max(...steps) - Math.min(...steps), `每级差值相同（每级差值 px：${JSON.stringify(steps)}）`).toBeLessThanOrEqual(SUBPIXEL);
  });
});

it("标准5 对比度：连线颜色跟左栏背景色按 WCAG 公式算出的对比度不低于 3:1（深色主题，颜色是 tokens.css 里的取值）", async () => {
  const tokens = readTokensCss();
  await withLookBoard(async ({ page }) => {
    const colors = await readGuideColors(page, tokens.names);
    const tokenOf = (css: string): readonly string[] => colors.tokens.filter((t) => t.css === css).map((t) => t.name);
    expect(colors.lines.length, "左栏里画了连线").toBeGreaterThan(0);
    expect(colors.lines.filter((l) => tokenOf(l.css).length === 0).map((l) => l.css), "连线颜色都是 tokens.css 里的取值（列出的是不是的）").toEqual([]);
    expect(tokenOf(colors.background.css).length, `左栏背景色（${colors.background.css}）是 tokens.css 里的取值`).toBeGreaterThan(0);
    const ratios = Object.fromEntries(colors.lines.map((l) => [`${tokenOf(l.css).join("/")} ${l.css}`, Math.round(contrastOver(l.rgba, colors.background.rgba) * 100) / 100]));
    expect(Object.fromEntries(Object.entries(ratios).filter(([, ratio]) => ratio < MIN_LINE_CONTRAST)),
      `连线颜色对左栏背景（${tokenOf(colors.background.css).join("/")} ${colors.background.css}）的对比度不低于 3:1（列出的是不够的颜色和算出的比值）`).toEqual({});
  });
});
