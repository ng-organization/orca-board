import { describe, expect, it } from "vitest";
import { orcaPlugin } from "../../eslint-rules/index.ts";
import { checkFileComments, extractComments } from "../check-comments.ts";
import {
  TOOL_COMMENT_MARKERS,
  groupCommentSegments,
  isAllowedCommentSegment,
} from "./comment-rules.ts";

const UNIT_TEST_FILE = "apps/server/src/sample.test.ts";

interface RuleCommentMarker {
  readonly source: string;
  readonly raw: string;
  readonly sampleComment: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function materializeMarker(raw: string): string | null {
  const trimmed = raw.trim();
  const isCommentTemplate =
    trimmed.startsWith("//") ||
    trimmed.startsWith("/*") ||
    trimmed.includes("(#工单号)");
  if (!isCommentTemplate) {
    return null;
  }
  const concrete = trimmed
    .replaceAll("#工单号", "#123")
    .replaceAll(/<[^>]+>/gu, "平台限制");
  return concrete.startsWith("//") || concrete.startsWith("/*")
    ? concrete
    : `// ${concrete}`;
}

function collectRuleMessageMarkers(
  source: string,
  template: string,
): readonly RuleCommentMarker[] {
  const found: RuleCommentMarker[] = [];
  for (const match of template.matchAll(/`([^`]+)`/gu)) {
    const raw = match[1];
    if (raw === undefined) {
      continue;
    }
    const sampleComment = materializeMarker(raw);
    if (sampleComment !== null) {
      found.push({ source, raw, sampleComment });
    }
  }
  return found;
}

function extractMarkersFromRule(
  ruleName: string,
  ruleValue: unknown,
): readonly RuleCommentMarker[] {
  if (!isRecord(ruleValue)) {
    return [];
  }
  const meta = ruleValue["meta"];
  if (!isRecord(meta)) {
    return [];
  }
  const messages = meta["messages"];
  if (!isRecord(messages)) {
    return [];
  }
  const found: RuleCommentMarker[] = [];
  for (const [messageId, template] of Object.entries(messages)) {
    if (typeof template === "string") {
      found.push(...collectRuleMessageMarkers(`${ruleName}.${messageId}`, template));
    }
  }
  return found;
}

function collectLintRuleCommentMarkers(): readonly RuleCommentMarker[] {
  const rules: unknown = Reflect.get(orcaPlugin, "rules");
  if (!isRecord(rules)) {
    throw new Error("orcaPlugin 缺少 rules 字段，无法扫描 lint 规则要求写的注释记号");
  }
  const markers: RuleCommentMarker[] = [];
  for (const [ruleName, ruleValue] of Object.entries(rules)) {
    markers.push(...extractMarkersFromRule(ruleName, ruleValue));
  }
  return markers;
}

function isAllowedSingleLineComment(filePath: string, comment: string): boolean {
  const code = `${comment}\nexport const ok = 1;\n`;
  const comments = extractComments(filePath, code);
  const segments = groupCommentSegments(filePath, code, comments);
  return (
    segments.length === 1 &&
    segments[0] !== undefined &&
    isAllowedCommentSegment(filePath, code, segments[0])
  );
}

describe("测试文件里的 test-guard-reason 记号放行", () => {
  it.each([
    {
      label: "顶层 skipIf 上一行的非空理由",
      file: UNIT_TEST_FILE,
      code: [
        "// test-guard-reason: 仅 macOS 支持该系统调用",
        'it.skipIf(process.platform !== "darwin")("mac only", () => {});',
        "",
      ].join("\n"),
    },
    {
      label: "describe 内缩进的 skipIf 非空理由",
      file: UNIT_TEST_FILE,
      code: [
        'describe("suite", () => {',
        "  // test-guard-reason: root 下 chmod 0o000 仍可读写",
        '  it.skipIf(process.getuid?.() === 0)("perm", () => {});',
        "});",
        "",
      ].join("\n"),
    },
    {
      label: "tsx 测试文件",
      file: "apps/board/src/view.test.tsx",
      code: [
        "// test-guard-reason: 依赖真实浏览器渲染特性",
        'it.skipIf(true)("view", () => {});',
        "",
      ].join("\n"),
    },
    {
      label: "integration 测试文件",
      file: "apps/server/src/sample.integration.test.ts",
      code: [
        "// test-guard-reason: sandbox-exec 仅在 macOS 上存在",
        'it.skipIf(process.platform !== "darwin")("sandbox", () => {});',
        "",
      ].join("\n"),
    },
    {
      label: "e2e 测试文件",
      file: "apps/server/src/sample.e2e.test.ts",
      code: [
        "// test-guard-reason: 长按必须真实按住超过弹层库阈值",
        "await page.waitForTimeout(400);",
        "",
      ].join("\n"),
    },
  ])("$label：注释检查放行", ({ file, code }) => {
    expect(checkFileComments(file, code)).toEqual([]);
  });

  it("紧跟在 test-guard-reason 下面的普通注释不会被吞并或掩护", () => {
    const code = [
      "// test-guard-reason: 仅 macOS 支持",
      "// 紧跟的普通注释",
      'it.skipIf(process.platform !== "darwin")("case", () => {});',
      "",
    ].join("\n");
    const violations = checkFileComments(UNIT_TEST_FILE, code);
    expect(violations.map((v) => v.line)).toEqual([2]);
  });
});

describe("test-guard-reason 反例改前改后都拦", () => {
  it.each([
    { label: "空理由", comment: "// test-guard-reason:" },
    { label: "只有空格", comment: "// test-guard-reason:   " },
    { label: "只有制表符与空格", comment: "// test-guard-reason:\t  " },
    { label: "缺少冒号", comment: "// test-guard-reason 仅 macOS 支持" },
    { label: "前缀变形", comment: "// my-test-guard-reason: 仅 macOS 支持" },
    { label: "记号名变形", comment: "// test-guard-reason-extra: 仅 macOS 支持" },
    { label: "行首夹带其他说明", comment: "// 普通说明 test-guard-reason: 仅 macOS 支持" },
    { label: "单行块注释", comment: "/* test-guard-reason: 仅 macOS 支持 */" },
  ])("$label：在测试文件里照拦", ({ comment }) => {
    const code = `${comment}\nit.skipIf(true)("case", () => {});\n`;
    const violations = checkFileComments(UNIT_TEST_FILE, code);
    expect(violations).toHaveLength(1);
    expect(violations[0]?.line).toBe(1);
  });

  it("多行块注释里夹带 test-guard-reason 照拦", () => {
    const code = [
      "/*",
      " * 普通说明",
      " * test-guard-reason: 仅 macOS 支持",
      " */",
      'it.skipIf(true)("case", () => {});',
      "",
    ].join("\n");
    const violations = checkFileComments(UNIT_TEST_FILE, code);
    expect(violations).toHaveLength(1);
    expect(violations[0]?.line).toBe(1);
  });

  it("写在代码行尾的 test-guard-reason 照拦", () => {
    const code = [
      "const cond = true; // test-guard-reason: 仅 macOS 支持",
      'it.skipIf(cond)("case", () => {});',
      "",
    ].join("\n");
    const violations = checkFileComments(UNIT_TEST_FILE, code);
    expect(violations).toHaveLength(1);
    expect(violations[0]?.line).toBe(1);
  });

  it("普通注释写在 test-guard-reason 上一行仍报第 1 行", () => {
    const code = [
      "// 普通说明",
      "// test-guard-reason: 仅 macOS 支持",
      'it.skipIf(true)("case", () => {});',
      "",
    ].join("\n");
    const violations = checkFileComments(UNIT_TEST_FILE, code);
    expect(violations.map((v) => v.line)).toEqual([1]);
  });

  it.each([
    {
      file: "apps/server/src/feature.ts",
      code: "// test-guard-reason: 仅 macOS 支持\nexport const x = 1;\n",
      line: 1,
    },
    {
      file: "apps/board/src/view.tsx",
      code: "// test-guard-reason: 仅 macOS 支持\nexport const View = () => null;\n",
      line: 1,
    },
    {
      file: "packages/contract/src/helper.ts",
      code: "// test-guard-reason: 仅 macOS 支持\nexport const helper = 1;\n",
      line: 1,
    },
    {
      file: "tools/quality/helper.mjs",
      code: "// test-guard-reason: 仅 macOS 支持\nexport const helper = 1;\n",
      line: 1,
    },
    {
      file: "tools/quality/helper.js",
      code: "// test-guard-reason: 仅 macOS 支持\nexport const helper = 1;\n",
      line: 1,
    },
    {
      file: "apps/board/src/styles.css",
      code: "/* test-guard-reason: 仅 macOS 支持 */\n.a { color: red; }\n",
      line: 1,
    },
    {
      file: "tools/run.sh",
      code: "#!/usr/bin/env bash\n# test-guard-reason: 仅 macOS 支持\necho ok\n",
      line: 2,
    },
    {
      file: "tools/run.py",
      code: "#!/usr/bin/env python3\n# test-guard-reason: 仅 macOS 支持\npass\n",
      line: 2,
    },
    {
      file: ".github/workflows/ci.yml",
      code: "name: ci\n# test-guard-reason: 仅 macOS 支持\n",
      line: 2,
    },
  ])("写在产品文件 $file 里照拦", ({ file, code, line }) => {
    const violations = checkFileComments(file, code);
    expect(violations).toHaveLength(1);
    expect(violations[0]?.line).toBe(line);
  });
});

describe("lint 规则要求写的注释记号与注释检查防漏收守卫", () => {
  it("从 tools/eslint-rules/ 扫出的全部要求记号都能被注释检查放行", () => {
    const markers = collectLintRuleCommentMarkers();
    const sources = new Set(markers.map((marker) => marker.source));
    expect(sources.has("no-unjustified-test-modifier.noUnjustifiedTestModifier")).toBe(true);
    expect(sources.has("no-fixed-sleep-in-test.noFixedSleep")).toBe(true);
    expect(sources.has("no-todo-comment.noTodoComment")).toBe(true);
    expect(TOOL_COMMENT_MARKERS.length).toBeGreaterThan(0);

    const missing = markers.filter(
      (marker) =>
        !isAllowedSingleLineComment(UNIT_TEST_FILE, marker.sampleComment) ||
        checkFileComments(UNIT_TEST_FILE, `${marker.sampleComment}\nexport const ok = 1;\n`).length > 0,
    );
    expect(
      missing.map((marker) => `${marker.source}: ${marker.raw} -> ${marker.sampleComment}`),
    ).toEqual([]);
  });
});
