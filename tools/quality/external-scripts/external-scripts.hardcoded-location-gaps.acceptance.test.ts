// #1708 验收打回：第一版检查漏过的常见写法。全部在内存里跑，不联网、不起子进程。
import { expect, it } from "vitest";
import { createMemorySource, runCheck } from "./external-scripts.acceptance-test-fixture.ts";

async function flaggedLines(file: string, content: string): Promise<readonly number[]> {
  const { source } = createMemorySource({ files: { [file]: content } });
  const result = await runCheck(source);
  return [...new Set(result.violations.filter((v) => v.file === file).map((v) => v.line))];
}

it.each([
  'command = "python3 tools/check.py"',
  "command = 'python3 tools/check.py'",
  'command = ["python3", "tools/check.py"]',
  'bin = "python3"',
])(".toml 的值里直接叫 python3 要拦：%s", async (line) => {
  expect(await flaggedLines("packages/host-runtime/src/config/sample.toml", `# 说明\n${line}\n`)).toEqual([2]);
});

it.each([
  "PYTHONUTF8=1 python3 tools/check.py",
  "if python3 -V; then",
  "if ! python3 -V; then",
  "while python3 tools/poll.py; do",
  "run() { python3 tools/check.py; }",
  "sudo python3 tools/check.py",
  "timeout 5 python3 tools/check.py",
  "env PYTHONUTF8=1 python3 tools/check.py",
  "printf '%s' a | xargs python3 tools/check.py",
])("shell 命令位置直接叫 python3 要拦：%s", async (line) => {
  expect(await flaggedLines("tools/sample.sh", `#!/usr/bin/env bash\n${line}\n`)).toEqual([2]);
});

it.each([
  'const PY = "python3";',
  'spawn(process.env["SAMPLE_PY"] ?? "python3", []);',
  'runRemote("python3", ["-c", SCRIPT]);',
  'const argv = ["env", "python3", "-c", SCRIPT];',
])("代码里换个写法直接叫 python3 也要拦：%s", async (line) => {
  expect(await flaggedLines("apps/server/src/adapters/sample.ts", `export {};\n${line}\n`)).toEqual([2]);
});

it.each(['const SCRIPT = `exec python3 -c "$1"`;', 'spawnSync("python3", []);'])(
  "章程源码里拼进去的脚本直接叫 python3 要拦：%s",
  async (line) => {
    expect(await flaggedLines("packages/charters/src/sample.ts", `export {};\n${line}\n`)).toEqual([2]);
  },
);

it.each([
  "const BIN = `${homeDir}/.local/bin/sample-tool`;",
  "const BIN = `${homedir()}/.local/bin/sample-tool`;",
  'const BIN = homeDir + "/.local/bin/sample-tool";',
  'const BIN = join(homeDir, ".local/bin/sample-tool");',
  'const BIN = join(homeDir, ".local", "bin", "sample-tool");',
  "const LOCAL_BIN_REL_PATH = `.local/bin/${AGENT_DESKTOP_BIN}`;",
])("代码里拿变量拼 ~/.local/bin/ 下的程序位置要拦：%s", async (line) => {
  expect(await flaggedLines("apps/server/src/service/sample.ts", `export {};\n${line}\n`)).toEqual([2]);
});

// 这三处都在路径模块的默认表里（packages/host-runtime/src/paths/executable-paths.ts）。
it.each(["/nix/var/nix/profiles/default/bin", "/run/current-system/sw/bin", "/etc/profiles/per-user/demo-user/bin"])(
  "路径模块默认表里的 %s 写到别处要拦，写在路径模块里不拦",
  async (dir) => {
    const content = `export const DIRS = ["${dir}"];\n`;
    expect(await flaggedLines("apps/cli/src/sample.ts", content)).toEqual([1]);
    expect(await flaggedLines("packages/host-runtime/src/paths/sample.ts", content)).toEqual([]);
  },
);

it("名字以 -helper.ts 结尾的产品代码不算测试样例，照拦", async () => {
  const content = 'export const BIN = "/opt/homebrew/bin/sample-tool";\n';
  expect(await flaggedLines("apps/cli/src/questions/askpass-helper.ts", content)).toEqual([1]);
  expect(await flaggedLines("apps/cli/src/questions/sample.integration-helper.ts", content)).toEqual([]);
});

it.each(["docs/sample.md", "docs/adr/9999-sample.md"])(
  "%s 里带真实账号名的主目录照拦，程序名在放行名单里也一样",
  async (file) => {
    const names = ["git", "gh", "orca-claude-statusline"];
    const content = names.map((name) => `见 \`/home/demo-user/.local/bin/${name}\`。`).join("\n");
    expect(await flaggedLines(file, content)).toEqual([1, 2, 3]);
  },
);
