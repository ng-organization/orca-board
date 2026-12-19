import { expect, it } from "vitest";
import { applyMissingConfigTomlEntries } from "./config-toml-patch.ts";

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
