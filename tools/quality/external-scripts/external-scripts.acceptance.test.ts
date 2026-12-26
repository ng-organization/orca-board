// #1208 验收预写：负责人留言一（check:external-scripts）和「怎么算成功」前两条、第五条。全在内存里跑。
import { describe, expect, it } from "vitest";
import type { IssueLookupOutcome } from "../stopgap-github.ts";
import { createMemorySource, runCheck, sg, type ExternalScriptsResult } from "./external-scripts.acceptance-test-fixture.ts";

const DOC = "docs/guide/zh-CN/dev.md";
const SCRIPT = "~/.cache/orca-board/run-all.sh";
const OPEN: IssueLookupOutcome = { kind: "open", title: "过渡脚本搬进产品" };
const CLOSED: IssueLookupOutcome = { kind: "closed", title: "过渡脚本搬进产品" };

/** 五类扫描范围，每类至少一个文件；去掉任何一类，下面都有测试变红。 */
const SCOPES = [
  { scope: "章程", file: "packages/charters/src/policies.ts", line: `开工前先跑 \`bash ${SCRIPT}\`。` },
  { scope: "默认表", file: "packages/host-runtime/src/config/orchestration-tables.toml", line: `start_command = "bash ${SCRIPT}"` },
  { scope: "AGENTS.md", file: "AGENTS.md", line: `- 派单前跑 ${SCRIPT}` },
  { scope: "CLAUDE.md", file: "CLAUDE.md", line: `- 派单前跑 ${SCRIPT}` },
  { scope: "docs/", file: "docs/push-guard.md", line: `先跑 ${SCRIPT}，再推送。` },
  { scope: "工作流", file: ".github/workflows/release.yml", line: `        run: bash ${SCRIPT}` },
] as const;

function checkLine(line: string, issues: Readonly<Record<number, IssueLookupOutcome>> = {}, file: string = DOC): Promise<ExternalScriptsResult> {
  return runCheck(createMemorySource({ files: { [file]: `# 标题\n\n${line}\n` }, issues }).source);
}

function locations(result: ExternalScriptsResult): readonly string[] {
  return result.violations.map((v) => `${v.file}:${String(v.line)}:${String(v.column)}`);
}

describe("#1208 怎么算成功第 1 条、留言一.1：五类文件都扫，指到文件、行、列", () => {
  it.each(SCOPES)("$scope 里加一行跑缓存目录下的脚本就失败；带没关单号的记号就过；单子关了又失败", async ({ file, line }) => {
    const plain = await checkLine(line, {}, file);
    expect(plain.ok).toBe(false);
    expect(locations(plain)).toEqual([`${file}:3:${String(line.indexOf(SCRIPT) + 1)}`]);
    expect(plain.violations[0]?.message).not.toBe("");

    const marked = `${line} # ${sg("(#77)")}`;
    const open = await checkLine(marked, { 77: OPEN }, file);
    expect(open.violations).toEqual([]);
    expect(open.ok).toBe(true);

    const closed = await checkLine(marked, { 77: CLOSED }, file);
    expect(closed.ok).toBe(false);
    expect(closed.violations.every((v) => v.file === file && v.line === 3)).toBe(true);
    expect(closed.violations.map((v) => v.message).join("\n")).toContain("已关闭");
  });

  it("五类以外的文件不扫；读不出文本的文件跳过", async () => {
    const { source } = createMemorySource({
      files: {
        "tools/quality/check-dup.ts": `// ${SCRIPT}`,
        "packages/host-runtime/src/config/port.ts": `// ${SCRIPT}`,
        "apps/cli/src/runner.ts": `// ${SCRIPT}`,
        "docs/design/mockup.png": null,
      },
    });
    const result = await runCheck(source);
    expect(result.violations).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("一行两处、几个文件都有时，逐处报出来", async () => {
    const second = "$HOME/bin/deploy.py";
    const line = `先跑 ${SCRIPT} 再跑 ${second}`;
    const { source } = createMemorySource({ files: { "AGENTS.md": line, [DOC]: `\n${SCRIPT}\n` } });
    const result = await runCheck(source);
    expect([...locations(result)].sort()).toEqual(
      [`AGENTS.md:1:${String(line.indexOf(SCRIPT) + 1)}`, `AGENTS.md:1:${String(line.indexOf(second) + 1)}`, `${DOC}:2:1`].sort(),
    );
  });
});

describe("#1208 留言一.2：什么算违规", () => {
  it.each([
    SCRIPT,
    "~/bin/deploy.py",
    "$HOME/.cache/orca-board/run-all.sh",
    "${HOME}/scripts/run-all.sh",
    "$XDG_CACHE_HOME/orca-board/run-all.sh",
    "$XDG_CONFIG_HOME/orca-board/run-all.sh",
    "$XDG_DATA_HOME/orca-board/run-all.sh",
    "$XDG_STATE_HOME/orca-board/run-all.sh",
    "${XDG_CACHE_HOME}/orca-board/run-all.sh",
    "${XDG_CACHE_HOME:-$HOME/.cache}/orca-board/run-all.sh",
    "${XDG_DATA_HOME:-~/.local/share}/orca-board/run-all.sh",
    ".cache/orca-board/run-all.sh",
  ])("家目录或缓存目录下的脚本路径 %s 报出来", async (path) => {
    const line = `先跑 \`bash ${path}\`，再继续。`;
    expect(locations(await checkLine(line))).toEqual([`${DOC}:3:${String(line.indexOf(path) + 1)}`]);
  });

  it.each(["sh", "bash", "zsh", "py", "ts", "mts", "cts", "js", "mjs", "cjs", "rb", "pl"])("扩展名 .%s 算脚本", async (ext) => {
    expect((await checkLine(`跑 ~/.cache/orca-board/task.${ext}`)).violations).toHaveLength(1);
  });

  it.each(["`", "，", "。", ")", '"', "'", " --all", ""])("扩展名后面是「%s」照样算", async (tail) => {
    expect((await checkLine(`跑 ${SCRIPT}${tail}`)).violations).toHaveLength(1);
  });

  it.each([
    "/home/alice/scripts/run-all.sh",
    "/home/alice/.local/bin/deploy",
    "/home/alice/notes.txt",
    "/Users/alice/projects/readme",
  ])("家目录的绝对路径 %s 不看扩展名都报", async (path) => {
    const line = `见 \`${path}\` 里的写法`;
    expect(locations(await checkLine(line))).toEqual([`${DOC}:3:${String(line.indexOf(path) + 1)}`]);
  });
});

describe("#1208 怎么算成功第 2 条、留言一.2：只讲路径、没叫人跑脚本的不误报", () => {
  it.each([
    "配置在 `~/.config/orca-board/config.toml`",
    "对话记录在 `~/.claude/sessions/<进程号>.json`",
    "          path: ~/.cache/ms-playwright",
    "装在 `~/.local/share/orca-board/versions/<版本>/`",
    "界面文件 `~/projects/board/view.tsx` 不是脚本",
    "哈希库在 `${XDG_CACHE_HOME:-$HOME/.cache}/orca-board/owner-quote/`",
    "跑 `node tools/quality/check-stopgap.ts`",
    "regex = '''/home/someone\\b'''",
    "家目录是 `/home/alice`，macOS 上是 `/Users/alice`。",
    "见 https://example.com/home/alice/guide.html",
    "见 `src/components/home/explainer/section.tsx`",
    "见 `apps/board/Users/alice/run-all.sh`",
  ])("不报：%s", async (line) => {
    const result = await checkLine(line);
    expect(result.violations).toEqual([]);
    expect(result.ok).toBe(true);
  });
});

describe("#1208 留言一.3：放行名单先化掉 .. 再比", () => {
  it.each([
    'node "${XDG_DATA_HOME:-$HOME/.local/share}/orca-board-shims/current/owner-quote.mjs"',
    "node ~/.local/share/orca-board-shims/current/owner-quote.mjs",
    "node $XDG_DATA_HOME/orca-board-shims/current/owner-quote.mjs",
    "node ~/.local/share/orca-board/../orca-board-shims/current/owner-quote.mjs",
    "~/.local/bin/orca serve",
  ])("放行：%s", async (line) => {
    expect((await checkLine(line)).violations).toEqual([]);
  });

  it.each([
    "~/.local/share/orca-board-shims/../orca-board/run-all.sh",
    "~/.local/share/orca-board-shims/current/../../run-all.sh",
    "${XDG_DATA_HOME:-$HOME/.local/share}/orca-board-shims/../run-all.sh",
  ])("借放行目录往外跳照样拦：%s", async (path) => {
    expect(locations(await checkLine(`跑 ${path}`))).toEqual([`${DOC}:3:3`]);
  });

  it("名字只是开头像放行目录的照样拦", async () => {
    expect((await checkLine("跑 ~/.local/share/orca-board-shims-old/run-all.sh")).ok).toBe(false);
  });
});

describe("#1208 留言一.4：记号", () => {
  it.each([
    { name: "单子关了", outcome: CLOSED, reason: "已关闭" },
    { name: "单子不存在", outcome: { kind: "not_found" }, reason: "不存在" },
    { name: "是 PR", outcome: { kind: "pull_request", title: "某个 PR" }, reason: "Pull Request" },
    { name: "查不到", outcome: { kind: "error", reason: "HTTP 500" }, reason: "HTTP 500" },
  ] satisfies readonly { name: string; outcome: IssueLookupOutcome; reason: string }[])("$name：失败并写明原因", async ({ outcome, reason }) => {
    const result = await checkLine(`跑 ${SCRIPT} ${sg("(#9)")}`, { 9: outcome });
    expect(result.ok).toBe(false);
    expect(result.violations.every((v) => v.file === DOC && v.line === 3)).toBe(true);
    expect(result.violations.map((v) => v.message).join("\n")).toContain(reason);
  });

  it("一行几个记号，有一个指向已关的单就失败；都没关才过", async () => {
    const line = `跑 ${SCRIPT} ${sg("(#8)")} ${sg("(#9)")}`;
    expect((await checkLine(line, { 8: OPEN, 9: CLOSED })).ok).toBe(false);
    expect((await checkLine(line, { 8: OPEN, 9: OPEN })).violations).toEqual([]);
  });

  it("记号写在上一行、讲解写法的占位记号、格式不对的记号，都不放行", async () => {
    const { source } = createMemorySource({ files: { [DOC]: `${sg("(#8)")}\n跑 ${SCRIPT}` }, issues: { 8: OPEN } });
    expect((await runCheck(source)).violations.map((v) => v.line)).toEqual([2]);
    expect((await checkLine(`跑 ${SCRIPT} \`${sg("(#工单号)")}\``)).ok).toBe(false);
    expect((await checkLine(`跑 ${SCRIPT} ${sg("(8)")}`, { 8: OPEN })).ok).toBe(false);
    expect((await checkLine(`跑 ${SCRIPT} ${sg("(#8)")} ${sg("(9)")}`, { 8: OPEN })).ok).toBe(false);
  });

  it("拿不到凭证时失败并写明原因", async () => {
    const { source } = createMemorySource({ files: { [DOC]: `跑 ${SCRIPT} ${sg("(#8)")}` }, credentialsError: new Error("gh 未登录") });
    const result = await runCheck(source);
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => v.message).join("\n")).toContain("gh 未登录");
  });

  it("没有要核的记号时不找 GitHub、不要凭证（别的行上的记号不归这道检查核）", async () => {
    const memory = createMemorySource({
      files: { [DOC]: `跑 ${SCRIPT}\n临时手工步骤 ${sg("(#8)")}\n`, "docs/a.md": "配置在 ~/.config/orca-board/" },
    });
    expect((await runCheck(memory.source)).violations).toHaveLength(1);
    expect(memory.credentialCalls()).toBe(0);
    expect(memory.queriedIssues).toEqual([]);
  });
});
