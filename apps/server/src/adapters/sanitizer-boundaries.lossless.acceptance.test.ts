import { parseJson } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import { sanitizeAiOutput } from "./ai-output-sanitizer.ts";
import { sanitizeLogString, type SanitizerContext } from "./log-sanitizer.ts";

/** 「不能洗坏」的三条：洗到哪里停。停早了留下半截，停晚了吞掉正文。 */

const CONTEXT: SanitizerContext = {
  homeDir: "/srv/people/alice",
  hostName: "secret-workstation",
  remoteMachines: [{ machineCode: "m2", name: "remote-laptop", host: "", target: "" }],
};

const SIDES: readonly { readonly side: string; readonly pass: (text: string) => string }[] = [
  { side: "日志", pass: (text) => sanitizeLogString(text, CONTEXT) },
  { side: "出口", pass: (text) => z.string().parse(sanitizeAiOutput(text, CONTEXT)) },
];

interface Cut {
  readonly kind: string;
  readonly before: string;
  readonly secret: string;
  readonly after: string;
  readonly gone: readonly string[];
}

function onEachSide<T extends object>(cases: readonly T[]): ((typeof SIDES)[number] & T)[] {
  return SIDES.flatMap((side) => cases.map((entry) => ({ ...side, ...entry })));
}

/** 哪里不对就列出来，全对是空的。 */
function findProblems({ pass, before, secret, after, gone }: (typeof SIDES)[number] & Cut): string[] {
  const out = pass(before + secret + after);
  return [
    ...gone.filter((word) => out.includes(word)).map((word) => `漏了 ${word}`),
    ...(out.startsWith(before) ? [] : ["前文变了"]),
    ...(out.slice(before.length).endsWith(after) ? [] : ["后文变了"]),
  ].map((problem) => `${problem}：${JSON.stringify(out)}`);
}

const CHINESE_MARKS = ["，", "。", "、", "；", "：", "！", "？", "（", "）", "「", "」", "《", "》", "“", "”", "…"] as const;
const HOME_STOPS = ['"', "'", "`", ",", ":", ";", "(", ")", "[", "]", "{", "}", "\\", ...CHINESE_MARKS] as const;

const HOMES = [
  { what: "Linux 家目录", secret: "/home/carol", gone: "carol" },
  { what: "macOS 家目录", secret: "/Users/bob", gone: "bob" },
  { what: "file 网址", secret: "file:///home/carol", gone: "carol" },
  { what: "Windows 家目录", secret: String.raw`C:\Users\bob`, gone: "bob" },
  { what: "本机家目录", secret: "/srv/people/alice", gone: "alice" },
] as const;

it.each(onEachSide(HOMES))("补定 7：$side 里$what 遇到引号、逗号、冒号、括号、中文标点就停", ({ pass, secret, gone }) => {
  const swallowed = HOME_STOPS.filter((stop) => {
    const out = pass(`读不到 ${secret}${stop}原因是磁盘满了,exit=1`);
    return out.includes(gone) || !out.startsWith("读不到 ") || !out.endsWith(`${stop}原因是磁盘满了,exit=1`);
  });
  expect(swallowed).toEqual([]);
});

const HOME_TEXTS: readonly Cut[] = [
  { kind: "一整句话", before: "读不到 ", secret: "/home/carol", after: "，原因是磁盘满了。请先清理再重试", gone: ["carol"] },
  { kind: "PATH", before: "PATH=", secret: "/home/carol", after: ":/usr/bin", gone: ["carol"] },
  { kind: "JSON", before: '{"cwd":"', secret: "/home/carol", after: '","n":1}', gone: ["carol"] },
  { kind: "转义过的 JSON", before: String.raw`{\"cwd\":\"`, secret: "/home/carol", after: String.raw`\",\"n\":1}`, gone: ["carol"] },
  { kind: "后面跟着子目录", before: "读不到 ", secret: "/home/carol", after: "/work/a.ts，重试", gone: ["carol"] },
  { kind: "用户名带点和横线", before: "读不到 ", secret: "/home/carol.lee-2_x", after: "/work", gone: ["carol", "lee", "2_x"] },
  { kind: "macOS 用户名带点", before: "读不到 ", secret: "/Users/bob.lee-2_x", after: "，重试", gone: ["bob", "lee", "2_x"] },
];

it.each(onEachSide(HOME_TEXTS))("补定 7：$side 里家目录洗干净，前后文一字不差：$kind", (entry) => {
  expect(findProblems(entry)).toEqual([]);
});

const URL_STOPS = [" ", "\n", "\t", '"', "<", ">", "\\", "{", "}", "|", "`", "看", ...CHINESE_MARKS] as const;

it.each(SIDES)("补定 8：$side 里网址参数值遇到网址里不会直接出现的字就停，& 和 # 处也停", ({ pass }) => {
  const swallowed = [...URL_STOPS, "&", "#"].filter((stop) => {
    const out = pass(`打开 https://buildhost/a?token=abc999${stop}page=2,正文`);
    return out.includes("abc999") || !out.startsWith("打开 https://buildhost/a?token=") || !out.endsWith(`${stop}page=2,正文`);
  });
  expect(swallowed).toEqual([]);
});

it.each(SIDES)("补定 8：$side 里网址后面隔着这些字才有 @，不当成密码，中间的正文还在", ({ pass }) => {
  const swallowed = URL_STOPS.filter((stop) => {
    const out = pass(`见 http://localhost:3000${stop}owner=dev@example.com 处理`);
    return out.includes("dev@") || !out.startsWith(`见 http://localhost:3000${stop}owner=`) || !out.endsWith(" 处理");
  });
  expect(swallowed).toEqual([]);
});

/** 网址里可以直接出现的字，都可能是密码的一部分。 */
const PASSWORD_CHARS = [",", "(", ")", "'", ";", ":", "!", "$", "*", "+", "=", "~", ".", "-", "_", "%2C", "[", "]"] as const;

it.each(SIDES)("补定 8：$side 里网址的密码带逗号、括号、单引号这类字，不留半截", ({ pass }) => {
  const leftover = [...PASSWORD_CHARS, "&", "#", "?", "@"].filter((char) => {
    const out = pass(`拉取 https://bot:front11${char}tail77@buildhost/a 失败`);
    return /front11|tail77/u.test(out) || !out.startsWith("拉取 https://bot:") || !out.endsWith("@buildhost/a 失败");
  });
  expect(leftover).toEqual([]);
});

it.each(SIDES)("补定 8：$side 里网址的参数值带逗号、括号、单引号这类字，不留半截", ({ pass }) => {
  const leftover = [...PASSWORD_CHARS, "/", "?", "@"].filter((char) => {
    const out = pass(`打开 https://buildhost/a?token=front11${char}tail77&page=2 失败`);
    return /front11|tail77/u.test(out) || !out.startsWith("打开 https://buildhost/a?token=") || !out.endsWith("&page=2 失败");
  });
  expect(leftover).toEqual([]);
});

const URL_TEXTS: readonly Cut[] = [
  { kind: "JSON 里的参数值", before: '{"u":"https://h/a?token=', secret: "abc999", after: '","n":1}', gone: ["abc999"] },
  { kind: "转义过的 JSON", before: String.raw`{\"u\":\"https://h/a?token=`, secret: "abc999", after: String.raw`\",\"n\":1}`, gone: ["abc999"] },
  { kind: "中文括号里的网址", before: "（见 https://h/a?n=1&sig=", secret: "abc999", after: "）下一步重试", gone: ["abc999"] },
  { kind: "JSON 里网址后面另有邮箱", before: '{"url":"http://localhost:3000","owner":"', secret: "dev@example.com", after: '"}', gone: ["dev"] },
  { kind: "JSON 里的密码", before: '{"url":"https://bot:', secret: "pa,ss(1)'x", after: '@buildhost/a","n":1}', gone: ["pa,", "ss(1", "'x"] },
];

it.each(onEachSide(URL_TEXTS))("补定 8：$side 里网址洗干净，前后文一字不差：$kind", (entry) => {
  expect(findProblems(entry)).toEqual([]);
});

const NOT_EMAILS = [
  "react@18.x",
  "pkg@1.2.x",
  "pkg@4.1-beta",
  "pkg@1.0-rc.1",
  String.raw`第一行\ngit@github.com:acme/widget.git`,
  String.raw`第一列\tgit@github.com:acme/widget.git`,
  String.raw`第一行\rgit@github.com:acme/widget.git`,
] as const;

it.each(onEachSide(NOT_EMAILS.map((text) => ({ text }))))("补定 9：$side 里不当成邮箱：$text", ({ pass, text }) => {
  expect(pass(text)).toBe(text);
  expect(pass(`升级 ${text}，再试`)).toBe(`升级 ${text}，再试`);
});

it.each(SIDES)("补定 9：$side 里嵌着的 JSON 有 git@ 地址，洗完解析出来一字不差", ({ pass }) => {
  const log = "推送失败\ngit@github.com:acme/widget.git\r\n\tgit@gitlab.example.com:acme/widget.git";
  expect(parseJson(pass(JSON.stringify({ log })), z.object({ log: z.string() }))).toEqual({ log });
});

it.each(onEachSide([
  { kind: "域名像 18.x", before: "找 ", secret: "dev@18.xyz", after: " 处理", gone: ["dev", "xyz"] },
  { kind: "域名数字开头", before: "找 ", secret: "dev@4.example.com", after: " 处理", gone: ["dev", "example"] },
  { kind: "转义换行后面名字以 git 结尾", before: String.raw`第一行\n`, secret: "legit@example.com", after: " 处理", gone: ["legit", "example"] },
]))("补定 9：$side 里真邮箱不因为放过版本号和 git@ 就漏掉：$kind", (entry) => {
  expect(findProblems(entry)).toEqual([]);
});
