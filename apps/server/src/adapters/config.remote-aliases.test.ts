// `[projects.remote_aliases]`: maps a remote URL a repository used to have to the URL it uses now, so the board
// keeps one project when an `origin` moves. Read through the existing loader (`loadServerConfig`): the bundled
// defaults carry the ng-technology-llc → ng-organization mapping, a user `config.toml` may add its own (any URL
// form `normalizeGitRemoteUrl` accepts), and an unusable URL or a loop is refused when the config is loaded.
// Whether a mapping takes effect on the board is checked in server.repo-remote-migration.e2e.test.ts.
import { readFileSync } from "node:fs";
import { normalizeGitRemoteUrl } from "@orca-board/contract";
import { DEFAULTS_TOML_PATH } from "@orca-board/host-runtime";
import { parse as parseToml } from "smol-toml";
import { expect, it } from "vitest";
import { z } from "zod";
import { ConfigValidationError, loadServerConfig } from "./config.ts";

const AliasTableSchema = z.object({
  projects: z.object({ remote_aliases: z.record(z.string(), z.unknown()) }),
});

function loadWithUserToml(toml: string): ReturnType<typeof loadServerConfig> {
  return loadServerConfig({ env: { ORCA_HOME: "/tmp/orca-remote-aliases" }, readFileText: () => toml });
}

function aliasToml(entries: readonly (readonly [string, string])[]): string {
  return ["[projects.remote_aliases]", ...entries.map(([from, to]) => `${JSON.stringify(from)} = ${to}`)].join("\n");
}

function quoted(url: string): string {
  return JSON.stringify(url);
}

it("标准2：自带的 defaults.toml 有 [projects.remote_aliases]，把 ng-technology-llc/orca-board 归一到 ng-organization/orca-board", () => {
  const parsed = AliasTableSchema.safeParse(parseToml(readFileSync(DEFAULTS_TOML_PATH, "utf8")));
  expect(parsed.success, "defaults.toml 里没有 [projects.remote_aliases] 表").toBe(true);
  const entries = parsed.success ? Object.entries(parsed.data.projects.remote_aliases) : [];
  const normalized = entries.map(([from, to]) => [
    normalizeGitRemoteUrl(from),
    typeof to === "string" ? normalizeGitRemoteUrl(to) : null,
  ]);
  expect(normalized).toContainEqual(["github.com/ng-technology-llc/orca-board", "github.com/ng-organization/orca-board"]);
  expect(() => loadServerConfig({ env: { ORCA_HOME: "/tmp/orca-remote-aliases" }, readFileText: () => null })).not.toThrow();
});

const VALID_USER_ALIASES = aliasToml([
  ["https://github.com/legacy-fixture-org/widget-tool.git", quoted("git@github.com:acme-fixture-labs/widget-tool-next.git")],
  ["git@example.com:old-team/gadget", quoted("ssh://git@example.com:22/new-team/gadget.git")],
  ["ssh://git@ssh.github.com:443/legacy-fixture-org/sprocket.git", quoted("https://github.com/acme-fixture-labs/sprocket")],
]);

it("标准2：用户 config.toml 写入自定义 [projects.remote_aliases]（HTTPS/SSH/scp 各种写法）能正常加载", () => {
  expect(() => loadWithUserToml(VALID_USER_ALIASES)).not.toThrow();
});

const INVALID_URL_CASES = [
  { label: "旧地址不是远端地址", entries: [["not a remote url", quoted("https://github.com/acme-fixture-labs/widget-tool.git")]] },
  { label: "新地址不是远端地址", entries: [["https://github.com/legacy-fixture-org/widget-tool.git", quoted("::not-a-remote::")]] },
  { label: "新地址是空字符串", entries: [["https://github.com/legacy-fixture-org/widget-tool.git", quoted("")]] },
  { label: "新地址协议不支持", entries: [["https://github.com/legacy-fixture-org/widget-tool.git", quoted("ftp://example.com/acme/widget-tool.git")]] },
  { label: "新地址不是字符串", entries: [["https://github.com/legacy-fixture-org/widget-tool.git", "42"]] },
] as const;

it.each(INVALID_URL_CASES)("标准2：[projects.remote_aliases] 写入非法地址（$label）时加载配置报错拒绝", ({ entries }) => {
  expect(() => loadWithUserToml(VALID_USER_ALIASES)).not.toThrow();
  expect(() => loadWithUserToml(aliasToml(entries))).toThrow(ConfigValidationError);
});

const LOOP_CASES = [
  {
    label: "两条互指",
    entries: [
      ["https://github.com/fixture-org/alpha.git", quoted("https://github.com/fixture-org/beta.git")],
      ["https://github.com/fixture-org/beta.git", quoted("https://github.com/fixture-org/alpha.git")],
    ],
  },
  {
    label: "三条成环",
    entries: [
      ["https://github.com/fixture-org/alpha.git", quoted("https://github.com/fixture-org/beta.git")],
      ["https://github.com/fixture-org/beta.git", quoted("https://github.com/fixture-org/gamma.git")],
      ["https://github.com/fixture-org/gamma.git", quoted("https://github.com/fixture-org/alpha.git")],
    ],
  },
  {
    label: "写法不同、归一化后成环",
    entries: [
      ["git@github.com:fixture-org/alpha.git", quoted("https://github.com/fixture-org/beta")],
      ["ssh://git@github.com/fixture-org/beta.git", quoted("https://github.com/Fixture-Org/Alpha.git")],
    ],
  },
  {
    label: "用户配置与自带默认映射合起来成环",
    entries: [["https://github.com/ng-organization/orca-board.git", quoted("git@github.com:ng-technology-llc/orca-board.git")]],
  },
] as const;

it.each(LOOP_CASES)("标准2：[projects.remote_aliases] 有循环映射（$label）时加载配置报错拒绝", ({ entries }) => {
  expect(() => loadWithUserToml(VALID_USER_ALIASES)).not.toThrow();
  expect(() => loadWithUserToml(aliasToml(entries))).toThrow(ConfigValidationError);
});
