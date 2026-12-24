// #324 验收预写：第 1、2、3 条，不起子进程。
// 第 1 条：读真仓库的 package.json 和 .github/workflows/ci.yml。
// 第 2、3 条：直接调检查导出的函数，在临时目录里造一个只有 apps/board/ 的「仓库根」，不碰真仓库。
// 测试假定检查的入口是 tools/quality/check-style-tokens.ts，导出：
//   checkStyleTokens(root: string): Promise<readonly StyleTokenViolation[]>
//   root 是仓库根那样的目录，检查查 <root>/apps/board/ 下的文件，取值表是 <root>/apps/board/src/shared/tokens.css。
//   造出来的目录是普通目录：不是 git 仓库，没有 package.json、node_modules，只有下面写进去的文件。
//   每条违规至少有 file（相对 root、用 / 分隔，如 apps/board/src/agents/agent-card.css）和 line（从 1 数）；别的字段随意。
// 第 2 条：每个造出来的目录里只有一处违规，报出来的「文件:行号」去重后正好是那一处。
// 第 3 条：整个造出来的目录一条也不报。
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { checkStyleTokens } from "../check-style-tokens.ts";
import { ignoresTrigger } from "../../ci-guards/static-report/step-condition.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const SCRIPT_NAME = "check:style-tokens";
const ENTRY = "tools/quality/check-style-tokens.ts";
const RUN_LINE_RE = /(?:^|\n)\s*pnpm run check:style-tokens(?:\s|$)/u;
const ALWAYS_RUNS_IF_RE = /^\s*(?:\$\{\{\s*)?(?:success|always)\(\)\s*(?:\}\}\s*)?$/u;
/** 合进主干那一遍测的是合并队列里刚全绿的同一个提交，不重跑（#1344，照决定第 135 条）。任务级条件只多认这一种写法。 */
const SKIPS_ONLY_MAIN_PUSH_IF = "github.event_name != 'push'";
const WORK_PREFIX = join(tmpdir(), "orca-acceptance-324-unit-");
const TOKENS_PATH = "apps/board/src/shared/tokens.css";
const BASE_TOKENS = ["@theme static {", "  --color-text-primary: #0f172a;", "  --spacing: 4px;", "}"];

/** 测试只认这两个字段；导出函数的签名照这里写。 */
interface ReportedViolation {
  readonly file: string;
  readonly line: number;
}

const check: (root: string) => Promise<readonly ReportedViolation[]> = checkStyleTokens;

interface Case {
  readonly name: string;
  readonly path: string;
  readonly lines: readonly string[];
}

interface RedCase extends Case {
  readonly line: number;
}

const RED_CASES: readonly RedCase[] = [
  { name: ".css 里 color: #123456", path: "apps/board/src/styles.css", line: 3, lines: [".agent-card {", "  display: flex;", "  color: #123456;", "}"] },
  { name: ".css 里 background: rgba(0, 0, 0, 0.5)", path: "apps/board/src/agents/shell/shell-drawer.css", line: 2, lines: [".overlay {", "  background: rgba(0, 0, 0, 0.5);", "}"] },
  { name: ".css 里 border: 1px solid red", path: "apps/board/src/shared/markdown/safe-markdown.css", line: 3, lines: ["/* 拦下的条目 */", ".blocked-item {", "  border: 1px solid red;", "}"] },
  { name: ".css 里 box-shadow: 0 1px 2px hsl(0 0% 0% / 20%)", path: "apps/board/src/styles.css", line: 4, lines: [".card {", "  position: relative;", "  overflow: hidden;", "  box-shadow: 0 1px 2px hsl(0 0% 0% / 20%);", "}"] },
  { name: ".css 里 font-size: 13px", path: "apps/board/src/shared/markdown/safe-markdown.css", line: 2, lines: [".message {", "  font-size: 13px;", "}"] },
  { name: ".css 里 font: 12px/1.4 monospace", path: "apps/board/src/terminals/screen/terminal-screen.css", line: 3, lines: [".terminal-view {", "  white-space: pre;", "  font: 12px/1.4 monospace;", "}"] },
  { name: ".css 里 padding: 4px", path: "apps/board/src/styles.css", line: 2, lines: [".pairing-panel {", "  padding: 4px;", "}"] },
  { name: ".css 里 margin-top: 0.5rem", path: "apps/board/src/agents/shell/shell-drawer.css", line: 3, lines: [".agent-list {", "  display: grid;", "  margin-top: 0.5rem;", "}"] },
  { name: ".css 里 gap: 6px", path: "apps/board/src/styles.css", line: 3, lines: [".toolbar {", "  display: flex;", "  gap: 6px;", "}"] },
  { name: ".css 里定义 --x: 1px", path: "apps/board/src/styles.css", line: 2, lines: [".layout {", "  --x: 1px;", "}"] },
  { name: ".tsx 里 style={{ color: \"#fff\" }}", path: "apps/board/src/agents/AgentBadge.tsx", line: 2, lines: ["export function AgentBadge() {", "  return <span style={{ color: \"#fff\" }}>AI</span>;", "}"] },
  { name: ".tsx 里 style={{ fontSize: 12 }}", path: "apps/board/src/conversation/MessageMeta.tsx", line: 3, lines: ["export function MessageMeta() {", "  return (", "    <small style={{ fontSize: 12 }}>meta</small>", "  );", "}"] },
  { name: ".tsx 里 style={{ padding: \"4px 8px\" }}", path: "apps/board/src/questions/QuestionActions.tsx", line: 2, lines: ["export function QuestionActions() {", "  return <div style={{ padding: \"4px 8px\" }}>ok</div>;", "}"] },
  { name: ".ts 里 const c = \"rgb(1, 2, 3)\"", path: "apps/board/src/terminals/terminal-theme.ts", line: 2, lines: ["export const terminalName = \"main\";", "const c = \"rgb(1, 2, 3)\";", "export const theme = { c };"] },
];

const RED_CSS_DECLARATIONS = RED_CASES.filter((c) => c.path.endsWith(".css")).map((c) => c.lines[c.line - 1] ?? "");

function cssRule(selector: string, declaration: string): readonly string[] {
  return [`${selector} {`, `  ${declaration};`, "}"];
}

const GREEN_CASES: readonly Case[] = [
  { name: "上面 .css 那些写法写在 tokens.css 里", path: TOKENS_PATH, lines: [...BASE_TOKENS.slice(0, -1), "  --x: 1px;", "}", ".sample {", ...RED_CSS_DECLARATIONS, "}"] },
  { name: "color: var(--color-text-primary)", path: "apps/board/src/styles.css", lines: cssRule(".agent-card", "color: var(--color-text-primary)") },
  { name: "background: transparent", path: "apps/board/src/agents/shell/shell-drawer.css", lines: cssRule(".overlay", "background: transparent") },
  { name: "color: currentColor", path: "apps/board/src/styles.css", lines: cssRule(".icon", "color: currentColor") },
  { name: "margin: 0 auto", path: "apps/board/src/styles.css", lines: cssRule(".layout", "margin: 0 auto") },
  { name: "padding: 0", path: "apps/board/src/styles.css", lines: cssRule(".pairing-panel", "padding: 0") },
  { name: "margin-left: calc(-1 * var(--spacing))", path: "apps/board/src/styles.css", lines: cssRule(".agent-list", "margin-left: calc(-1 * var(--spacing))") },
  { name: "font-size: inherit", path: "apps/board/src/shared/markdown/safe-markdown.css", lines: cssRule(".message", "font-size: inherit") },
  { name: "注释里的工单号 // 见 #205", path: "apps/board/src/agents/agent-poll.ts", lines: ["// 见 #205", "export const pollIntervalMs = 1000;"] },
  { name: "注释里的工单号 /* #110 */", path: "apps/board/src/terminals/screen/terminal-screen.css", lines: ["/* #110 */", ".toolbar {", "  display: flex;", "}"] },
  { name: "测试文件（*.test.*）里的颜色值", path: "apps/board/src/agents/AgentBadge.test.tsx", lines: ["export const expectedColor = \"#123456\";", "export const badge = <span style={{ color: \"#fff\" }}>AI</span>;"] },
  { name: "测试夹具（*-test-fixture.*）里的颜色值", path: "apps/board/src/agents/agent-card-test-fixture.ts", lines: ["export const sampleColor = \"rgb(1, 2, 3)\";", "export const sampleBorder = \"#1a2b3c\";"] },
  { name: "src/testing/ 下的颜色值", path: "apps/board/src/testing/palette.ts", lines: ["export const palette = { fg: \"#1a2b3c\", bg: \"rgb(0 0 0)\" };"] },
];

// ---- 第 1 条：命令存在，check 和 CI 都跑它 ----

const PackageSchema = z.object({ scripts: z.record(z.string(), z.string()) });
const IfSchema = z.union([z.string(), z.boolean()]).optional();
const ContinueSchema = z.union([z.string(), z.boolean()]).optional();
const StepSchema = z.object({ if: IfSchema, "continue-on-error": ContinueSchema, run: z.string().optional() });
const JobSchema = z.object({ if: IfSchema, "continue-on-error": ContinueSchema, steps: z.array(StepSchema).optional() });
const WorkflowSchema = z.object({ jobs: z.record(z.string(), JobSchema) });

function alwaysRuns(condition: z.infer<typeof IfSchema>): boolean {
  return condition === undefined || condition === true || (typeof condition === "string" && ALWAYS_RUNS_IF_RE.test(condition));
}

/** PR 和合并队列每次都跑：不带条件，或者只跳过合进主干那一遍。只用在 job 上，步骤用 ignoresTrigger。 */
function jobAlwaysRunsBeforeMerge(condition: z.infer<typeof IfSchema>): boolean {
  return alwaysRuns(condition) || (typeof condition === "string" && condition.trim() === SKIPS_ONLY_MAIN_PUSH_IF);
}

function failsTheJob(continueOnError: z.infer<typeof ContinueSchema>): boolean {
  return continueOnError === undefined || continueOnError === false;
}

async function readScripts(): Promise<Readonly<Record<string, string>>> {
  return parseJson(await readFile(join(REPO_ROOT, "package.json"), "utf8"), PackageSchema).scripts;
}

describe("#324 1 pnpm run check:style-tokens 存在，pnpm run check 和 CI 都跑它", () => {
  it("#324 1：package.json 有 check:style-tokens，跑的是 tools/quality/check-style-tokens.ts", async () => {
    const scripts = await readScripts();
    expect(Object.keys(scripts)).toContain(SCRIPT_NAME);
    expect(scripts[SCRIPT_NAME] ?? "").toContain(ENTRY);
  });

  it("#324 1：pnpm run check 那一串里有 pnpm run check:style-tokens", async () => {
    const scripts = await readScripts();
    expect((scripts["check"] ?? "").split("&&").map((part) => part.trim())).toContain(`pnpm run ${SCRIPT_NAME}`);
  });

  it("#324 1：CI 有一步跑 pnpm run check:style-tokens，PR 和合并队列每次都跑（步骤不按触发情形挑着跑，所在的 job 最多只跳过合进主干那一遍，#1344）、失败就让 CI 红", async () => {
    const workflow = WorkflowSchema.parse(parseYaml(await readFile(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8")));
    const steps = Object.values(workflow.jobs).flatMap((job) =>
      (job.steps ?? [])
        .filter((step) => RUN_LINE_RE.test(step.run ?? ""))
        .map((step) => ({
          runsBeforeEveryMerge: jobAlwaysRunsBeforeMerge(job.if) && ignoresTrigger(step.if),
          failsCi: failsTheJob(job["continue-on-error"]) && failsTheJob(step["continue-on-error"]),
        })),
    );
    expect(steps.length).toBeGreaterThan(0);
    expect(steps).toContainEqual({ runsBeforeEveryMerge: true, failsCi: true });
  });
});

// ---- 第 2、3 条：在造出来的目录上调导出的函数 ----

async function withFixture<T>(files: readonly Case[], run: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(WORK_PREFIX);
  try {
    const all = files.some((file) => file.path === TOKENS_PATH) ? files : [{ name: "取值表", path: TOKENS_PATH, lines: BASE_TOKENS }, ...files];
    for (const file of all) {
      await mkdir(dirname(join(root, file.path)), { recursive: true });
      await writeFile(join(root, file.path), `${file.lines.join("\n")}\n`);
    }
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function reportedLocations(file: Case): Promise<string[]> {
  const violations = await withFixture([file], check);
  return [...new Set(violations.map((v) => `${v.file}:${String(v.line)}`))];
}

describe("#324 2 会红：取值表以外的文件里写下面任一样，报出文件和行号", () => {
  it.each(RED_CASES)("#324 2：$name", async (c) => {
    expect(await reportedLocations(c)).toEqual([`${c.path}:${String(c.line)}`]);
  });
});

describe("#324 3 不误报", () => {
  it.each(GREEN_CASES)("#324 3：$name 不报", async (c) => {
    expect(await reportedLocations(c)).toEqual([]);
  });
});
