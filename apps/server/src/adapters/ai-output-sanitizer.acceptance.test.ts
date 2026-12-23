import {
  ACCOUNT_SELECTION_SKIP_REASONS,
  AI_HINT_CODES,
  ALL_ERROR_CODES,
  MACHINE_SKIP_REASONS,
} from "@orca-board/contract";
import { ORPCError } from "@orpc/server";
import { expect, it } from "vitest";
import { sanitizeAiOutput, sanitizeAiOutputError } from "./ai-output-sanitizer.ts";
import type { SanitizerContext } from "./log-sanitizer.ts";

const EMAIL = "alice.zhang+ci@mail.example.com";
const EXTRA_SECRET = "made-up-registered-secret";

const CONTEXT: SanitizerContext = {
  homeDir: "/srv/people/alice",
  hostName: "secret-workstation",
  extraSecrets: [EXTRA_SECRET],
  remoteMachines: [
    { machineCode: "m2", name: "remote-laptop", host: "corp-laptop.local", target: "user@corp-laptop.local" },
  ],
};

function readAt(value: unknown, path: readonly (string | number)[]): unknown {
  let node = value;
  for (const key of path) {
    if (typeof node !== "object" || node === null) {
      throw new Error(`返回里走不到 ${path.join(".")}，断在 ${String(key)}`);
    }
    node = Reflect.get(node, key);
  }
  return node;
}

function buildInputError(message: string, params: Readonly<Record<string, unknown>>): ORPCError<string, unknown> {
  return new ORPCError("INVALID_INPUT", {
    status: 400,
    message,
    data: { params, retryable: false, aiHint: "fix_input" },
  });
}

/** 同一段文字从一个出口过一遍，拿回 AI 看得到的每一处。 */
const EXITS: readonly { readonly exit: string; readonly pass: (text: string) => readonly unknown[] }[] = [
  {
    exit: "返回",
    pass: (text) => {
      const out = sanitizeAiOutput({ summary: text, reports: [{ detail: text }] }, CONTEXT);
      return [readAt(out, ["summary"]), readAt(out, ["reports", 0, "detail"])];
    },
  },
  {
    exit: "返回本身就是一段文字",
    pass: (text) => [sanitizeAiOutput(text, CONTEXT)],
  },
  {
    exit: "报错的 message",
    pass: (text) => [sanitizeAiOutputError(buildInputError(text, {}), CONTEXT).message],
  },
  {
    exit: "报错的 data",
    pass: (text) => {
      const { data } = sanitizeAiOutputError(
        buildInputError("INVALID_INPUT", { detail: text, checks: [{ reason: text }] }),
        CONTEXT,
      );
      return [readAt(data, ["params", "detail"]), readAt(data, ["params", "checks", 0, "reason"])];
    },
  },
];

interface Sample {
  readonly kind: string;
  readonly before: string;
  readonly secret: string;
  readonly after: string;
}

const SAMPLES: readonly Sample[] = [
  { kind: "邮箱", before: "联系 ", secret: EMAIL, after: " 处理" },
  { kind: "尖括号里的邮箱", before: "作者 Alice <", secret: EMAIL, after: ">，已提交" },
  { kind: "紧贴中文的邮箱", before: "发给", secret: "dev@example.com", after: "。没有回音" },
  { kind: "后面跟冒号的邮箱", before: "账号 ", secret: "dev@example.com", after: ": permission denied" },
  { kind: "名字以 git 结尾的邮箱", before: "账号 ", secret: "legit@example.com", after: " 登录失败" },
  { kind: "本机家目录", before: "读不到 ", secret: "/srv/people/alice", after: "/repo/a.ts 这个文件" },
  { kind: "别的设备的 Linux 家目录", before: "读不到 ", secret: "/home/carol", after: "/work/b.ts 这个文件" },
  { kind: "别的设备的 macOS 家目录", before: "cwd=", secret: "/Users/bob", after: "/project；退出码 1" },
  { kind: "Bearer 令牌", before: "带着 ", secret: "Bearer secret_token_1234567890", after: " 去请求" },
  { kind: "orca 令牌", before: "令牌 ", secret: "orca_super_secret_token_999999", after: " 失效" },
  { kind: "GitHub 令牌", before: "GH=", secret: `ghp_${"a1B2".repeat(9)}`, after: " 失效" },
  { kind: "网址里的密码", before: "拉取 https://bot:", secret: "pass123", after: "@buildhost/a 失败" },
  { kind: "网址参数里的令牌", before: "打开 https://buildhost/a?token=", secret: "abc999", after: "&page=2 失败" },
  { kind: "登记过的密钥", before: "密钥 ", secret: EXTRA_SECRET, after: " 不对" },
  { kind: "本机机器名", before: "在 ", secret: "secret-workstation", after: " 上失败" },
  { kind: "登记过的机器名", before: "在 ", secret: "remote-laptop", after: " 上失败" },
  { kind: "登记过的机器地址", before: "连 ", secret: "corp-laptop.local", after: ":22 超时" },
  {
    kind: "Tailscale 域名",
    before: "打开 https://",
    secret: ["dev-mac", "tail-42ef", "ts", "net"].join("."),
    after: ":8443/board 失败",
  },
];

const SAMPLE_AT_EXIT = EXITS.flatMap(({ exit, pass }) => SAMPLES.map((sample) => ({ exit, pass, ...sample })));

function expectOnlySecretReplaced(output: unknown, sample: Pick<Sample, "before" | "secret" | "after">): void {
  expect(output).toBeTypeOf("string");
  const text = String(output);
  expect(text).not.toContain(sample.secret);
  expect(text.startsWith(sample.before), `前文变了：${text.slice(0, 200)}`).toBe(true);
  expect(text.endsWith(sample.after), `后文变了：${text.slice(-200)}`).toBe(true);
}

it.each(SAMPLE_AT_EXIT)("标准 2、3：$exit 里的「$kind」洗掉，前后文一字不差", ({ pass, before, secret, after }) => {
  const outputs = pass(`${before}${secret}${after}`);
  expect(outputs.length).toBeGreaterThan(0);
  for (const output of outputs) {
    expectOnlySecretReplaced(output, { before, secret, after });
  }
});

it.each(EXITS)("标准 2：$exit 里登记过的机器名换成机器代号", ({ pass }) => {
  for (const output of pass("在 remote-laptop 上失败")) {
    expect(output).toBe("在 m2 上失败");
  }
});

it.each(EXITS)("标准 2：$exit 里同一句出现多次、几样混在一起，全都洗掉", ({ pass }) => {
  const mixed = `${EMAIL} 在 remote-laptop 的 /home/carol/a 用 ${EXTRA_SECRET}；${EMAIL} 又在 remote-laptop 的 /home/carol/b 重试`;
  for (const output of pass(mixed)) {
    for (const secret of ["alice.zhang", "mail.example.com", "remote-laptop", "carol", EXTRA_SECRET]) {
      expect(output).not.toContain(secret);
    }
    expect(output).toContain("又在 m2 的 ");
    expect(output).toContain("/b 重试");
  }
});

it.each(EXITS)("标准 3：$exit 里的令牌换掉以后不多出别的字，出现在哪个位置都换成同一个样子", ({ pass }) => {
  const token = "orca_super_secret_token_999999";
  for (const output of pass(`Bearer secret_token_1234567890|${token}|中间隔着一些字|${token}|Bearer secret_token_1234567890`)) {
    expect(output).not.toContain("secret_token");
    const parts = String(output).split("|");
    expect(parts).toHaveLength(5);
    expect(parts[2]).toBe("中间隔着一些字");
    expect(parts[3]).toBe(parts[1]);
    expect(parts[4]).toBe(parts[0]);
  }
});

const PRIVATE_KEY_LABELS = ["PRIVATE KEY", "RSA PRIVATE KEY", "OPENSSH PRIVATE KEY"] as const;

function fakePrivateKey(label: string, body: string): string {
  return [`-----BEGIN ${label}-----`, body, body, `-----END ${label}-----`].join("\n");
}

const KEY_AT_EXIT = EXITS.flatMap(({ exit, pass }) => PRIVATE_KEY_LABELS.map((label) => ({ exit, pass, label })));

it.each(KEY_AT_EXIT)("标准 2、3：$exit 里的 $label 只洗 BEGIN 到 END，前后和两把之间的文字还在", ({ pass, label }) => {
  const text = `部署日志第一行\n${fakePrivateKey(label, "FAKEBODYONE")}\n两把钥匙中间的话\n${fakePrivateKey(label, "FAKEBODYTWO")}\n最后的结论：重装`;
  for (const output of pass(text)) {
    expect(output).not.toContain("FAKEBODY");
    expect(output).toMatch(/^部署日志第一行\n[\s\S]*\n两把钥匙中间的话\n[\s\S]*\n最后的结论：重装$/u);
  }
});

const LONG_TEXT = [...Array(400).keys()].map((idx) => `第 ${String(idx)} 行：测试通过`).join("\n");

const UNTOUCHED_TEXTS: readonly { readonly kind: string; readonly text: string }[] = [
  { kind: "超过 1024 字的文字", text: LONG_TEXT },
  { kind: "空白、换行和制表符", text: "  首尾有空格\r\n\t缩进\n\n  " },
  { kind: "终端颜色码", text: "\u001b[31m失败\u001b[0m 2 个" },
  { kind: "带连接符的表情", text: "家人 👨‍👩‍👧 都在" },
  { kind: "git@ 地址", text: "推到 git@github.com:acme/widget.git 失败" },
  { kind: "ssh 写法的 git@ 地址", text: "推到 ssh://git@github.com/acme/widget.git 失败" },
  { kind: "带版本号的包名", text: "升级 vitest@4.1.2，见 node_modules/.pnpm/vitest@4.1.2/node_modules" },
  { kind: "带 @ 的包名和设备组", text: "改 @orca-board/contract，派到 @dev" },
  { kind: "不是家目录的路径", text: "改 apps/server/src/home/users.ts 和 /usr/local/bin/node" },
];

const UNTOUCHED_AT_EXIT = EXITS.flatMap(({ exit, pass }) => UNTOUCHED_TEXTS.map((entry) => ({ exit, pass, ...entry })));

it.each(UNTOUCHED_AT_EXIT)("标准 3：$exit 里的「$kind」一字不差", ({ pass, text }) => {
  for (const output of pass(text)) {
    expect(output).toBe(text);
  }
});

it.each(EXITS)("标准 3：$exit 里超过 1024 字的文字，只有中间和末尾的敏感片段被替换", ({ pass }) => {
  for (const output of pass(`${LONG_TEXT}\n找 ${EMAIL} 看\n${LONG_TEXT}\n在 remote-laptop 上`)) {
    expect(output).not.toContain(EMAIL);
    expect(output).toBeTypeOf("string");
    const text = String(output);
    expect(text.startsWith(`${LONG_TEXT}\n找 `)).toBe(true);
    expect(text.endsWith(` 看\n${LONG_TEXT}\n在 m2 上`)).toBe(true);
  }
});

function nest(depth: number, leaf: unknown): unknown {
  let node = leaf;
  for (let level = 0; level < depth; level += 1) {
    node = level % 2 === 0 ? { child: node, level } : [node, level];
  }
  return node;
}

function viaErrorData(value: unknown): unknown {
  return readAt(sanitizeAiOutputError(buildInputError("INVALID_INPUT", { value }), CONTEXT).data, ["params", "value"]);
}

const TREE_EXITS: readonly { readonly exit: string; readonly passTree: (value: unknown) => unknown }[] = [
  { exit: "返回", passTree: (value) => sanitizeAiOutput(value, CONTEXT) },
  { exit: "报错的 data", passTree: viaErrorData },
];

it.each(TREE_EXITS)("标准 3：$exit 嵌套超过 4 层，最里面照样洗，结构和别的值都不变", ({ passTree }) => {
  const leafOf = (place: string): unknown => ({ note: `在 ${place} 上`, count: 3, done: false, blank: "", extra: null });
  expect(passTree(nest(20, leafOf("remote-laptop")))).toEqual(nest(20, leafOf("m2")));
});

it.each(TREE_EXITS)("标准 3：$exit 的数组超过 50 项，一项不少，靠后的照样洗", ({ passTree }) => {
  const listOf = (place: string): unknown[] =>
    [...Array(130).keys()].map((idx) => (idx % 40 === 39 ? `第 ${String(idx)} 项在 ${place} 上` : { idx }));
  expect(passTree(listOf("remote-laptop"))).toEqual(listOf("m2"));
});

it.each(TREE_EXITS)("标准 3：$exit 里叫 title、code 这类名字的字段照样在，里面的敏感片段照样洗", ({ passTree }) => {
  const fieldsOf = (place: string): unknown => ({
    title: `修 ${place} 的登录`,
    code: "machine_busy",
    msg: `${place} 忙`,
    activity: "正在跑测试",
    token: "没填",
    nested: { title: "第二层的标题", code: 128 },
  });
  expect(passTree(fieldsOf("remote-laptop"))).toEqual(fieldsOf("m2"));
});

it("标准 3：清洗不改动传进来的那一份", () => {
  const build = (): { readonly summary: string; readonly members: { readonly note: string }[] } => ({
    summary: `找 ${EMAIL}`,
    members: [{ note: "在 remote-laptop 上" }],
  });
  const input = build();
  sanitizeAiOutput(input, CONTEXT);
  expect(input).toEqual(build());
});

/** 机器名碰巧跟编号字段里的字一样。 */
const COLLIDING_CONTEXT: SanitizerContext = {
  ...CONTEXT,
  remoteMachines: ["m12", "worker", "queue-7", "claude-opus-5-6"].map((name) => ({
    machineCode: "m2",
    name,
    host: "",
    target: "",
  })),
};

const ID_FIELDS = {
  terminalId: "m12:worker",
  machineCode: "m12",
  queueEntryId: "queue-7",
  role: "worker",
  model: "claude-opus-5-6",
} as const;

it("标准 3：返回里的编号字段不换成机器代号，旁边的自由文字照样换", () => {
  const outputOf = (place: string): unknown => ({
    ...ID_FIELDS,
    summary: `在 ${place} 上失败`,
    members: [{ ...ID_FIELDS, note: `${place} 忙` }],
  });
  expect(sanitizeAiOutput(outputOf("worker"), COLLIDING_CONTEXT)).toEqual(outputOf("m2"));
});

it("标准 3：报错 data 里的编号字段不换成机器代号，旁边的自由文字照样换", () => {
  const paramsOf = (place: string): Readonly<Record<string, unknown>> => ({ ...ID_FIELDS, detail: `在 ${place} 上失败` });
  const out = sanitizeAiOutputError(buildInputError("INVALID_INPUT", paramsOf("worker")), COLLIDING_CONTEXT);
  expect(readAt(out.data, ["params"])).toEqual(paramsOf("m2"));
});

it.each(Object.keys(ID_FIELDS))("标准 2：编号字段 %s 只是不换机器名，混进去的邮箱和家目录照样洗", (field) => {
  const text = `x ${EMAIL} /home/carol/a`;
  const inOutput = readAt(sanitizeAiOutput({ [field]: text }, CONTEXT), [field]);
  const inError = readAt(viaErrorData({ [field]: text }), [field]);
  for (const output of [inOutput, inError]) {
    expect(output).not.toContain("alice.zhang");
    expect(output).not.toContain("carol");
  }
});

const HARD_CODED_MESSAGES = [
  'Unknown input field "worktree.path" is not allowed.',
  'Role "worker" must be layer 1 to run as dispatcher.',
  "Master local API URL is unavailable",
  "issueQueue must not contain duplicate issue numbers.",
  "Hub local machine (m1) is never a remote quote snapshot target",
] as const;

it.each(HARD_CODED_MESSAGES)("标准 6：写死的报错照旧看得到：%s", (message) => {
  const out = sanitizeAiOutputError(buildInputError(message, { field: "worktree.path" }), CONTEXT);
  expect(out.toJSON()).toEqual(buildInputError(message, { field: "worktree.path" }).toJSON());
  expect(sanitizeAiOutput({ checks: [{ message }] }, CONTEXT)).toEqual({ checks: [{ message }] });
});

it("标准 6：写死的报错里夹着敏感片段，只洗掉片段，那句话还在", () => {
  const messageOf = (place: string): string => `Failed to probe helper dependencies on "${place}": exit code 127`;
  const out = sanitizeAiOutputError(
    buildInputError(messageOf("remote-laptop"), { checks: [{ message: messageOf("remote-laptop") }] }),
    CONTEXT,
  );
  expect(out.message).toBe(messageOf("m2"));
  expect(readAt(out.data, ["params", "checks", 0, "message"])).toBe(messageOf("m2"));
});

it.each(ALL_ERROR_CODES)("标准 6：错误码 %s 照旧看得到，状态码和处理提示不变", (code) => {
  const buildCoded = (): ORPCError<string, unknown> =>
    new ORPCError(code, { status: 503, message: code, data: { params: { code }, retryable: true, aiHint: "retry_with_backoff" } });
  const out = sanitizeAiOutputError(buildCoded(), CONTEXT);
  expect(out).toBeInstanceOf(ORPCError);
  expect(out.toJSON()).toEqual(buildCoded().toJSON());
});

it("标准 6：原因码和处理提示照旧看得到", () => {
  const codes = {
    machine: MACHINE_SKIP_REASONS.map((reason) => ({ machineCode: "m3", reason })),
    account: ACCOUNT_SELECTION_SKIP_REASONS.map((reason) => ({ reason })),
    hints: [...AI_HINT_CODES],
  };
  expect(sanitizeAiOutput(codes, CONTEXT)).toEqual(codes);
  expect(viaErrorData(codes)).toEqual(codes);
});
