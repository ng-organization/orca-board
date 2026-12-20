import { accessSync, constants, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { FramedHelloResultSchema } from "./herdr-framed-protocol.ts";
import {
  DEFAULT_FAKE_HC_CORE,
  DEFAULT_FAKE_HC_FEATURES,
  DEFAULT_FAKE_HC_GENERATION,
  DEFAULT_FAKE_HC_VERSION,
  DEFAULT_STATIC_FAKE_HC_METHODS,
  buildStaticFakeHcConnectSource,
  fakeHcHelloWireResult,
  writeStaticFakeHcConnectBin,
  type FakeHcHelloOptions,
  type FakeHcHelloWireResult,
  type StaticFakeHcConnectSpec,
} from "./herdr-hello-test-fixture.ts";
import { HerdrHelloResultSchema } from "./herdr-types.ts";

it("builds hello wire payloads accepted by both plain and framed backend schemas", () => {
  const plain: FakeHcHelloWireResult = fakeHcHelloWireResult();
  expect(plain).toEqual({
    core: DEFAULT_FAKE_HC_CORE,
    framed: false,
    version: DEFAULT_FAKE_HC_VERSION,
    generation: DEFAULT_FAKE_HC_GENERATION,
    features: DEFAULT_FAKE_HC_FEATURES,
    methods: DEFAULT_STATIC_FAKE_HC_METHODS,
  });
  expect(HerdrHelloResultSchema.parse(plain)).toEqual({
    core: DEFAULT_FAKE_HC_CORE,
  });
  expect(FramedHelloResultSchema.parse(plain)).toEqual({ framed: false });

  const customOpts: FakeHcHelloOptions = {
    core: { id: "custom-core", name: "custom-host" },
    framed: true,
    version: "0.1.24",
    generation: 1,
    features: ["framed", "events"],
    methods: ["hello", "terminal.list"],
  };
  const framed = fakeHcHelloWireResult(customOpts);
  expect(HerdrHelloResultSchema.parse(framed)).toEqual({
    core: { id: "custom-core", name: "custom-host" },
  });
  expect(FramedHelloResultSchema.parse(framed)).toEqual({ framed: true });
});

it("escapes BiDi control characters when embedding screen text into generated fake hc scripts", () => {
  const spec: StaticFakeHcConnectSpec = {
    terminals: [],
    screenText: "PROMPT\n\u202eAllow?\u202c",
  };
  const source = buildStaticFakeHcConnectSource(spec);
  expect(source.startsWith("#!/usr/bin/env node\n")).toBe(true);
  expect(source).toContain("\\u202eAllow?\\u202c");
  expect(/[\u202a-\u202e\u2066-\u2069]/u.test(source)).toBe(false);
});

it("writes an executable fake hc script file containing the generated source", () => {
  const dir = mkdtempSync(join(tmpdir(), "orca-herdr-hello-fixture-"));
  try {
    const spec: StaticFakeHcConnectSpec = { terminals: [], screenText: "READY" };
    const binPath = writeStaticFakeHcConnectBin(join(dir, "fake-hc"), spec);
    expect(() => { accessSync(binPath, constants.F_OK | constants.X_OK); }).not.toThrow();
    expect(readFileSync(binPath, "utf8")).toBe(buildStaticFakeHcConnectSource(spec));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
