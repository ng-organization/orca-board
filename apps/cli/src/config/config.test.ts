import { describe, expect, it } from "vitest";
import {
  CONFIG_FILE_NAME,
  mergeLayeredProjectsAliases,
  resolveCliConfig,
} from "./config.ts";

describe("CLI config [[models]] role validation against orchestration role table", () => {
  it("rejects unknown role in config.toml and reports line number", async () => {
    const configToml = [
      "[[models]]",
      'role = "not-a-role"',
      'provider = "agy"',
      'model = "m"',
    ].join("\n");
    const res = await resolveCliConfig({
      env: { ORCA_HOME: "/tmp/orca-cli-roles-test" },
      homeDir: "/tmp/orca-cli-home",
      readFileOutcome: (filePath) =>
        Promise.resolve(
          filePath.endsWith("/config.toml")
            ? { ok: true, text: configToml }
            : { ok: false, kind: "not_found", code: "ENOENT" },
        ),
    });
    expect(
      res.ok
        ? null
        : {
            code: res.failure.envelope.error.code,
            line: res.failure.envelope.error.params["line"],
          },
    ).toEqual({ code: "INVALID_INPUT", line: 2 });
  });

  it("allows custom role defined in sibling orchestration.toml", async () => {
    const configToml = [
      "[[models]]",
      'role = "security_reviewer"',
      'provider = "agy"',
      'model = "gemini-4-neon-high"',
    ].join("\n");
    const orchToml = [
      "[roles.security_reviewer]",
      "layer = 2",
      'display_name = "Security reviewer"',
      'summary = "Reviews security diffs."',
      'invocation = "cli"',
      'ai_program = "agy"',
      'model = "gemini-4-neon-high"',
      'tool_policy = "read_only"',
    ].join("\n");
    const res = await resolveCliConfig({
      env: { ORCA_HOME: "/tmp/orca-cli-roles-custom" },
      homeDir: "/tmp/orca-cli-home",
      readFileOutcome: (filePath) => {
        if (filePath.endsWith("/config.toml")) return Promise.resolve({ ok: true, text: configToml });
        if (filePath.endsWith("/orchestration.toml")) return Promise.resolve({ ok: true, text: orchToml });
        return Promise.resolve({ ok: false, kind: "not_found", code: "ENOENT" });
      },
    });
    expect(res.ok).toBe(true);
  });
});

const DEFAULT_FROM = "https://github.com/ng-technology-llc/orca-board";
const DEFAULT_TO = "https://github.com/ng-organization/orca-board";
const DEFAULT_TOML = `[projects.remote_aliases]\n"${DEFAULT_FROM}" = "${DEFAULT_TO}"\n`;

it("allows user config.toml to override default remote_aliases using a different URL spelling", async () => {
  const overrideFrom = "git@github.com:ng-technology-llc/orca-board.git";
  const overrideTo = "https://github.com/example-org/orca-board.git";
  const overrideToml = `[projects.remote_aliases]\n"${overrideFrom}" = "${overrideTo}"\n`;

  const merged = mergeLayeredProjectsAliases({
    defaultsData: { projects: { remote_aliases: { [DEFAULT_FROM]: DEFAULT_TO } } },
    defaultsText: DEFAULT_TOML,
    overrideData: { projects: { remote_aliases: { [overrideFrom]: overrideTo } } },
    overrideText: overrideToml,
    merged: { projects: { remote_aliases: { [DEFAULT_FROM]: DEFAULT_TO, [overrideFrom]: overrideTo } } },
  });
  expect(merged.ok).toBe(true);
  if (!merged.ok) return;
  expect(merged.merged["projects"]).toEqual({
    remote_aliases: { [overrideFrom]: overrideTo },
  });

  const resolved = await resolveCliConfig({
    env: { ORCA_HOME: "/tmp/orca-cli-alias-override" },
    homeDir: "/tmp/orca-cli-alias-override",
    readFileOutcome: () => Promise.resolve({ ok: true, text: overrideToml }),
  });
  expect(resolved.ok).toBe(true);
});

it("rejects cross-layer remote_aliases cycles instead of swallowing the error", async () => {
  const cycleFrom = "https://github.com/ng-organization/orca-board.git";
  const cycleTo = "git@github.com:ng-technology-llc/orca-board.git";
  const overrideToml = `[projects.remote_aliases]\n"${cycleFrom}" = "${cycleTo}"\n`;

  const merged = mergeLayeredProjectsAliases({
    defaultsData: { projects: { remote_aliases: { [DEFAULT_FROM]: DEFAULT_TO } } },
    defaultsText: DEFAULT_TOML,
    overrideData: { projects: { remote_aliases: { [cycleFrom]: cycleTo } } },
    overrideText: overrideToml,
    merged: { projects: { remote_aliases: { [DEFAULT_FROM]: DEFAULT_TO, [cycleFrom]: cycleTo } } },
  });
  expect(merged.ok).toBe(false);
  if (merged.ok) return;
  const mergedDetail = merged.failure.envelope.error.detail ?? "";
  expect(mergedDetail).toContain(CONFIG_FILE_NAME);
  expect(mergedDetail).toContain("Circular remote alias mapping detected");

  const resolved = await resolveCliConfig({
    env: { ORCA_HOME: "/tmp/orca-cli-alias-cycle" },
    homeDir: "/tmp/orca-cli-alias-cycle",
    readFileOutcome: () => Promise.resolve({ ok: true, text: overrideToml }),
  });
  expect(resolved.ok).toBe(false);
  if (resolved.ok) return;
  const resolvedDetail = resolved.failure.envelope.error.detail ?? "";
  expect(resolvedDetail).toContain(CONFIG_FILE_NAME);
  expect(resolvedDetail).toContain("Circular remote alias mapping detected");
});

it("redacts credential-bearing URLs in cross-layer remote_aliases errors", async () => {
  const cycleFrom =
    "https://alice:tok_secret_987@github.com/ng-organization/orca-board.git";
  const cycleTo = "https://github.com/ng-technology-llc/orca-board.git";
  const overrideToml = `[projects.remote_aliases]\n"${cycleFrom}" = "${cycleTo}"\n`;

  const resolved = await resolveCliConfig({
    env: { ORCA_HOME: "/tmp/orca-cli-alias-redact" },
    homeDir: "/tmp/orca-cli-alias-redact",
    readFileOutcome: () => Promise.resolve({ ok: true, text: overrideToml }),
  });
  expect(resolved.ok).toBe(false);
  if (resolved.ok) return;
  const detail = resolved.failure.envelope.error.detail ?? "";
  expect(detail).not.toContain("tok_secret_987");
  expect(detail).not.toContain("alice:tok_secret_987@");
  expect(detail).toContain("<redacted-key>");
});
