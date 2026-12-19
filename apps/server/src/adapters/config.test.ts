import { expect, it } from "vitest";
import { mergeFileConfigWithAliases } from "./config-remote-aliases.ts";
import { ConfigValidationError, loadServerConfig } from "./config.ts";
import { DEFAULT_SERVER_PORT, resolveServerPaths } from "./paths.ts";

it("loads defaults and resolves XDG paths when ORCA_HOME is unset", () => {
  const config = loadServerConfig({
    env: {
      HOME: "/virtual/home",
      XDG_CONFIG_HOME: "/virtual/cfg",
      XDG_DATA_HOME: "/virtual/data",
      XDG_STATE_HOME: "/virtual/state",
    },
    readFileText: () => null,
  });
  expect(config.paths.isolated).toBe(false);
  expect(config.paths.configFile).toBe("/virtual/cfg/orca-board/config.toml");
  expect(config.paths.dbFile).toBe("/virtual/data/orca-board/orca-board.sqlite");
  expect(config.paths.lockFile).toBe("/virtual/state/orca-board/server.lock");
  expect(config.server.host).toBe("127.0.0.1");
  expect(config.server.port).toBe(DEFAULT_SERVER_PORT);
  expect(config.tailscale).toEqual({ bin: "tailscale", refresh_seconds: 30 });
});

it("isolates all paths and derives a distinct port when ORCA_HOME is set", () => {
  const pathsA = resolveServerPaths({ env: { ORCA_HOME: "/tmp/orca-a" } });
  const pathsB = resolveServerPaths({ env: { ORCA_HOME: "/tmp/orca-b" } });
  expect(pathsA.isolated).toBe(true);
  expect(pathsA.configFile).toBe("/tmp/orca-a/config/config.toml");
  expect(pathsA.dbFile).toBe("/tmp/orca-a/data/orca-board.sqlite");
  expect(pathsA.lockFile).toBe("/tmp/orca-a/state/server.lock");
  expect(pathsA.defaultPort).not.toBe(DEFAULT_SERVER_PORT);
  expect(pathsA.defaultPort).not.toBe(pathsB.defaultPort);
});

it("merges file overrides and gives env variables highest precedence", () => {
  const toml = [
    "[server]",
    "port = 49001",
    "activity_throttle_ms = 250",
    "[tailscale]",
    'bin = "/cfg/bin/tailscale"',
    "refresh_seconds = 10",
    "[[models]]",
    'role = "worker"',
    'provider = "anthropic"',
    'model = "claude-sonnet"',
    "max_concurrent = 4",
  ].join("\n");
  const config = loadServerConfig({
    env: {
      ORCA_HOME: "/tmp/orca-merge",
      ORCA_PORT: "49123",
      ORCA_HC_BIN: "/custom/bin/hc",
      ORCA_TAILSCALE_BIN: "/env/bin/tailscale",
      ORCA_OWNER_TOKEN: "orca_test_owner_token_12345678901234567890",
    },
    readFileText: () => toml,
  });
  expect(config.server.port).toBe(49123);
  expect(config.server.activity_throttle_ms).toBe(250);
  expect(config.herdr.bin).toBe("/custom/bin/hc");
  expect(config.tailscale).toEqual({ bin: "/env/bin/tailscale", refresh_seconds: 10 });
  expect(config.ownerTokenOverride).toBe("orca_test_owner_token_12345678901234567890");
  expect(config.models).toEqual([
    { role: "worker", provider: "anthropic", model: "claude-sonnet", max_concurrent: 4 },
  ]);

  const fileOnly = loadServerConfig({
    env: { ORCA_HOME: "/tmp/orca-merge" },
    readFileText: () => toml,
  });
  expect(fileOnly.tailscale).toEqual({ bin: "/cfg/bin/tailscale", refresh_seconds: 10 });
});

it("reports exact line and column for TOML syntax errors", () => {
  const brokenToml = ["[server]", "port = 47821", "bad_line === oops"].join("\n");
  let caught: unknown;
  try {
    loadServerConfig({
      env: { ORCA_HOME: "/tmp/orca-bad-toml" },
      readFileText: () => brokenToml,
    });
  } catch (err: unknown) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(ConfigValidationError);
  const validationErr = caught instanceof ConfigValidationError ? caught : null;
  expect(validationErr?.issues[0]?.line).toBe(3);
  expect(validationErr?.message).toContain(":3:");
});

it("reports exact line and hint when server.host violates loopback-only rule", () => {
  const invalidHostToml = ["# override config", "[server]", 'host = "0.0.0.0"'].join("\n");
  let caught: unknown;
  try {
    loadServerConfig({
      env: { ORCA_HOME: "/tmp/orca-bad-host" },
      readFileText: () => invalidHostToml,
    });
  } catch (err: unknown) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(ConfigValidationError);
  const validationErr = caught instanceof ConfigValidationError ? caught : null;
  expect(validationErr?.issues[0]?.line).toBe(3);
  expect(validationErr?.issues[0]?.path).toBe("server.host");
  expect(validationErr?.issues[0]?.hint).toContain("127.0.0.1");
});

it("rejects out-of-range ORCA_PORT with clear error", () => {
  expect(() =>
    loadServerConfig({
      env: { ORCA_HOME: "/tmp/orca-bad-port", ORCA_PORT: "70000" },
      readFileText: () => null,
    }),
  ).toThrow(ConfigValidationError);
});

it("rejects removed [hub] section with clear hint naming [hub]", () => {
  let caught: unknown;
  try {
    loadServerConfig({
      env: { ORCA_HOME: "/tmp/orca-hub-removed" },
      readFileText: () => ["[hub]", "stuck_alarm_minutes = 45"].join("\n"),
    });
  } catch (err: unknown) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(ConfigValidationError);
  const validationErr = caught instanceof ConfigValidationError ? caught : null;
  expect(validationErr?.message).toContain("[hub]");
  expect(validationErr?.message).toMatch(/remove/iu);
});

it("resolves board.defaultLocale across defaults (null), config.toml, and ORCA_DEFAULT_LOCALE", () => {
  const unsetCfg = loadServerConfig({
    env: { ORCA_HOME: "/tmp/orca-locale-unset" },
    readFileText: () => null,
  });
  expect(unsetCfg.board.defaultLocale).toBeNull();

  const fileZhCfg = loadServerConfig({
    env: { ORCA_HOME: "/tmp/orca-locale-file" },
    readFileText: () => '[board]\ndefault_locale = "zh-CN"\n',
  });
  expect(fileZhCfg.board.defaultLocale).toBe("zh-CN");

  const envOverridesFile = loadServerConfig({
    env: { ORCA_HOME: "/tmp/orca-locale-env", ORCA_DEFAULT_LOCALE: "en" },
    readFileText: () => '[board]\ndefault_locale = "zh-CN"\n',
  });
  expect(envOverridesFile.board.defaultLocale).toBe("en");
});

it("rejects invalid [board].default_locale in config.toml and invalid ORCA_DEFAULT_LOCALE with clear errors and hints", () => {
  let fileCaught: unknown;
  try {
    loadServerConfig({
      env: { ORCA_HOME: "/tmp/orca-bad-file-locale" },
      readFileText: () => ["# comment", "[board]", 'default_locale = "fr"'].join("\n"),
    });
  } catch (err: unknown) {
    fileCaught = err;
  }
  expect(fileCaught).toBeInstanceOf(ConfigValidationError);
  const fileErr = fileCaught instanceof ConfigValidationError ? fileCaught : null;
  expect(fileErr?.issues[0]?.line).toBe(3);
  expect(fileErr?.issues[0]?.path).toBe("board.default_locale");
  expect(fileErr?.issues[0]?.hint).toContain("zh-CN");
  expect(fileErr?.issues[0]?.hint).toContain("ORCA_DEFAULT_LOCALE");

  let envCaught: unknown;
  try {
    loadServerConfig({
      env: { ORCA_HOME: "/tmp/orca-bad-env-locale", ORCA_DEFAULT_LOCALE: "zh" },
      readFileText: () => null,
    });
  } catch (err: unknown) {
    envCaught = err;
  }
  expect(envCaught).toBeInstanceOf(ConfigValidationError);
  const envErr = envCaught instanceof ConfigValidationError ? envCaught : null;
  expect(envErr?.issues[0]?.source).toBe("env:ORCA_DEFAULT_LOCALE");
  expect(envErr?.issues[0]?.path).toBe("board.default_locale");
  expect(envErr?.issues[0]?.hint).toContain("ORCA_DEFAULT_LOCALE");
});

it("validates [[models]] roles against effective orchestration role table", () => {
  const unknownToml = ["[[models]]", 'role = "not-a-role"', 'provider = "agy"', 'model = "m"'].join("\n");
  let caught: unknown;
  try {
    loadServerConfig({
      env: { ORCA_HOME: "/tmp/orca-server-unknown-role" },
      readFileText: (filePath) => (filePath.endsWith("/config.toml") ? unknownToml : null),
    });
  } catch (err: unknown) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(ConfigValidationError);
  const validationErr = caught instanceof ConfigValidationError ? caught : null;
  expect(validationErr?.issues[0]?.line).toBe(2);
  expect(validationErr?.issues[0]?.path).toBe("models.0.role");

  const customToml = ["[[models]]", 'role = "security_reviewer"', 'provider = "agy"', 'model = "gemini-4-neon-high"'].join("\n");
  const orchToml = ["[roles.security_reviewer]", "layer = 2", 'tool_policy = "read_only"'].join("\n");
  const loaded = loadServerConfig({
    env: { ORCA_HOME: "/tmp/orca-server-custom-role" },
    readFileText: (filePath) => {
      if (filePath.endsWith("/config.toml")) return customToml;
      if (filePath.endsWith("/orchestration.toml")) return orchToml;
      return null;
    },
  });
  expect(loaded.models[0]?.role).toBe("security_reviewer");
});

it("redacts credential-bearing URLs in cross-layer remote_aliases errors", () => {
  const userToml = [
    "[projects.remote_aliases]",
    '"https://alice:tok_secret_987@github.com/ng-organization/orca-board.git" = "https://github.com/ng-technology-llc/orca-board.git"',
  ].join("\n");
  let caught: unknown;
  try {
    loadServerConfig({
      env: { ORCA_HOME: "/tmp/orca-alias-redact" },
      readFileText: () => userToml,
    });
  } catch (err: unknown) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(ConfigValidationError);
  const err = caught instanceof ConfigValidationError ? caught : null;
  expect(err?.message).not.toContain("tok_secret_987");
  expect(err?.message).not.toContain("alice:tok_secret_987@");
  expect(err?.issues[0]?.path).toBe("projects.remote_aliases.<redacted-key>");
});

it("redacts credential-bearing dotless host URLs in single-layer and cross-layer errors", () => {
  const userToml = [
    "[projects.remote_aliases]",
    '"https://alice:tok_secret_987@localhost:3000/a/b.git" = "https://localhost:3000/a/b"',
  ].join("\n");
  let caught: unknown;
  try {
    loadServerConfig({
      env: { ORCA_HOME: "/tmp/orca-alias-single-redact" },
      readFileText: () => userToml,
    });
  } catch (err: unknown) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(ConfigValidationError);
  const singleErr = caught instanceof ConfigValidationError ? caught : null;
  expect(singleErr?.issues[0]?.path).toBe("projects.remote_aliases.<redacted-key>");
  expect(singleErr?.issues[0]?.message).not.toContain("tok_secret_987");
  expect(singleErr?.issues[0]?.message).not.toContain("alice");
  expect(singleErr?.message).not.toContain("tok_secret_987");
  expect(singleErr?.message).not.toContain("alice");

  const crossLayer = mergeFileConfigWithAliases({
    defaultsObj: {
      projects: {
        remote_aliases: { "https://localhost:3000/a/b": "https://localhost:3000/c/d" },
      },
    },
    defaultsText: '[projects.remote_aliases]\n"https://localhost:3000/a/b" = "https://localhost:3000/c/d"\n',
    overrideObj: {
      projects: {
        remote_aliases: {
          "https://alice:tok_secret_987@localhost:3000/c/d.git": "https://localhost:3000/a/b",
        },
      },
    },
    overrideFile: "config.toml",
    overrideText:
      '[projects.remote_aliases]\n"https://alice:tok_secret_987@localhost:3000/c/d.git" = "https://localhost:3000/a/b"\n',
  });
  expect(crossLayer.ok).toBe(false);
  if (crossLayer.ok) return;
  const issue = crossLayer.issues[0];
  expect(issue?.path).toBe("projects.remote_aliases.<redacted-key>");
  expect(issue?.message).not.toContain("tok_secret_987");
  expect(issue?.message).not.toContain("alice");
  expect(JSON.stringify(crossLayer.issues)).not.toContain("tok_secret_987");
  expect(JSON.stringify(crossLayer.issues)).not.toContain("alice");
});

it("preserves sibling keys under projects when merging file config with remote_aliases", () => {
  const from = "https://github.com/org-a/repo";
  const to = "https://github.com/org-b/repo";
  const outcome = mergeFileConfigWithAliases({
    defaultsObj: {
      projects: {
        other_setting: "keep-me",
        remote_aliases: { [from]: to },
      },
    },
    defaultsText: `[projects.remote_aliases]\n"${from}" = "${to}"\n`,
    overrideObj: {},
    overrideFile: "config.toml",
    overrideText: null,
  });
  expect(outcome.ok).toBe(true);
  if (!outcome.ok) return;
  expect(outcome.mergedWithFile["projects"]).toEqual({
    other_setting: "keep-me",
    remote_aliases: { [from]: to },
  });
});
