// 验收测试：#1019（#1014 子单 1）AC4——通用 TOML 补丁器支持点分节名与字符串数组值，已有同名键绝不覆盖，重跑幂等。
// 只看导出函数的返回值与落盘结果；键名用通用的 tool_argv，本文件刻意不写服务端专用的键名。
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { afterEach, describe, expect, it } from "vitest";
import { applyMissingConfigTomlEntries, patchConfigTomlPaths } from "./config-toml-patch.ts";

const SECTION = "providers.claude_code";
const KEY = "tool_argv";
const ARGV: readonly string[] = ["tool-a", "list", "--json", 'label "quoted"'];
const ENTRY = { section: SECTION, key: KEY, value: ARGV } as const;

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop() ?? "", { recursive: true, force: true });
});

/** 以扩展后的签名调用（value 可为字符串数组）；返回补丁后的文本或 null。 */
function applyEntries(existing: string, entries: readonly unknown[]): string | null {
  const result: unknown = Reflect.apply(applyMissingConfigTomlEntries, undefined, [existing, entries]);
  if (result === null || typeof result === "string") return result;
  throw new Error(`unexpected result type: ${typeof result}`);
}

function patchFile(file: string, entries: readonly unknown[]): { readonly changed: unknown } {
  const result: unknown = Reflect.apply(patchConfigTomlPaths, undefined, [file, entries]);
  return { changed: Reflect.get(Object(result), "changed") };
}

function readAt(text: string, path: readonly string[]): unknown {
  return path.reduce<unknown>((node, key) => (typeof node === "object" && node !== null ? Reflect.get(node, key) : undefined), parseToml(text));
}

function tempConfigFile(content: string | null): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "orca-1019-toml-")));
  tempDirs.push(dir);
  const file = join(dir, "config.toml");
  if (content !== null) writeFileSync(file, content, "utf8");
  return file;
}

const WITH_SECTION = [
  "# owner note: keep me",
  "[server]",
  "port = 47999 # hand-picked",
  "",
  "[providers.claude_code]",
  "# provider note",
  'note = "hand-written"',
  "",
  "[providers.agy]",
  'note = "agy-hand"',
  "",
].join("\n");

const WITHOUT_SECTION = ["# owner note: keep me", "[server]", "port = 47999 # hand-picked", "", "[providers.agy]", 'note = "agy-hand"', ""].join("\n");

const ALREADY_SET = [
  "# owner note: keep me",
  "[providers.claude_code]",
  'tool_argv = ["custom-tool", "--flag"] # hand-written, never overwrite',
  'note = "hand-written"',
  "",
].join("\n");

describe("#1019 AC4 applyMissingConfigTomlEntries：点分节与字符串数组", () => {
  it("AC4：空文件写入 [providers.claude_code] 的字符串数组，解析后是同一个数组", () => {
    const next = applyEntries("", [ENTRY]);
    expect(next).not.toBeNull();
    expect(readAt(next ?? "", ["providers", "claude_code", KEY])).toEqual(ARGV);
  });

  it("AC4：已有 [providers.claude_code] 节时插进该节，保留原有注释、其他键与其他节", () => {
    const next = applyEntries(WITH_SECTION, [ENTRY]) ?? "";
    expect(readAt(next, ["providers", "claude_code", KEY])).toEqual(ARGV);
    expect(readAt(next, ["providers", "claude_code", "note"])).toBe("hand-written");
    expect(readAt(next, ["providers", "agy", "note"])).toBe("agy-hand");
    expect(readAt(next, ["server", "port"])).toBe(47999);
    for (const line of ["# owner note: keep me", "port = 47999 # hand-picked", "# provider note", 'note = "hand-written"']) {
      expect(next.split("\n")).toContain(line);
    }
    expect(next.match(/^\s*\[\s*providers\.claude_code\s*\]/gmu)?.length).toBe(1);
  });

  it("AC4：还没有 [providers.claude_code] 节时追加新节，原有内容与注释一行不丢", () => {
    const next = applyEntries(WITHOUT_SECTION, [ENTRY]) ?? "";
    expect(readAt(next, ["providers", "claude_code", KEY])).toEqual(ARGV);
    expect(readAt(next, ["providers", "agy", "note"])).toBe("agy-hand");
    expect(readAt(next, ["server", "port"])).toBe(47999);
    for (const line of WITHOUT_SECTION.split("\n").filter((l) => l.length > 0)) {
      expect(next.split("\n")).toContain(line);
    }
  });

  it("AC4：点分节名下的普通字符串值——缺失时写入，已存在时返回 null 不覆盖", () => {
    const next = applyEntries(WITHOUT_SECTION, [{ section: SECTION, key: "label", value: "plain text" }]) ?? "";
    expect(readAt(next, ["providers", "claude_code", "label"])).toBe("plain text");
    expect(applyEntries(WITH_SECTION, [{ section: SECTION, key: "note", value: "replaced" }])).toBeNull();
  });

  it("AC4：该键已存在时返回 null（不覆盖手写值）", () => {
    expect(applyEntries(ALREADY_SET, [ENTRY])).toBeNull();
  });

  it("AC4：重复调用严格幂等——第二次返回 null", () => {
    for (const start of ["", WITH_SECTION, WITHOUT_SECTION]) {
      const once = applyEntries(start, [ENTRY]);
      expect(once).not.toBeNull();
      expect(applyEntries(once ?? "", [ENTRY])).toBeNull();
    }
  });
});

describe("#1019 AC4 patchConfigTomlPaths：落盘结果", () => {
  it("AC4：文件不存在时创建并写入 [providers.claude_code] 的字符串数组；重跑 changed: false 且文件一字不变", () => {
    const file = tempConfigFile(null);
    expect(patchFile(file, [ENTRY]).changed).toBe(true);
    const written = readFileSync(file, "utf8");
    expect(readAt(written, ["providers", "claude_code", KEY])).toEqual(ARGV);
    expect(patchFile(file, [ENTRY]).changed).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(written);
  });

  it("AC4：已有 [providers.claude_code] 节的文件写入后保留注释与其他键，重跑幂等", () => {
    const file = tempConfigFile(WITH_SECTION);
    const first = patchFile(file, [ENTRY]);
    expect(first.changed).toBe(true);
    const written = readFileSync(file, "utf8");
    expect(readAt(written, ["providers", "claude_code", KEY])).toEqual(ARGV);
    expect(readAt(written, ["providers", "claude_code", "note"])).toBe("hand-written");
    expect(written).toContain("# owner note: keep me");
    expect(written).toContain("# provider note");
    expect(patchFile(file, [ENTRY]).changed).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(written);
  });

  it("AC4：该键已存在时 changed: false，文件内容一字不变", () => {
    const file = tempConfigFile(ALREADY_SET);
    expect(patchFile(file, [ENTRY]).changed).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(ALREADY_SET);
  });
});
