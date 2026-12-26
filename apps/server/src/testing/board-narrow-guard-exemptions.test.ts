import { expect, it } from "vitest";
import {
  CLIPPED_TEXT_EXCEPTIONS,
  MAX_CLIPPED_TEXT_EXCEPTIONS,
  MAX_NARROW_GUARD_EXEMPTIONS,
  MAX_TINY_HIT_TARGET_EXCEPTIONS,
  NARROW_GUARD_EXEMPTIONS,
  TINY_HIT_TARGET_EXCEPTIONS,
  classifyNarrowDomSnapshot,
  computeExpandedHitBox,
  partitionClippedTexts,
  partitionTinyHitTargets,
} from "./board-narrow-guard-test-fixture.ts";

it("窄屏豁免名单只许变短且每条都写明缺失的夹具", () => {
  expect(NARROW_GUARD_EXEMPTIONS.length).toBe(MAX_NARROW_GUARD_EXEMPTIONS);
  const seen = new Set<string>();
  for (const entry of NARROW_GUARD_EXEMPTIONS) {
    expect(entry.page.trim().length).toBeGreaterThan(0);
    expect(entry.missingFixture.trim().length).toBeGreaterThan(0);
    expect(entry.reason.trim().length).toBeGreaterThan(0);
    expect(seen.has(entry.page)).toBe(false);
    seen.add(entry.page);
  }
});

it("小热区待修例外表只许变短，且每条都带真实 #数字 单号", () => {
  expect(TINY_HIT_TARGET_EXCEPTIONS.length).toBe(MAX_TINY_HIT_TARGET_EXCEPTIONS);
  for (const entry of TINY_HIT_TARGET_EXCEPTIONS) {
    expect(entry.reasonKind).toBe("pending_fix");
    expect(entry.issue).toMatch(/^#\d+$/u);
    expect(entry.reason.trim().length).toBeGreaterThan(0);
  }
  const hit = partitionTinyHitTargets("project_list", ["Recent errors (80x30)", "Toggle project (24x24)"]);
  expect(hit.unexpected).toEqual(["Recent errors (80x30)", "Toggle project (24x24)"]);
  expect(hit.resolved).toEqual([]);
});

it("测量判定能区分切断无省略号、省略后不足三个字、热区小于 44px 三类问题", () => {
  const report = classifyNarrowDomSnapshot(
    [
      {
        text: "被切断且没有省略号的长文字内容",
        scrollWidth: 200,
        clientWidth: 100,
        overflowX: "hidden",
        textOverflow: "clip",
        fontSize: 14,
        paddingX: 0,
        ariaHidden: false,
        inPreOrCode: false,
      },
      {
        text: "非常长的标题文字内容",
        scrollWidth: 180,
        clientWidth: 32,
        overflowX: "hidden",
        textOverflow: "ellipsis",
        fontSize: 14,
        paddingX: 0,
        ariaHidden: false,
        inPreOrCode: false,
      },
      {
        text: "终端里的长输出不该报",
        scrollWidth: 300,
        clientWidth: 100,
        overflowX: "hidden",
        textOverflow: "clip",
        fontSize: 14,
        paddingX: 0,
        ariaHidden: false,
        inPreOrCode: true,
      },
    ],
    [
      { label: "小按钮", width: 36, height: 36, display: "inline-flex", isAnchor: false, inControlRow: true },
      { label: "正文链接", width: 60, height: 18, display: "inline", isAnchor: true, inControlRow: false },
      { label: "正常按钮", width: 44, height: 44, display: "inline-flex", isAnchor: false, inControlRow: true },
    ],
  );
  expect(report.clippedWithoutEllipsis).toHaveLength(1);
  expect(report.ellipsisUnderThreeChars).toHaveLength(1);
  expect(report.tinyHitTarget).toHaveLength(1);
  expect(report.tinyHitTarget[0]).toContain("小按钮");
});

it("伪元素扩热区合并计算：16x16 图标配合 ::after 负 inset 撑到 44x44 不误报小热区", () => {
  const expanded = computeExpandedHitBox(
    { width: 16, height: 16 },
    [
      {
        content: '""',
        position: "absolute",
        top: -14,
        right: -14,
        bottom: -14,
        left: -14,
        width: 44,
        height: 44,
      },
    ],
  );
  expect(expanded.width).toBeGreaterThanOrEqual(44);
  expect(expanded.height).toBeGreaterThanOrEqual(44);
  const report = classifyNarrowDomSnapshot([], [
    { label: "扩热区按钮", width: expanded.width, height: expanded.height, display: "inline-flex", isAnchor: false, inControlRow: true },
  ]);
  expect(report.tinyHitTarget).toEqual([]);
});

it("伪元素扩热区不因非对称定位与高度双重叠加而误判达标", () => {
  const expanded = computeExpandedHitBox(
    { width: 16, height: 16 },
    [
      {
        content: '""',
        position: "absolute",
        top: -19,
        right: 0,
        bottom: 0,
        left: 0,
        width: 16,
        height: 35,
      },
    ],
  );
  expect(expanded.height).toBeLessThan(44);
  expect(expanded.height).toBeCloseTo(35, 1);
});

it("小热区例外按条消耗：空表下所有小热区均报为新增，共享按条消耗逻辑仍生效", () => {
  const result = partitionTinyHitTargets("project_list", [
    "Recent errors (80x30)",
    "Toggle project (24x24)",
    "Toggle project (20x20)",
  ]);
  expect(result.unexpected).toEqual([
    "Recent errors (80x30)",
    "Toggle project (24x24)",
    "Toggle project (20x20)",
  ]);
  expect(result.resolved).toEqual([]);
  const sharedRuleCheck = partitionClippedTexts("work_overview", [
    "In progress (61>58)",
    "In progress (70>58)",
  ]);
  expect(sharedRuleCheck.unexpected).toEqual(["In progress (70>58)"]);
  expect(sharedRuleCheck.resolved).toEqual([]);
});

it("伪元素扩热区忽略 pointer-events: none 的装饰层", () => {
  const expanded = computeExpandedHitBox(
    { width: 20, height: 20 },
    [
      {
        content: '""',
        position: "absolute",
        pointerEvents: "none",
        top: -12,
        right: -12,
        bottom: -12,
        left: -12,
        width: 44,
        height: 44,
      },
    ],
  );
  expect(expanded.width).toBe(20);
  expect(expanded.height).toBe(20);
});

it("硬裁切待修例外表只许变短，且每条都带真实 #数字 单号并按条消耗", () => {
  expect(CLIPPED_TEXT_EXCEPTIONS.length).toBe(MAX_CLIPPED_TEXT_EXCEPTIONS);
  for (const entry of CLIPPED_TEXT_EXCEPTIONS) {
    expect(entry.reasonKind).toBe("pending_fix");
    expect(entry.issue).toMatch(/^#\d+$/u);
    expect(entry.reason.trim().length).toBeGreaterThan(0);
  }
  const matched = partitionClippedTexts("work_overview", ["In progress (61>58)"]);
  expect(matched.unexpected).toEqual([]);
  expect(matched.resolved).toEqual([]);
  const duplicate = partitionClippedTexts("work_overview", [
    "In progress (61>58)",
    "In progress again (70>58)",
  ]);
  expect(duplicate.unexpected).toEqual(["In progress again (70>58)"]);
  expect(duplicate.resolved).toEqual([]);
  const stale = partitionClippedTexts("work_overview", []);
  expect(stale.resolved).toHaveLength(1);
});
