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

function captureValidationError(toml: string): ConfigValidationError | null {
  try {
    loadWithToml(toml);
  } catch (err: unknown) {
    if (err instanceof ConfigValidationError) {
      return err;
    }
    throw err;
  }
  return null;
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

it("prefers authoritative accountBindings with m1 == localCoreId and falls back to transitional [accounts.*]", () => {
  const cfg = loadWithToml(["[accounts.m1.agy]", 'legacy-only = "9"'].join("\n"));
  const bindings = [
    { machineId: "core-local-1", accountAlias: "agy-main", adapter: "agy_swap" as const, accountRef: "3" },
    { machineId: "m1", accountAlias: "claude-main", adapter: "cswap" as const, accountRef: "2" },
    { machineId: "m1", accountAlias: "custom-acct", adapter: "custom" as const, command: "run-acct", accountRef: "7" },
  ];
  const opts = { accountBindings: bindings, localCoreId: "core-local-1" };
  expect(resolveAccountNumberByShortName(cfg, "m1", "agy", "agy-main", opts)).toBe("3");
  expect(resolveAccountNumberByShortName(cfg, "core-local-1", "claude_code", "claude-main", opts)).toBe("2");
  expect(resolveAccountNumberByShortName(cfg, "m1", "agy", "legacy-only", opts)).toBe("9");
  expect(resolveAccountNumberByShortName(cfg, "m1", "agy", "custom-acct", opts)).toBeNull();
  expect(resolveAccountShortNameByNumber(cfg, "m1", "agy", "3", opts)).toBe("agy-main");
  expect(resolveAccountShortNameByNumber(cfg, "core-local-1", "claude_code", "2", opts)).toBe("claude-main");
  expect(resolveAccountShortNameByNumber(cfg, "m1", "agy", "9", opts)).toBe("legacy-only");
  expect(resolveAccountShortNameByNumber(cfg, "m1", "agy", "7", opts)).toBeNull();
});

it("ignores email account_ref during transitional consistency check and never leaks account_ref values in errors", () => {
  const emailRef = "owner.alias@example.com";
  const readPair = (configToml: string, orchToml: string) =>
    loadServerConfig({
      env: { ORCA_HOME: "/tmp/orca-accounts-consistency-review" },
      readFileText: (filePath) => {
        if (filePath.endsWith("config.toml")) return configToml;
        if (filePath.endsWith("orchestration.toml")) return orchToml;
        return null;
      },
    });

  const emailOrch = [
    "[[account_bindings]]",
    'machine_id = "m1"',
    'account_alias = "agy-a"',
    'adapter = "agy_swap"',
    `account_ref = "${emailRef}"`,
  ].join("\n");
  expect(() => readPair(['[accounts.m1.agy]', 'agy-a = "5"'].join("\n"), emailOrch)).not.toThrow();

  const conflictOrch = [
    "[[account_bindings]]",
    'machine_id = "m1"',
    'account_alias = "agy-a"',
    'adapter = "agy_swap"',
    'account_ref = "98765"',
  ].join("\n");
  let caught: unknown;
  try {
    readPair(['[accounts.m1.agy]', 'agy-a = "12345"'].join("\n"), conflictOrch);
  } catch (err: unknown) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(ConfigValidationError);
  const errorText = caught instanceof ConfigValidationError ? `${caught.message} ${JSON.stringify(caught.issues)}` : "";
  expect(errorText).not.toContain("98765");
  expect(errorText).not.toContain("12345");
  expect(errorText).not.toContain(emailRef);
});

it("returns null for prototype-chain keys in resolveAccountNumberByShortName and resolveAccountShortNameByNumber", () => {
  const cfg = loadWithToml(
    [
      "[accounts.m1.claude_code]",
      'claude-main = "1"',
    ].join("\n"),
  );
  const protoKeys = ["constructor", "toString", "hasOwnProperty", "__proto__", "valueOf"] as const;
  for (const key of protoKeys) {
    expect(resolveAccountNumberByShortName(cfg, "m1", "claude_code", key), key).toBeNull();
    expect(resolveAccountNumberByShortName(cfg.accounts, "m1", "claude_code", key), key).toBeNull();
    expect(resolveAccountNumberByShortName(cfg, key, "claude_code", "claude-main"), key).toBeNull();
    expect(resolveAccountShortNameByNumber(cfg, key, "claude_code", "1"), key).toBeNull();
  }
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

it.each([
  {
    label: "email used as account short name",
    toml: ["[accounts.m1.claude_code]", '"sample@example.test" = "1"'].join("\n"),
    expectedPath: "accounts.m1.claude_code.<redacted-key>",
  },
  {
    label: "email used as machine identifier",
    toml: ['[accounts."sample@example.test".claude_code]', 'claude-main = "1"'].join("\n"),
    expectedPath: "accounts.<redacted-key>",
  },
  {
    label: "email used as unrecognized provider key",
    toml: ["[accounts.m1]", '[accounts.m1."sample@example.test"]', 'foo = "1"'].join("\n"),
    expectedPath: "accounts.m1",
  },
])("redacts email-like keys from ConfigValidationError paths and messages ($label)", ({
  toml,
  expectedPath,
}) => {
  const err = captureValidationError(toml);
  expect(err).toBeInstanceOf(ConfigValidationError);
  expect(err?.issues.some((issue) => issue.path === expectedPath)).toBe(true);
  expect(err?.message).not.toContain("sample@example.test");
  expect(JSON.stringify(err?.issues)).not.toContain("sample@example.test");
  expect(`${err?.message ?? ""} ${JSON.stringify(err?.issues ?? [])}`).toContain("<redacted-key>");
});
