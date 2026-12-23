import { parseJson } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import { sanitizeAiOutput } from "./ai-output-sanitizer.ts";
import { sanitizeLogFields, sanitizeLogString, type SanitizerContext } from "./log-sanitizer.ts";

/** 「不能漏」的几条：贴着别的字、换了写法的敏感片段照样洗掉，旁边的字留着。 */

const RED = "\u001b[31m";
const RESET = "\u001b[0m";
const CURSOR_RIGHT = "\u001b[1C";

function dropColors(text: string): string {
  return [RED, RESET, CURSOR_RIGHT].reduce((rest, code) => rest.replaceAll(code, ""), text);
}

function contextWith(target: string, homeDir = "/srv/people/alice"): SanitizerContext {
  return {
    homeDir,
    hostName: "secret-workstation",
    remoteMachines: [{ machineCode: "m2", name: "remote-laptop", host: "", target }],
  };
}

const CONTEXT = contextWith("bob@acme.com");

interface Side {
  readonly side: string;
  readonly pass: (text: string, context: SanitizerContext) => string;
  /** 日志本来就去掉颜色码，出口一个不少。 */
  readonly shown: (text: string) => string;
}

const LOG: Side = { side: "日志", pass: sanitizeLogString, shown: dropColors };
const OUTPUT: Side = {
  side: "出口",
  pass: (text, context) => z.string().parse(sanitizeAiOutput(text, context)),
  shown: (text) => text,
};
const SIDES = [LOG, OUTPUT] as const;

interface Leak {
  readonly kind: string;
  readonly before: string;
  readonly secret: string;
  readonly after: string;
  /** 输出里一个都不能剩的字。 */
  readonly gone: readonly string[];
  readonly context?: SanitizerContext;
}

function onEachSide<T extends object>(cases: readonly T[]): (Side & T)[] {
  return SIDES.flatMap((side) => cases.map((entry) => ({ ...side, ...entry })));
}

/** 哪里不对就列出来，全对是空的。 */
function findProblems({ pass, shown, before, secret, after, gone, context = CONTEXT }: Side & Leak): string[] {
  const out = pass(before + secret + after, context);
  const colors = (text: string): number => text.split("\u001b").length;
  return [
    ...gone.filter((word) => out.includes(word)).map((word) => `漏了 ${word}`),
    ...(out.startsWith(shown(before)) ? [] : ["前文变了"]),
    ...(out.slice(shown(before).length).endsWith(shown(after)) ? [] : ["后文变了"]),
    ...(colors(out) === colors(shown(before + secret + after)) ? [] : ["颜色码少了或多了"]),
  ].map((problem) => `${problem}：${JSON.stringify(out)}`);
}

const LONG_TARGET = contextWith("bob@corp.example.com.au");

const NEAR_REGISTERED: readonly Leak[] = [
  { kind: "少一个字母", before: "找 ", secret: "bob@acme.co", after: " 处理", gone: ["bob", "acme"] },
  { kind: "后面多 _1", before: "找 ", secret: "bob@acme.com_1", after: " 处理", gone: ["bob", "acme"] },
  { kind: "后面多一级域名", before: "找 ", secret: "bob@acme.com.au", after: " 处理", gone: ["bob", "acme"] },
  { kind: "用户名少一个字母", before: "找 ", secret: "ob@acme.com", after: " 处理", gone: ["ob@", "acme"] },
  { kind: "用户名前面多一个下划线", before: "找 ", secret: "_bob@acme.com", after: " 处理", gone: ["bob", "acme"] },
  { kind: "用户名前面多一个横线", before: "找 ", secret: "-bob@acme.com", after: " 处理", gone: ["bob", "acme"] },
  { kind: "少一级域名", before: "找 ", secret: "bob@corp.example.com", after: " 处理", gone: ["bob", "corp"], context: LONG_TARGET },
];

it.each(onEachSide(NEAR_REGISTERED))("补定 1：$side 里跟登记地址只差一点的邮箱照样洗：$kind", (entry) => {
  expect(findProblems(entry)).toEqual([]);
});

it.each(SIDES)("补定 1：$side 里登记的那个地址还是换成机器代号", ({ pass }) => {
  expect(pass("连 bob@acme.com 失败", CONTEXT)).toBe("连 m2 失败");
});

const TAILNET_HOST = ["dev-mac", "tail-42ef", "ts", "net"].join(".");

/** 登记的地址里有一截会先被别的规则换掉，用户名就单独剩下来。 */
const REGISTERED_ADDRESSES = [
  { kind: "Tailscale 域名", target: `carol@${TAILNET_HOST}`, hostName: "secret-workstation" },
  { kind: "域名第一段跟本机名相同", target: "carol@workbench.example.net", hostName: "workbench" },
  { kind: "域名第一段跟去掉 .local 的本机名相同", target: "carol@workbench.example.net", hostName: "workbench.local" },
  { kind: "地址就是本机名", target: "carol@workbench", hostName: "workbench" },
].map(({ kind, target, hostName }) => ({ kind, target, context: { ...contextWith(target), hostName } }));

it.each(onEachSide(REGISTERED_ADDRESSES))("补定 12：$side 里登记的地址整个换成机器代号：$kind", ({ pass, target, context }) => {
  expect(pass(`连 ${target} 失败`, context)).toBe("连 m2 失败");
  expect(pass(`scp a.ts ${target}:/srv/a.ts，再连 ${target.toUpperCase()}。`, context)).toBe("scp a.ts m2:/srv/a.ts，再连 m2。");
});

it.each(onEachSide(REGISTERED_ADDRESSES.slice(0, 3)))("补定 12：$side 里同一台机器上别的用户名也不露出来：$kind", (entry) => {
  const secret = entry.target.replace("carol", "dave");
  expect(findProblems({ ...entry, before: "连 ", secret, after: " 失败", gone: ["dave"] })).toEqual([]);
});

it.each(SIDES)("补定 12：$side 里没带用户名的本机名还是换成 m1，域名照样洗", ({ pass }) => {
  const [tailnet, sameName] = REGISTERED_ADDRESSES;
  expect(pass("在 workbench 上失败", sameName?.context ?? CONTEXT)).toBe("在 m1 上失败");
  expect(pass(`打开 https://${TAILNET_HOST}:8443/a`, tailnet?.context ?? CONTEXT)).toMatch(/^打开 https:\/\/(?!.*(?:dev-mac|tail-42ef)).+:8443\/a$/u);
});

const ENCODED_EMAILS: readonly Leak[] = [
  { kind: "单独出现", before: "账号 ", secret: "bob%40corp.com", after: " 登录失败", gone: ["bob", "corp"] },
  {
    kind: "在登录跳转网址里",
    before: "打开 https://sso.example.org/login?login_hint=",
    secret: "bob%40corp.com",
    after: "&next=1",
    gone: ["bob", "corp"],
  },
  { kind: "加号也编码了", before: "?user=", secret: "bob%2Bci%40corp.com", after: "&next=1", gone: ["bob", "corp"] },
];

it.each(onEachSide(ENCODED_EMAILS))("补定 2：$side 里网址编码的邮箱洗掉：$kind", (entry) => {
  expect(findProblems(entry)).toEqual([]);
});

it.each(SIDES)("补定 2：$side 里网址编码的包名和版本号不当成邮箱", ({ pass }) => {
  const text = "下载 https://registry.example.org/react%4018.2.0 失败";
  expect(pass(text, CONTEXT)).toBe(text);
});

const GH_TOKEN = `ghp_${"a1B2".repeat(9)}`;

const GLUED: readonly { readonly what: string; readonly head: string; readonly secret: string; readonly gone: readonly string[] }[] = [
  { what: "orca 令牌", head: "", secret: "orca_super_secret_token_999999", gone: ["orca_", "secret_token"] },
  { what: "GitHub 令牌", head: "", secret: GH_TOKEN, gone: ["ghp_", "a1B2"] },
  { what: "Bearer 令牌", head: "Bearer ", secret: "made_up_value_1234567890", gone: ["made_up", "1234567890"] },
  { what: "机器名", head: "", secret: "remote-laptop", gone: ["remote", "laptop"] },
];

const COLOR_GLUES = [`OK${RED}`, `host${CURSOR_RIGHT}`] as const;
const ESCAPE_GLUES = [String.raw`第一行\n`, String.raw`第一列\t`, String.raw`第一行\r`, String.raw`第一行\r\n`] as const;

const AFTER_COLOR: readonly Leak[] = [
  ...GLUED.flatMap(({ what, head, secret, gone }) =>
    COLOR_GLUES.map((glue) => ({
      kind: `${what}，前面是 ${JSON.stringify(glue)}`, before: glue + head, secret, after: `${RESET} 失效`, gone,
    })),
  ),
  { kind: "邮箱，颜色码前是中文", before: `账号${RED}`, secret: "dev@corp.com", after: `${RESET} 失效`, gone: ["dev@", "corp"] },
  { kind: "邮箱，颜色码前是字母", before: "", secret: `OK${RED}dev@corp.com`, after: `${RESET} 失效`, gone: ["dev@", "corp"] },
  { kind: "机器名，颜色码后面紧跟字母", before: `在 ${RED}`, secret: "remote-laptop", after: `${RESET}failed`, gone: ["remote", "laptop"] },
];

it.each(onEachSide(AFTER_COLOR))("补定 3：$side 里紧贴颜色码的照样洗：$kind", (entry) => {
  expect(findProblems(entry)).toEqual([]);
});

const COLOR_INSIDE: readonly Leak[] = [
  { kind: "orca 令牌", before: "令牌 ", secret: `orca_super_${RED}secret_token_999999`, after: " 失效", gone: ["orca_", "super", "secret_token"] },
  { kind: "GitHub 令牌", before: "令牌 ", secret: GH_TOKEN.slice(0, 12) + RED + GH_TOKEN.slice(12), after: " 失效", gone: ["ghp_", "a1B2"] },
  { kind: "邮箱", before: "账号 ", secret: `dev@exam${RED}ple.com`, after: " 失效", gone: ["dev", "exam", "ple"] },
  { kind: "机器名", before: "在 ", secret: `remote-${RED}laptop`, after: " 上", gone: ["remote", "laptop"] },
];

it.each(onEachSide(COLOR_INSIDE))("补定 3：$side 里颜色码夹在中间的不留半截：$kind", (entry) => {
  expect(findProblems(entry)).toEqual([]);
});

const AFTER_ESCAPE: readonly Leak[] = ESCAPE_GLUES.flatMap((glue) =>
  [...GLUED, { what: "邮箱", head: "", secret: "dev@corp.com", gone: ["dev", "corp"] }].map(({ what, head, secret, gone }) => ({
    kind: `${what}，前面是 ${glue}`, before: glue + head, secret, after: String.raw`\n下一行`, gone,
  })),
);

it.each(onEachSide(AFTER_ESCAPE))("补定 3：$side 里紧贴转义换行的照样洗：$kind", (entry) => {
  expect(findProblems(entry)).toEqual([]);
});

it.each(SIDES)("补定 3、9：$side 里嵌着的 JSON 洗完仍解析得开，换行还在", ({ pass }) => {
  const lines = ["开头", "dev@corp.com", "orca_super_secret_token_999999", "remote-laptop", "结尾"];
  const { log } = parseJson(pass(JSON.stringify({ log: lines.join("\n") }), CONTEXT), z.object({ log: z.string() }));
  expect(log).not.toMatch(/dev@|orca_|remote-laptop/u);
  expect(log.split("\n")).toHaveLength(lines.length);
  expect(log).toMatch(/^开头\n[\s\S]*\n结尾$/u);
});

/** 颜色码写成转义文字：日志和 JSON 里常见，跟真的颜色码不同，这几个字本身要留着。 */
const ESCAPED_COLORS = [
  String.raw`\u001b[31m`,
  String.raw`\u001B[1;31m`,
  String.raw`\x1b[31m`,
  String.raw`\x1b[38;5;196m`,
  String.raw`\033[31m`,
] as const;

const AFTER_ESCAPED_COLOR: readonly Leak[] = ESCAPED_COLORS.flatMap((color) =>
  [...GLUED, { what: "邮箱", head: "", secret: "dev@corp.com", gone: ["dev", "corp"] }].map(({ what, head, secret, gone }) => ({
    kind: `${what}，前面是 ${color}`, before: `OK${color}${head}`, secret, after: String.raw`\u001b[0m 失效`, gone,
  })),
);

it.each(onEachSide(AFTER_ESCAPED_COLOR))("补定 11：$side 里紧跟在转义颜色码后面的照样洗：$kind", (entry) => {
  expect(findProblems(entry)).toEqual([]);
});

it.each(SIDES)("补定 11：$side 里嵌着的 JSON 带转义颜色码，洗完仍解析得开，颜色码还在", ({ pass }) => {
  const secrets = ["dev@corp.com", "orca_super_secret_token_999999", "remote-laptop"];
  const lines = ["开头", ...secrets.map((secret) => `${RED}${secret}${RESET}`), "结尾"];
  const { log } = parseJson(pass(JSON.stringify({ log: lines.join("\n") }), CONTEXT), z.object({ log: z.string() }));
  expect(log).not.toMatch(/dev@|orca_|remote-laptop/u);
  const washed = log.split("\n");
  expect(washed).toHaveLength(lines.length);
  expect([washed[0], washed.at(-1)]).toEqual(["开头", "结尾"]);
  expect(washed.slice(1, -1).filter((line) => line.startsWith(RED) && line.endsWith(RESET))).toHaveLength(secrets.length);
});

it.each(onEachSide(ESCAPED_COLORS.map((color) => ({ color }))))(
  "补定 11：$side 里转义颜色码 $color 后面不是敏感内容的，一字不差",
  ({ pass, color }) => {
    const text = `${color}失败 2 个 ${color}git@github.com:acme/widget.git ${color}react@18.x ${color}done`;
    expect(pass(text, CONTEXT)).toBe(text);
  },
);

const FIELD_SIDES = [
  { side: "日志", passFields: (fields: Readonly<Record<string, unknown>>): unknown => sanitizeLogFields(fields, CONTEXT) },
  { side: "出口", passFields: (fields: Readonly<Record<string, unknown>>): unknown => sanitizeAiOutput(fields, CONTEXT) },
] as const;

const FIELD_NAMES = [
  { kind: "邮箱中间夹颜色码", name: `dev@exam${RED}ple.com`, gone: ["dev@", "ple.com"] },
  { kind: "令牌中间夹颜色码", name: `orca_super_${RED}secret_token_999999`, gone: ["orca_", "secret_token"] },
  { kind: "令牌紧贴颜色码", name: `OK${RED}orca_super_secret_token_999999`, gone: ["orca_", "secret_token"] },
  { kind: "令牌紧贴转义换行", name: String.raw`OK\norca_super_secret_token_999999`, gone: ["orca_", "secret_token"] },
  { kind: "网址编码的邮箱", name: "bob%40corp.com", gone: ["bob", "corp"] },
  { kind: "令牌紧贴转义颜色码", name: String.raw`OK\u001b[31morca_super_secret_token_999999`, gone: ["orca_", "secret_token"] },
  { kind: "邮箱紧贴转义颜色码", name: String.raw`OK\x1b[31mdev@corp.com`, gone: ["dev@", "corp"] },
] as const;

it.each(FIELD_SIDES.flatMap((side) => FIELD_NAMES.map((entry) => ({ ...side, ...entry }))))(
  "补定 2、3、4、11：$side 的字段名照样洗，值还在：$kind",
  ({ passFields, name, gone }) => {
    const out = JSON.stringify(passFields({ [name]: "外层的值", nested: { [name]: "里层的值" } }));
    for (const word of gone) expect(out).not.toContain(word);
    expect(out).toContain("外层的值");
    expect(out).toContain("里层的值");
  },
);

it("补定 4：日志的字段名去掉颜色码，字还在", () => {
  expect(sanitizeLogFields({ [`${RED}状态${RESET}`]: "正常", nested: { [`exit${RED}Code`]: 3 } }, CONTEXT)).toEqual({
    状态: "正常",
    nested: { exitCode: 3 },
  });
});

const KEY_LABELS = ["PRIVATE KEY", "RSA PRIVATE KEY", "OPENSSH PRIVATE KEY"] as const;

/** 只截到后半段的私钥：第一行是半行，末行带补位的等号。 */
function cutKeyTail(label: string, newline: string): string {
  const fullLine = "FAKEBODY".repeat(8);
  return ["KEBODY", fullLine, fullLine, "FAKETAIL9+/x==", `-----END ${label}-----`].join(newline);
}

const CUT_KEYS = KEY_LABELS.flatMap((label) =>
  [{ newline: "\n", how: "真换行" }, { newline: "\r\n", how: "回车换行" }, { newline: String.raw`\n`, how: "转义换行" }].map(
    (entry) => ({ label, ...entry }),
  ),
);

it.each(CUT_KEYS)("补定 5：出口里只有 END 的 $label，连着的正文洗掉，前后的话留着（$how）", ({ label, newline }) => {
  const problems = findProblems({
    ...OUTPUT,
    kind: label,
    before: `部署日志${newline}deploy failed at step 3${newline}最后几行：${newline}`,
    secret: cutKeyTail(label, newline),
    after: `${newline}结论：重装`,
    gone: ["KEBODY", "FAKETAIL", "x=="],
  });
  expect(problems).toEqual([]);
});

it.each(CUT_KEYS)("补定 5：日志里只有 END 的 $label，正文找不到（$how）", ({ label, newline }) => {
  const out = sanitizeLogString(`部署日志${newline}${cutKeyTail(label, newline)}${newline}结论：重装`, CONTEXT);
  expect(out).not.toMatch(/KEBODY|FAKETAIL|x==/u);
});

it.each(KEY_LABELS)("补定 5：出口里前面有一把完整的 %s，中间的话留着", (label) => {
  const full = [`-----BEGIN ${label}-----`, "FAKEBODY".repeat(8), `-----END ${label}-----`].join("\n");
  const out = OUTPUT.pass(`开头\n${full}\n两把中间的话：\n${cutKeyTail(label, "\n")}\n结尾`, CONTEXT);
  expect(out).not.toMatch(/KEBODY|FAKETAIL/u);
  expect(out).toMatch(/^开头\n[\s\S]*\n两把中间的话：\n[\s\S]*\n结尾$/u);
});

it.each(SIDES)("补定 5：$side 里证书的后半段不是私钥，一字不差", ({ pass }) => {
  const text = `证书：\n${"FAKECERT".repeat(8)}\n-----END CERTIFICATE-----\n结论：没过期`;
  expect(pass(text, CONTEXT)).toBe(text);
});

const DASHED_HOME = contextWith("", "/home/alice-smith");

const HOME_SPELLINGS: readonly Leak[] = [
  { kind: "网址编码", before: "?cwd=", secret: "%2Fhome%2Fcarol", after: "%2Fwork&n=1", gone: ["carol"] },
  { kind: "网址编码，小写", before: "?cwd=", secret: "%2fhome%2fcarol", after: "%2fwork&n=1", gone: ["carol"] },
  { kind: "网址编码的 macOS 家目录", before: "?cwd=", secret: "%2FUsers%2Fbob", after: "%2Fwork&n=1", gone: ["bob"] },
  { kind: "网址编码的本机家目录", before: "?cwd=", secret: "%2Fsrv%2Fpeople%2Falice", after: "%2Fwork&n=1", gone: ["alice"] },
  { kind: "双反斜杠", before: "读不到 ", secret: String.raw`C:\\Users\\bob`, after: String.raw`\\repo\\a.ts 这个文件`, gone: ["bob"] },
  { kind: "对话目录名", before: "projects/", secret: "-home-carol", after: "-work-app/a.jsonl", gone: ["carol"] },
  { kind: "macOS 的对话目录名", before: "projects/", secret: "-Users-bob", after: "-work-app/a.jsonl", gone: ["bob"] },
  { kind: "本机家目录变的目录名", before: "projects/", secret: "-srv-people-alice", after: "-repo/a.jsonl", gone: ["alice"] },
  { kind: "用户名带横线的本机目录名", before: "projects/", secret: "-home-alice-smith", after: "-repo/a.jsonl", gone: ["alice", "smith"], context: DASHED_HOME },
];

it.each(onEachSide(HOME_SPELLINGS))("补定 6：$side 里家目录的别种写法洗掉：$kind", (entry) => {
  expect(findProblems(entry)).toEqual([]);
});

it.each(onEachSide([
  { kind: "带 home 的普通名字", text: "改 apps/board/src/my-home-page.ts，分支 feat-home-page-2" },
  { kind: "网址编码的普通路径", text: "跳到 ?next=%2Fapi%2Fhome%2Fpage&n=1" },
]))("补定 6：$side 里不是家目录的一字不差：$kind", ({ pass, text }) => {
  expect(pass(text, CONTEXT)).toBe(text);
});
