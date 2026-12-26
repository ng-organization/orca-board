// #1708 验收预写：扩大的扫描范围（.sh / .toml / .md / .githooks / 代码里拼进去的脚本）、
// 平台/包管理器默认目录只许写在 packages/host-runtime/src/paths/、测试样例路径不误报、
// 存量 STOPGAP(#单号) 放行与关单报错。全部在内存里跑，不联网、不起子进程。
import { describe, expect, it } from "vitest";
import type { IssueLookupOutcome } from "../stopgap-github.ts";
import {
  createMemorySource,
  runCheck,
  sg,
  type ExternalScriptsResult,
} from "./external-scripts.acceptance-test-fixture.ts";

const OPEN: IssueLookupOutcome = { kind: "open", title: "消除写死的程序位置" };
const CLOSED: IssueLookupOutcome = { kind: "closed", title: "消除写死的程序位置" };
const FIX_HINT_RE = /请|改用|放进|移到|不要|改为|查找|通过|路径模块|过渡/u;

function checkSingleFile(
  file: string,
  line: string,
  issues: Readonly<Record<number, IssueLookupOutcome>> = {},
): Promise<ExternalScriptsResult> {
  return runCheck(createMemorySource({ files: { [file]: `header-1\nheader-2\n${line}\n` }, issues }).source);
}

function flaggedAtLine(
  result: ExternalScriptsResult,
  file: string,
  line: number,
): { readonly ok: boolean; readonly hasHits: boolean; readonly allValid: boolean } {
  const matching = result.violations.filter((v) => v.file === file && v.line === line);
  return {
    ok: result.ok,
    hasHits: matching.length >= 1,
    allValid: matching.length >= 1 && matching.every((v) => v.column >= 1 && FIX_HINT_RE.test(v.message)),
  };
}

describe("#1708 怎么算成功第 1 条：新增扫描范围各埋一处，都当场红并报出文件、行号和该怎么写", () => {
  it.each([
    {
      label: ".sh 里写死 ~/.local/bin/<非 orca 程序>",
      file: "tools/install-sample.sh",
      line: "dest=${1:-$HOME/.local/bin/sample-tool}",
    },
    {
      label: ".sh 里裸调 python3",
      file: "tools/testing/sample-unpack.sh",
      line: 'python3 -m zipfile -e "$archive_path" "$extract_dir"',
    },
    {
      label: ".sh 里写死 /opt/homebrew/bin",
      file: "tools/sample-env.sh",
      line: 'PATH="/opt/homebrew/bin:$PATH"',
    },
    {
      label: ".sh 里写死个人主目录绝对路径",
      file: "tools/sample-home.sh",
      line: "BIN=/home/demo-user/bin/sample-tool",
    },
    {
      label: ".toml 里写死 ~/.local/bin/<非 orca 程序>",
      file: "tools/testing/sample-config.toml",
      line: 'tool_bin = "~/.local/bin/sample-tool"',
    },
    {
      label: ".toml 里写死 Linuxbrew 默认目录（config 以外）",
      file: "tools/testing/sample-linuxbrew.toml",
      line: 'search_dir = "/home/linuxbrew/.linuxbrew/bin"',
    },
    {
      label: "config .toml 里写死 /opt/homebrew/bin",
      file: "packages/host-runtime/src/config/sample-defaults.toml",
      line: 'search_dir = "/opt/homebrew/bin"',
    },
    {
      label: ".toml 里写死个人主目录绝对路径",
      file: "tools/testing/sample-home.toml",
      line: 'root = "/Users/demo-user/work/repo"',
    },
    {
      label: "根目录 .md 里写死 ~/.local/bin/<非 orca 程序>",
      file: "README.md",
      line: "先确认 `~/.local/bin/sample-tool` 已安装。",
    },
    {
      label: "根目录 .md 里写死 /opt/homebrew/bin",
      file: "README.zh-CN.md",
      line: "确认 `/opt/homebrew/bin` 在 `PATH` 中。",
    },
    {
      label: "docs/ 以外子目录 .md 里写死个人主目录绝对路径",
      file: "notes/sample-guide.md",
      line: "见 `/Users/demo-user/work/sample-guide`。",
    },
    {
      label: ".githooks 里写死 ~/.local/bin/<非 orca 程序>",
      file: ".githooks/pre-commit",
      line: 'exec "$HOME/.local/bin/sample-tool" scan',
    },
    {
      label: ".githooks 里裸调 python3",
      file: ".githooks/pre-push",
      line: 'python3 "$HOOKS_DIR/../tools/check.py"',
    },
    {
      label: ".githooks 里写死 /usr/local/bin",
      file: ".githooks/pre-push",
      line: 'export PATH="/usr/local/bin:$PATH"',
    },
    {
      label: "代码里拼进去的 shell 脚本裸调 python3",
      file: "apps/server/src/adapters/sample-remote-reader.ts",
      line: 'const SCRIPT = `exec python3 -c "$1" "$2"`;',
    },
    {
      label: "代码里拼进去的 JS 脚本用 spawnSync 裸调 python3",
      file: "apps/server/src/service/sample-runner.ts",
      line: 'const LINES = [\'const r = spawnSync("python3", [ctl, ...args]);\'];',
    },
    {
      label: "代码里 argv 数组裸调 python3",
      file: "apps/server/src/adapters/sample-probe.ts",
      line: 'const argv = ["python3", "-c", SCRIPT, cwd];',
    },
    {
      label: "代码里拼进去的脚本写死 ~/.local/bin/<非 orca 程序>",
      file: "apps/server/src/service/sample-install.ts",
      line: 'const CMD = `test -x ~/.local/bin/sample-tool`;',
    },
    {
      label: "代码里写死个人主目录绝对路径",
      file: "apps/cli/src/sample-locate.ts",
      line: 'const BIN = "/home/demo-user/bin/sample-tool";',
    },
    {
      label: "packages/host-runtime 非 paths 目录写死包管理器目录",
      file: "packages/host-runtime/src/release/sample-receipt.ts",
      line: 'const PREFIXES = ["/opt/homebrew/", "/home/linuxbrew/", "/nix/store/"];',
    },
  ])("$label", async ({ file, line }) => {
    const result = await checkSingleFile(file, line);
    expect(flaggedAtLine(result, file, 3)).toEqual({ ok: false, hasHits: true, allValid: true });
  });
});

describe("#1708 包管理器/各平台默认目录只许写在 packages/host-runtime/src/paths/", () => {
  const DEFAULT_DIRS = [
    ["Homebrew (Apple Silicon)", "/opt/homebrew/bin"],
    ["Homebrew (Cellar)", "/usr/local/Cellar/"],
    ["usr local bin", "/usr/local/bin"],
    ["Linuxbrew", "/home/linuxbrew/"],
    ["Nix store", "/nix/store/"],
    ["Snap bin", "/snap/bin"],
    ["macOS Applications", "/Applications/Sample.app/Contents/MacOS/sample"],
  ] as const;

  it.each(DEFAULT_DIRS)("默认目录 %s 写在业务代码里被拦下", async (...[, dir]) => {
    const file = "apps/cli/src/system-service/sample-service-spec.ts";
    const result = await checkSingleFile(file, `export const CANDIDATES = ["${dir}"];`);
    expect(flaggedAtLine(result, file, 3)).toEqual({ ok: false, hasHits: true, allValid: true });
  });

  it.each(DEFAULT_DIRS)("默认目录 %s 写在 packages/host-runtime/src/paths/ 下不误报", async (...[, dir]) => {
    const file = "packages/host-runtime/src/paths/sample-default-dirs.ts";
    const result = await checkSingleFile(file, `export const DEFAULT_DIRS = ["${dir}"] as const;`);
    expect(result.violations).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it.each([
    "packages/outbound-args/src/git/sample-policy.ts",
    "tools/guard/install-shims/sample-paths.ts",
    "packages/host-runtime/src/release/sample-install.ts",
  ])("非 paths 模块 %s 写死 /opt/homebrew/bin 被拦下", async (file) => {
    const result = await checkSingleFile(file, 'const TRUSTED = ["/opt/homebrew/bin"];');
    expect(flaggedAtLine(result, file, 3)).toEqual({ ok: false, hasHits: true, allValid: true });
  });
});

describe("#1708 怎么算成功第 2 条：样例路径、已放行项和注释不误报", () => {
  it.each([
    {
      label: "单元测试里的假主目录样例路径",
      file: "apps/server/src/sample-feature.test.ts",
      line: 'const HOME = "/home/example"; const SKILL = "/home/example/.claude/skills";',
    },
    {
      label: "单元测试里的 macOS 假主目录样例路径",
      file: "apps/server/src/sample-statusline.test.ts",
      line: 'const SIM_HOME = "/Users/sample-dev/work/demo-repo";',
    },
    {
      label: "单元测试里的包管理器目录断言样例",
      file: "packages/host-runtime/src/paths/sample-dirs.test.ts",
      line: 'expect(dirs).toContain("/opt/homebrew/bin");',
    },
    {
      label: "单元测试里的裸调 python3 断言样例",
      file: "tools/quality/sample-parser.test.ts",
      line: 'const cmd = "python3 -c \\"print(1)\\"";',
    },
    {
      label: "工具测试里的 ~/.local/bin 样例路径",
      file: "tools/quality/sample-paths.test.ts",
      line: 'const bin = "/home/demo-user/.local/bin/sample-tool";',
    },
    {
      label: "产品自己装的 orca 命令（与 #1208 放行一致）",
      file: "docs/sample-start.md",
      line: "运行 `~/.local/bin/orca serve` 启动服务。",
    },
    {
      label: "仓库内相对命令与产品默认配置文件路径",
      file: "README.md",
      line: "运行 `node tools/quality/check-stopgap.ts`，配置在 `~/.config/orca-board/config.toml`。",
    },
    {
      label: "源码注释里提到 python3 但未调用",
      file: "apps/server/src/adapters/sample-check.ts",
      line: "/** Pure POSIX sh script (no python3 dependency) that checks one PID. */",
    },
  ])("不报：$label", async ({ file, line }) => {
    const result = await checkSingleFile(file, line);
    expect(result.violations).toEqual([]);
    expect(result.ok).toBe(true);
  });
});

describe("#1708 存量 STOPGAP(#单号) 复用 check-stopgap 规则", () => {
  const CASES = [
    { file: "tools/install-sample.sh", line: "dest=$HOME/.local/bin/sample-tool", comment: "#" },
    { file: "tools/testing/sample.toml", line: 'bin = "/opt/homebrew/bin/sample"', comment: "#" },
    { file: ".githooks/pre-push", line: 'python3 "$HOOKS_DIR/helper.py"', comment: "#" },
    { file: "README.md", line: "目录 `/opt/homebrew/bin`。", comment: "<!--" },
    {
      file: "apps/server/src/adapters/sample-remote.ts",
      line: 'const S = `exec python3 -c "$1"`;',
      comment: "//",
    },
    {
      file: "packages/host-runtime/src/release/sample-pm.ts",
      line: 'const PM = "/home/linuxbrew/";',
      comment: "//",
    },
  ] as const;

  it.each(CASES)("$file 同一行挂未关单号放行，单子关了报错并指明原因", async ({ file, line, comment }) => {
    const tail = comment === "<!--" ? ` <!-- ${sg("(#1706)")} -->` : ` ${comment} ${sg("(#1706)")}`;
    const marked = `${line}${tail}`;

    const open = await checkSingleFile(file, marked, { 1706: OPEN });
    expect(open.violations).toEqual([]);
    expect(open.ok).toBe(true);

    const closed = await checkSingleFile(file, marked, { 1706: CLOSED });
    expect(closed.ok).toBe(false);
    expect(closed.violations.every((v) => v.file === file && v.line === 3)).toBe(true);
    expect(closed.violations.map((v) => v.message).join("\n")).toContain("已关闭");
  });

  it.each([
    { label: "单子不存在", outcome: { kind: "not_found" }, reason: "不存在" },
    { label: "指向的是 PR", outcome: { kind: "pull_request", title: "某个 PR" }, reason: "Pull Request" },
    { label: "查不到", outcome: { kind: "error", reason: "HTTP 502" }, reason: "HTTP 502" },
  ] satisfies readonly { label: string; outcome: IssueLookupOutcome; reason: string }[])(
    "新范围里的记号 $label 时报错并写明原因",
    async ({ outcome, reason }) => {
      const file = "tools/install-sample.sh";
      const result = await checkSingleFile(file, `python3 -V # ${sg("(#1706)")}`, { 1706: outcome });
      expect(result.ok).toBe(false);
      expect(result.violations.every((v) => v.file === file && v.line === 3)).toBe(true);
      expect(result.violations.map((v) => v.message).join("\n")).toContain(reason);
    },
  );

  it("记号写在上一行时不放行下一行的违规", async () => {
    const file = "tools/install-sample.sh";
    const { source } = createMemorySource({
      files: { [file]: `# ${sg("(#1706)")}\npython3 -V\n` },
      issues: { 1706: OPEN },
    });
    const result = await runCheck(source);
    expect(flaggedAtLine(result, file, 2)).toEqual({ ok: false, hasHits: true, allValid: true });
  });

  it("新范围里没有需要核对的记号时，不要凭证、不查 GitHub", async () => {
    const memory = createMemorySource({
      files: {
        "tools/install-sample.sh": "dest=$HOME/.local/bin/sample-tool\n",
        "apps/server/src/sample.ts": `// 说明 ${sg("(#1706)")}\nexport const x = 1;\n`,
      },
    });
    const result = await runCheck(memory.source);
    expect(result.ok).toBe(false);
    expect(memory.credentialCalls()).toBe(0);
    expect(memory.queriedIssues).toEqual([]);
  });
});
