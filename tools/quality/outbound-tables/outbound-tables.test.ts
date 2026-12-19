import { expect, it } from "vitest";
import { assertValidGhHelpOutput, parseGhHelpFlags } from "./outbound-gh-tables.ts";
import {
  GH_NO_TEXT_WRITE_SUBCOMMANDS,
  GH_READ_SUBCOMMANDS,
} from "./outbound-tables-config.ts";

it("assertValidGhHelpOutput 拒绝替身拦截提示、空输出与缺段落文本，不生成空规则表", () => {
  expect(() => {
    assertValidGhHelpOutput(
      "run:rerun",
      "已拦下 gh 命令：未识别的 gh 子命令（run rerun，可能为自定义别名或扩展），拒绝直接放行。",
    );
  }).toThrow(/替身拦截提示/u);

  expect(() => {
    assertValidGhHelpOutput("run:rerun", "");
  }).toThrow(/有效的帮助文本/u);

  expect(() => {
    assertValidGhHelpOutput("run:rerun", "USAGE\n  gh run rerun\n");
  }).toThrow(/有效的帮助文本/u);
});

it("parseGhHelpFlags 准确解析真实 gh --help 的布尔与带值长短参数", () => {
  const sampleHelp = [
    "Rerun an entire run, only failed jobs, or a specific job from a run.",
    "",
    "USAGE",
    "  gh run rerun [<run-id>] [flags]",
    "",
    "FLAGS",
    "  -d, --debug[=true|false]    Rerun with debug logging",
    "      --failed[=true|false]   Rerun only failed jobs",
    "  -j, --job string            Rerun a specific job ID",
    "",
    "INHERITED FLAGS",
    "      --help[=true|false]        Show help for command",
    "  -R, --repo [HOST/]OWNER/REPO   Select another repository",
  ].join("\n");

  expect(parseGhHelpFlags("run:rerun", sampleHelp, {})).toEqual({
    boolLong: ["--debug", "--failed", "--help"],
    valLong: ["--job", "--repo"],
    boolShort: "dh",
    valShort: "Rj",
  });
});

it("parseGhHelpFlags 将旧版 gh（pflag.UnquoteUsage 反引号误抽 --选项）的布尔开关与其他同类写法均判为布尔", () => {
  const gh2103CacheDelete = [
    "USAGE",
    "  gh cache delete [<cache-id> | <cache-key> | --all] [flags]",
    "",
    "FLAGS",
    "  -a, --all                          Delete all caches",
    "  -r, --ref string                   Delete by cache key and ref",
    "      --succeed-on-no-caches --all   Return exit code 0 if no caches found. Must be used in conjunction with --all",
    "",
    "INHERITED FLAGS",
    "      --help                     Show help for command",
    "  -R, --repo [HOST/]OWNER/REPO   Select another repository",
  ].join("\n");

  const gh2105CacheDelete = [
    "USAGE",
    "  gh cache delete [<cache-id> | <cache-key> | --all] [flags]",
    "",
    "FLAGS",
    "  -a, --all[=true|false]                    Delete all caches",
    "  -r, --ref string                          Delete by cache key and ref",
    "      --succeed-on-no-caches[=true|false]   Return exit code 0 if no caches found. Must be used in conjunction with --all",
    "",
    "INHERITED FLAGS",
    "      --help[=true|false]        Show help for command",
    "  -R, --repo [HOST/]OWNER/REPO   Select another repository",
  ].join("\n");

  const expected = {
    boolLong: ["--all", "--help", "--succeed-on-no-caches"],
    valLong: ["--ref", "--repo"],
    boolShort: "ah",
    valShort: "Rr",
  };
  expect(parseGhHelpFlags("cache:delete", gh2103CacheDelete, {})).toEqual(expected);
  expect(parseGhHelpFlags("cache:delete", gh2105CacheDelete, {})).toEqual(expected);

  const syntheticHelp = [
    "USAGE",
    "  gh demo run [flags]",
    "",
    "FLAGS",
    "  -x, --toggle-a --other-flag   Must be used with --other-flag",
    "      --toggle-b --ref-2        Must be used with --ref-2",
    "  -n, --limit int               Max items",
    "  -t, --target OWNER/REPO       Target repo",
  ].join("\n");

  expect(parseGhHelpFlags("demo:run", syntheticHelp, {})).toEqual({
    boolLong: ["--help", "--toggle-a", "--toggle-b"],
    valLong: ["--limit", "--target"],
    boolShort: "hx",
    valShort: "nt",
  });
});

it("parseGhHelpFlags 在新格式（含 [=true|false]）中将 --bar --foo 仍判为带值，防止带值选项被误记成布尔", () => {
  const newFormatHelp = [
    "USAGE",
    "  gh demo edit [flags]",
    "",
    "FLAGS",
    "  -b, --bar --foo            Value bound to the target named by --foo",
    "      --value --field        Value to set on the field named by --field",
    "  -f, --force[=true|false]   Force edit",
    "",
    "INHERITED FLAGS",
    "      --help[=true|false]    Show help for command",
  ].join("\n");

  expect(parseGhHelpFlags("demo:edit", newFormatHelp, {})).toEqual({
    boolLong: ["--force", "--help"],
    valLong: ["--bar", "--value"],
    boolShort: "fh",
    valShort: "b",
  });

  // 旧格式描述文字里偶现 [=true|false] 不应误触发新格式判定
  const oldFormatWithTextHint = [
    "USAGE",
    "  gh auth setup-git [flags]",
    "",
    "FLAGS",
    "  -f, --force --hostname   Force setup (accepts [=true|false] syntax) with --hostname",
    "  -h, --hostname string    The hostname to configure git for",
    "",
    "INHERITED FLAGS",
    "      --help               Show help for command",
  ].join("\n");

  expect(parseGhHelpFlags("auth:setup-git", oldFormatWithTextHint, {})).toEqual({
    boolLong: ["--force", "--help"],
    valLong: ["--hostname"],
    boolShort: "f",
    valShort: "h",
  });
});

it("只读表与无文字写表的配置互不相交且无重复项", () => {
  const readKeys = GH_READ_SUBCOMMANDS.map(([g, a]) => `${g}:${a}`);
  const noTextWriteKeys = GH_NO_TEXT_WRITE_SUBCOMMANDS.map(([g, a]) => `${g}:${a}`);
  expect(new Set(readKeys).size).toBe(readKeys.length);
  expect(new Set(noTextWriteKeys).size).toBe(noTextWriteKeys.length);
  const readSet = new Set(readKeys);
  for (const key of noTextWriteKeys) {
    expect(readSet.has(key), `${key} 不应同时出现在两张表中`).toBe(false);
  }
});
