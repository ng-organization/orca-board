import { describe, expect, it } from "vitest";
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
        checkEmbeddedJs: false,
      }),
    ).toEqual([]);

    const hits = scanLineForHardcodedLocations("运行 ~/.local/bin/orca-helper && ~/.local/bin/tool", 1, {
      allowDefaultDirs: false,
      checkBarePython3: false,
      checkEmbeddedJs: false,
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
        checkEmbeddedJs: false,
      }),
    ).toEqual([]);

    const personal = scanLineForHardcodedLocations('const HOME_DIR = "/home/demo-user/bin";', 1, {
      allowDefaultDirs: true,
      checkBarePython3: false,
      checkEmbeddedJs: false,
    });
    expect(personal).toHaveLength(1);
    expect(personal[0]?.kind).toBe("external-script");
  });

  it("默认目录不在路径模块时只报一条，不和 /home/<user>/ 重复", () => {
    const hits = scanLineForHardcodedLocations('dir = "/home/linuxbrew/.linuxbrew/bin"', 3, {
      allowDefaultDirs: false,
      checkBarePython3: false,
      checkEmbeddedJs: false,
    });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.kind).toBe("default-dir");
    expect(hits[0]?.column).toBe(8);
  });

  it("shell 注释里的 python3 不误报，行内命令后的注释不影响前面命中", () => {
    expect(findBarePython3InShellLine("# python3 -V", 1, 0)).toEqual([]);
    expect(findBarePython3InShellLine("echo ok # python3 -V", 1, 0)).toEqual([]);

    const hits = findBarePython3InShellLine("python3 -V # comment", 2, 0);
    expect(hits.map((h) => [h.line, h.column, h.raw])).toEqual([[2, 1, "python3"]]);
  });

  it("POSIX 基础目录不误报", () => {
    const hits = scanLineForHardcodedLocations('PATH="/usr/bin:/bin:/usr/sbin:/sbin"', 1, {
      allowDefaultDirs: false,
      checkBarePython3: false,
      checkEmbeddedJs: false,
    });
    expect(hits).toEqual([]);
  });
});
