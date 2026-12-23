import { parseJson } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import { sanitizeAiOutput } from "./ai-output-sanitizer.ts";
import { sanitizeLogString, type SanitizerContext } from "./log-sanitizer.ts";

/** 「不能洗坏」的几条：洗到哪里停。停早了留下半截，停晚了吞掉正文。 */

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

it.each(onEachSide(HOMES))("补定 13：$side 里$what 后面紧跟 | 或 & 就停，命令后半截还在", ({ pass, secret, gone }) => {
  const swallowed = ["|", "||", "&", "&&"].filter((stop) => {
    const out = pass(`cd ${secret}${stop}ls -a`);
    return out.includes(gone) || !out.startsWith("cd ") || !out.endsWith(`${stop}ls -a`);
  });
  expect(swallowed).toEqual([]);
});

it.each(SIDES)("补定 13：$side 里 cd 家目录接着跑命令，只有家目录变成 ~", ({ pass }) => {
  expect(pass("cd /home/carol&&ls")).toBe("cd ~&&ls");
  expect(pass("ls /Users/bob|grep a&")).toBe("ls ~|grep a&");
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

/** 网址里本该编码、但有人会直接写进密码的字。 */
const RAW_PASSWORD_CHARS = ["{", "}", "|", "^", "`"] as const;

it.each(SIDES)("补定 10：$side 里网址的密码直接写了花括号、竖线、^、反引号，整个洗到最后一个 @", ({ pass }) => {
  const passwords = RAW_PASSWORD_CHARS.flatMap((char) => [
    `front11${char}tail77`,
    `${char}front11tail77${char}`,
    `front11${char}mid@${char}tail77`,
    `12front11${char}tail77`,
  ]);
  const leftover = passwords.filter((password) => {
    const out = pass(`拉取 https://bot:${password}@buildhost/a?n=1 失败`);
    return /front11|mid|tail77/u.test(out) || !out.startsWith("拉取 https://bot:") || !out.endsWith("@buildhost/a?n=1 失败");
  });
  expect(leftover).toEqual([]);
});

it.each(SIDES)("补定 10：$side 里冒号后是端口、紧跟着这类字的，不当成密码，后文还在", ({ pass }) => {
  const swallowed = RAW_PASSWORD_CHARS.filter((char) => {
    const out = pass(`{url:http://localhost:3000${char},owner:dev@example.com${char} 处理`);
    return out.includes("dev@") || !out.startsWith(`{url:http://localhost:3000${char},owner:`) || !out.endsWith(`${char} 处理`);
  });
  expect(swallowed).toEqual([]);
});

const RAW_PASSWORD_TEXTS: readonly Cut[] = [
  { kind: "没加引号的对象里的端口", before: "{url:http://localhost:3000},", secret: "dev@example.com", after: " 处理", gone: ["dev", "example"] },
  { kind: "JSON 里的密码", before: '{"url":"https://bot:', secret: "pa{ss}77", after: '@buildhost/a","n":{"m":1}}', gone: ["pa{", "ss}77"] },
  { kind: "转义过的 JSON", before: String.raw`{\"url\":\"https://bot:`, secret: "pa|ss77", after: String.raw`@buildhost/a\",\"n\":1}`, gone: ["pa|", "ss77"] },
  { kind: "JSON 里引号后面才有 @", before: '{"url":"http://box:up}","list":[{"n":1}],"owner":"', secret: "dev@example.com", after: '"}', gone: ["dev", "example"] },
  { kind: "空白后面才有 @", before: "见 http://box:up} 或 {找 ", secret: "dev@example.com", after: "}", gone: ["dev", "example"] },
  { kind: "尖括号后面才有 @", before: "<http://box:up|文档>,", secret: "dev@example.com", after: " 处理", gone: ["dev", "example"] },
  { kind: "路径后面才有 @", before: "见 http://localhost:3000/{id}/a?owner=", secret: "dev@example.com", after: " 处理", gone: ["dev", "example"] },
  { kind: "密码后面的路径里有花括号", before: "拉取 https://bot:", secret: "pa^ss77", after: "@buildhost/{id}/a 失败", gone: ["pa^", "ss77"] },
  { kind: "端口后面另有一个带密码的网址", before: "`http://localhost:3000`|https://bot:", secret: "pa}ss77", after: "@buildhost/a 失败", gone: ["pa}", "ss77"] },
];

it.each(onEachSide(RAW_PASSWORD_TEXTS))("补定 10：$side 里密码洗干净，JSON 和前后文一字不差：$kind", (entry) => {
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

/** 这几条各用各的本机家目录和登记地址。 */
const SIDES_WITH_CONTEXT = [
  { side: "日志", passWith: (text: string, context: SanitizerContext): string => sanitizeLogString(text, context) },
  { side: "出口", passWith: (text: string, context: SanitizerContext): string => z.string().parse(sanitizeAiOutput(text, context)) },
] as const;

function withContexts<T extends object>(cases: readonly T[]): ((typeof SIDES_WITH_CONTEXT)[number] & T)[] {
  return SIDES_WITH_CONTEXT.flatMap((side) => cases.map((entry) => ({ ...side, ...entry })));
}

const WINDOWS_HOME = String.raw`C:\Users\amy`;

const LONGER_HOMES = [
  { homeDir: "/home/amy", text: "读不到 /home/amyx/a", washed: "读不到 ~/a" },
  { homeDir: "/home/amy", text: "读不到 /home/amy-2/a", washed: "读不到 ~/a" },
  { homeDir: "/home/amy", text: "读不到 /home/amy_2/a", washed: "读不到 ~/a" },
  { homeDir: "/home/amy", text: "读不到 /home/amy.lee/a", washed: "读不到 ~/a" },
  { homeDir: "/home/amy", text: "读不到 file:///home/amyx/a", washed: "读不到 file://~/a" },
  { homeDir: "/home/amy", text: "?cwd=%2Fhome%2Famyx%2Fa&n=1", washed: "?cwd=~%2Fa&n=1" },
  { homeDir: "/home/amy", text: String.raw`读不到 \home\amyx\a`, washed: String.raw`读不到 ~\a` },
  { homeDir: WINDOWS_HOME, text: String.raw`读不到 C:\Users\amyx\a`, washed: String.raw`读不到 ~\a` },
  { homeDir: WINDOWS_HOME, text: String.raw`读不到 C:\Users\amy.lee\a`, washed: String.raw`读不到 ~\a` },
  { homeDir: "/srv/people/amy", text: "读不到 /srv/people/amyx/a", washed: "读不到 /srv/people/amyx/a" },
] as const;

it.each(withContexts(LONGER_HOMES))(
  "补定 14：$side 里本机是 $homeDir，名字更长的不留半截：$text",
  ({ passWith, homeDir, text, washed }) => {
    expect(passWith(text, { homeDir, hostName: "secret-workstation" })).toBe(washed);
  },
);

it.each(withContexts([
  { homeDir: "/home/amy", sep: "/" },
  { homeDir: "/srv/people/amy", sep: "/" },
  { homeDir: "/srv/people/amy", sep: "\\" },
  { homeDir: WINDOWS_HOME, sep: "\\" },
]))("补定 14：$side 里本机家目录 $homeDir 后面是边界的照样洗（$sep）", ({ passWith, homeDir, sep }) => {
  const home = homeDir.replaceAll("/", sep);
  const leaked = [`${sep}a.ts`, "", " 不在", "，不在", ". 再试", '","n":1', "目录"].filter((after) =>
    passWith(`读不到 ${home}${after}`, { homeDir, hostName: "secret-workstation" }).includes("amy"),
  );
  expect(leaked).toEqual([]);
});

const REGISTERED: SanitizerContext = {
  homeDir: "/srv/people/alice",
  hostName: "secret-workstation",
  remoteMachines: [{ machineCode: "m2", name: "remote-laptop", host: "", target: "bob@acme.com" }],
};

it.each(withContexts([
  "jimbob@acme.com", "jim.bob@acme.com", "jim+bob@acme.com", "jim-bob@acme.com", "jim_bob@acme.com", "jim%bob@acme.com",
  "bob@acme.community", "bob@acme.com2", "bob@acme.com-jim", "bob@acme.com.jim", "bob@acme.com_jim",
].map((address) => ({ address }))))("补定 15：$side 里前后多了字的 $address 不是登记的地址，不换成机器代号", ({ passWith, address }) => {
  const out = passWith(`找 ${address} 处理`, REGISTERED);
  expect(out).toMatch(/^找 .*\[redacted-email\].* 处理$/u);
  expect(out).not.toMatch(/m2|bob|acme/u);
});

it.each(withContexts([
  { text: "连 bob@acme.com 失败", washed: "连 m2 失败" },
  { text: "连上bob@acme.com，再试", washed: "连上m2，再试" },
  { text: "（bob@acme.com）", washed: "（m2）" },
  { text: "连 bob@acme.com. 再试", washed: "连 m2. 再试" },
  { text: "ssh://bob@acme.com:22/srv", washed: "ssh://m2:22/srv" },
  { text: String.raw`第一行\nbob@acme.com\n第三行`, washed: String.raw`第一行\nm2\n第三行` },
]))("补定 15：$side 里前后有边界的登记地址换成机器代号：$text", ({ passWith, text, washed }) => {
  expect(passWith(text, REGISTERED)).toBe(washed);
});

const AMY: SanitizerContext = { homeDir: "/home/amy", hostName: "secret-workstation" };
const AnyJsonSchema = z.record(z.string(), z.string());

/** 按里层 JSON 写进去、洗完再解析出来比，路径里的反斜杠在文字里就是双的。 */
const PLAIN_BACKSLASH_PATHS = [
  String.raw`App\Users\UserController`,
  String.raw`src\Users\index.ts`,
  String.raw`src\home\index.ts`,
  String.raw`D:\work\Users\index.ts`,
  String.raw`my-app\Users\index.ts`,
] as const;

it.each(withContexts(PLAIN_BACKSLASH_PATHS.map((path) => ({ path }))))(
  "补定 16：$side 里嵌着的 JSON 有 $path，一字不变，仍解析得开",
  ({ passWith, path }) => {
    const text = JSON.stringify({ path, log: `第一行\n${path}\n改 ${path}:3` });
    expect(passWith(text, AMY)).toBe(text);
    expect(passWith(`改 ${path} 失败`, AMY)).toBe(`改 ${path} 失败`);
  },
);

it.each(withContexts([
  { path: String.raw`\home\amyx\a`, washed: String.raw`~\a` },
  { path: String.raw`\home\amy\a`, washed: String.raw`~\a` },
  { path: String.raw`\Users\bob\a`, washed: String.raw`~\a` },
  { path: String.raw`C:\Users\bob`, washed: "~" },
]))("补定 16：$side 里嵌着的 JSON 有真家目录 $path，开头和转义换行后面的都洗", ({ passWith, path, washed }) => {
  const recordOf = (home: string): Record<string, string> => ({ cwd: home, log: `第一行\n${home}\r\n${home}\t${home}`, note: `读不到 ${home}` });
  expect(parseJson(passWith(JSON.stringify(recordOf(path)), AMY), AnyJsonSchema)).toEqual(recordOf(washed));
});
