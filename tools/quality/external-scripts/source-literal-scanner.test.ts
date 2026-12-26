import { describe, expect, it } from "vitest";
import { scanSourceCodeForHardcodedLocations } from "./source-literal-scanner.ts";

describe("scanSourceCodeForHardcodedLocations", () => {
  it("忽略注释、正则、导入、纯数据 Set 查表和带分隔符的复合 python3 标识符", () => {
    const source = [
      'import foo from "/opt/homebrew/bin/foo";',
      "// /opt/homebrew/bin",
      "/* exec python3 -c 'print(1)' */",
      "const RE = /\\/home\\/demo-user\\/bin\\/tool/;",
      'const RUNNABLE = new Set(["git", "sh", "python3"]);',
      'const STATUS = { reason: "python3_not_found" };',
      'const PKG = "python3-venv";',
    ].join("\n");
    expect(scanSourceCodeForHardcodedLocations("apps/server/src/sample.ts", source)).toEqual([]);
  });

  it("识别多行模板脚本里的 python3 与 ${HOME} 路径，并给出准确行号和列号", () => {
    const source = [
      "export const SCRIPT = `",
      '  exec python3 -c "$1"',
      '  test -x "${HOME}/.local/bin/sample-tool"',
      "`;",
    ].join("\n");
    const hits = scanSourceCodeForHardcodedLocations("apps/server/src/sample.ts", source);
    expect(hits.map((h) => [h.kind, h.line, h.column, h.raw])).toEqual([
      ["bare-python3", 2, 8, "python3"],
      ["local-bin", 3, 12, "${HOME}/.local/bin/sample-tool"],
    ]);
  });

  it("识别直接调用 python3 的数组首元素、spawn 调用和 bin 字段", () => {
    const source = [
      'const argv = ["python3", "-c", "pass"];',
      'spawnSync("python3", ["-V"]);',
      'const spec = { bin: "python3", args: [] };',
    ].join("\n");
    const hits = scanSourceCodeForHardcodedLocations("apps/server/src/sample.ts", source);
    expect(hits.map((h) => [h.line, h.column, h.raw])).toEqual([
      [1, 16, "python3"],
      [2, 12, "python3"],
      [3, 22, "python3"],
    ]);
  });

  it("忽略模板插值里的注释，同时不破坏后续文本的列号", () => {
    const source = 'const CMD = `${/* /opt/homebrew/bin */ bin} /usr/local/bin/tool`;';
    const hits = scanSourceCodeForHardcodedLocations("apps/server/src/sample.ts", source);
    expect(hits.map((h) => [h.kind, h.line, h.column, h.raw])).toEqual([
      ["default-dir", 1, 45, "/usr/local/bin/tool"],
    ]);
  });

  it("识别 join 分参拼接的 .local/bin/<程序>，但放行目录本身和精确放行名", () => {
    const source = [
      'const dir = join(homeDir, ".local", "bin");',
      'const share = join(homeDir, ".local", "share", "pnpm");',
      'const ok = join(homeDir, ".local", "bin", "orca");',
      'const bad1 = join(homeDir, ".local", "bin", "sample-tool");',
      'const bad2 = path.resolve(homeDir, ".local/bin", BIN_NAME);',
    ].join("\n");
    const hits = scanSourceCodeForHardcodedLocations("apps/server/src/sample.ts", source);
    expect(hits.map((h) => [h.kind, h.line, h.raw])).toEqual([
      ["local-bin", 4, ".local/bin/sample-tool"],
      ["local-bin", 5, ".local/bin/BIN_NAME"],
    ]);
  });

  it("规则文件自身不因写出默认目录表、放行表或 python3 说明而误报", () => {
    expect(
      scanSourceCodeForHardcodedLocations(
        "tools/quality/external-scripts/hardcoded-location-rules.ts",
        'const PREFIXES = ["/opt/homebrew"]; const MSG = "不要用 python3";',
      ),
    ).toEqual([]);
    expect(
      scanSourceCodeForHardcodedLocations(
        "tools/quality/external-scripts/external-script-paths.ts",
        'const ALLOW = `${HOME_STAND_IN}/.local/bin/${name}`;',
      ),
    ).toEqual([]);
  });
});
