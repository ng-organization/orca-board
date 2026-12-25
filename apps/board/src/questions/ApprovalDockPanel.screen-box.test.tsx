// @vitest-environment happy-dom
import {
  OBSERVED_APPROVAL_READONLY_REASONS,
  PendingQuestionSchema,
  type AgentProvider,
  type PendingQuestion,
  type QuestionSource,
} from "@orca-board/contract";
import { enMessages, zhCnMessages, type Locale } from "@orca-board/i18n";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ApprovalDockPanel } from "./ApprovalDockPanel.tsx";

const DASH_200 = "╌".repeat(200);
const HOME_MARKER = "〈HOME〉";
const ZH_HOME_NOTE = "〈HOME〉 处的原文是你主目录的完整路径";
const ZH_CHEVRON_NOTE = "带 › 的是终端上的一行（长命令会占几行），其余是卡上折的";

const LONG_HOME_RM_CMD =
  "tar -czf 〈HOME〉/backups/nightly-bundle-2026-12-24.tar.gz 〈HOME〉/workspace/dist ./packages/contract/dist && rm -rf";

const BASH_HOME_BOX = [
  " Bash command",
  " Archive dist into home backups and remove temporary cache",
  "",
  DASH_200,
  ` ${LONG_HOME_RM_CMD}`,
  DASH_200,
  "",
  " Do you want to proceed?",
].join("\n");

const BASH_MULTILINE_BOX = [
  " Bash command",
  " Write sample.md with the pasted test content",
  "",
  DASH_200,
  " │ cat > sample.md <<'EOF'",
  ` │ wide row: ${[...Array(18).keys()].map((i) => `tile${String(i + 1)}-of-the-quilt`).join(" ")}`,
  ` │  ${[...Array(12).keys()].map((i) => `tile${String(i + 19)}-of-the-quilt`).join(" ")}`,
  " │ ╌╌╌╌╌╌╌╌",
  " │",
  " │     nested row with › arrow and rm -rf",
  " │ EOF",
  DASH_200,
  "",
  " Do you want to proceed?",
].join("\n");

const EDIT_BOX = [
  " Edit file",
  " apps/board/src/questions/ApprovalDockPanel.tsx",
  "",
  DASH_200,
  " 12 -const overflowMode = 'overflow-x-auto whitespace-pre';",
  " 12 +const overflowMode = 'overflow-x-hidden whitespace-pre-wrap';",
  DASH_200,
  "",
  " Do you want to make this edit to ApprovalDockPanel.tsx?",
].join("\n");

const WRITE_BOX = [
  " Create file",
  " note.txt",
  "",
  DASH_200,
  "  1 hello",
  DASH_200,
  "",
  " Do you want to create note.txt?",
].join("\n");

interface CardSpec {
  readonly source?: QuestionSource;
  readonly provider?: AgentProvider;
  readonly answerable?: boolean;
  readonly toolName: string;
  readonly summary?: string | null;
  readonly command?: string | null;
  readonly inputPreview?: string | null;
  readonly observedFallbackScreen?: string | null;
}

function makeApprovalQuestion(spec: CardSpec): PendingQuestion {
  return PendingQuestionSchema.parse({
    id: "q:obs_screen_box_01",
    questionNumber: 1,
    source: spec.source ?? "observed",
    answerableOnBoard: spec.answerable ?? true,
    kind: "approval",
    agentId: "m1:t1",
    agentName: "手起助手",
    provider: spec.provider ?? "claude_code",
    machineCode: "m1",
    machineLabel: null,
    projectId: "repo:1111111111111111",
    projectName: "orca-board",
    isWorkerRole: false,
    askedAt: "2026-12-24T10:00:00.000Z",
    approval: {
      toolName: spec.toolName,
      summary: spec.summary ?? null,
      command: spec.command ?? null,
      inputPreview: spec.inputPreview ?? null,
      suggestions: [],
    },
    ...(spec.observedFallbackScreen !== undefined ? { observedFallbackScreen: spec.observedFallbackScreen } : {}),
  });
}

function renderCard(locale: Locale, spec: CardSpec): HTMLElement {
  cleanup();
  const question = makeApprovalQuestion(spec);
  if (question.approval === undefined) throw new Error("missing approval detail");
  render(
    <ApprovalDockPanel
      locale={locale}
      question={question}
      detail={question.approval}
      isSubmitting={false}
      quotes={[]}
      onRemoveQuote={() => undefined}
      onSubmitAnswer={() => undefined}
      onOpenTerminal={() => undefined}
    />,
  );
  return screen.getByTestId("approval-dock-q:obs_screen_box_01");
}

function resolveRenderedBoxRows(commandBox: HTMLElement, expectedCount: number): readonly Element[] {
  let cursor: Element = commandBox;
  while (cursor.children.length === 1 && cursor.children.length !== expectedCount) {
    const first = cursor.firstElementChild;
    if (first === null) break;
    cursor = first;
  }
  return [...cursor.children];
}

function isSeparatorElement(el: Element): boolean {
  if (el.tagName === "HR" || el.getAttribute("role") === "separator") return true;
  return el.textContent.length === 0 && el.children.length === 0;
}

function reconstructShownBoxText(commandBox: HTMLElement, dashedLine: string, expectedLines: readonly string[]): string {
  const rows = resolveRenderedBoxRows(commandBox, expectedLines.length);
  expect(rows, "框内渲染节点数应与终端行数加分隔线数一一对应（不因卡上折行拆出新行）").toHaveLength(expectedLines.length);
  const restored = rows.map((row, idx) => {
    const expectedLine = expectedLines[idx] ?? "";
    if (expectedLine === dashedLine) {
      expect(isSeparatorElement(row), `第 ${String(idx)} 行整行虚线应画成分隔线元素`).toBe(true);
      expect(row.textContent, "分隔线不渲染虚线文字").not.toContain("╌");
      return dashedLine;
    }
    const raw = row.textContent;
    if (expectedLine.length > 0) {
      expect(raw.startsWith("›"), `第 ${String(idx)} 行终端非空行行首必须画 ›`).toBe(true);
    }
    return raw.startsWith("›") ? raw.slice(1) : raw;
  });
  return restored.join("\n");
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

afterEach(() => {
  cleanup();
});

it.each([
  { label: "Bash 带主目录与 rm -rf 长命令", toolName: "Bash", boxShown: BASH_HOME_BOX },
  { label: "Bash 多行含段内短虚线与 › 字面量", toolName: "Bash", boxShown: BASH_MULTILINE_BOX },
  { label: "Edit 改动框", toolName: "Edit", boxShown: EDIT_BOX },
  { label: "Write 新建框", toolName: "Write", boxShown: WRITE_BOX },
])("从画面认出的批准卡（$label）：自动折行不带横滑样式，整行虚线变分隔线，每行行首一个 ›，去掉装饰后与后台给的一字不差", ({
  toolName,
  boxShown,
}) => {
  const panel = renderCard("zh-CN", { toolName, command: boxShown });
  const commandBox = within(panel).getByTestId("question-command-text");

  expect(hasHorizontalScrollClasses(commandBox), "长命令和长改动自动折行，不退回横滑样式").toBe(false);
  expect(commandBox.textContent, "整行虚线画成分隔线，不留整串 ╌ 折成几行").not.toContain(DASH_200);

  const expectedLines = boxShown.split("\n");
  const reconstructed = reconstructShownBoxText(commandBox, DASH_200, expectedLines);
  expect(reconstructed).toBe(boxShown);
});

it("〈HOME〉 画成独立小框样式且仅在出现时显示主目录说明；› 说明常显；中英词典进独立 *.part.ts 且只读句不写第二份", () => {
  const zhWithHome = renderCard("zh-CN", { toolName: "Bash", command: BASH_HOME_BOX });
  const commandWithHome = within(zhWithHome).getByTestId("question-command-text");
  const homeBadges = [...commandWithHome.querySelectorAll("*")].filter(
    (el) => el.children.length === 0 && el.textContent === HOME_MARKER && el.className.trim().length > 0,
  );
  expect(homeBadges, "原文里的两处 〈HOME〉 都画成带样式的小框元素").toHaveLength(2);
  expect(zhWithHome.textContent).toContain(ZH_HOME_NOTE);
  expect(zhWithHome.textContent).toContain(ZH_CHEVRON_NOTE);

  const enWithHome = renderCard("en", { toolName: "Bash", command: BASH_HOME_BOX });
  const enNotesWithHome = [...enWithHome.querySelectorAll("p")].map((el) => el.textContent.trim());
  const enHomeNote = enNotesWithHome.find((line) => line.includes(HOME_MARKER)) ?? "";
  const enChevronNote = enNotesWithHome.find((line) => line.includes("›")) ?? "";
  expect(enHomeNote.length).toBeGreaterThan(10);
  expect(enHomeNote).not.toMatch(/[\u4e00-\u9fff]/u);
  expect(enChevronNote.length).toBeGreaterThan(10);
  expect(enChevronNote).not.toMatch(/[\u4e00-\u9fff]/u);

  for (const locale of ["zh-CN", "en"] as const) {
    const noHomePanel = renderCard(locale, { toolName: "Edit", command: EDIT_BOX });
    expect(noHomePanel.textContent).not.toContain(HOME_MARKER);
    expect(noHomePanel.textContent).not.toContain(ZH_HOME_NOTE);
    expect(noHomePanel.textContent).toContain("›");
  }

  const zhEntries: ReadonlyArray<readonly [string, unknown]> = Object.entries(zhCnMessages);
  for (const readonlySentence of [
    "认不出终端上的批准框，请回终端批",
    "内容太长，看板读不全，请回终端批",
    "另有改动或命令在等，请回终端批",
    "框里有主目录路径，请回终端批",
  ]) {
    const hits = zhEntries.filter(([, val]) => val === readonlySentence);
    expect(hits, `只读提示「${readonlySentence}」沿用 approval_readonly.part.ts，不写第二份`).toHaveLength(1);
    expect(hits[0]?.[0].startsWith("approval_readonly.")).toBe(true);
  }

  for (const [zhSentence, token] of [
    [ZH_HOME_NOTE, HOME_MARKER],
    [ZH_CHEVRON_NOTE, "›"],
  ] as const) {
    const hit = zhEntries.find(([, val]) => val === zhSentence);
    expect(hit, `中文词典须收录「${zhSentence}」`).toBeDefined();
    const key = hit?.[0] ?? "";
    expect(key.startsWith("questions.") || key.startsWith("approval_readonly."), "新句子进自己的 *.part.ts").toBe(
      false,
    );
    const enValue: unknown = Reflect.get(enMessages, key);
    expect(typeof enValue === "string" && enValue.includes(token)).toBe(true);
    expect(String(enValue)).not.toMatch(/[\u4e00-\u9fff]/u);
  }
});

it.each([
  {
    label: "看板起的 Claude（hook）",
    spec: { source: "hook" as const, provider: "claude_code" as const, answerable: true, toolName: "Bash", summary: "跑单测", command: "pnpm test" },
    expectedPre: "pnpm test",
  },
  {
    label: "看板起的 Codex（cli）",
    spec: { source: "cli" as const, provider: "codex" as const, answerable: true, toolName: "exec_command", summary: "跑检查", command: "pnpm knip" },
    expectedPre: "pnpm knip",
  },
  {
    label: "手起的 Antigravity（非画面批准框）",
    spec: { source: "observed" as const, provider: "agy" as const, answerable: false, toolName: "run_command", command: "pnpm run release:dry-run" },
    expectedPre: "pnpm run release:dry-run",
  },
  {
    label: "手起的 Claude 从对话记录认出的非三种工具卡（Read）",
    spec: {
      source: "observed" as const,
      provider: "claude_code" as const,
      answerable: true,
      toolName: "Read",
      summary: "Read config.json",
      inputPreview: '{"file_path":"/var/tmp/config.json"}',
    },
    expectedPre: '{"file_path":"/var/tmp/config.json"}',
  },
])("别的批准卡（$label）样子不变：不加行首 ›，不显示 › 与 〈HOME〉 说明", ({ spec, expectedPre }) => {
  const panel = renderCard("zh-CN", spec);
  const pre = within(panel).getByTestId("question-command-text");
  expect(pre.tagName).toBe("PRE");
  expect(pre.textContent).toBe(expectedPre);
  expect(panel.textContent).not.toContain(ZH_CHEVRON_NOTE);
  expect(panel.textContent).not.toContain(ZH_HOME_NOTE);
});

it("OBSERVED_APPROVAL_READONLY_REASONS 全量原因在 permission 与带终端兜底画面的 Edit/Write 只读卡上均不露原因代号，且不误挂 › 说明", () => {
  for (const reason of OBSERVED_APPROVAL_READONLY_REASONS) {
    for (const locale of ["zh-CN", "en"] as const) {
      const permPanel = renderCard(locale, {
        answerable: false,
        toolName: "permission",
        summary: reason,
        observedFallbackScreen: "Bash command\nDo you want to proceed?",
      });
      const permParagraphs = [...permPanel.querySelectorAll("p")].map((el) => el.textContent.trim());
      expect(permParagraphs).toHaveLength(1);
      expect(permParagraphs.join(" "), `${locale}:permission:${reason}`).not.toContain(reason);
      expect(permParagraphs.join(" ").toLowerCase()).not.toContain("permission");
      expect(permPanel.textContent).not.toContain(ZH_CHEVRON_NOTE);

      const editPanel = renderCard(locale, {
        answerable: false,
        toolName: "Edit",
        summary: reason,
        observedFallbackScreen: "Edit file\nnote.txt",
      });
      const editParagraphs = [...editPanel.querySelectorAll("p")].map((el) => el.textContent.trim());
      expect(editParagraphs).toHaveLength(2);
      expect(editParagraphs.join(" "), `${locale}:Edit:${reason}`).not.toContain(reason);
      expect(editPanel.textContent).not.toContain(ZH_CHEVRON_NOTE);
    }
  }
});
