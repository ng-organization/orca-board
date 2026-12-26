import { describe, expect, it } from "vitest";
import { scanSourceCodeForHardcodedLocations } from "./source-literal-scanner.ts";

describe("scanSourceCodeForHardcodedLocations", () => {
  it("忽略注释、正则、导入和白名单里的独立 \"python3\" 字符串", () => {
    const source = [
      'import foo from "/opt/homebrew/bin/foo";',
      "// /opt/homebrew/bin",
      "/* exec python3 -c 'print(1)' */",
      "const RE = /\\/home\\/demo-user\\/bin\\/tool/;",
      'const RUNNABLE = new Set(["git", "sh", "python3"]);',
      'const STATUS = { reason: "python3_not_found" };',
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
});
