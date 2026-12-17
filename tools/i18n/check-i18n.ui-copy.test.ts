import { expect, it } from "vitest";
import { checkI18n, type I18nCheckSource, type I18nViolation } from "./check-i18n.ts";

type MessageValue = string | Readonly<Record<string, string>>;
type EntryTriple = readonly [key: string, zh: MessageValue, en: MessageValue];

interface FixtureComments {
  readonly zh?: string;
  readonly en?: string;
}

function serializeDictModule(
  exportName: string,
  entries: readonly (readonly [string, MessageValue])[],
  comment?: string,
): string {
  const header = comment === undefined ? "" : `// ${comment}\n`;
  const body = entries
    .map(([key, value]) => `  ${JSON.stringify(key)}: ${JSON.stringify(value)},`)
    .join("\n");
  return `${header}export const ${exportName} = {\n${body}\n} as const;\n`;
}

function serializeIndexModule(exportName: string, features: readonly string[]): string {
  const imports = features.map((feature) => `import { dict_${feature} } from "./${feature}.ts";`);
  const spreads = features.map((feature) => `...dict_${feature}`).join(", ");
  return `${imports.join("\n")}\nexport const ${exportName} = { ${spreads} } as const;\n`;
}

function createUiCopySource(
  entries: readonly EntryTriple[],
  comments?: FixtureComments,
): I18nCheckSource {
  const grouped = new Map<
    string,
    { zh: (readonly [string, MessageValue])[]; en: (readonly [string, MessageValue])[] }
  >();
  const referencedKeys: string[] = [];

  for (const [key, zhVal, enVal] of entries) {
    const feature = key.split(".")[0] ?? "board";
    const bucket = grouped.get(feature) ?? { zh: [], en: [] };
    bucket.zh.push([key, zhVal]);
    bucket.en.push([key, enVal]);
    grouped.set(feature, bucket);
    referencedKeys.push(key);
  }

  const files: Record<string, string> = {};
  const features = [...grouped.keys()];
  for (const [feature, bucket] of grouped.entries()) {
    const exportName = `dict_${feature}`;
    files[`packages/i18n/zh-CN/${feature}.ts`] = serializeDictModule(exportName, bucket.zh, comments?.zh);
    files[`packages/i18n/en/${feature}.ts`] = serializeDictModule(exportName, bucket.en, comments?.en);
  }
  files["packages/i18n/zh-CN/index.ts"] = serializeIndexModule("zhCnMessages", features);
  files["packages/i18n/en/index.ts"] = serializeIndexModule("enMessages", features);
  files["apps/board/src/ui-copy-refs.ts"] = `export const USED = ${JSON.stringify(referencedKeys)} as const;\n`;

  return {
    listTrackedFiles: () => Promise.resolve(Object.keys(files)),
    readTrackedFileText: (filePath) => Promise.resolve(files[filePath] ?? null),
  };
}

function messagesForKey(violations: readonly I18nViolation[], key: string): string {
  return violations
    .filter((violation) => violation.message.includes(key))
    .map((violation) => violation.message)
    .join("\n");
}

const GUIDANCE_PATTERN = /改|换|替|请|用|避免|禁用|不准|不要|删|去/u;

const FORBIDDEN_TERM_CASES: readonly {
  readonly entry: EntryTriple;
  readonly forbidden: string;
  readonly suggestion: string;
}[] = [
  { entry: ["board.sample_read", "它读到了", "Read"], forbidden: "它读到了", suggestion: "已读" },
  { entry: ["board.sample_conn", "已实时连接", "Live"], forbidden: "已实时连接", suggestion: "已连接" },
  { entry: ["board.sample_mark", "标为看过", "Mark as reviewed"], forbidden: "标为看过", suggestion: "标为已查看" },
  { entry: ["board.sample_revoke", "撤销", "Revoke"], forbidden: "撤销", suggestion: "撤掉" },
  { entry: ["board.sample_regen", "再来一个", "Regenerate code"], forbidden: "再来一个", suggestion: "重新生成配对码" },
  { entry: ["board.sample_running", "正在跑", "In progress"], forbidden: "正在跑", suggestion: "运行中" },
  { entry: ["board.sample_done", "最近跑完", "Recently completed"], forbidden: "最近跑完", suggestion: "最近完成" },
  { entry: ["board.sample_ai", "该 AI 未就绪", "This AI is not ready"], forbidden: "该 AI", suggestion: "这个 AI" },
  { entry: ["board.sample_machine", "那台电脑连不上", "Machine unreachable"], forbidden: "那台电脑", suggestion: "对应电脑" },
  { entry: ["board.sample_ci", "没有 CI 运行", "No CI runs"], forbidden: "没有 CI 运行", suggestion: "暂无 CI 运行记录" },
  { entry: ["board.sample_cmd", "清单生成的命令", "API command"], forbidden: "清单生成的命令", suggestion: "接口命令" },
  { entry: ["board.sample_you", "请您确认", "Please confirm"], forbidden: "您", suggestion: "你" },
  { entry: ["board.sample_en_read", "已读", "Read by AI"], forbidden: "Read by AI", suggestion: "Read" },
  { entry: ["board.sample_en_seen", "标为已查看", "Mark as seen"], forbidden: "Mark as seen", suggestion: "Mark as reviewed" },
];

const COMPLIANT_TERM_ENTRIES: readonly EntryTriple[] = [
  ["board.sample_read", "已读", "Read"],
  ["board.sample_conn", "已连接", "Live"],
  ["board.sample_mark", "标为已查看", "Mark as reviewed"],
  ["board.sample_revoke", "撤掉", "Revoke"],
  ["board.sample_regen", "重新生成配对码", "Regenerate code"],
  ["board.sample_running", "运行中", "In progress"],
  ["board.sample_done", "最近完成", "Recently completed"],
  ["board.sample_ai", "这个 AI 已退出", "This AI has exited"],
  ["board.sample_machine", "对应电脑连不上", "Target machine unreachable"],
  ["board.sample_ci", "暂无 CI 运行记录", "No CI runs"],
  ["board.sample_cmd", "接口命令", "API command"],
  ["board.sample_you", "请你在终端确认", "Confirm in terminal"],
];

it("禁用说法与术语一致：中英禁用词逐条报出键名、规矩与建议说法", async () => {
  const result = await checkI18n(createUiCopySource(FORBIDDEN_TERM_CASES.map((item) => item.entry)));
  expect(result.ok).toBe(false);

  for (const item of FORBIDDEN_TERM_CASES) {
    const [key] = item.entry;
    const keyMessage = messagesForKey(result.violations, key);
    expect(keyMessage).toContain(key);
    expect(keyMessage).toContain(item.forbidden);
    expect(keyMessage.replaceAll(item.forbidden, "")).toContain(item.suggestion);
    expect(keyMessage).toMatch(GUIDANCE_PATTERN);
  }
});

it("禁用说法与术语一致：合规词条全部通过，且源码注释里的禁用词不误报", async () => {
  const result = await checkI18n(
    createUiCopySource(COMPLIANT_TERM_ENTRIES, {
      zh: "历史写法仅作注释：它读到了、已实时连接、标为看过、撤销、加载中...、8 MB",
      en: "Legacy note: Read by AI, Mark as seen, Loading..., 8 MB",
    }),
  );
  expect(result.ok).toBe(true);
  expect(result.violations).toEqual([]);
});

it("省略号规范：拦下中英文三点省略号并提示改为「…」，合规「…」通过", async () => {
  const bad = await checkI18n(
    createUiCopySource([
      ["board.loading_zh", "加载中...", "Loading…"],
      ["board.loading_en", "读取中…", "Loading..."],
    ]),
  );
  expect(bad.ok).toBe(false);
  for (const key of ["board.loading_zh", "board.loading_en"]) {
    const keyMessage = messagesForKey(bad.violations, key);
    expect(keyMessage).toContain(key);
    expect(keyMessage).toContain("…");
    expect(keyMessage).toMatch(/\.{3}|省略号/u);
  }

  const good = await checkI18n(
    createUiCopySource([
      ["board.loading_zh", "加载中…", "Loading…"],
      ["board.loading_en", "读取中…", "Reading…"],
    ]),
  );
  expect(good.ok).toBe(true);
  expect(good.violations).toEqual([]);
});

it("中英文与数字空格：缺空格时报错并提示补空格，留空格与占位符拼接通过", async () => {
  const bad = await checkI18n(
    createUiCopySource([
      ["board.ci_loading", "查看CI 状态", "View CI status"],
      ["conversation.error_image_too_large", "单张图片不能超过8 MiB", "Each image must be 8 MiB or smaller"],
      ["conversation.agent_exited_notice", "这个AI 已退出", "This AI has exited"],
    ]),
  );
  expect(bad.ok).toBe(false);
  for (const key of ["board.ci_loading", "conversation.error_image_too_large", "conversation.agent_exited_notice"]) {
    const keyMessage = messagesForKey(bad.violations, key);
    expect(keyMessage).toContain(key);
    expect(keyMessage).toContain("空格");
  }

  const good = await checkI18n(
    createUiCopySource([
      ["board.ci_loading", "查看 CI 状态", "View CI status"],
      ["board.ci_started_ago", "{duration}前", "{duration} ago"],
      ["board.summary_total", { other: "共 {count} 个 AI" }, { one: "{count} AI", other: "{count} AIs" }],
      ["conversation.error_image_too_large", "单张图片不能超过 8 MiB", "Each image must be 8 MiB or smaller"],
      ["conversation.agent_exited_notice", "这个 AI 已退出", "This AI has exited"],
    ]),
  );
  expect(good.ok).toBe(true);
  expect(good.violations).toEqual([]);
});

it("单位统一：中英文使用 MB 时报错并提示统一改为 MiB，使用 MiB 通过", async () => {
  const bad = await checkI18n(
    createUiCopySource([
      ["conversation.limit_zh", "单张图片不能超过 8 MB", "Limit 8 MiB"],
      ["conversation.limit_en", "单张图片不能超过 8 MiB", "Limit 8 MB"],
    ]),
  );
  expect(bad.ok).toBe(false);
  for (const key of ["conversation.limit_zh", "conversation.limit_en"]) {
    const keyMessage = messagesForKey(bad.violations, key);
    expect(keyMessage).toContain(key);
    expect(keyMessage).toContain("MiB");
    expect(keyMessage).toMatch(/MB|单位/u);
  }

  const good = await checkI18n(
    createUiCopySource([["conversation.limit_ok", "单张图片不能超过 8 MiB", "Limit 8 MiB"]]),
  );
  expect(good.ok).toBe(true);
  expect(good.violations).toEqual([]);
});

const STATUS_TAG_VIOLATIONS: readonly {
  readonly entry: EntryTriple;
  readonly rulePattern: RegExp;
}[] = [
  { entry: ["board.status_working", "它已完成", "Processing"], rulePattern: /它|人称|拟人|状态/u },
  { entry: ["conversation.delivery_read", "他正在等", "Read"], rulePattern: /他|人称|拟人|状态/u },
  { entry: ["board.connection_connected", "已连接了", "Live"], rulePattern: /了|句尾|语气|状态/u },
  { entry: ["board.ci_group_in_progress", "运行中呢", "In progress"], rulePattern: /呢|句尾|语气|状态/u },
  { entry: ["board.devices_stale_badge", "很久没用啦", "Inactive (30+ days)"], rulePattern: /啦|句尾|语气|状态/u },
  { entry: ["conversation.tool_status_running", "完成了。", "Running"], rulePattern: /了|句尾|语气|状态/u },
  { entry: ["conversation.tool_status_failed", "失败吧", "Failed"], rulePattern: /吧|句尾|语气|状态/u },
];

const STATUS_TAG_COMPLIANT: readonly EntryTriple[] = [
  ["board.status_working", "处理中", "Processing"],
  ["conversation.delivery_read", "已读", "Read"],
  ["board.connection_connected", "已连接", "Live"],
  ["board.ci_group_in_progress", "运行中", "In progress"],
  ["board.devices_stale_badge", "很久没用", "Inactive (30+ days)"],
  ["conversation.tool_status_running", "运行中", "Running"],
  ["conversation.tool_status_failed", "失败", "Failed"],
  ["board.empty_body", "在终端里启动后，对话就会自动显示在这里，不用再手动刷新了。", "Conversations appear here."],
  ["cli.error_missing_target", "找不到对应记录，可能已经撤掉了。", "Target record was not found."],
];

it("状态标签类键：禁「它、他」与句尾「了、呢、啦、吧」，合规短标签与非状态正文通过", async () => {
  const bad = await checkI18n(createUiCopySource(STATUS_TAG_VIOLATIONS.map((item) => item.entry)));
  expect(bad.ok).toBe(false);
  for (const item of STATUS_TAG_VIOLATIONS) {
    const [key] = item.entry;
    const keyMessage = messagesForKey(bad.violations, key);
    expect(keyMessage).toContain(key);
    expect(keyMessage).toMatch(item.rulePattern);
    expect(keyMessage).toMatch(GUIDANCE_PATTERN);
  }

  const good = await checkI18n(createUiCopySource(STATUS_TAG_COMPLIANT));
  expect(good.ok).toBe(true);
  expect(good.violations).toEqual([]);
});

it("复数词条分支同样受检：分支内含三点省略号或缺空格时报错，合规分支通过", async () => {
  const bad = await checkI18n(
    createUiCopySource([
      ["board.plural_ellipsis", { other: "共 {count} 项加载中..." }, { one: "{count} item…", other: "{count} items…" }],
      ["board.plural_spacing", { other: "超过8 MiB 的 {count} 张图片" }, { one: "{count} over 8 MiB", other: "{count} over 8 MiB" }],
      ["board.plural_en_ellipsis", { other: "共 {count} 项处理中…" }, { one: "{count} working...", other: "{count} working..." }],
    ]),
  );
  expect(bad.ok).toBe(false);
  expect(messagesForKey(bad.violations, "board.plural_ellipsis")).toContain("…");
  expect(messagesForKey(bad.violations, "board.plural_spacing")).toContain("空格");
  expect(messagesForKey(bad.violations, "board.plural_en_ellipsis")).toContain("…");

  const good = await checkI18n(
    createUiCopySource([
      ["board.plural_ok", { other: "超过 8 MiB 的 {count} 张图片…" }, { one: "{count} over 8 MiB…", other: "{count} over 8 MiB…" }],
    ]),
  );
  expect(good.ok).toBe(true);
  expect(good.violations).toEqual([]);
});
