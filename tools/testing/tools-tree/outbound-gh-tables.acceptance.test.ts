import { describe, expect, it } from "vitest";
import { parseGhHelpFlags } from "../../quality/outbound-tables/outbound-gh-tables.ts";

// 验收测试：#498 验收标准 1。
// 两份夹具是 `gh auth setup-git --help`（stdout 非终端）的原文，不依赖本机装了哪个 gh。

const GH_2_103_2_AUTH_SETUP_GIT_HELP = [
  "This command configures `git` to use GitHub CLI as a credential helper.",
  "For more information on git credential helpers please reference:",
  "<https://git-scm.com/docs/gitcredentials>.",
  "",
  "By default, GitHub CLI will be set as the credential helper for all authenticated hosts.",
  "If there is no authenticated hosts the command fails with an error.",
  "",
  "Alternatively, use the `--hostname` flag to specify a single host to be configured.",
  "If the host is not authenticated with, the command fails with an error.",
  "",
  "",
  "USAGE",
  "  gh auth setup-git [flags]",
  "",
  "FLAGS",
  "  -f, --force --hostname   Force setup even if the host is not known. Must be used in conjunction with --hostname",
  "  -h, --hostname string    The hostname to configure git for",
  "",
  "INHERITED FLAGS",
  "  --help   Show help for command",
  "",
  "EXAMPLES",
  "  # Configure git to use GitHub CLI as the credential helper for all authenticated hosts",
  "  $ gh auth setup-git",
  "  ",
  "  # Configure git to use GitHub CLI as the credential helper for enterprise.internal host",
  "  $ gh auth setup-git --hostname enterprise.internal",
  "",
  "LEARN MORE",
  "  Use `gh <command> <subcommand> --help` for more information about a command.",
  "  Read the manual at https://cli.github.com/manual",
  "  Learn about exit codes using `gh help exit-codes`",
  "  Learn about accessibility experiences using `gh help accessibility`",
  "",
  "",
].join("\n");

const GH_2_105_0_AUTH_SETUP_GIT_HELP = [
  "This command configures `git` to use GitHub CLI as a credential helper.",
  "For more information on git credential helpers please reference:",
  "<https://git-scm.com/docs/gitcredentials>.",
  "",
  "By default, GitHub CLI will be set as the credential helper for all authenticated hosts.",
  "If there is no authenticated hosts the command fails with an error.",
  "",
  "Alternatively, use the `--hostname` flag to specify a single host to be configured.",
  "If the host is not authenticated with, the command fails with an error.",
  "",
  "",
  "USAGE",
  "  gh auth setup-git [flags]",
  "",
  "FLAGS",
  "  -f, --force[=true|false]   Force setup even if the host is not known. Must be used in conjunction with --hostname",
  "  -h, --hostname string      The hostname to configure git for",
  "",
  "INHERITED FLAGS",
  "  --help[=true|false]   Show help for command",
  "",
  "EXAMPLES",
  "  # Configure git to use GitHub CLI as the credential helper for all authenticated hosts",
  "  $ gh auth setup-git",
  "  ",
  "  # Configure git to use GitHub CLI as the credential helper for enterprise.internal host",
  "  $ gh auth setup-git --hostname enterprise.internal",
  "",
  "LEARN MORE",
  "  Use `gh <command> <subcommand> --help` for more information about a command.",
  "  Read the manual at https://cli.github.com/manual",
  "  Learn about exit codes using `gh help exit-codes`",
  "  Learn about accessibility experiences using `gh help accessibility`",
  "",
  "",
].join("\n");

describe("#498 验收标准 1：gh auth setup-git --help 夹具解析，--force(-f) 布尔、--hostname(-h) 带值", () => {
  it.each([
    { version: "2.103.2", form: "-f, --force --hostname", helpText: GH_2_103_2_AUTH_SETUP_GIT_HELP },
    { version: "2.105.0", form: "-f, --force[=true|false]", helpText: GH_2_105_0_AUTH_SETUP_GIT_HELP },
  ])("验收标准 1：gh $version 写法「$form」解析为 --force/-f 布尔、--hostname/-h 带值", ({ helpText }) => {
    const parsed = parseGhHelpFlags("auth:setup-git", helpText, {});
    expect(parsed.boolLong, "--force 应认成布尔开关").toContain("--force");
    expect(parsed.valLong, "--force 不应认成带值").not.toContain("--force");
    expect(parsed.boolShort, "-f 应认成布尔开关").toContain("f");
    expect(parsed.valShort, "-f 不应认成带值").not.toContain("f");
    expect(parsed.valLong, "--hostname 应认成带值").toContain("--hostname");
    expect(parsed.boolLong, "--hostname 不应认成布尔开关").not.toContain("--hostname");
    expect(parsed.valShort, "-h 应认成带值").toContain("h");
    expect(parsed.boolShort, "-h 不应认成布尔开关").not.toContain("h");
  });
});
