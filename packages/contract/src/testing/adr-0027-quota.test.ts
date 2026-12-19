import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// #768 验收测试（额度页 2/5：落定 ADR 0027；功能工单 #738，照决定第 95 条②）。
// 只看外面看得到的：docs/adr/0027-quota-page-and-data-sources.md 的正文，对照 GLOSSARY.md 与 docs/decisions.md。
// 第 1 条的 `pnpm run check:adr`、`pnpm run check:glossary` 与第 4 条的 `pnpm run check` 判单时直接跑；
// 这里只把它们落在这页 ADR 上的要求（标题、编号连续、「别说」词、过渡做法记号格式）写成离线可跑的断言。
// 第 3 条「真实用量数字」无法分辨真假，按「百分比只写阈值、不写实测统计、示例用量字段只写阈值或占位」判。

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const ADR_DIR = resolve(REPO_ROOT, "docs/adr");
const ADR_FILE = "0027-quota-page-and-data-sources.md";
const GLOSSARY_PATH = resolve(REPO_ROOT, "GLOSSARY.md");
const DECISIONS_PATH = resolve(REPO_ROOT, "docs/decisions.md");
const CONSIDERED_TITLE = "考虑过的做法";
const FENCE_LINE = /^\s*(?:```|~~~)/u;
const HEADING_LINE = /^(#{1,6})\s+(.*?)\s*#*\s*$/u;
const THRESHOLD_VALUES: ReadonlySet<string> = new Set(["0", "70", "80", "90", "100"]);
const MARKER_KEYWORD = ["STOP", "GAP"].join("");

type Pattern = string | RegExp;

interface Topic {
  readonly label: string;
  readonly patterns: readonly Pattern[];
}

interface Heading {
  readonly index: number;
  readonly level: number;
  readonly title: string;
  readonly raw: string;
}

interface GlossaryWords {
  readonly formal: readonly string[];
  readonly avoid: readonly string[];
}

async function readAdr(): Promise<string> {
  return readFile(resolve(ADR_DIR, ADR_FILE), "utf8");
}

function missingPatterns(text: string, patterns: readonly Pattern[]): readonly string[] {
  return patterns
    .filter((pattern) => (typeof pattern === "string" ? !text.includes(pattern) : !pattern.test(text)))
    .map(String);
}

/** 围栏代码以外的 Markdown 标题。 */
function headingsOf(lines: readonly string[]): readonly Heading[] {
  const found: Heading[] = [];
  let inFence = false;
  lines.forEach((raw, index) => {
    if (FENCE_LINE.test(raw)) {
      inFence = !inFence;
      return;
    }
    const match = inFence ? null : HEADING_LINE.exec(raw);
    if (match !== null) found.push({ index, level: (match[1] ?? "").length, title: match[2] ?? "", raw });
  });
  return found;
}

/** 二级标题 `## 考虑过的做法` 下到下一个一、二级标题为止的文字（含其下的三级小节）。 */
function consideredSection(text: string): string {
  const lines = text.split(/\r?\n/u);
  const headings = headingsOf(lines);
  const start = headings.find((item) => item.level === 2 && item.title === CONSIDERED_TITLE);
  if (start === undefined) return "";
  const end = headings.find((item) => item.index > start.index && item.level <= 2);
  return lines.slice(start.index + 1, end?.index ?? lines.length).join("\n");
}

function adrNumbers(names: readonly string[]): readonly number[] {
  return names
    .flatMap((name) => {
      const digits = /^(\d{4})-.+\.md$/u.exec(name)?.[1];
      return digits === undefined ? [] : [Number(digits)];
    })
    .sort((left, right) => left - right);
}

function glossaryWords(raw: string): GlossaryWords {
  const formal = [...raw.matchAll(/^\*\*([^*\r\n]+)\*\*：/gmu)].map((match) => match[1] ?? "");
  const avoid = [...raw.matchAll(/^_别说_：(.+)$/gmu)]
    .flatMap((match) => (match[1] ?? "").split(/[、，,]/u))
    .map((word) => word.trim())
    .filter((word) => word.length > 0);
  return { formal, avoid };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function withoutFencedCode(text: string): string {
  let inFence = false;
  return text
    .split(/\r?\n/u)
    .filter((line) => {
      if (FENCE_LINE.test(line)) {
        inFence = !inFence;
        return false;
      }
      return !inFence;
    })
    .join("\n");
}

/** 「别说」词命中：去掉 HTML 注释与 `~~词~~` 点名；中文词先遮住不被它包含的正式词再找，纯英文词只在代码以外按独立词元找。 */
function avoidHits(text: string, words: GlossaryWords): readonly string[] {
  const visible = text.replace(/<!--[\s\S]*?-->/gu, " ").replace(/~~[^~\r\n]+~~/gu, " ");
  const prose = withoutFencedCode(visible).replace(/`[^`\r\n]*`/gu, " ");
  return words.avoid.filter((word) => {
    if (/^[A-Za-z0-9_-]+$/u.test(word)) {
      return new RegExp(`(?<![A-Za-z0-9_./-])${escapeRegExp(word)}(?![A-Za-z0-9_/-])`, "iu").test(prose);
    }
    const masked = words.formal
      .filter((term) => !word.includes(term))
      .reduce((acc, term) => acc.replaceAll(term, " "), visible);
    return masked.includes(word);
  });
}

function allMatches(text: string, pattern: RegExp): readonly RegExpMatchArray[] {
  return [...text.matchAll(pattern)];
}

/** 用量数字：非阈值的百分比、「N 个号」式实测统计、带非阈值数字的用量字段。 */
function usageNumberHits(text: string): readonly string[] {
  const percents = allMatches(text, /(\d+(?:\.\d+)?)\s*[%％]/gu).filter((match) => !THRESHOLD_VALUES.has(match[1] ?? ""));
  const accountCounts = allMatches(text, /\d+\s*个账?号/gu);
  const fields = allMatches(
    text,
    /\b(?:used|remaining|utilization|percent)\w*["'`]?\s*[:=]\s*(\d+(?:\.\d+)?)/giu,
  ).filter((match) => !THRESHOLD_VALUES.has(match[1] ?? ""));
  return [...percents, ...accountCounts, ...fields].map((match) => match[0]);
}

const MACHINE_ABSOLUTE_PATH =
  /(?<![\w.~:/-])(?:\/(?:Users|home|private|Volumes|root)\/|\/var\/folders\/|\/opt\/homebrew\/|\/usr\/local\/|[A-Za-z]:\\)/u;
/** `~/`、`$HOME/` 开头的路径只许写 orca-board 自己的配置目录 `~/.config/orca-board/`。 */
const HOME_RELATIVE_PATH = /(?<![\w.~/-])(?:~|\$\{?HOME\}?)\/(?!\.config\/orca-board\/)\S*/gu;
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[A-Za-z]{2,}/gu;

const CONSIDERED_TOPICS: readonly Topic[] = [
  { label: "数据源退路（没配命令时读钥匙串、私有接口或本地日志，还是一律「查不到」）", patterns: ["退路", /钥匙串|私有接口/u, "日志", "查不到"] },
  { label: "缺失窗口语义（缺 gemini-5h / fiveHour 时写「不限」还是 —）", patterns: ["gemini-5h", "fiveHour", "不限", "—"] },
  { label: "账号短名来源（读工具 alias，还是只用编号与 orca-board 自己的短名表）", patterns: ["短名", "alias", "编号"] },
  { label: "第三方模型池展示（3p 额度怎么摆，守一个号一行）", patterns: ["第三方模型", "3p", /一个号一行|一号一行|一个账号一行/u] },
  { label: "目录归属与刷新策略", patterns: ["目录归属", "刷新", "缓存", "轮询"] },
];

const CORE_DECISIONS: readonly Topic[] = [
  {
    label: "配置驱动的 [providers.<provider>].quota_command 与 [quota] 运行参数（默认缓存 180 秒、刷新冷却 30 秒、超时 30 秒）",
    patterns: ["[providers.", "quota_command", "[quota]", /180\s*秒/u, "冷却", /30\s*秒/u, "超时"],
  },
  {
    label: "公开标准 JSON 输出协议 orcaQuotaSchemaVersion: 1",
    patterns: [/orcaQuotaSchemaVersion["'`]?\s*[:=]\s*1\b/u, /公开|开放/u, "标准", "JSON"],
  },
  {
    label: "内置兼容 agy-swap list --json：缺 gemini-5h 标 not_reported、显示 —",
    patterns: ["agy-swap list --json", "gemini-5h", "not_reported", "—"],
  },
  {
    label: "内置兼容 cswap list --json：仅非 header 来源缺 fiveHour 标 unlimited；限流按 usageStatus \"unavailable\" + usageError + usageRetryAt 映射，不把 lastGoodUsage 当现值",
    patterns: ["cswap list --json", "fiveHour", "unlimited", /header/iu, "usageStatus", "\"unavailable\"", "usageError", "usageRetryAt", "lastGoodUsage"],
  },
  {
    label: "未配置命令一律显示「查不到」并给配置提示，不读本地日志、不读系统钥匙串直连私有接口",
    patterns: [/未配置|没配/u, "查不到", /提示|指引/u, /不读[^。\n]{0,12}日志/u, /不读[^。\n]{0,12}钥匙串/u, "私有接口"],
  },
  {
    label: "丢弃工具 alias 与 email，短名复用 ADR 0026 按机器 id 映射的 [accounts.<machineId>.<provider>] 表，账号键只用编号",
    patterns: ["丢弃", "alias", "email", "ADR 0026", /\[accounts\.[^\]\s]+\.[^\]\s]+\]/u, /机器\s*`?id`?/u, /(?:只|仅)(?:使?用)?(?:账号)?编号/u],
  },
  {
    label: "为 #737 预留三级认号法（orca.account 查短名表得编号 → runningInstances 进程树匹配 → 认不出返回空显示 —，不拿全局 active 猜）及按在用模型挑格子",
    patterns: ["#737", "三级", "orca.account", "runningInstances", "进程树", "active", /不拿|不猜/u, /在用(?:的)?模型|正在使用的模型/u],
  },
  {
    label: "交办人本机 ~/.config/orca-board/config.toml 由换新在用看板的人升级时新建并核对真数据（照决定第 65 条②④），仓库示例只用假编号假短名",
    patterns: ["~/.config/orca-board/config.toml", "换新在用看板的人", "升级", "新建", "核对", /第\s*65\s*条/u, "假编号", "假短名"],
  },
  {
    label: "写了外部开源参考出处（GitHub 链接）",
    patterns: [/https:\/\/github\.com\/[\w.-]+\/[\w.-]+/u],
  },
];

describe("#768-1 docs/adr/0027-quota-page-and-data-sources.md 存在，满足 check:adr 与 check:glossary 落在这页上的要求", () => {
  it("#768-1 ADR 0027 文件存在，第 1 行是非空的「# 标题」，开头没有 BOM", async () => {
    expect(await readdir(ADR_DIR), "docs/adr 下有 0027-quota-page-and-data-sources.md").toContain(ADR_FILE);
    const text = await readAdr();
    expect(text.startsWith("﻿"), "文件开头不带 BOM").toBe(false);
    expect(text.split(/\r?\n/u)[0] ?? "", "第 1 行是 # 标题").toMatch(/^# +\S/u);
  });

  it("#768-1 docs/adr 编号从 0001 起连续不重号，0027 只有这一页（check:adr 的编号要求；ADR 0026 须先合入）", async () => {
    const names = await readdir(ADR_DIR);
    const numbers = adrNumbers(names);
    expect(numbers, "编号从 0001 起连续、不重号").toEqual([...numbers.keys()].map((index) => index + 1));
    expect(names.filter((name) => name.startsWith("0027-")), "0027 开头的 ADR").toEqual([ADR_FILE]);
  });

  it("#768-1 #768-3 ADR 0027 不含 GLOSSARY.md 的「别说」词（check:glossary 对新增 ADR 每行照查）", async () => {
    const words = glossaryWords(await readFile(GLOSSARY_PATH, "utf8"));
    expect(words.avoid.length, "GLOSSARY.md 读到了「别说」词").toBeGreaterThan(0);
    expect(avoidHits(await readAdr(), words), "ADR 0027 里出现的「别说」词").toEqual([]);
  });
});

describe("#768-2 有「## 考虑过的做法」，覆盖五组对比", () => {
  it("#768-2 ADR 0027 有且只有一个顶格二级标题「## 考虑过的做法」，且这一节有内容", async () => {
    const text = await readAdr();
    const matches = headingsOf(text.split(/\r?\n/u)).filter((item) => item.title === CONSIDERED_TITLE);
    expect(matches.map((item) => item.raw), "「考虑过的做法」标题").toEqual([`## ${CONSIDERED_TITLE}`]);
    expect(consideredSection(text).replace(/\s+/gu, "").length, "「考虑过的做法」一节的字数").toBeGreaterThan(0);
  });

  it.each(CONSIDERED_TOPICS)("#768-2 「考虑过的做法」覆盖对比：$label", async ({ patterns }) => {
    expect(missingPatterns(consideredSection(await readAdr()), patterns), "「考虑过的做法」里缺的内容").toEqual([]);
  });
});

describe("#768-3 不含邮箱、本机路径、真实用量数字与禁用词，依据只写已入仓的决定条号", () => {
  it("#768-3 ADR 0027 不含邮箱", async () => {
    expect(allMatches(await readAdr(), EMAIL).map((match) => match[0]), "ADR 0027 里的邮箱").toEqual([]);
  });

  it("#768-3 ADR 0027 不含本机路径（家目录与系统目录绝对路径；~/ 下只许写 orca-board 自己的 ~/.config/orca-board/）", async () => {
    const text = await readAdr();
    expect(MACHINE_ABSOLUTE_PATH.exec(text)?.[0] ?? null, "本机绝对路径").toBeNull();
    expect(allMatches(text, HOME_RELATIVE_PATH).map((match) => match[0]), "~/ 下 orca-board 配置目录以外的路径").toEqual([]);
  });

  it("#768-3 ADR 0027 不含真实用量数字（百分比只写 0/70/80/90/100 阈值，不写「N 个号」式实测统计，示例用量字段只写阈值或占位）", async () => {
    expect(usageNumberHits(await readAdr()), "ADR 0027 里的用量数字").toEqual([]);
  });

  it("#768-3 ADR 0027 依据写了第 95 条，引用的「第 N 条」都已在 docs/decisions.md 入仓（不引未入仓的第 98 条）", async () => {
    const recorded = new Set(
      allMatches(await readFile(DECISIONS_PATH, "utf8"), /^(\d+)\.\s/gmu).map((match) => Number(match[1])),
    );
    expect(recorded.size, "docs/decisions.md 读到了条目").toBeGreaterThan(0);
    const cited = allMatches(await readAdr(), /第\s*(\d+)\s*条/gu).map((match) => Number(match[1]));
    expect(cited, "ADR 0027 引用了第 95 条").toContain(95);
    expect([...new Set(cited.filter((number) => !recorded.has(number)))], "未入仓的决定条号").toEqual([]);
  });
});

describe("#768-4 pnpm run check 全绿（判单时直接跑；这里只断言这页 ADR 不会让 check:stopgap 失败）", () => {
  it("#768-4 ADR 0027 里出现的过渡做法记号都紧跟 (#正整数)，不会触发 check:stopgap 的格式错误", async () => {
    const markers = allMatches(await readAdr(), new RegExp(`(?<![A-Za-z])${MARKER_KEYWORD}(?![A-Za-z])(\\(#[1-9]\\d*\\))?`, "giu"));
    expect(markers.filter((match) => match[1] === undefined).map((match) => match[0]), "格式错误的过渡做法记号").toEqual([]);
  });
});

describe("#768 范围：ADR 0027 完整记录各项核心决定", () => {
  it.each(CORE_DECISIONS)("#768 范围：ADR 0027 写了 $label", async ({ patterns }) => {
    expect(missingPatterns(await readAdr(), patterns), "ADR 0027 里缺的关键内容").toEqual([]);
  });
});
