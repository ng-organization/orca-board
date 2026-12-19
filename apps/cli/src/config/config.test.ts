import { describe, expect, it } from "vitest";
import { resolveCliConfig } from "./config.ts";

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
