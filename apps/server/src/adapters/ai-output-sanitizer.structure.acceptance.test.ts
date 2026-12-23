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
  remoteMachines: [{ machineCode: "m2", name: "remote-laptop", host: "", target: "" }],
};

function asObject(value: unknown): object {
  if (typeof value !== "object" || value === null) throw new Error("这里应当是对象或数组");
  return value;
}

function readAt(value: unknown, path: readonly (string | number)[]): unknown {
  return path.reduce<unknown>((node, key) => Reflect.get(asObject(node), key), value);
}

function valuesOf(value: unknown): unknown[] {
  return Object.values(asObject(value));
}

function keysOf(value: unknown): string[] {
  return Object.keys(asObject(value));
}

function sanitizeErrorParams(params: Readonly<Record<string, unknown>>, context: SanitizerContext): unknown {
  const data = { params, retryable: false, aiHint: "fix_input" };
  const error = new ORPCError("INVALID_INPUT", { status: 400, message: "INVALID_INPUT", data });
  return readAt(sanitizeAiOutputError(error, context).data, ["params"]);
}

function nest(depth: number, leaf: unknown): unknown {
  let node = leaf;
  for (let level = 0; level < depth; level += 1) {
    node = level % 2 === 0 ? { child: node, level } : [node, level];
  }
  return node;
}

function viaErrorData(value: unknown): unknown {
  return readAt(sanitizeErrorParams({ value }, CONTEXT), ["value"]);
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

const SECRET_FIELD_NAMES: readonly { readonly kind: string; readonly name: string; readonly secret: string }[] = [
  { kind: "邮箱", name: `${EMAIL} 的额度`, secret: "alice.zhang" },
  { kind: "本机家目录", name: "/srv/people/alice/repo", secret: "/srv/people/alice" },
  { kind: "别的设备的家目录", name: "/home/carol/work", secret: "carol" },
  { kind: "令牌", name: "orca_super_secret_token_999999", secret: "secret_token" },
  { kind: "登记过的密钥", name: EXTRA_SECRET, secret: EXTRA_SECRET },
];

const FIELD_NAME_AT_EXIT = TREE_EXITS.flatMap(({ exit, passTree }) =>
  SECRET_FIELD_NAMES.map((entry) => ({ exit, passTree, ...entry })),
);

it.each(FIELD_NAME_AT_EXIT)("标准 2：$exit 的字段名里的「$kind」洗掉，值照旧在", ({ passTree, name, secret }) => {
  const out = passTree({ top: { [name]: "外层的值" }, list: [{ deep: { [name]: { count: 3 } } }] });
  expect(JSON.stringify(out)).not.toContain(secret);
  expect(valuesOf(readAt(out, ["top"]))).toEqual(["外层的值"]);
  expect(valuesOf(readAt(out, ["list", 0, "deep"]))).toEqual([{ count: 3 }]);
});

it.each(TREE_EXITS)("标准 3：$exit 里几个字段名洗完撞成同一个，每份值都还在", ({ passTree }) => {
  const out = passTree({ "a.one@example.com": "甲", "b.two@example.com": "乙", "c.three@example.com": ["丙"] });
  expect(JSON.stringify(out)).not.toContain("example.com");
  expect(valuesOf(out)).toHaveLength(3);
  expect(valuesOf(out)).toEqual(expect.arrayContaining(["甲", "乙", ["丙"]]));
});

it.each(TREE_EXITS)("标准 3：$exit 里洗过的字段名撞上本来就叫这个名字的字段，两份值都还在", ({ passTree }) => {
  const washedName = keysOf(passTree({ [EMAIL]: "甲" })).join("");
  for (const input of [{ [EMAIL]: "甲", [washedName]: "乙" }, { [washedName]: "乙", [EMAIL]: "甲" }]) {
    const values = valuesOf(passTree(input));
    expect(values).toHaveLength(2);
    expect(values).toEqual(expect.arrayContaining(["甲", "乙"]));
  }
});

it.each(TREE_EXITS)("标准 3：$exit 里平常的字段名一字不改，里面有机器名也不换", ({ passTree }) => {
  const input = {
    "remote-laptop": 1,
    "secret-workstation": 2,
    "vitest@4.1.2": 3,
    "git@github.com:acme/widget.git": 4,
    "@orca-board/contract": 5,
    "带 空格 的名字": 6,
    skippedByReason: { machine_busy: 7, "quota_unknown:no_data": 8 },
  };
  expect(passTree(input)).toEqual(input);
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
  selectedMachineCode: "m12",
  targetMachineCodes: ["m12", "m3", "m12"],
  requiredMachineCode: "m12",
  rootRoleId: "worker",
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
  expect(sanitizeErrorParams(paramsOf("worker"), COLLIDING_CONTEXT)).toEqual(paramsOf("m2"));
});

it.each(["from", "address", "leadTerminalId", "baseTerminalId"])(
  "标准 2：%s 里可能装着带机器名的终端地址，机器名照样换",
  (field) => {
    const recordOf = (place: string): unknown => ({ [field]: `${place}/t3`, nested: [{ [field]: `${place}:w1` }] });
    expect(sanitizeAiOutput(recordOf("remote-laptop"), CONTEXT)).toEqual(recordOf("m2"));
    expect(viaErrorData(recordOf("remote-laptop"))).toEqual(recordOf("m2"));
  },
);

it.each(Object.keys(ID_FIELDS))("标准 2：编号字段 %s 只是不换机器名，混进去的邮箱和家目录照样洗", (field) => {
  const text = `x ${EMAIL} /home/carol/a`;
  const record = { [field]: field === "targetMachineCodes" ? ["m3", text] : text };
  const inOutput = JSON.stringify(sanitizeAiOutput(record, CONTEXT));
  const inError = JSON.stringify(viaErrorData(record));
  for (const output of [inOutput, inError]) {
    expect(output).toContain(`"${field}":`);
    expect(output).not.toContain("alice.zhang");
    expect(output).not.toContain("carol");
  }
});
