import { SECRET_LOCATIONS } from "@orca-board/host-runtime";
import { describe, expect, it } from "vitest";
import { CLAUDE_SECRET_READ_DENY, claudeReadDenyRules } from "./claude-read-deny.ts";
import { TOOL_POLICY_PRESETS } from "./policies.ts";

const ENV_RULES = claudeReadDenyRules([
  { kind: "file_name", name: ".env.", match: "prefix", except: [".env.example", ".env.sample", ".env.template"] },
]);

/** 只对「任何目录」那种禁止项的文件名部分。 */
function deniesName(rules: readonly string[], name: string): boolean {
  return rules.some((rule) => {
    const glob = /^Read\(\/\/\*\*\/(?<glob>[^/]+)\)$/u.exec(rule)?.groups?.["glob"];
    if (glob === undefined) return false;
    return new RegExp(`^${glob.replaceAll(".", String.raw`\.`).replaceAll("*", ".*")}$`, "iu").test(name);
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
      "Read(//**/k.[0123456789_bcdefghijklmnopqrstuvwxyz.~-]*)",
      "Read(//**/k.a)",
      "Read(//**/k.a[0123456789_acdefghijklmnopqrstuvwxyz.~-]*)",
      "Read(//**/k.ab[0123456789_abcdefghijklmnopqrstuvwxyz.~-]*)",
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
  ])("%s 不能读", (name) => {
    expect(deniesName(ENV_RULES, name)).toBe(true);
  });

  it("钩子的登录文件不能读", () => {
    expect(deniesName(CLAUDE_SECRET_READ_DENY, "hook-credential.json")).toBe(true);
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
