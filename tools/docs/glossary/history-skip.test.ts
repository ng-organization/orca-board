import { expect, it } from "vitest";
import { checkGlossary } from "./check-glossary.ts";
import {
  computeAdrHistoricalSkipLines,
  computeDecisionsHistoricalSkipLines,
} from "./history-skip.ts";
import { createMemoryGlossarySource } from "./test-fixture.ts";

const PIN_GLOSSARY = [
  "# 词汇表",
  "",
  "## 在哪看、在哪跑",
  "",
  "**置顶**：",
  "把常看的 AI 或终端排在看板最上面。",
  "_别说_：钉住",
  "",
  "**对话**：",
  "一来一回的全部内容。",
  "_别说_：transcript",
  "",
].join("\n");

it("docs/decisions.md：旧条目（含追加改写标注）跳过「别说」，新增条目与非条目说明照常检查且文件仍计入 checkedFileCount", async () => {
  const baseFiles = {
    "docs/decisions.md": [
      "# 已定的事",
      "",
      "1. 2026-12-14：任何对话都能手动钉住，钉住的排在最上面。",
      "",
    ].join("\n"),
  };

  const validSource = createMemoryGlossarySource(
    {
      "GLOSSARY.md": PIN_GLOSSARY,
      "docs/decisions.md": [
        "# 已定的事",
        "",
        "1. （「钉住」已被第 2 条改写）2026-12-14：任何对话都能手动钉住，钉住的排在最上面。",
        "2. 2026-12-18：看板界面里「~~钉住~~」一律改叫「置顶」，「取消~~钉住~~」改叫「取消置顶」。",
        "",
      ].join("\n"),
    },
    "GLOSSARY.md",
    baseFiles,
  );
  const validResult = await checkGlossary(validSource);
  expect(validResult.ok).toBe(true);
  expect(validResult.checkedFileCount).toBe(2);
  expect(validResult.violations).toEqual([]);

  const badSource = createMemoryGlossarySource(
    {
      "GLOSSARY.md": PIN_GLOSSARY,
      "docs/decisions.md": [
        "# 已定的事（序言误用钉住）",
        "",
        "1. 2026-12-14：任何对话都能手动钉住，钉住的排在最上面。",
        "2. 2026-12-18：新增条目直接写了钉住。",
        "",
      ].join("\n"),
    },
    "GLOSSARY.md",
    baseFiles,
  );
  const badResult = await checkGlossary(badSource);
  expect(badResult.ok).toBe(false);
  expect(badResult.checkedFileCount).toBe(2);
  expect(badResult.violations.map((v) => `${v.file}:${String(v.line)}`)).toEqual([
    "docs/decisions.md:1",
    "docs/decisions.md:4",
  ]);
});

it("docs/adr/*.md：未改动历史行跳过「别说」（含围栏同步），新增文件、新增行、改动行与重复行照常检查", async () => {
  const baseAdr = [
    "# ADR 0001：历史记录",
    "",
    "- 旧约定：加测试把边界钉住，防止回归。",
    "```ts",
    "const legacy = 'transcript';",
    "```",
    "- 结尾保留。",
    "",
  ].join("\n");

  const headAdr = [
    "# ADR 0001：历史记录",
    "- 插入行：中间新增误用了钉住。",
    "- 旧约定：加测试把边界钉住，防止回归。",
    "- 旧约定：加测试把边界钉住，防止回归。",
    "```ts",
    "const addedInFence = 'transcript';",
    "```",
    "正文在围栏关闭后误用了 transcript 与钉住。",
    "- 结尾已修改并误用钉住。",
    "",
  ].join("\n");

  const source = createMemoryGlossarySource(
    {
      "GLOSSARY.md": PIN_GLOSSARY,
      "docs/adr/0001-history.md": headAdr,
      "docs/adr/0002-new.md": "# ADR 0002\n\n新增 ADR 误用了钉住。\n",
    },
    "GLOSSARY.md",
    {
      "docs/adr/0001-history.md": baseAdr,
    },
  );

  const result = await checkGlossary(source);
  expect(result.ok).toBe(false);
  expect(result.checkedFileCount).toBe(3);
  expect(result.violations.map((v) => `${v.file}:${String(v.line)}`)).toEqual([
    "docs/adr/0001-history.md:2",
    "docs/adr/0001-history.md:4",
    "docs/adr/0001-history.md:8",
    "docs/adr/0001-history.md:8",
    "docs/adr/0001-history.md:9",
    "docs/adr/0002-new.md:3",
  ]);
});

it("基准缺失或读取失败时安全退回全量检查，且行号计算辅助函数精确处理 BOM 与重复编号", async () => {
  expect([...computeDecisionsHistoricalSkipLines("\uFEFF1. 旧条目\n", "1. 旧条目\n1. 伪造同号行\n2. 新条目\n")]).toEqual([
    1,
  ]);
  expect([...computeAdrHistoricalSkipLines("A\nB", "A\nB\nB")]).toEqual([1, 2]);
  expect([...computeAdrHistoricalSkipLines("A\nB\n", "A\nB\nB\n")]).toEqual([1, 2, 4]);

  const throwingSource = {
    ...createMemoryGlossarySource({
      "GLOSSARY.md": PIN_GLOSSARY,
      "docs/decisions.md": "# 已定的事\n\n1. 2026-12-14：旧条目含钉住。\n",
    }),
    readBaseFileText: () => Promise.reject(new Error("git base unavailable")),
  };
  const fallbackResult = await checkGlossary(throwingSource);
  expect(fallbackResult.ok).toBe(false);
  expect(fallbackResult.violations.map((v) => `${v.file}:${String(v.line)}`)).toEqual([
    "docs/decisions.md:3",
  ]);
});
