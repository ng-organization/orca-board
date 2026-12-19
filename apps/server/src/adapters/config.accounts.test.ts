import { expect, it } from "vitest";
import {
  ConfigValidationError,
  loadServerConfig,
  resolveAccountNumberByShortName,
  resolveAccountShortNameByNumber,
} from "./config.ts";

function loadWithToml(toml: string) {
  return loadServerConfig({
    env: { ORCA_HOME: "/tmp/orca-accounts-unit-test" },
    readFileText: () => toml,
  });
}

it("supports forward and reverse account short-name lookups across ServerConfig and raw accounts map", () => {
  const cfg = loadWithToml(
    [
      "[accounts.m1.claude_code]",
      'claude-main = "1"',
      'claude-backup = "2"',
      "[accounts.m2.agy]",
      'agy-remote = "1"',
    ].join("\n"),
  );
  expect(resolveAccountNumberByShortName(cfg, "m1", "claude_code", "claude-main")).toBe("1");
  expect(resolveAccountNumberByShortName(cfg.accounts, "m2", "agy", "agy-remote")).toBe("1");
  expect(resolveAccountNumberByShortName(cfg, "m1", "agy", "missing")).toBeNull();
  expect(resolveAccountShortNameByNumber(cfg, "m1", "claude_code", "2")).toBe("claude-backup");
  expect(resolveAccountShortNameByNumber(cfg.accounts, "m2", "agy", "1")).toBe("agy-remote");
  expect(resolveAccountShortNameByNumber(cfg, "m1", "codex", "1")).toBeNull();
});

it.each([
  {
    label: "duplicate account number on same machine and provider",
    toml: ["[accounts.m1.agy]", 'agy-a = "1"', 'agy-b = "1"'].join("\n"),
  },
  {
    label: "zero account number",
    toml: ["[accounts.m1.agy]", 'agy-zero = "0"'].join("\n"),
  },
  {
    label: "leading-zero account number",
    toml: ["[accounts.m1.agy]", 'agy-pad = "01"'].join("\n"),
  },
  {
    label: "email used as short name",
    toml: ["[accounts.m1.claude_code]", '"sample@example.test" = "1"'].join("\n"),
  },
  {
    label: "unknown provider under accounts",
    toml: ["[accounts.m1.unknown_provider]", 'foo = "1"'].join("\n"),
  },
])("rejects invalid [accounts.*] configuration ($label)", ({ toml }) => {
  expect(() => loadWithToml(toml)).toThrow(ConfigValidationError);
});
