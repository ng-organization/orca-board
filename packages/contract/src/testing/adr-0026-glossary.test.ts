import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { GLOSSARY_TERMS } from "../index.ts";

// #758 验收测试（起工作组：落定 ADR 0026 与词汇表「AI 程序」；功能工单 #746，决定第 94、96 条）。
// 只看外面看得到的：docs/adr/0026-work-group-cross-machine.md 的正文、GLOSSARY.md 的词条、contract 导出的正式词清单。
// 第 3 条里「glossary.test.ts 通过」与第 4 条里的 typecheck、lint、check:layout、单元测试等，验收时直接跑 `pnpm run check` 判。

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const ADR_DIR = resolve(REPO_ROOT, "docs/adr");
const ADR_0026_FILE = "0026-work-group-cross-machine.md";
const GLOSSARY_PATH = resolve(REPO_ROOT, "GLOSSARY.md");
const FORMAL_TERM_LINE = /^\*\*([^*\r\n]+)\*\*：/u;
const AVOID_PREFIX = "_别说_：";
const HEADING_LINE = /^(#{1,6})\s+(.+?)\s*#*\s*$/u;
const FENCE_LINE = /^\s*(?:```|~~~)/u;
const HOME_PATH = /(?:^|[^\w.~-])(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)[^\s/\\]+/u;

type Pattern = string | RegExp;

interface Section {
  readonly level: number;
  readonly title: string;
  readonly body: readonly string[];
}

interface GlossaryEntry {
  readonly term: string;
  readonly section: string;
  /** 释义正文，不含 `_别说_：` 行。 */
  readonly definition: string;
}

interface GlossaryWords {
  readonly formal: readonly string[];
  readonly avoid: readonly string[];
}

async function readAdr0026(): Promise<string> {
  return readFile(resolve(ADR_DIR, ADR_0026_FILE), "utf8");
}

async function readGlossaryLines(): Promise<readonly string[]> {
  return (await readFile(GLOSSARY_PATH, "utf8")).split(/\r?\n/u);
}

function patternMatches(text: string, pattern: Pattern): boolean {
  return typeof pattern === "string" ? text.includes(pattern) : pattern.test(text);
}

function missingPatterns(text: string, patterns: readonly Pattern[]): readonly string[] {
  return patterns.filter((pattern) => !patternMatches(text, pattern)).map(String);
}

/** Markdown headings outside fenced code, each with the lines up to the next heading of the same or higher level. */
function sectionsOf(text: string): readonly Section[] {
  const lines = text.split(/\r?\n/u);
  const headings: { readonly index: number; readonly level: number; readonly title: string }[] = [];
  let inFence = false;
  lines.forEach((line, index) => {
    if (FENCE_LINE.test(line)) inFence = !inFence;
    const match = inFence ? null : HEADING_LINE.exec(line);
    if (match !== null) headings.push({ index, level: (match[1] ?? "").length, title: match[2] ?? "" });
  });
  return headings.map((heading, position) => {
    const next = headings.slice(position + 1).find((other) => other.level <= heading.level);
    return { level: heading.level, title: heading.title, body: lines.slice(heading.index + 1, next?.index ?? lines.length) };
  });
}

function sectionTitled(sections: readonly Section[], keyword: string): Section | undefined {
  return sections.find((section) => section.level >= 2 && section.title.includes(keyword));
}

function hasContent(section: Section | undefined): boolean {
  return (section?.body ?? []).some((line) => line.trim().length > 0 && !HEADING_LINE.test(line) && !FENCE_LINE.test(line));
}

function glossaryWords(lines: readonly string[]): GlossaryWords {
  const formal = lines.flatMap((line) => {
    const term = FORMAL_TERM_LINE.exec(line)?.[1];
    return term === undefined ? [] : [term];
  });
  const avoid = lines
    .filter((line) => line.startsWith(AVOID_PREFIX))
    .flatMap((line) => line.slice(AVOID_PREFIX.length).split(/[、，,]/u))
    .map((word) => word.trim())
    .filter((word) => word.length > 0);
  return { formal, avoid };
}

function glossaryEntries(lines: readonly string[]): readonly GlossaryEntry[] {
  const entries: { term: string; section: string; body: string[] }[] = [];
  let section = "";
  let current: { term: string; section: string; body: string[] } | null = null;
  for (const line of lines) {
    const term = FORMAL_TERM_LINE.exec(line)?.[1];
    if (line.startsWith("#")) {
      section = line.replace(/^#+\s*/u, "").trim();
      current = null;
    } else if (term !== undefined) {
      current = { term, section, body: [line.slice(line.indexOf("：") + 1)] };
      entries.push(current);
    } else if (current !== null && !line.startsWith(AVOID_PREFIX)) {
      current.body.push(line);
    }
  }
  return entries.map(({ term, section: where, body }) => ({ term, section: where, definition: body.join("\n").trim() }));
}

function entryOf(entries: readonly GlossaryEntry[], term: string): GlossaryEntry | undefined {
  return entries.find((entry) => entry.term === term);
}

/** 「别说」词命中：先去掉 HTML 注释与 `~~词~~` 点名；中文词先遮住正式词再找，纯英文词只在代码以外按独立词元找。 */
function avoidHits(text: string, words: GlossaryWords): readonly string[] {
  const visible = text.replace(/<!--[\s\S]*?-->/gu, " ").replace(/~~[^~\r\n]+~~/gu, " ");
  const prose = visible.replace(/```[\s\S]*?```/gu, " ").replace(/`[^`\r\n]*`/gu, " ");
  return words.avoid.filter((avoid) => {
    if (/^[A-Za-z0-9_-]+$/u.test(avoid)) {
      return new RegExp(`(?<![A-Za-z0-9_./-])${avoid}(?![A-Za-z0-9_./-])`, "iu").test(prose);
    }
    const masked = words.formal
      .filter((term) => !avoid.includes(term))
      .reduce((acc, term) => acc.replaceAll(term, " "), visible);
    return masked.includes(avoid);
  });
}

const coreDecisions: readonly { readonly label: string; readonly patterns: readonly Pattern[] }[] = [
  {
    label: "取代 ADR 0014「不同电脑上的同名 group 分开算」对 orca 唯一工作组号 wg-<单号>-<6位随机> 的限定",
    patterns: [/0014/u, "取代", /wg-<单号>-<6\s*位随机>/u, "唯一", "分开算"],
  },
  {
    label: "会起下级的角色（底座、liaison、dispatcher、lead、can_spawn_children = true）固定在主控机 m1，配置校验硬拒绝覆写到远端",
    patterns: ["底座", "liaison", "dispatcher", "lead", /can_spawn_children\s*=\s*true/u, "m1", "主控机", "硬拒绝", "远端"],
  },
  {
    label: "设备离线时名额保留不误放，仅在持有者设备 connected 且终端 finished/removed 时自动回收",
    patterns: ["名额", "离线", "保留", "connected", "finished", "removed", /自动回收/u],
  },
  {
    label: "往上报两步防丢：先贴自身终端标签 orca.report/.seq/.ref，再走 HTTPS 写主控机文档，后台按序号对账",
    patterns: [/orca\.report(?![.\w])/u, "orca.report.seq", "orca.report.ref", /贴.{0,8}标签/u, "HTTPS", "序号", "对账"],
  },
  {
    label: "断线保活仅实测 12 秒，M1c 真机补测主控机休眠 10 分钟以上，若被收掉则改用 outlive_parent",
    patterns: [/12\s*秒/u, "M1c", /10\s*分钟/u, "休眠", "outlive_parent"],
  },
  {
    label: "herdr-core 文档名控制在 32 字符以内：owg-<groupId>、oin-<groupId>、单一 orca-slots",
    patterns: [/32\s*个?\s*字符/u, "owg-<groupId>", "oin-<groupId>", "orca-slots"],
  },
  {
    label: "合入方式先从仓库设置推断，本机配置可覆盖",
    patterns: ["合入方式", "仓库设置", "本机", "覆盖"],
  },
  {
    label: "交办人原话纯哈希快照：只传切片哈希、按原话同等敏感级别保护（0600 私有目录、撤设备删除）、过旧按主控机最后心跳判定、主控机休眠时远端暂停推送",
    patterns: ["切片", "哈希", "敏感", "0600", "私有目录", /撤设备|设备移除|移除设备/u, "心跳", "暂停推送"],
  },
  {
    label: "派活前硬核对 hc >= 0.1.23、防泄露替身版本与摘要、gitleaks 版本、私人词配置",
    patterns: [/(?:>=|≥)\s*`?0\.1\.23/u, "替身", "摘要", "gitleaks", "私人词"],
  },
  {
    label: "Gemini App 作为可选能力仅在通过 4 项检查的 macOS 设备启用，辅助功能核 Herdr Core.app",
    patterns: ["Gemini App", "可选", "macOS", /4\s*项|四项/u, "辅助功能", "Herdr Core.app"],
  },
];

describe("#758-1 docs/adr/0026-work-group-cross-machine.md：核心决策、考虑过的做法、两轮盲审、实施约束，不含禁用词与私人信息", () => {
  it("#758-1 ADR 0026 文件存在，以一级标题开头", async () => {
    expect(await readdir(ADR_DIR), "docs/adr 下有 0026-work-group-cross-machine.md").toContain(ADR_0026_FILE);
    const firstLine = (await readAdr0026()).split(/\r?\n/u)[0] ?? "";
    expect(firstLine, "第 1 行是 # 标题").toMatch(/^# \S/u);
  });

  it("#758-1 ADR 0026 有「定了什么」「考虑过的做法」「盲审记录」「后果」「实施单要解决的事」「参考」各节，且每节有内容", async () => {
    const sections = sectionsOf(await readAdr0026());
    const required = ["定了什么", "考虑过的做法", "盲审记录", "后果", "实施单要解决的事", "参考"];
    const missing = required.filter((keyword) => !hasContent(sectionTitled(sections, keyword)));
    expect(missing, "缺少或为空的节").toEqual([]);
  });

  it("#758-1 ADR 0026「盲审记录」写了两轮：第 1 轮盲审、第 2 轮复审，及复审通过", async () => {
    const body = (sectionTitled(sectionsOf(await readAdr0026()), "盲审记录")?.body ?? []).join("\n");
    expect(missingPatterns(body, [/第\s*[1一]\s*轮/u, /第\s*[2二]\s*轮/u, "复审", "通过"]), "「盲审记录」缺的内容").toEqual([]);
  });

  it.each(coreDecisions)("#758-1 ADR 0026 写了核心决策：$label", async ({ patterns }) => {
    expect(missingPatterns(await readAdr0026(), patterns), "ADR 0026 里缺的关键内容").toEqual([]);
  });

  it("#758-1 ADR 0026 不含 GLOSSARY.md 的「别说」词", async () => {
    const words = glossaryWords(await readGlossaryLines());
    expect(words.avoid.length, "GLOSSARY.md 读到了「别说」词").toBeGreaterThan(0);
    expect(avoidHits(await readAdr0026(), words), "ADR 0026 里出现的「别说」词").toEqual([]);
  });

  it("#758-1 ADR 0026 不含本机家目录绝对路径", async () => {
    expect(await readAdr0026()).not.toMatch(HOME_PATH);
  });
});

describe("#758-2 GLOSSARY.md：新增「AI 程序」，更新「审查」「项目」，无实现细节", () => {
  it("#758-2 「AI 程序」是正式词，在「在哪看、在哪跑」一节，紧跟在「终端」之后", async () => {
    const entries = glossaryEntries(await readGlossaryLines());
    const entry = entryOf(entries, "AI 程序");
    expect(entry, "GLOSSARY.md 有 **AI 程序**： 这一条").toBeDefined();
    expect(entry?.section, "「AI 程序」所在的节").toBe("在哪看、在哪跑");
    const terms = entries.map((item) => item.term);
    expect(terms.indexOf("AI 程序"), "「AI 程序」紧跟「终端」").toBe(terms.indexOf("终端") + 1);
  });

  it("#758-2 「AI 程序」释义：运行 AI 模型的客户端程序，例如 Claude Code、agy、Codex、Gemini App；同一个模型可在不同 AI 程序里运行", async () => {
    const definition = entryOf(glossaryEntries(await readGlossaryLines()), "AI 程序")?.definition ?? "";
    const expected: readonly Pattern[] = [
      "运行 AI 模型", "客户端程序", "Claude Code", "agy", "Codex", "Gemini App", /同一个?模型/u, /不同的?\s*AI 程序/u,
    ];
    expect(missingPatterns(definition, expected), "「AI 程序」释义缺的内容").toEqual([]);
  });

  it("#758-2 「审查」补清「不同家」：所用模型与工人所用模型来自不同厂商，与使用哪个 AI 程序无关", async () => {
    const definition = entryOf(glossaryEntries(await readGlossaryLines()), "审查")?.definition ?? "";
    const expected: readonly Pattern[] = ["工人", "模型", /不同(?:家|厂商|公司)/u, /厂商|公司/u, "AI 程序", /无关|不看|不论|不管/u];
    expect(missingPatterns(definition, expected), "「审查」释义缺的内容").toEqual([]);
  });

  it("#758-2 「项目」补清：orca 生成全局唯一组号的工作组终端按相同 group 标签跨设备合归一组，其他非空 group 标签仍按所在电脑分开算", async () => {
    const definition = entryOf(glossaryEntries(await readGlossaryLines()), "项目")?.definition ?? "";
    const expected: readonly Pattern[] = [
      "orca", "全局唯一", "group", /跨(?:设备|电脑)/u, /其他|其余/u, "非空", /所在(?:的)?(?:电脑|设备)/u, "分开算",
    ];
    expect(missingPatterns(definition, expected), "「项目」释义缺的内容").toEqual([]);
  });

  it("#758-2 「AI 程序」「审查」「项目」三条不写实现细节，也不含「别说」词", async () => {
    const lines = await readGlossaryLines();
    const entries = glossaryEntries(lines);
    const implementationDetail = /[\w-]+\.(?:ts|tsx|js|json|md)\b|wg-|remote_repo|machineCode|orca\.\w|terminal\.\w|can_spawn_children|outlive_parent/u;
    for (const term of ["AI 程序", "审查", "项目"]) {
      const definition = entryOf(entries, term)?.definition ?? "";
      expect(definition.length, `「${term}」有释义`).toBeGreaterThan(0);
      expect(definition, `「${term}」不写文件、标签键、正则等实现细节`).not.toMatch(implementationDetail);
      expect(avoidHits(definition, glossaryWords(lines)), `「${term}」里出现的「别说」词`).toEqual([]);
    }
    expect(entryOf(entries, "AI 程序")?.definition ?? "", "「AI 程序」不写代码标识符").not.toContain("`");
    expect(entryOf(entries, "审查")?.definition ?? "", "「审查」不写代码标识符").not.toContain("`");
  });
});

describe("#758-3 GLOSSARY_TERMS 与 GLOSSARY.md 1-to-1 对齐（含 ai_program）", () => {
  it("#758-3 GLOSSARY_TERMS 收了「AI 程序」的机器名 aiProgram: \"ai_program\"", () => {
    expect(Object.entries(GLOSSARY_TERMS)).toContainEqual(["aiProgram", "ai_program"]);
  });

  it("#758-3 GLOSSARY_TERMS 的条数等于 GLOSSARY.md 的正式词条数，机器名不重复，GLOSSARY.md 有「AI 程序」", async () => {
    const { formal } = glossaryWords(await readGlossaryLines());
    const machineNames = Object.values(GLOSSARY_TERMS);
    expect(formal, "GLOSSARY.md 的正式词里有「AI 程序」").toContain("AI 程序");
    expect(new Set(formal).size, "GLOSSARY.md 的正式词不重复").toBe(formal.length);
    expect(machineNames.length, "GLOSSARY_TERMS 的条数等于 GLOSSARY.md 的正式词条数").toBe(formal.length);
    expect(new Set(machineNames).size, "GLOSSARY_TERMS 的机器名不重复").toBe(machineNames.length);
  });
});

describe("#758-4 全仓检查里 ADR 0026 自身要过的口径（其余由 pnpm run check 判）", () => {
  it("#758-4 check:adr 口径：ADR 编号从 0001 连续到含 0026，ADR 0026 首行是一级标题、「考虑过的做法」节有内容", async () => {
    const numbers = (await readdir(ADR_DIR))
      .flatMap((name) => {
        const raw = /^(\d{4})-[a-z0-9-]+\.md$/u.exec(name)?.[1];
        return raw === undefined ? [] : [Number(raw)];
      })
      .sort((left, right) => left - right);
    expect(numbers, "有 0026 号 ADR").toContain(26);
    expect(numbers.every((value, index) => value === index + 1), "ADR 编号连续").toBe(true);
    const text = await readAdr0026();
    expect(text.split(/\r?\n/u)[0] ?? "", "首行是一级标题").toMatch(/^# \S/u);
    expect(hasContent(sectionsOf(text).find((section) => section.level === 2 && section.title === "考虑过的做法")), "## 考虑过的做法 有内容").toBe(true);
  });
});
