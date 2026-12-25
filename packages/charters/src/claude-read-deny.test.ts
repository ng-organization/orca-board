import { SECRET_LOCATIONS } from "@orca-board/host-runtime";
import { describe, expect, it } from "vitest";
import { CLAUDE_SECRET_READ_DENY, claudeReadDenyRules } from "./claude-read-deny.ts";
import { TOOL_POLICY_PRESETS } from "./policies.ts";

const ENV_RULES = claudeReadDenyRules([
  { kind: "file_name", name: ".env.", match: "prefix", except: [".env.example", ".env.sample", ".env.template"] },
]);

/**
 * 只对「任何目录」那种禁止项的文件名部分。
 * 两边都先变小写再比，不用正则的 `i`：`iu` 会把区间里两个长得特别的字当成 s、k，误判成盖住了样例名。
 */
function deniesName(rules: readonly string[], name: string): boolean {
  return rules.some((rule) => {
    const glob = /^Read\(\/\/\*\*\/(?<glob>[^/]+)\)$/u.exec(rule)?.groups?.["glob"];
    if (glob === undefined) return false;
    return new RegExp(`^${glob.replaceAll(".", String.raw`\.`).replaceAll("*", ".*")}$`.toLowerCase(), "u").test(name.toLowerCase());
  });
}

describe("密钥位置转成 Claude 的禁止项（#1449）", () => {
  it("三种位置各有各的写法", () => {
    expect(claudeReadDenyRules([
      { kind: "home_dir", path: "Library/Application Support/Demo" },
      { kind: "home_file", path: ".demo/token" },
      { kind: "file_name", name: "demo.json", match: "exact", except: [] },
      { kind: "file_name", name: "demo.json.", match: "prefix", except: [] },
    ])).toEqual([
      "Read(~/Library/Application Support/Demo/**)",
      "Read(~/.demo/token)",
      "Read(//**/demo.json)",
      "Read(//**/demo.json.*)",
    ]);
  });

  it("留例外时，一个字一个字地挡住走岔的名字", () => {
    expect(claudeReadDenyRules([{ kind: "file_name", name: "k.", match: "prefix", except: ["k.ab"] }])).toEqual([
      "Read(//**/k.)",
      "Read(//**/k.[\u0001-,:-@[-^`{-}\u007f-\uffff0123456789_bcdefghijklmnopqrstuvwxyz.~-]*)",
      "Read(//**/k.a)",
      "Read(//**/k.a[\u0001-,:-@[-^`{-}\u007f-\uffff0123456789_acdefghijklmnopqrstuvwxyz.~-]*)",
      "Read(//**/k.ab[\u0001-,:-@[-^`{-}\u007f-\uffff0123456789_abcdefghijklmnopqrstuvwxyz.~-]*)",
    ]);
  });

  it("一个例外是另一个的开头，两个都留得住", () => {
    const rules = claudeReadDenyRules([{ kind: "file_name", name: "k.", match: "prefix", except: ["k.a", "k.abc"] }]);
    expect(["k.a", "k.abc"].filter((name) => deniesName(rules, name))).toEqual([]);
    expect(["k.", "k.ab", "k.abcd", "k.b"].filter((name) => !deniesName(rules, name))).toEqual([]);
  });

  it.each([".env.example", ".env.sample", ".env.template", ".env.EXAMPLE"])("%s 照旧能读", (name) => {
    expect(deniesName(ENV_RULES, name)).toBe(false);
  });

  it.each([
    ".env.exampl", ".env.example.local", ".env.examples", ".env.e", ".env.s", ".env.templat", ".env.template-old",
    ".env.zone7", ".env.local", ".env.LOCAL", ".env.production", ".env.production.local", ".env.1", ".env.",
    ".env. copy", ".env.@prod", ".env.(1)", ".env.[1]", ".env.`x`", ".env.生产", ".env.é", ".env.example 副本", ".env.example@old", ".env.e生产",
  ])("%s 不能读", (name) => {
    expect(deniesName(ENV_RULES, name)).toBe(true);
  });

  it.each(["hook-credential.json", "owner-credential.json", "antigravity-oauth-token"])("%s 不能读", (name) => {
    expect(deniesName(CLAUDE_SECRET_READ_DENY, name)).toBe(true);
  });

  it("名单里每一处都转出了禁止项", () => {
    expect(SECRET_LOCATIONS.filter((location) => claudeReadDenyRules([location]).length === 0)).toEqual([]);
    expect(CLAUDE_SECRET_READ_DENY).toEqual(SECRET_LOCATIONS.flatMap((location) => claudeReadDenyRules([location])));
  });

  it.each([
    ["read_only", ["Edit", "Write", "NotebookEdit"]],
    ["verifier", ["Bash(git push*)"]],
    ["worker", ["Bash(git push --force*)"]],
  ] as const)("%s 原有的禁止项都在，后面接同一份", (toolPolicy, original) => {
    expect(TOOL_POLICY_PRESETS[toolPolicy].claude.deny).toEqual([...original, ...CLAUDE_SECRET_READ_DENY]);
  });
});

describe(".antigravity-oauth-token. 前缀的禁止项（#1912）", () => {
  it("转出 //**/.antigravity-oauth-token.* 的读禁止项", () => {
    expect(CLAUDE_SECRET_READ_DENY).toContain("Read(//**/.antigravity-oauth-token.*)");
  });

  it("本名 antigravity-oauth-token 的读禁止项照旧在", () => {
    expect(CLAUDE_SECRET_READ_DENY).toContain("Read(//**/antigravity-oauth-token)");
  });

  it.each([
    ".antigravity-oauth-token.1a2b3c",
    ".antigravity-oauth-token.99999.tmp",
    ".antigravity-oauth-token.",
    ".ANTIGRAVITY-OAUTH-TOKEN.1A2B3C",
  ])("%s 不能读", (name) => {
    expect(deniesName(CLAUDE_SECRET_READ_DENY, name)).toBe(true);
  });

  it.each([
    "antigravity-oauth-token-notes.md",
    "antigravity-oauth-token.md",
    ".antigravity-oauth-token",
    ".antigravity-oauth-token-notes",
    "settings.json",
  ])("%s 照旧能读", (name) => {
    expect(deniesName(CLAUDE_SECRET_READ_DENY, name)).toBe(false);
  });
});

describe("补充四类密钥位置的读禁止项（#1912）", () => {
  it.each([
    "Read(//**/antigravity-oauth-token.tmp-*)",
    "Read(//**/.credentials.json.*)",
    "Read(//**/antigravity-oauth-token-unified)",
    "Read(//**/antigravity-oauth-token-unified.tmp-*)",
    "Read(~/.gemini/jetski-standalone-oauth-token)",
  ])("转出 %s", (expectedRule) => {
    expect(CLAUDE_SECRET_READ_DENY).toContain(expectedRule);
  });

  it("jetski-standalone-oauth-token 只按主目录路径禁止，不转成任意目录禁止项", () => {
    expect(CLAUDE_SECRET_READ_DENY).not.toContain("Read(//**/jetski-standalone-oauth-token)");
    expect(deniesName(CLAUDE_SECRET_READ_DENY, "jetski-standalone-oauth-token")).toBe(false);
  });

  it.each([
    "antigravity-oauth-token.tmp-1a2b3c",
    "antigravity-oauth-token.tmp-",
    "ANTIGRAVITY-OAUTH-TOKEN.TMP-1A2B3C",
    ".credentials.json.1a2b3c",
    ".credentials.json.tmp",
    ".credentials.json.",
    ".CREDENTIALS.JSON.1A2B3C",
    "antigravity-oauth-token-unified",
    "ANTIGRAVITY-OAUTH-TOKEN-UNIFIED",
    "antigravity-oauth-token-unified.tmp-1a2b3c",
    "antigravity-oauth-token-unified.tmp-",
    "ANTIGRAVITY-OAUTH-TOKEN-UNIFIED.TMP-1A2B3C",
  ])("%s 不能读", (name) => {
    expect(deniesName(CLAUDE_SECRET_READ_DENY, name)).toBe(true);
  });

  it.each([
    "antigravity-oauth-token.md",
    "antigravity-oauth-token-unified.md",
    "antigravity-oauth-token-unified-notes.md",
    "settings.json",
    "credentials.json.1a2b3c",
  ])("%s 照旧能读", (name) => {
    expect(deniesName(CLAUDE_SECRET_READ_DENY, name)).toBe(false);
  });
});

