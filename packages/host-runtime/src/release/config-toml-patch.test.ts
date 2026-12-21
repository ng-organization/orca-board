import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { afterEach, expect, it } from "vitest";
import { applyMissingConfigTomlEntries, patchConfigTomlPaths } from "./config-toml-patch.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop() ?? "", { recursive: true, force: true });
});

function tempConfigFile(content: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "orca-toml-patch-test-")));
  tempDirs.push(dir);
  const file = join(dir, "config.toml");
  writeFileSync(file, content, "utf8");
  return file;
}

it("inserts missing keys while preserving comments and hand-written values", () => {
  const existing = '# keep this note\n[herdr]\nreconnect_initial_ms = 700\n\n[tailscale]\nbin = "/custom/tailscale"\n';
  const next = applyMissingConfigTomlEntries(existing, [
    { section: "herdr", key: "bin", value: "/stable/bin/hc" },
    { section: "tailscale", key: "bin", value: "/detected/tailscale" },
  ]);
  expect(next).not.toBeNull();
  expect(next).toContain("# keep this note");
  expect(next).toContain('bin = "/stable/bin/hc"');
  expect(next).toContain("reconnect_initial_ms = 700");
  expect(next).toContain('bin = "/custom/tailscale"');
  expect(next).not.toContain("/detected/tailscale");

  // Re-applying is strictly idempotent.
  expect(
    applyMissingConfigTomlEntries(next ?? "", [
      { section: "herdr", key: "bin", value: "/stable/bin/hc" },
      { section: "tailscale", key: "bin", value: "/detected/tailscale" },
    ]),
  ).toBeNull();
});

it("appends missing section when absent", () => {
  const next = applyMissingConfigTomlEntries("", [
    { section: "herdr", key: "bin", value: "/stable/bin/hc" },
  ]);
  expect(next).toBe('[herdr]\nbin = "/stable/bin/hc"\n');
});

it("recognizes spaced section headers and skips inline table sections", () => {
  const spaced = applyMissingConfigTomlEntries("[ herdr ]\nreconnect_initial_ms = 700\n", [
    { section: "herdr", key: "bin", value: "/stable/bin/hc" },
  ]);
  expect(spaced).toBe('[ herdr ]\nbin = "/stable/bin/hc"\nreconnect_initial_ms = 700\n');

  const inline = applyMissingConfigTomlEntries("herdr = { reconnect_initial_ms = 700 }\n", [
    { section: "herdr", key: "bin", value: "/stable/bin/hc" },
  ]);
  expect(inline).toBeNull();
});

it("skips dotted section when parent is an inline table and reports empty updatedKeys", () => {
  const existing = 'providers = { agy = { note = "hand" } }\n';
  const file = tempConfigFile(existing);
  expect(
    applyMissingConfigTomlEntries(existing, [
      { section: "providers.claude_code", key: "tool_argv", value: ["tool-a", "--json"] },
    ]),
  ).toBeNull();
  expect(
    patchConfigTomlPaths(file, [
      { section: "providers.claude_code", key: "tool_argv", value: ["tool-a", "--json"] },
    ]),
  ).toEqual({ changed: false, updatedKeys: [] });
  expect(readFileSync(file, "utf8")).toBe(existing);
});

it("still patches valid sections while skipping inline-parent sections and records only applied keys", () => {
  const existing = 'providers = { agy = { note = "hand" } }\n[herdr]\nreconnect_initial_ms = 700\n';
  const file = tempConfigFile(existing);
  const result = patchConfigTomlPaths(file, [
    { section: "providers.claude_code", key: "tool_argv", value: ["tool-a", "--json"] },
    { section: "herdr", key: "bin", value: "/stable/bin/hc" },
  ]);
  expect(result).toEqual({ changed: true, updatedKeys: ["herdr.bin"] });
  const parsed = parseToml(readFileSync(file, "utf8"));
  expect(parsed).toEqual({
    providers: { agy: { note: "hand" } },
    herdr: { bin: "/stable/bin/hc", reconnect_initial_ms: 700 },
  });
});

it("skips array-of-tables targets and ancestors without breaking TOML", () => {
  const targetArray = '[[items.entry]]\nname = "a"\n';
  expect(
    applyMissingConfigTomlEntries(targetArray, [
      { section: "items.entry", key: "flag", value: "on" },
    ]),
  ).toBeNull();

  const ancestorArray = '[[items]]\nname = "a"\n';
  expect(
    applyMissingConfigTomlEntries(ancestorArray, [
      { section: "items.entry", key: "flag", value: "on" },
    ]),
  ).toBeNull();
});

it("ignores literal [section] lines inside multiline basic and literal strings", () => {
  const basic = 'desc = """\n[herdr]\nfake = true\n"""\n';
  const basicNext = applyMissingConfigTomlEntries(basic, [
    { section: "herdr", key: "bin", value: "/stable/bin/hc" },
  ]);
  expect(basicNext).not.toBeNull();
  expect(parseToml(basicNext ?? "")).toEqual({
    desc: "[herdr]\nfake = true\n",
    herdr: { bin: "/stable/bin/hc" },
  });

  const literal = "desc = '''\n[herdr]\nfake = true\n'''\n[herdr]\nreconnect_initial_ms = 700\n";
  const literalNext = applyMissingConfigTomlEntries(literal, [
    { section: "herdr", key: "bin", value: "/stable/bin/hc" },
  ]);
  expect(literalNext).not.toBeNull();
  expect(parseToml(literalNext ?? "")).toEqual({
    desc: "[herdr]\nfake = true\n",
    herdr: { bin: "/stable/bin/hc", reconnect_initial_ms: 700 },
  });
});

it("returns null and leaves CRLF files untouched when no keys are applied", () => {
  const existing = "herdr = { reconnect_initial_ms = 700 }\r\n";
  const file = tempConfigFile(existing);
  expect(
    applyMissingConfigTomlEntries(existing, [
      { section: "herdr", key: "bin", value: "/stable/bin/hc" },
    ]),
  ).toBeNull();
  expect(
    patchConfigTomlPaths(file, [
      { section: "herdr", key: "bin", value: "/stable/bin/hc" },
    ]),
  ).toEqual({ changed: false, updatedKeys: [] });
  expect(readFileSync(file, "utf8")).toBe(existing);
});

it("escapes all U+0000-U+001F control characters and U+007F to valid TOML", () => {
  const allControls =
    [...Array.from({ length: 0x20 }).keys()].map((code) => String.fromCharCode(code)).join("") + "\u007f";
  const next = applyMissingConfigTomlEntries("", [
    { section: "tools.sample", key: "raw", value: allControls },
    { section: "tools.sample", key: "argv", value: ["cmd", "a\u0000b\u001bc\u007f"] },
  ]);
  expect(next).not.toBeNull();
  expect(next).toContain("\\u0000");
  expect(next).toContain("\\u000b");
  expect(next).toContain("\\u001b");
  expect(next).toContain("\\u001f");
  expect(next).toContain("\\u007f");
  expect(next).toContain("\\b\\t\\n\\u000b\\f\\r");
  expect(parseToml(next ?? "")).toEqual({
    tools: {
      sample: {
        raw: allControls,
        argv: ["cmd", "a\u0000b\u001bc\u007f"],
      },
    },
  });
});
