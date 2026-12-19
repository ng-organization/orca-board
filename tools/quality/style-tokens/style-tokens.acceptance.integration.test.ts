// #324 验收预写：第 2、3 条，起命令看退出码和输出，在临时目录里造一个只有 apps/board/ 的「仓库根」，不碰真仓库。
// 测试假定的命令（在仓库根下跑）：node tools/quality/check-style-tokens.ts --root <目录>
//   不带 --root 时查当前目录；造出来的目录是普通目录：不是 git 仓库，没有 package.json、node_modules。
//   有违规：退出码非 0，输出（stdout 或 stderr 都行）里每条违规写明「相对 root 的路径:行号」，如 apps/board/src/agents/agent-card.css:3。
//   没违规：退出码 0。
// 第 2 条：每一样单独造一个目录跑一次（各用例并发跑）。第 3 条：把不该报的写法都放进同一个目录跑一次。
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, it } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const ENTRY = join(REPO_ROOT, "tools/quality/check-style-tokens.ts");
const WORK_PREFIX = join(tmpdir(), "orca-acceptance-324-cli-");
const TOKENS_PATH = "apps/board/src/shared/tokens.css";
const BASE_TOKENS = ["@theme static {", "  --color-text-primary: #0f172a;", "  --spacing: 4px;", "}"];

interface FixtureFile {
  readonly path: string;
  readonly lines: readonly string[];
}

interface RedCase extends FixtureFile {
  readonly name: string;
  readonly line: number;
}

interface RunResult {
  readonly code: number;
  readonly output: string;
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

const GREEN_FILES: readonly FixtureFile[] = [
  { path: TOKENS_PATH, lines: [...BASE_TOKENS.slice(0, -1), "  --x: 1px;", "}", ".sample {", ...RED_CSS_DECLARATIONS, "}"] },
  {
    path: "apps/board/src/styles.css",
    lines: [
      ".title { color: var(--color-text-primary); }",
      ".overlay { background: transparent; }",
      ".icon { color: currentColor; }",
      ".layout { margin: 0 auto; }",
      ".pairing-panel { padding: 0; }",
      ".agent-list { margin-left: calc(-1 * var(--spacing)); }",
      ".message { font-size: inherit; }",
    ],
  },
  { path: "apps/board/src/agents/agent-poll.ts", lines: ["// 见 #205", "export const pollIntervalMs = 1000;"] },
  { path: "apps/board/src/agents/shell/shell-drawer.css", lines: ["/* #110 */", ".toolbar {", "  display: flex;", "}"] },
  { path: "apps/board/src/agents/AgentBadge.test.tsx", lines: ["export const expectedColor = \"#123456\";", "export const badge = <span style={{ color: \"#fff\" }}>AI</span>;"] },
  { path: "apps/board/src/agents/agent-card-test-fixture.ts", lines: ["export const sampleColor = \"rgb(1, 2, 3)\";", "export const sampleBorder = \"#1a2b3c\";"] },
  { path: "apps/board/src/testing/palette.ts", lines: ["export const palette = { fg: \"#1a2b3c\", bg: \"rgb(0 0 0)\" };"] },
];

function runCheck(root: string): Promise<RunResult> {
  return new Promise((resolveRun) => {
    execFile(process.execPath, [ENTRY, "--root", root], { cwd: REPO_ROOT, encoding: "utf8" }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
      resolveRun({ code, output: `${stdout}\n${stderr}` });
    });
  });
}

/** 每个用例单独造目录、跑完就删（用例并发跑，不共用清理清单）。 */
async function runOnFixture(files: readonly FixtureFile[]): Promise<RunResult> {
  const root = await mkdtemp(WORK_PREFIX);
  try {
    const all = files.some((file) => file.path === TOKENS_PATH) ? files : [{ path: TOKENS_PATH, lines: BASE_TOKENS }, ...files];
    for (const file of all) {
      await mkdir(dirname(join(root, file.path)), { recursive: true });
      await writeFile(join(root, file.path), `${file.lines.join("\n")}\n`);
    }
    return await runCheck(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

it.concurrent.each(RED_CASES)("#324 2：$name —— 命令非 0 退出，输出里有「文件:行号」", async (c) => {
  const result = await runOnFixture([c]);
  expect(result.code, result.output).not.toBe(0);
  expect(result.output).toContain(`${c.path}:${String(c.line)}`);
});

it("#324 3：tokens.css 里的那些写法、允许的写法、注释里的工单号、测试文件里的颜色值放在一起，命令退出码 0", async () => {
  const result = await runOnFixture(GREEN_FILES);
  expect(result.code, result.output).toBe(0);
});
