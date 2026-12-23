import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import {
  BUG_LABEL,
  CHECK_ADJUSTMENT_LABEL,
  evaluatePrPolicy,
  extractClosingIssueNumbers,
  type ChangedFileEntry,
  type LinkedIssueRecord,
  type PackageJsonDiffInput,
} from "./policy.ts";

const REPO = { owner: "ng-technology-llc", repo: "orca-board" } as const;
const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");

const NORMAL_OPEN: LinkedIssueRecord = {
  kind: "issue",
  number: 55,
  state: "open",
  title: "后台服务",
  labels: ["ready-for-agent"],
};

const BUG_OPEN: LinkedIssueRecord = {
  kind: "issue",
  number: 70,
  state: "open",
  title: "修复状态上报丢失",
  labels: [BUG_LABEL],
};

const ADJUST_OPEN: LinkedIssueRecord = {
  kind: "issue",
  number: 48,
  state: "open",
  title: "按 ADR 0012 改 CI",
  labels: [CHECK_ADJUSTMENT_LABEL],
};

const SERVER_NORMAL_CHANGES: readonly ChangedFileEntry[] = [
  { path: "apps/server/src/index.ts", status: "modified" },
  { path: "apps/server/package.json", status: "modified" },
  { path: "pnpm-lock.yaml", status: "modified" },
];

const SERVER_DEPS_ONLY_DIFFS: ReadonlyMap<string, PackageJsonDiffInput> = new Map([
  [
    "apps/server/package.json",
    {
      path: "apps/server/package.json",
      baseContent: '{"name":"@orca-board/server"}',
      headContent: '{"name":"@orca-board/server","dependencies":{"zod":"catalog:"}}',
    },
  ],
]);

it("extractClosingIssueNumbers 识别全部官方关闭关键词，防代码块/反引号里的 HTML 注释标记吞掉中间工单", () => {
  const body = [
    "完成本单开发。",
    "Closes #55",
    "fixes: ng-technology-llc/orca-board#48",
    "Resolved https://github.com/ng-technology-llc/orca-board/issues/60",
    "重复一次 closes #55",
    "文档里举例：`Closes #999` 不应被误认",
    "<!-- Fixes #888 -->",
    "```markdown",
    "Closes #777",
    "```",
    "~~~text",
    "Resolves #666",
    "~~~",
    "跨仓引用不应算本仓：Closes other-org/other-repo#123",
  ].join("\n");
  expect(extractClosingIssueNumbers(body, REPO)).toEqual([48, 55, 60]);

  const commentBypassBody = [
    "Closes #55",
    "`<!--`",
    "Closes #61",
    "`-->`",
    "```html",
    "<!--",
    "```",
    "Closes #62",
    "```html",
    "-->",
    "```",
    "<!--",
    "```",
    "-->",
    "Closes #63",
  ].join("\n");
  expect(extractClosingIssueNumbers(commentBypassBody, REPO)).toEqual([55, 61, 62, 63]);
});

it("evaluatePrPolicy 放行正常功能 PR 与单张 check-adjustment PR，拦下无 Closes、已关闭单与混搭单", () => {
  const normalOk = evaluatePrPolicy({
    linkedIssues: [NORMAL_OPEN],
    changedFiles: SERVER_NORMAL_CHANGES,
    packageJsonDiffs: SERVER_DEPS_ONLY_DIFFS,
    prMerged: false,
  });
  expect(normalOk.ok).toBe(true);
  expect(normalOk.mode).toBe("normal");
  expect(normalOk.isBug).toBe(false);

  const missingCloses = evaluatePrPolicy({
    linkedIssues: [],
    changedFiles: SERVER_NORMAL_CHANGES,
    packageJsonDiffs: SERVER_DEPS_ONLY_DIFFS,
    prMerged: false,
  });
  expect(missingCloses.ok).toBe(false);
  expect(missingCloses.violations.some((v) => v.code === "missing_closing_issue")).toBe(true);

  const closedReuse = evaluatePrPolicy({
    linkedIssues: [{ kind: "issue", number: 12, state: "closed", title: "旧单", labels: [CHECK_ADJUSTMENT_LABEL] }],
    changedFiles: [{ path: "eslint.config.ts", status: "modified" }],
    packageJsonDiffs: new Map(),
    prMerged: false,
  });
  expect(closedReuse.ok).toBe(false);
  expect(closedReuse.mode).toBe("normal");

  const mixedAdjustment = evaluatePrPolicy({
    linkedIssues: [ADJUST_OPEN, NORMAL_OPEN],
    changedFiles: [{ path: "tools/check-layout.ts", status: "modified" }],
    packageJsonDiffs: new Map(),
    prMerged: false,
  });
  expect(mixedAdjustment.ok).toBe(false);
  expect(mixedAdjustment.violations.some((v) => v.code === "mixed_check_adjustment")).toBe(true);
});

it("evaluatePrPolicy 处理普通 PR 碰受保护文件、根 package.json、单张 check-adjustment 与多单含 bug 的并集", () => {
  const normalTouchesEslint = evaluatePrPolicy({
    linkedIssues: [NORMAL_OPEN],
    changedFiles: [{ path: "eslint.config.ts", status: "modified" }],
    packageJsonDiffs: new Map(),
    prMerged: false,
  });
  expect(normalTouchesEslint.ok).toBe(false);
  expect(normalTouchesEslint.violations.some((v) => v.code === "protected_file_modified")).toBe(true);

  const rootPkgTampered = evaluatePrPolicy({
    linkedIssues: [NORMAL_OPEN],
    changedFiles: [{ path: "package.json", status: "modified" }],
    packageJsonDiffs: new Map(),
    prMerged: false,
  });
  expect(rootPkgTampered.ok).toBe(false);
  expect(rootPkgTampered.violations.some((v) => v.code === "protected_file_modified")).toBe(true);

  const cleanAdjustment = evaluatePrPolicy({
    linkedIssues: [ADJUST_OPEN],
    changedFiles: [
      { path: ".github/workflows/ci.yml", status: "modified" },
      { path: "tools/check-pr-guard.ts", status: "added" },
    ],
    packageJsonDiffs: new Map(),
    prMerged: false,
  });
  expect(cleanAdjustment.ok).toBe(true);
  expect(cleanAdjustment.mode).toBe("check-adjustment");

  const multiWithBug = evaluatePrPolicy({
    linkedIssues: [NORMAL_OPEN, BUG_OPEN],
    changedFiles: SERVER_NORMAL_CHANGES,
    packageJsonDiffs: SERVER_DEPS_ONLY_DIFFS,
    prMerged: false,
  });
  expect(multiWithBug.ok).toBe(true);
  expect(multiWithBug.mode).toBe("normal");
  expect(multiWithBug.isBug).toBe(true);
});

it("真实仓库工作流与 jscpd 配置满足安全隔离、实时 base_sha 与不依赖 gitignore", async () => {
  const [ciYml, guardYml, syncYml, jscpdJson] = await Promise.all([
    readFile(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8"),
    readFile(join(REPO_ROOT, ".github/workflows/pr-policy-guard.yml"), "utf8"),
    readFile(join(REPO_ROOT, ".github/workflows/sync-issue-label-ci.yml"), "utf8"),
    readFile(join(REPO_ROOT, "tools/quality/jscpd.json"), "utf8"),
  ]);

  expect(jscpdJson).toContain('"gitignore": false');

  expect(ciYml).toContain("types: [opened, synchronize, reopened, edited, ready_for_review]");
  expect(ciYml).toContain("evaluate-local");
  expect(ciYml).toContain("sync-base-config");
  expect(ciYml).toContain("check-bug-regression.ts");
  expect(ciYml).toContain("pnpm install --frozen-lockfile --force");
  expect(ciYml).toContain("steps.pr_guard.outputs.base_sha");
  expect(ciYml).not.toContain("github.event.pull_request.base.sha");

  expect(guardYml).toContain("pull_request_target:");
  expect(guardYml).toContain("evaluate-api");
  expect(guardYml).not.toContain("head.sha");
  expect(guardYml).not.toContain("head_ref");
  expect(guardYml).not.toContain("write");

  expect(syncYml).toContain("types: [labeled, unlabeled]");
  expect(syncYml).toContain("check-adjustment");
  expect(syncYml).toContain("check-issue-label-sync.ts");
});
