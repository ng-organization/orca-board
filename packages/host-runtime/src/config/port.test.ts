import { expect, it } from "vitest";
import { parsePortValue, resolveRuntimePort } from "./port.ts";

it("parses ports by purpose and rejects leading zeros or out-of-range values", () => {
  expect(parsePortValue("0", "listen")).toBe(0);
  expect(parsePortValue("0", "connect")).toBeNull();
  expect(parsePortValue("047821", "listen")).toBeNull();
  expect(parsePortValue("047821", "connect")).toBeNull();
  expect(parsePortValue("00", "listen")).toBeNull();
  expect(parsePortValue("65536", "listen")).toBeNull();
  expect(parsePortValue("47821", "connect")).toBe(47821);
  expect(parsePortValue(" 50123 ", "listen")).toBe(50123);
});

it("applies consistent port precedence across flag, env, file, isolated, and default", () => {
  const isolatedPaths = { isolated: true, defaultPort: 19887 };
  const plainPaths = { isolated: false, defaultPort: 47821 };

  expect(
    resolveRuntimePort({
      purpose: "listen",
      env: { ORCA_PORT: "50125" },
      paths: isolatedPaths,
      portOverride: "50200",
      filePort: 50124,
    }),
  ).toEqual({ ok: true, port: 50200, source: "cli_flag" });

  expect(
    resolveRuntimePort({
      purpose: "connect",
      env: { ORCA_PORT: "50125" },
      paths: isolatedPaths,
      filePort: 50124,
    }),
  ).toEqual({ ok: true, port: 50125, source: "env" });

  expect(
    resolveRuntimePort({
      purpose: "listen",
      env: {},
      paths: isolatedPaths,
      filePort: 0,
    }),
  ).toEqual({ ok: true, port: 0, source: "config_file" });

  expect(
    resolveRuntimePort({
      purpose: "connect",
      env: {},
      paths: isolatedPaths,
      filePort: 0,
    }),
  ).toEqual({ ok: false, source: "config_file", rawValue: "0" });

  expect(
    resolveRuntimePort({
      purpose: "connect",
      env: {},
      paths: isolatedPaths,
    }),
  ).toEqual({ ok: true, port: 19887, source: "isolated_default" });

  expect(
    resolveRuntimePort({
      purpose: "connect",
      env: {},
      paths: plainPaths,
    }),
  ).toEqual({ ok: true, port: 47821, source: "default" });
});
