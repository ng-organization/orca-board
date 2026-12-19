// #767 验收预写（额度页 1/5）：登记 quota 功能域并归档样子图。
// 标准 1：功能词表含 quota（按字母序、附中文说明）。
// 标准 2：packages/contract/src/quota/ 与 apps/board/src/quota/ 下放合法源码时，目录布局检查放行、不报未登记功能目录。
// 标准 3：docs/design/quota-mockup.html 存在，含手机 390×844 主视图、左栏底行 5 入口、异常降级态与电脑宽屏视图；
//         全文件无邮箱、无本机路径、无 GLOSSARY.md「别说」的词，且没有已废弃的「Codex 本地记录」与「agy 5 小时不限」示意。
// 只读仓库内文件；布局检查用内存里的文件清单，不起子进程、不写盘、不碰仓库外文件。
// 放在 tools/testing/tools-tree/：tools/layout/ 已到每层 24 个文件的上限，跨功能的布局检查测试按规矩放这里。
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { parseGlossary, scanHtmlContent, scanMarkdownContent } from "../../docs/glossary/check-glossary.ts";
import { checkOpenedBlockLayouts } from "../../layout/block-layout-check.ts";
import { FEATURE_VOCABULARY } from "../../layout/vocabulary.ts";
import { compareCodeUnitOrder } from "../../quality/check-shared.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const MOCKUP_PATH = "docs/design/quota-mockup.html";
const HAN_RE = /\p{Script=Han}/u;

function readRepoText(relativePath: string): string {
  const absolute = resolve(REPO_ROOT, relativePath);
  return existsSync(absolute) ? readFileSync(absolute, "utf8") : "";
}

// ---------- 标准 2 用的内存文件清单 ----------

function featureFixture(feature: string): ReadonlyMap<string, string> {
  return new Map([
    ["packages/contract/src/index.ts", `export { describeWindow } from "./${feature}/${feature}-window.ts";\n`],
    [
      `packages/contract/src/${feature}/${feature}-window.ts`,
      "export function describeWindow(hours: number): string {\n  return `${String(hours)}h`;\n}\n",
    ],
    [
      `packages/contract/src/${feature}/${feature}-window.test.ts`,
      `import { expect, it } from "vitest";\nimport { describeWindow } from "./${feature}-window.ts";\n\nit("formats", () => {\n  expect(describeWindow(5)).toBe("5h");\n});\n`,
    ],
    ["apps/board/src/index.ts", "export {};\n"],
    [
      `apps/board/src/${feature}/${feature}-row.ts`,
      "export function rowLabel(name: string): string {\n  return name.trim();\n}\n",
    ],
    [
      `apps/board/src/${feature}/${feature}-row.test.ts`,
      `import { expect, it } from "vitest";\nimport { rowLabel } from "./${feature}-row.ts";\n\nit("trims", () => {\n  expect(rowLabel(" a ")).toBe("a");\n});\n`,
    ],
  ]);
}

async function layoutViolationsFor(block: string, feature: string): Promise<readonly string[]> {
  const files = featureFixture(feature);
  const sorted = [...files.keys()].filter((p) => p.startsWith(`${block}/`)).sort(compareCodeUnitOrder);
  const violations = await checkOpenedBlockLayouts(
    sorted,
    (filePath) => Promise.resolve(files.get(filePath) ?? null),
    [block],
  );
  return violations.map((v) => `${v.path}: ${v.message}`);
}

const BLOCKS = ["packages/contract", "apps/board"] as const;

// ---------- 标准 3 用的样子图读取与可见文字提取 ----------

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&", gt: ">", lt: "<", mdash: "—", middot: "·", nbsp: " ", quot: "\"", times: "×",
};

function decodeEntity(entity: string): string {
  const hex = /^&#x([0-9a-f]+);$/iu.exec(entity)?.[1];
  if (hex !== undefined) return String.fromCodePoint(Number.parseInt(hex, 16));
  const dec = /^&#(\d+);$/u.exec(entity)?.[1];
  if (dec !== undefined) return String.fromCodePoint(Number.parseInt(dec, 10));
  return NAMED_ENTITIES[entity.slice(1, -1).toLowerCase()] ?? entity;
}

function decodeEntities(text: string): string {
  return text.replace(/&(?:#x[0-9a-f]+|#\d+|[a-z]+);/giu, (entity) => decodeEntity(entity));
}

function stripComments(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/gu, " ");
}

function visibleText(html: string): string {
  const withoutNonText = stripComments(html)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, " ")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/giu, " ");
  return decodeEntities(withoutNonText.replace(/<[^>]*>/gu, " ")).replace(/\s+/gu, " ");
}

function mockupHtml(): string {
  return readRepoText(MOCKUP_PATH);
}

// 找出每个「agy」分组：从文字恰为 agy 的元素起，到下一个 AI 程序分组标题或本屏结束为止。
function agyGroupChunks(html: string): readonly string[] {
  const source = stripComments(html);
  const starts = [...source.matchAll(/>\s*agy\s*</giu)].map((m) => m.index);
  const nextHeading = />\s*(?:Claude Code|Codex|Gemini(?: CLI)?|Cursor)\s*<|<\/section>/giu;
  return starts.map((start) => {
    nextHeading.lastIndex = start + 1;
    const end = nextHeading.exec(source)?.index ?? source.length;
    return visibleText(source.slice(start, end));
  });
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/gu;
const LOCAL_PATH_RE = /\/Users\/|\/home\/[A-Za-z0-9._-]|\/private\/(?:var|tmp|etc)\/|\/var\/folders\/|\/Volumes\/|file:\/\/|\b[A-Za-z]:\\(?:Users|Documents)/gu;

// ---------- 标准 1 ----------

it("标准 1：FEATURE_VOCABULARY 含 quota 条目，且附中文说明", () => {
  const entry = FEATURE_VOCABULARY.find((item) => item.name === "quota");
  expect(entry, "功能词表里没有 quota").toBeDefined();
  expect(HAN_RE.test(entry?.description ?? ""), `quota 的说明不是中文：${entry?.description ?? "（缺）"}`).toBe(true);
});

it("标准 1：FEATURE_VOCABULARY 整表按名字字母序排列（quota 插在正确位置）", () => {
  const names = FEATURE_VOCABULARY.map((item) => item.name);
  expect(names).toContain("quota");
  expect(names).toEqual([...names].sort(compareCodeUnitOrder));
});

// ---------- 标准 2 ----------

it.each(BLOCKS)("标准 2：%s/src/quota/ 下放合法源码与紧邻测试时，目录布局检查放行、不报未登记功能目录", async (block) => {
  const violations = await layoutViolationsFor(block, "quota");
  expect(violations).toEqual([]);
});

it.each(BLOCKS)("标准 2（对照）：同样形状的文件放在已登记功能 agents/ 下，%s 布局检查也放行——夹具本身合法", async (block) => {
  expect(await layoutViolationsFor(block, "agents")).toEqual([]);
});

it.each(BLOCKS)("标准 2（守卫未放宽）：未登记的 quotas/ 放进 %s/src/ 仍被拦下并指出未登记功能目录", async (block) => {
  const violations = await layoutViolationsFor(block, "quotas");
  expect(violations.some((line) => line.startsWith(`${block}/src/quotas: `) && line.includes("不在功能词表中"))).toBe(true);
});

// ---------- 标准 3：存在与四块视图 ----------

it(`标准 3：${MOCKUP_PATH} 存在且是 HTML 页面`, () => {
  expect(existsSync(resolve(REPO_ROOT, MOCKUP_PATH)), `${MOCKUP_PATH} 不存在`).toBe(true);
  expect(/<html[\s>]/iu.test(mockupHtml())).toBe(true);
});

it("标准 3：样子图含手机 390×844 主视图", () => {
  const html = mockupHtml();
  const text = visibleText(html);
  const labelled = /390\s*[×xX*]\s*844/u.test(text);
  const sized = /width\s*:\s*390px/u.test(html) && /height\s*:\s*844px/u.test(html);
  expect(labelled || sized, "没找到 390×844 的手机画框或标注").toBe(true);
  expect(text).toContain("手机");
});

it("标准 3：样子图含左栏底行 5 个入口（设备、工单、CI、额度、中/EN）实排成一行", () => {
  const text = visibleText(mockupHtml());
  expect(text).toMatch(/设备 工单 CI 额度 (?:中 ?\/ ?EN|EN|中)(?: |$)/u);
});

it("标准 3：样子图含异常降级态", () => {
  expect(visibleText(mockupHtml())).toContain("降级");
});

it("标准 3：样子图含电脑宽屏视图", () => {
  const text = visibleText(mockupHtml());
  expect(text).toContain("电脑");
  expect(text).toContain("宽屏");
});

// ---------- 标准 3：不含邮箱、本机路径、别说的词 ----------

it("标准 3：全文件不含任何邮箱形态的字符串", () => {
  const html = mockupHtml();
  expect(html.length).toBeGreaterThan(0);
  expect(html.match(EMAIL_RE) ?? []).toEqual([]);
});

it("标准 3：全文件不含本机路径（/Users/、/home/、/var/folders/、file:// 等）", () => {
  const html = mockupHtml();
  expect(html.length).toBeGreaterThan(0);
  expect(html.match(LOCAL_PATH_RE) ?? []).toEqual([]);
});

it("标准 3：全文件不含 GLOSSARY.md「别说」的词（看板页面扫法与整篇逐字扫法都不命中）", () => {
  const html = mockupHtml();
  expect(html.length).toBeGreaterThan(0);
  const glossary = parseGlossary("GLOSSARY.md", readRepoText("GLOSSARY.md"));
  expect(glossary.avoidTerms.length).toBeGreaterThan(0);
  expect(scanHtmlContent(MOCKUP_PATH, html, glossary).map((v) => v.message)).toEqual([]);
  // 整篇逐字扫：把注释标记换成等长空格，让注释里的文字也参与扫描（行列号不变）。
  const wholeFile = html.replaceAll("<!--", "    ").replaceAll("-->", "   ");
  expect(scanMarkdownContent(MOCKUP_PATH, wholeFile, glossary).map((v) => `${String(v.line)}: ${v.message}`)).toEqual([]);
});

// ---------- 标准 3：已废弃示意 ----------

it("标准 3：不含已废弃的「Codex 本地记录」示意", () => {
  const html = mockupHtml();
  expect(html.length).toBeGreaterThan(0);
  expect(html).not.toContain("本地记录");
});

it("标准 3：agy 分组不写「不限」，缺 5 小时窗口显示「—」", () => {
  const chunks = agyGroupChunks(mockupHtml());
  expect(chunks.length, "样子图里没有 agy 分组").toBeGreaterThan(0);
  for (const chunk of chunks) {
    expect(chunk, "agy 分组里出现了「不限」").not.toContain("不限");
  }
  expect(chunks.some((chunk) => chunk.includes("—")), "agy 分组里没有用「—」表示未上报的 5 小时窗口").toBe(true);
});
