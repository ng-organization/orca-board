// @vitest-environment happy-dom
import { PendingQuestionSchema, type PendingQuestion, type SubmitQuestionAnswerPayload } from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import { ApprovalDockPanel } from "../../questions/ApprovalDockPanel.tsx";

const FABRICATED_WRITE_PATH = "/home/dev/demo-app/src/queue/packet-writer.ts";
const FABRICATED_EDIT_PATH = "/home/dev/demo-app/src/queue/retry-policy.ts";
const FABRICATED_WRITE_LINES: readonly string[] = [
  "import { open, rename } from \"node:fs/promises\";",
  "import { dirname, join } from \"node:path\";",
  "",
  "export interface PacketEntry {",
  "  readonly id: string;",
  "  readonly body: string;",
  "}",
  "",
  "const LONG_DIAGNOSTIC = \"packet_writer_flush_threshold_bytes=65536;batch_limit=32;fsync_mode=strict;retry_backoff=exponential;temp_suffix=.part\";",
  "",
  ...[...Array(47).keys()].map((i) => {
    const n = String(i + 1).padStart(2, "0");
    return i % 2 === 0
      ? `export function formatStep${n}(entry: PacketEntry): string {`
      : `  return \`step-${n}:\${entry.id}:\${entry.body.length}:\${LONG_DIAGNOSTIC}\`;`;
  }),
  "  return \"packet-writer-final-line-marker\";",
  "}",
  "// END_OF_FABRICATED_WRITE_FILE_LINE_60",
];
const FABRICATED_WRITE_CONTENT = FABRICATED_WRITE_LINES.join("\n");

const FABRICATED_OLD_STRING = [
  "export function nextDelayMs(attempt: number): number {",
  "  return attempt * 100;",
  "}",
].join("\n");

const FABRICATED_NEW_STRING = [
  "export function nextDelayMs(attempt: number): number {",
  "  const capped = Math.min(attempt, 6);",
  "  return Math.pow(2, capped) * 100;",
  "}",
].join("\n");

const LONG_EXPLANATION_700 = [
  "准备新建队列分批写入模块，将原本逐条同步落盘改为带上限的批量写入与原子重命名。",
  "此次改动会在队列目录写入临时分片文件，并在写满 32 条或累计 64 KiB 后触发一次 fsync 与重命名。",
  "同时保留对异常退出的保护，确保进程中断时不会留下半截或损坏的目标文件。",
].join("").repeat(6).slice(0, 700);

const DASH_200 = "╌".repeat(200);
const SCREEN_BASH_BOX = [
  " Bash command",
  " Check staging output directory",
  "",
  DASH_200,
  " ls -la ./tmp/staging",
  DASH_200,
  "",
  " Do you want to proceed?",
].join("\n");

function makeQuestion(spec: {
  readonly id?: string;
  readonly source?: "hook" | "observed";
  readonly provider?: "claude_code" | "codex";
  readonly answerable?: boolean;
  readonly toolName: string;
  readonly summary: string | null;
  readonly command: string | null;
  readonly inputPreview: string | null;
}): PendingQuestion {
  return PendingQuestionSchema.parse({
    id: spec.id ?? "q:hook_fields_01",
    questionNumber: 1,
    source: spec.source ?? "hook",
    answerableOnBoard: spec.answerable ?? true,
    kind: "approval",
    agentId: "m1:t1",
    agentName: "队列工人",
    provider: spec.provider ?? "claude_code",
    machineCode: "m1",
    machineLabel: null,
    projectId: "repo:2222222222222222",
    projectName: "demo-app",
    isWorkerRole: false,
    askedAt: "2026-12-25T10:00:00.000Z",
    approval: {
      toolName: spec.toolName,
      summary: spec.summary,
      command: spec.command,
      inputPreview: spec.inputPreview,
      suggestions: [],
    },
  });
}

function renderApproval(
  locale: Locale,
  spec: Parameters<typeof makeQuestion>[0],
  onSubmitAnswer: (id: string, answer: SubmitQuestionAnswerPayload) => void = () => undefined,
): HTMLElement {
  cleanup();
  const question = makeQuestion(spec);
  if (question.approval === undefined) throw new Error("missing approval detail");
  render(
    <ApprovalDockPanel
      locale={locale}
      question={question}
      detail={question.approval}
      isSubmitting={false}
      quotes={[]}
      onRemoveQuote={() => undefined}
      onSubmitAnswer={onSubmitAnswer}
      onOpenTerminal={() => undefined}
    />,
  );
  return screen.getByTestId(`approval-dock-${question.id}`);
}

function hasHorizontalScrollClasses(root: HTMLElement): boolean {
  const nodes = [root, ...root.querySelectorAll("*")];
  return nodes.some(
    (node) =>
      node.classList.contains("overflow-x-auto") ||
      node.classList.contains("overflow-x-scroll") ||
      node.classList.contains("whitespace-pre"),
  );
}

function hasDividerElement(root: HTMLElement): boolean {
  return root.querySelector('hr, [role="separator"], [data-testid="approval-field-divider"]') !== null;
}

afterEach(() => {
  cleanup();
});

it("不变量：任何参数对象里的关键文字都出现在批准卡内容框中，一个不少", () => {
  const cases: readonly { readonly toolName: string; readonly payload: Record<string, unknown>; readonly mustInclude: readonly string[] }[] = [
    {
      toolName: "Write",
      payload: { file_path: FABRICATED_WRITE_PATH, content: FABRICATED_WRITE_CONTENT },
      mustInclude: [FABRICATED_WRITE_PATH, "export interface PacketEntry", "END_OF_FABRICATED_WRITE_FILE_LINE_60"],
    },
    {
      toolName: "Edit",
      payload: { file_path: FABRICATED_EDIT_PATH, old_string: FABRICATED_OLD_STRING, new_string: FABRICATED_NEW_STRING },
      mustInclude: [FABRICATED_EDIT_PATH, "return attempt * 100;", "Math.pow(2, capped) * 100;"],
    },
    {
      toolName: "CustomTool",
      payload: { unknown_flag: "alpha_keep_visible", nested_meta: { token: "beta_keep_visible" } },
      mustInclude: ["unknown_flag", "alpha_keep_visible", "beta_keep_visible"],
    },
  ];

  for (const item of cases) {
    const panel = renderApproval("zh-CN", {
      toolName: item.toolName,
      summary: "核对工具参数内容",
      command: null,
      inputPreview: JSON.stringify(item.payload),
    });
    const box = within(panel).getByTestId("question-command-text");
    for (const needle of item.mustInclude) {
      expect(box.textContent, `${item.toolName} 必须完整保留「${needle}」`).toContain(needle);
    }
  }
});

it.each(["__proto__", "constructor", "toString"])("参数名跟语言自带的名字一样（%s）：名字和值照样露出来，不藏掉", (key) => {
  const card = renderApproval("zh-CN", {
    toolName: "Write",
    summary: FABRICATED_WRITE_PATH,
    command: null,
    inputPreview: `{"file_path":${JSON.stringify(FABRICATED_WRITE_PATH)},"content":"ok","${key}":"value-behind-the-name"}`,
  });
  expect(card.textContent).toContain(key);
  expect(card.textContent).toContain("value-behind-the-name");
});

it.each([
  { label: "数组里的对象", nested: '"edits":[{"new_string":"first-nested-value","new_string":"second-nested-value"}]' },
  { label: "要写的内容本身是对象", nested: '"content":{"body":"first-nested-value","body":"second-nested-value"}' },
  { label: "名字一个照写、一个转义", nested: '"extra":{"deep":{"k":"first-nested-value","\\u006b":"second-nested-value"}}' },
])("里层参数名重复（$label）：两个值都露出来，不藏掉前一个", ({ nested }) => {
  const card = renderApproval("zh-CN", {
    toolName: "Write",
    summary: FABRICATED_WRITE_PATH,
    command: null,
    inputPreview: `{"file_path":${JSON.stringify(FABRICATED_WRITE_PATH)},${nested}}`,
  });
  expect(card.textContent).toContain("first-nested-value");
  expect(card.textContent).toContain("second-nested-value");
});

it("写 60 行文件：按项分开排（文件 → 分隔线 → 要写的内容），保留换行与缩进，不露 JSON 符号和字面 \\n，不带横滑样式", () => {
  const preview = JSON.stringify({ file_path: FABRICATED_WRITE_PATH, content: FABRICATED_WRITE_CONTENT });
  const panel = renderApproval("zh-CN", {
    toolName: "Write",
    summary: "写入队列分批模块",
    command: null,
    inputPreview: preview,
  });
  const box = within(panel).getByTestId("question-command-text");
  const text = box.textContent;

  expect(hasHorizontalScrollClasses(box), "长内容自动折行，不得保留横滑/不折行样式").toBe(false);
  expect(hasDividerElement(box), "文件与内容之间必须隔一条分隔线").toBe(true);
  expect(text).toContain("文件");
  expect(text).toContain(FABRICATED_WRITE_PATH);
  expect(text).toContain("要写的内容");
  expect(text.indexOf("文件")).toBeLessThan(text.indexOf("要写的内容"));
  expect(text).toContain("  return `step-02:");
  expect(text).toContain("\n");
  expect(text).not.toContain('{"file_path"');
  expect(text).not.toContain('"content":');
  expect(text).not.toContain("\\n");

  const enPanel = renderApproval("en", {
    toolName: "Write",
    summary: "Write batch queue module",
    command: null,
    inputPreview: preview,
  });
  const enBox = within(enPanel).getByTestId("question-command-text");
  expect(enBox.textContent).not.toContain("要写的内容");
  expect(enBox.textContent).not.toContain('{"file_path"');
  expect(enBox.textContent).not.toContain("\\n");
});

it("改文件（文件、旧内容、新内容）：一项一段、每段有名字、之间有分隔线，不露 JSON 符号", () => {
  const preview = JSON.stringify({
    file_path: FABRICATED_EDIT_PATH,
    old_string: FABRICATED_OLD_STRING,
    new_string: FABRICATED_NEW_STRING,
  });
  const panel = renderApproval("zh-CN", {
    toolName: "Edit",
    summary: "调整重试退避策略",
    command: null,
    inputPreview: preview,
  });
  const box = within(panel).getByTestId("question-command-text");
  const text = box.textContent;

  expect(hasHorizontalScrollClasses(box)).toBe(false);
  expect(hasDividerElement(box)).toBe(true);
  expect(text).toContain("文件");
  expect(text).toContain("旧内容");
  expect(text).toContain("新内容");
  expect(text).toContain(FABRICATED_EDIT_PATH);
  expect(text).toContain(FABRICATED_OLD_STRING);
  expect(text).toContain(FABRICATED_NEW_STRING);
  expect(text).not.toContain('"old_string"');
  expect(text).not.toContain('"new_string"');
  expect(text).not.toContain("\\n");
});

it("认不出的参数：照旧显示原文、折行、不藏掉", () => {
  const raw = JSON.stringify({
    file_path: FABRICATED_EDIT_PATH,
    weird_custom_param: "unrecognized_payload_value_that_must_wrap_without_horizontal_scroll_0123456789",
    nested_extra: { mode: "dry-run", limit: 42 },
  });
  const panel = renderApproval("zh-CN", {
    toolName: "Edit",
    summary: "含未识别参数的改动",
    command: null,
    inputPreview: raw,
  });
  const box = within(panel).getByTestId("question-command-text");
  expect(hasHorizontalScrollClasses(box), "认不出的参数同样必须折行").toBe(false);
  expect(box.textContent).toContain("weird_custom_param");
  expect(box.textContent).toContain("unrecognized_payload_value_that_must_wrap_without_horizontal_scroll_0123456789");
  expect(box.textContent).toContain("nested_extra");
  expect(box.textContent).toContain("dry-run");
});

it("长说明（约 700 字）：全文仍在节点里，容器带限高与纵向滚动样式", () => {
  const panel = renderApproval("zh-CN", {
    toolName: "Write",
    summary: LONG_EXPLANATION_700,
    command: null,
    inputPreview: JSON.stringify({ file_path: FABRICATED_WRITE_PATH, content: FABRICATED_WRITE_CONTENT }),
  });
  const explanation =
    panel.querySelector('[data-testid="approval-explanation"]') ??
    panel.querySelector("p");
  expect(explanation).not.toBeNull();
  expect(explanation?.textContent).toContain(LONG_EXPLANATION_700.slice(0, 60));
  expect(explanation?.textContent).toContain(LONG_EXPLANATION_700.slice(-40));
  const className = explanation?.className ?? "";
  expect(className, "长说明容器应限高并允许框内纵向滚动").toContain("overflow-y-auto");
});

it("终端画面认出的批准卡样子不变：保留 › 行首与虚线分隔线，不混入结构化字段标签", () => {
  const panel = renderApproval("zh-CN", {
    id: "q:obs_unchanged_01",
    source: "observed",
    provider: "claude_code",
    answerable: true,
    toolName: "Bash",
    summary: null,
    command: SCREEN_BASH_BOX,
    inputPreview: null,
  });
  const box = within(panel).getByTestId("question-command-text");
  expect(box.textContent).toContain("›");
  expect(box.textContent).not.toContain("要写的内容");
  expect(box.querySelector("hr")).not.toBeNull();
});

it("点下去的判法不变：允许这一次与拒绝各自提交原来的 payload", async () => {
  const user = userEvent.setup();
  const submitted: { readonly id: string; readonly answer: SubmitQuestionAnswerPayload }[] = [];
  const panel = renderApproval(
    "zh-CN",
    {
      id: "q:hook_submit_01",
      toolName: "Write",
      summary: "写入队列分批模块",
      command: null,
      inputPreview: JSON.stringify({ file_path: FABRICATED_WRITE_PATH, content: FABRICATED_WRITE_CONTENT }),
    },
    (id, answer) => {
      submitted.push({ id, answer });
    },
  );
  await user.click(within(panel).getByTestId("question-allow-once-q:hook_submit_01"));
  await user.click(within(panel).getByTestId("question-deny-q:hook_submit_01"));
  expect(submitted).toEqual([
    { id: "q:hook_submit_01", answer: { kind: "approval", decision: "allow" } },
    { id: "q:hook_submit_01", answer: { kind: "approval", decision: "deny" } },
  ]);
});

const KNOWN_APPROVAL_KEYS = ["file_path", "old_string", "new_string", "content"] as const;
const KNOWN_APPROVAL_KEY_SET: ReadonlySet<string> = new Set(KNOWN_APPROVAL_KEYS);
const PROTO_APPROVAL_KEYS = [
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
] as const;
const SPECIAL_APPROVAL_KEYS = [
  "",
  "a:b",
  'k"q',
  "x\\y",
  "line\nbreak",
  "tab\there",
  "dot.key",
  "space key",
  "中文键",
] as const;
const PROPERTY_KEY_POOL: readonly string[] = [
  ...PROTO_APPROVAL_KEYS,
  ...SPECIAL_APPROVAL_KEYS,
  ...KNOWN_APPROVAL_KEYS,
];

function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

function escapeCodeUnit(code: number): string {
  return `\\u${code.toString(16).padStart(4, "0")}`;
}

function encodeJsonKeyWithMode(key: string, mode: number, rng: () => number): string {
  if (mode === 0 || key.length === 0) return JSON.stringify(key);
  if (mode === 1) {
    let out = "";
    for (let i = 0; i < key.length; i += 1) {
      out += escapeCodeUnit(key.charCodeAt(i));
    }
    return `"${out}"`;
  }
  const pickIdx = Math.floor(rng() * key.length);
  let out = "";
  for (let i = 0; i < key.length; i += 1) {
    out +=
      i === pickIdx
        ? escapeCodeUnit(key.charCodeAt(i))
        : JSON.stringify(key.charAt(i)).slice(1, -1);
  }
  return `"${out}"`;
}

function pickRandomValue(rng: () => number, tag: string): unknown {
  const kind = Math.floor(rng() * 6);
  if (kind === 0) return `val_${tag}`;
  if (kind === 1) return Math.floor(rng() * 1000);
  if (kind === 2) return rng() > 0.5;
  if (kind === 3) return null;
  if (kind === 4) return [`arr_${tag}`, 1];
  return { nested: `obj_${tag}` };
}

function shuffleWithRng<T>(items: readonly T[], rng: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = copy[i];
    const swap = copy[j];
    if (tmp !== undefined && swap !== undefined) {
      copy[i] = swap;
      copy[j] = tmp;
    }
  }
  return copy;
}

function buildUniqueCaseKeys(
  trial: number,
  includeKnown: boolean,
  rng: () => number,
): readonly string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  const addKey = (key: string): void => {
    if (seen.has(key)) return;
    seen.add(key);
    keys.push(key);
  };
  if (includeKnown) {
    const known = KNOWN_APPROVAL_KEYS[Math.floor(rng() * KNOWN_APPROVAL_KEYS.length)];
    if (known !== undefined) addKey(known);
  }
  const extraCount = 1 + Math.floor(rng() * 5);
  for (let i = 0; i < extraCount; i += 1) {
    const candidate =
      rng() < 0.7
        ? PROPERTY_KEY_POOL[Math.floor(rng() * PROPERTY_KEY_POOL.length)]
        : `param_${String(trial)}_${String(i)}_${String(Math.floor(rng() * 999))}`;
    if (candidate !== undefined) addKey(candidate);
  }
  return shuffleWithRng(keys, rng);
}

function buildObjectRawJson(
  orderedKeys: readonly string[],
  trial: number,
  rng: () => number,
): string {
  const pairs = orderedKeys.map((key, idx) => {
    const rawKey = encodeJsonKeyWithMode(key, Math.floor(rng() * 3), rng);
    const value = pickRandomValue(rng, `${String(trial)}_${String(idx)}`);
    return `${rawKey}:${JSON.stringify(value)}`;
  });
  return `{${pairs.join(",")}}`;
}

function buildDuplicateRawJson(trial: number, rng: () => number): string {
  const dupTarget = PROPERTY_KEY_POOL[trial % PROPERTY_KEY_POOL.length] ?? `dup_${String(trial)}`;
  const entries: string[] = [
    `${encodeJsonKeyWithMode(dupTarget, Math.floor(rng() * 3), rng)}:${JSON.stringify(`first_${String(trial)}`)}`,
    `${encodeJsonKeyWithMode(dupTarget, Math.floor(rng() * 3), rng)}:${JSON.stringify(`second_${String(trial)}`)}`,
  ];
  if (dupTarget !== "file_path") {
    entries.push(`"file_path":${JSON.stringify(FABRICATED_WRITE_PATH)}`);
  }
  const extraCount = Math.floor(rng() * 3);
  for (let i = 0; i < extraCount; i += 1) {
    const k = `extra_${String(trial)}_${String(i)}`;
    entries.push(`${encodeJsonKeyWithMode(k, Math.floor(rng() * 3), rng)}:"keep"`);
  }
  return `{${shuffleWithRng(entries, rng).join(",")}}`;
}

function expectRawFallback(id: string, raw: string, label: string): void {
  const panel = renderApproval("zh-CN", {
    id,
    toolName: "Write",
    summary: "非法或重复结构回退",
    command: null,
    inputPreview: raw,
  });
  const box = within(panel).getByTestId("question-command-text");
  expect(box.tagName, `${label} raw=${raw}`).toBe("PRE");
  expect(box.getAttribute("data-fields-box"), `${label} raw=${raw}`).toBeNull();
  expect(box.textContent, `${label} raw=${raw}`).toBe(raw);
}

it("随机性质：随便什么参数名（含 __proto__、constructor、toString、空名 \"\"、Unicode 转义 \\u005f\\u005fproto\\u005f\\u005f、重复键等），卡上露的项数和名字跟原文一样；解析不了或有重复键的，退回显示完整原文，不许少一项还能点", () => {
  const rng = createSeededRng(0x20160001);

  for (let trial = 0; trial < 48; trial += 1) {
    const orderedKeys = buildUniqueCaseKeys(trial, true, rng);
    const raw = buildObjectRawJson(orderedKeys, trial, rng);
    const panel = renderApproval("zh-CN", {
      id: `q:prop_unique_known_${String(trial)}`,
      toolName: "Write",
      summary: "随机参数核对",
      command: null,
      inputPreview: raw,
    });
    const box = within(panel).getByTestId("question-command-text");
    expect(box.getAttribute("data-fields-box"), `trial=${String(trial)} raw=${raw}`).toBe("true");
    const renderedKeys = [...box.querySelectorAll("[data-field-key]")].map((el) =>
      el.getAttribute("data-field-key"),
    );
    expect(renderedKeys.length, `trial=${String(trial)} raw=${raw}`).toBe(orderedKeys.length);
    expect(new Set(renderedKeys), `trial=${String(trial)} raw=${raw}`).toEqual(
      new Set(orderedKeys),
    );
  }

  for (let trial = 0; trial < 12; trial += 1) {
    const orderedKeys = buildUniqueCaseKeys(trial, false, rng).filter(
      (k) => !KNOWN_APPROVAL_KEY_SET.has(k),
    );
    const raw = buildObjectRawJson(orderedKeys, trial + 100, rng);
    expectRawFallback(`q:prop_unique_unknown_${String(trial)}`, raw, `unknown trial=${String(trial)}`);
  }

  for (let trial = 0; trial < 40; trial += 1) {
    const raw = buildDuplicateRawJson(trial, rng);
    expectRawFallback(`q:prop_dup_${String(trial)}`, raw, `dup trial=${String(trial)}`);
  }

  const fixedFallbackCases: readonly string[] = [
    `{"file_path":"a","__proto__":"first","\\u005f\\u005fproto\\u005f\\u005f":"second"}`,
    `{"file_path":"a","":"first","":"second"}`,
    `{"file_path":"a","\\u0066ile_path":"second"}`,
    `{"file_path":"a",}`,
    `{"file_path":"a"`,
    `["file_path"]`,
    `"file_path"`,
    `42`,
    `null`,
  ];
  for (const [idx, raw] of fixedFallbackCases.entries()) {
    expectRawFallback(`q:prop_fixed_${String(idx)}`, raw, `fixed idx=${String(idx)}`);
  }
});
