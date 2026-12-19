// #368 验收预写（标准 1，库接口部分）：设了 CLAUDE_CONFIG_DIR 时原话库照样读默认的 <HOME>/.claude，
// 两边账号来回切换时不把对方已入库的记录清空重读。
//
// 只测公开接口：resolveDefaultOwnerQuoteRoots(env) 的返回，updateOwnerQuoteCache / checkTextAgainstOwnerQuoteCache 的公开返回
// （files、bytesRead、matched）。gh / git 替身那一半在 tools/testing/tools-tree/outbound-gh-fill-head.acceptance.e2e.test.ts
// 和 tools/guard/git-push/git-push.owner-quote-claude-config-dir.acceptance.e2e.test.ts。
// HOME、XDG_DATA_HOME、XDG_CACHE_HOME、CLAUDE_CONFIG_DIR 全指到临时目录；对话和原话都是编的，不碰本机真实目录。
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { checkTextAgainstOwnerQuoteCache, resolveDefaultOwnerQuoteRoots, updateOwnerQuoteCache } from "../index.ts";

/** 只在 <HOME>/.claude 那份对话里出现的交办人原话。 */
const HOME_QUOTE = "看板首页的待办列表要按截止日期从近到远排好，过期没完成的那几条单独挪到最上面并标成红色";
/** 只在 CLAUDE_CONFIG_DIR 那份对话里出现的交办人原话。 */
const ALT_QUOTE = "导出的对账单文件名里要带上月份和账户尾号，同一个月重复导出时在后面追加序号而不是直接覆盖";
const CLEAN_TEXT = "调整了发布脚本的参数顺序，补上缺的单元测试，跑过一遍都是绿的";
const AI_REPLY = "好的，我先看一下相关的代码，改完以后跑一遍测试再把结果发给你确认";

let work: string;
let homeDir: string;
let altDir: string;
let cacheDir: string;
let homeTranscript: string;
let baseEnv: Record<string, string>;

function ownerLine(text: string): string {
  return `${JSON.stringify({ type: "user", sessionId: "s-home", message: { role: "user", content: text } })}\n`;
}

function aiLine(text: string): string {
  return `${JSON.stringify({ type: "assistant", sessionId: "s-home", message: { role: "assistant", content: [{ type: "text", text }] } })}\n`;
}

function writeDeep(filePath: string, text: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, text, "utf8");
}

/** 能解析就取真实路径，不存在的目录按字面规整，用来比「是不是同一个目录」。 */
function canonical(p: string): string {
  return existsSync(p) ? realpathSync(p) : resolve(p);
}

function canonicalRoots(env: Readonly<Record<string, string>>): readonly string[] {
  return resolveDefaultOwnerQuoteRoots(env).map(canonical);
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "oq-claude-config-dir-"));
  homeDir = join(work, "home");
  altDir = join(work, "claude-alt");
  cacheDir = join(work, "xdg-cache", "orca-board", "owner-quote");
  baseEnv = { HOME: homeDir, XDG_DATA_HOME: join(work, "xdg-data"), XDG_CACHE_HOME: join(work, "xdg-cache") };
  // 默认目录那份对话故意撑大（大量 AI 回话），切换时要是被整份重读，bytesRead 一眼就能看出来。
  homeTranscript = join(homeDir, ".claude", "projects", "-tmp-sample-repo", "s-home.jsonl");
  writeDeep(homeTranscript, [ownerLine(HOME_QUOTE), ...Array.from({ length: 200 }, () => aiLine(AI_REPLY))].join(""));
  writeDeep(join(altDir, "projects", "-tmp-sample-repo", "s-alt.jsonl"), ownerLine(ALT_QUOTE));
  mkdirSync(baseEnv["XDG_DATA_HOME"] ?? "", { recursive: true });
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

it("标准 1：设了 CLAUDE_CONFIG_DIR 时，默认根目录同时含 CLAUDE_CONFIG_DIR 和 <HOME>/.claude", () => {
  const roots = canonicalRoots({ ...baseEnv, CLAUDE_CONFIG_DIR: altDir });
  expect(roots).toContain(canonical(altDir));
  expect(roots).toContain(canonical(join(homeDir, ".claude")));
});

it.each([
  { label: "跟 <HOME>/.claude 字面相同", makeConfigDir: (home: string): string => join(home, ".claude") },
  { label: "是 <HOME>/.claude 末尾多一个斜杠", makeConfigDir: (home: string): string => `${join(home, ".claude")}/` },
  {
    label: "是指向 <HOME>/.claude 的符号链接",
    makeConfigDir: (home: string): string => {
      const link = join(work, "claude-link");
      symlinkSync(join(home, ".claude"), link, "dir");
      return link;
    },
  },
])("标准 1：CLAUDE_CONFIG_DIR $label 时（同一真实路径）默认根目录只留一份", ({ makeConfigDir }) => {
  const roots = canonicalRoots({ ...baseEnv, CLAUDE_CONFIG_DIR: makeConfigDir(homeDir) });
  const claudeHome = canonical(join(homeDir, ".claude"));
  expect(roots.filter((r) => r === claudeHome)).toEqual([claudeHome]);
});

it("标准 1：设了 CLAUDE_CONFIG_DIR 时，只在 <HOME>/.claude 里的原话和只在 CLAUDE_CONFIG_DIR 里的原话都能查到", () => {
  const roots = resolveDefaultOwnerQuoteRoots({ ...baseEnv, CLAUDE_CONFIG_DIR: altDir });
  const check = (text: string): boolean => checkTextAgainstOwnerQuoteCache({ roots, cacheDir, text }).matched;
  expect({
    homeQuote: check(`按要求：${HOME_QUOTE}。`),
    altQuote: check(`按要求：${ALT_QUOTE}。`),
    clean: check(CLEAN_TEXT),
  }).toEqual({ homeQuote: true, altQuote: true, clean: false });
});

it("标准 1：不设 → 设 CLAUDE_CONFIG_DIR 指向另一目录 → 切回不设，<HOME>/.claude 已入库的记录一直保留、不清空重读", () => {
  const homeBytes = statSync(homeTranscript).size;
  const envDefault = { ...baseEnv };
  const envAlt = { ...baseEnv, CLAUDE_CONFIG_DIR: altDir };

  const first = updateOwnerQuoteCache({ roots: resolveDefaultOwnerQuoteRoots(envDefault), cacheDir });
  expect(first.bytesRead, "第一次入库应读完 <HOME>/.claude 那份对话").toBeGreaterThanOrEqual(homeBytes);

  const switched = updateOwnerQuoteCache({ roots: resolveDefaultOwnerQuoteRoots(envAlt), cacheDir });
  expect(switched.bytesRead, "切到 CLAUDE_CONFIG_DIR 只该读新目录那份，不该把 <HOME>/.claude 重读一遍").toBeLessThan(homeBytes);
  const altCheck = checkTextAgainstOwnerQuoteCache({
    roots: resolveDefaultOwnerQuoteRoots(envAlt),
    cacheDir,
    text: `按要求：${HOME_QUOTE}。`,
  });
  expect({ matched: altCheck.matched, bytesRead: altCheck.bytesRead }).toEqual({ matched: true, bytesRead: 0 });

  const back = updateOwnerQuoteCache({ roots: resolveDefaultOwnerQuoteRoots(envDefault), cacheDir });
  expect(back.bytesRead, "切回不设 CLAUDE_CONFIG_DIR 时 <HOME>/.claude 的记录应原样还在，不必重读").toBe(0);
  const backCheck = checkTextAgainstOwnerQuoteCache({
    roots: resolveDefaultOwnerQuoteRoots(envDefault),
    cacheDir,
    text: `按要求：${HOME_QUOTE}。`,
  });
  expect({ matched: backCheck.matched, bytesRead: backCheck.bytesRead }).toEqual({ matched: true, bytesRead: 0 });
});
