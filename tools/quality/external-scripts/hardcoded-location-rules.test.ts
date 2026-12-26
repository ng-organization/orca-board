import { describe, expect, it } from "vitest";
import { createMemorySource, runCheck } from "./external-scripts.acceptance-test-fixture.ts";
import {
  findBarePython3InShellLine,
  isPathsModuleFile,
  scanLineForHardcodedLocations,
} from "./hardcoded-location-rules.ts";

describe("scanLineForHardcodedLocations", () => {
  it("放行 ~/.local/bin/orca，但拦下 ~/.local/bin/orca-helper 与其它程序", () => {
    expect(
      scanLineForHardcodedLocations("运行 ~/.local/bin/orca serve", 1, {
        allowDefaultDirs: false,
        checkBarePython3: false,
      }),
    ).toEqual([]);

    const hits = scanLineForHardcodedLocations("运行 ~/.local/bin/orca-helper && ~/.local/bin/tool", 1, {
      allowDefaultDirs: false,
      checkBarePython3: false,
    });
    expect(hits.map((h) => [h.kind, h.raw, h.column])).toEqual([
      ["local-bin", "~/.local/bin/orca-helper", 4],
      ["local-bin", "~/.local/bin/tool", 32],
    ]);
  });

  it("paths 模块放行默认目录（含 /home/linuxbrew/.linuxbrew/bin），但仍拦个人主目录", () => {
    expect(isPathsModuleFile("packages/host-runtime/src/paths/default-dirs.ts")).toBe(true);
    expect(isPathsModuleFile("packages/host-runtime/src/release/install-receipt.ts")).toBe(false);

    expect(
      scanLineForHardcodedLocations('const DIRS = ["/opt/homebrew/bin", "/home/linuxbrew/.linuxbrew/bin"];', 1, {
        allowDefaultDirs: true,
        checkBarePython3: false,
      }),
    ).toEqual([]);

    const personal = scanLineForHardcodedLocations('const HOME_DIR = "/home/demo-user/bin";', 1, {
      allowDefaultDirs: true,
      checkBarePython3: false,
    });
    expect(personal).toHaveLength(1);
    expect(personal[0]?.kind).toBe("external-script");
  });

  it("默认目录不在路径模块时只报一条，不和 /home/<user>/ 重复", () => {
    const hits = scanLineForHardcodedLocations('dir = "/home/linuxbrew/.linuxbrew/bin"', 3, {
      allowDefaultDirs: false,
      checkBarePython3: false,
    });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.kind).toBe("default-dir");
    expect(hits[0]?.column).toBe(8);
  });

  it("shell 注释里的 python3 不误报，第一行 #! 不当注释剥，行内命令后的注释不影响前面命中", () => {
    expect(findBarePython3InShellLine("# python3 -V", 1, 0)).toEqual([]);
    expect(findBarePython3InShellLine("echo ok # python3 -V", 1, 0)).toEqual([]);
    expect(findBarePython3InShellLine("#!/usr/bin/env bash # python3", 1, 0, true)).toEqual([]);
    expect(findBarePython3InShellLine("#!/usr/bin/env python3", 2, 0, false)).toEqual([]);

    const shebangHits = findBarePython3InShellLine("#!/usr/bin/env python3", 1, 0, true);
    expect(shebangHits.map((h) => [h.line, h.column, h.raw])).toEqual([[1, 16, "python3"]]);

    const hits = findBarePython3InShellLine("python3 -V # comment", 2, 0);
    expect(hits.map((h) => [h.line, h.column, h.raw])).toEqual([[2, 1, "python3"]]);
  });

  it("packages/charters/ 源码保留按行扫并叠加字符串里的 python3 检查，且不重复报同一处", async () => {
    const { source } = createMemorySource({
      files: {
        "packages/charters/src/sample.ts": [
          "// 说明里提到 python3 不误报",
          "// 见 /home/demo-user/work/tool",
          'export const PATH = "/home/demo-user/work/dup";',
          'export const CMD = "set -e\\npython3 x.py";',
        ].join("\n"),
      },
    });
    const result = await runCheck(source);
    expect(result.violations.map((v) => [v.line, v.column])).toEqual([
      [2, 6],
      [3, 22],
      [4, 29],
    ]);
    expect(result.violations[2]?.message).toContain("packages/host-runtime/src/paths/");
    expect(result.violations[2]?.message).toContain("packages/i18n/");
  });

  it("放行产品自己装的 ~/.local/bin/{orca,git,gh,orca-claude-statusline}，但拦前缀相似的名称和真实主目录绝对路径", () => {
    expect(
      scanLineForHardcodedLocations(
        "运行 ~/.local/bin/orca $HOME/.local/bin/git ${HOME}/.local/bin/gh ~/.local/bin/orca-claude-statusline",
        1,
        { allowDefaultDirs: false, checkBarePython3: false },
      ),
    ).toEqual([]);

    const absHits = scanLineForHardcodedLocations(
      "运行 /home/demo-user/.local/bin/git /Users/demo-user/.local/bin/gh /home/demo-user/.local/bin/orca-claude-statusline",
      1,
      { allowDefaultDirs: false, checkBarePython3: false },
    );
    expect(absHits.map((h) => [h.kind, h.raw])).toEqual([
      ["external-script", "/home/demo-user/.local/bin/git"],
      ["external-script", "/Users/demo-user/.local/bin/gh"],
      ["external-script", "/home/demo-user/.local/bin/orca-claude-statusline"],
    ]);

    const hits = scanLineForHardcodedLocations(
      "运行 ~/.local/bin/git-custom && ~/.local/bin/gh-helper && ~/.local/bin/orca-claude-statusline-extra",
      1,
      { allowDefaultDirs: false, checkBarePython3: false },
    );
    expect(hits.map((h) => [h.kind, h.raw])).toEqual([
      ["local-bin", "~/.local/bin/git-custom"],
      ["local-bin", "~/.local/bin/gh-helper"],
      ["local-bin", "~/.local/bin/orca-claude-statusline-extra"],
    ]);
  });

  it("非 charters/docs 的测试辅助文件名放行，普通 -helper.ts 和 packages/charters/ 夹具仍拦", async () => {
    const { source } = createMemorySource({
      files: {
        "apps/server/src/sample-test-fixture.ts": 'export const DIR = "/home/demo-user/work";\n',
        "apps/cli/src/sample.acceptance-helper.ts": 'export const BIN = ["python3", "-V"];\n',
        "apps/cli/src/sample.e2e-helper.ts": 'export const BIN = ["python3", "-V"];\n',
        "apps/cli/src/sample-test-helper.ts": 'export const BIN = ["python3", "-V"];\n',
        "apps/cli/src/askpass-helper.ts": 'export const BIN = "/opt/homebrew/bin/tool";\n',
        "packages/charters/src/sample-test-fixture.ts": 'export const DIR = "/home/demo-user/work";\n',
      },
    });
    const result = await runCheck(source);
    expect(result.violations.map((v) => v.file)).toEqual([
      "apps/cli/src/askpass-helper.ts",
      "packages/charters/src/sample-test-fixture.ts",
    ]);
  });

  it("docs/adr/ 放行默认目录和 ~/.local/bin，但仍拦真实个人主目录", async () => {
    const { source } = createMemorySource({
      files: {
        "docs/adr/9999-sample.md": [
          "历史说明：/opt/homebrew/bin 和 /nix/store/ 以及 ~/.local/bin/custom-tool。",
          "但个人路径 /home/demo-user/work 仍然要拦。",
        ].join("\n"),
      },
    });
    const result = await runCheck(source);
    expect(result.violations.map((v) => [v.file, v.line])).toEqual([["docs/adr/9999-sample.md", 2]]);
  });

  it("POSIX 基础目录不误报", () => {
    const hits = scanLineForHardcodedLocations('PATH="/usr/bin:/bin:/usr/sbin:/sbin"', 1, {
      allowDefaultDirs: false,
      checkBarePython3: false,
    });
    expect(hits).toEqual([]);
  });
});
