import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrExecResult, RemoteExecParams } from "../adapters/herdr-types.ts";
import {
  checkTargetDevicePreflight,
  createWorkGroupDeviceChecker,
  type DeviceCheckItem,
  type DevicePreflightDeps,
} from "./work-group-device-check.ts";

const TARGET = "edge-box";
const SHIM_VERSION = "deadbee-cafe1234";
const DIGEST = "a1b2".repeat(16);
const EXPECTED = {
  shimVersion: SHIM_VERSION,
  shimDigest: DIGEST,
  gitleaksVersion: "8.30.1",
};
const RELEASE_A = `/home/dev/.local/share/orca-board-shims/releases/${SHIM_VERSION}`;
const RELEASE_B = "/home/dev/.local/share/orca-board-shims/releases/other-version";
const PRIVATE_A = "/home/dev/.config/orca-board/gitleaks-private.toml";
const PRIVATE_B = "/home/dev/.config/orca-board/gitleaks-private-gh.toml";

function makeLauncher(options: {
  readonly entry: string;
  readonly releaseDir?: string;
  readonly digest?: string;
  readonly privateConfig?: string | null;
  readonly gitleaksBin?: string | null;
}): string {
  const releaseDir = options.releaseDir ?? RELEASE_A;
  const lines = [
    "#!/bin/bash",
    `ORCA_BOARD_SHIM_VERSION='${SHIM_VERSION}' \\`,
    `ORCA_BOARD_SHIM_DIGEST='${options.digest ?? DIGEST}' \\`,
  ];
  if (options.gitleaksBin !== null) {
    lines.push(`ORCA_BOARD_GITLEAKS_BIN='${options.gitleaksBin ?? "/opt/tools/gitleaks"}' \\`);
  }
  if (options.privateConfig !== null) {
    lines.push(`ORCA_BOARD_PRIVATE_GITLEAKS='${options.privateConfig ?? PRIVATE_A}' \\`);
  }
  lines.push(`exec '/usr/bin/node' '${releaseDir}/${options.entry}' "$@"`, "");
  return lines.join("\n");
}

class ClassBasedHerdrClient implements Pick<HerdrClientPort, "execOnMachine" | "readFile"> {
  private readonly responder: (params: RemoteExecParams) => HerdrExecResult | Promise<HerdrExecResult>;
  readonly calls: RemoteExecParams[] = [];

  constructor(responder: (params: RemoteExecParams) => HerdrExecResult | Promise<HerdrExecResult>) {
    this.responder = responder;
  }

  execOnMachine(params: RemoteExecParams): Promise<HerdrExecResult> {
    this.calls.push(params);
    return Promise.resolve(this.responder(params));
  }
}

const DEFAULT_RESPONSES = new Map<string, string>([
  ["hc --version", "hc 0.1.25\n"],
  ["which git", "/home/dev/.local/bin/git\n"],
  ["which gh", "/home/dev/.local/bin/gh\n"],
  ["cat /home/dev/.local/bin/git", makeLauncher({ entry: "check-git-push.mjs" })],
  ["cat /home/dev/.local/bin/gh", makeLauncher({ entry: "check-outbound-github.mjs" })],
  [`cat ${RELEASE_A}/manifest.json`, JSON.stringify({ version: SHIM_VERSION })],
  ["gitleaks version", "8.30.1\n"],
  ["/opt/tools/gitleaks version", "8.30.1\n"],
  [`test -r ${PRIVATE_A}`, ""],
  ["gh auth status", "Logged in\n"],
  ["node --version", "v22.0.0\n"],
  ["pnpm --version", "10.0.0\n"],
  ["uname -s", "Linux\n"],
  ["id -un", "dev\n"],
  ["loginctl show-user dev -p Linger", "Linger=yes\n"],
]);

function defaultResponder(params: RemoteExecParams): HerdrExecResult {
  const stdout = DEFAULT_RESPONSES.get(params.argv.join(" "));
  if (stdout !== undefined) return fakeHcExecResult({ stdout });
  return fakeHcExecResult({ code: 1, stderr: `unexpected: ${params.argv.join(" ")}` });
}

function findCheck(checks: readonly DeviceCheckItem[], id: DeviceCheckItem["id"]): DeviceCheckItem | undefined {
  return checks.find((item) => item.id === id);
}

describe("work-group-device-check client binding and local core", () => {
  it("preserves `this` binding when client is a class instance", async () => {
    const client = new ClassBasedHerdrClient(defaultResponder);
    const result = await checkTargetDevicePreflight({ client, expected: EXPECTED }, { machine: TARGET });
    expect(result.ok).toBe(true);
    expect(client.calls.length).toBeGreaterThan(0);
  });

  it("handles local machine code by setting onLocalCore true for all calls", async () => {
    const client = new ClassBasedHerdrClient(defaultResponder);
    const result = await checkTargetDevicePreflight(
      { client, expected: EXPECTED },
      { machine: LOCAL_MACHINE_CODE },
    );
    expect(result.ok).toBe(true);
    expect(client.calls.every((call) => call.onLocalCore === true)).toBe(true);
  });

  it("does not cache results when ttlMs is 0", async () => {
    const client = new ClassBasedHerdrClient(defaultResponder);
    const checker = createWorkGroupDeviceChecker({
      client,
      expected: EXPECTED,
      now: () => 1_000,
      ttlMs: 0,
    });
    expect((await checker.check({ machine: TARGET })).ok).toBe(true);
    const firstCalls = client.calls.length;
    expect((await checker.check({ machine: TARGET })).ok).toBe(true);
    expect(client.calls.length).toBeGreaterThan(firstCalls);
  });
});

describe("work-group-device-check shim integrity edge cases", () => {
  it("accepts uppercase hex digest matching lowercase expected digest", async () => {
    const client = new ClassBasedHerdrClient((params) => {
      if (params.argv[0] === "cat" && params.argv[1] === "/home/dev/.local/bin/git") {
        return fakeHcExecResult({
          stdout: makeLauncher({ entry: "check-git-push.mjs", digest: DIGEST.toUpperCase() }),
        });
      }
      return defaultResponder(params);
    });
    const result = await checkTargetDevicePreflight({ client, expected: EXPECTED }, { machine: TARGET });
    expect(result.ok).toBe(true);
  });

  it("rejects invalid expected.shimDigest without running shim checks", async () => {
    const client = new ClassBasedHerdrClient(defaultResponder);
    const deps: DevicePreflightDeps = {
      client,
      expected: { ...EXPECTED, shimDigest: "not-hex" },
    };
    const result = await checkTargetDevicePreflight(deps, { machine: TARGET });
    expect(result.ok).toBe(false);
    expect(findCheck(result.checks, "leak_guard_shims")?.status).toBe("fail");
    expect(findCheck(result.checks, "private_words")?.status).toBe("fail");
  });

  it("fails leak_guard_shims when gh points to a different snapshot dir with wrong manifest version", async () => {
    const client = new ClassBasedHerdrClient((params) => {
      if (params.argv[0] === "cat" && params.argv[1] === "/home/dev/.local/bin/gh") {
        return fakeHcExecResult({
          stdout: makeLauncher({ entry: "check-outbound-github.mjs", releaseDir: RELEASE_B }),
        });
      }
      if (params.argv[0] === "cat" && params.argv[1] === `${RELEASE_B}/manifest.json`) {
        return fakeHcExecResult({ stdout: JSON.stringify({ version: "wrong-version" }) });
      }
      return defaultResponder(params);
    });
    const result = await checkTargetDevicePreflight({ client, expected: EXPECTED }, { machine: TARGET });
    expect(result.ok).toBe(false);
    expect(findCheck(result.checks, "leak_guard_shims")?.status).toBe("fail");
    expect(findCheck(result.checks, "leak_guard_shims")?.message).toContain("wrong-version");
  });
});

describe("work-group-device-check environment edge cases", () => {
  it("fails private_words when git and gh declare different private configs and one is unreadable", async () => {
    const client = new ClassBasedHerdrClient((params) => {
      if (params.argv[0] === "cat" && params.argv[1] === "/home/dev/.local/bin/gh") {
        return fakeHcExecResult({
          stdout: makeLauncher({ entry: "check-outbound-github.mjs", privateConfig: PRIVATE_B }),
        });
      }
      if (params.argv[0] === "test" && params.argv[2] === PRIVATE_B) {
        return fakeHcExecResult({ code: 1 });
      }
      return defaultResponder(params);
    });
    const result = await checkTargetDevicePreflight({ client, expected: EXPECTED }, { machine: TARGET });
    expect(result.ok).toBe(false);
    expect(findCheck(result.checks, "private_words")?.status).toBe("fail");
    expect(findCheck(result.checks, "private_words")?.message).toContain(PRIVATE_B);
  });

  it("reports timeout cleanly for timed-out hc_version and gitleaks probes", async () => {
    const client = new ClassBasedHerdrClient((params) => {
      if (params.argv[0] === "hc" && params.onLocalCore !== true) {
        return fakeHcExecResult({ timedOut: true });
      }
      if (params.argv[1] === "version") {
        return fakeHcExecResult({ timedOut: true });
      }
      return defaultResponder(params);
    });
    const result = await checkTargetDevicePreflight({ client, expected: EXPECTED }, { machine: TARGET });
    expect(result.ok).toBe(false);
    const targetHc = result.checks.find((item) => item.id === "hc_version" && item.status === "fail");
    expect(targetHc?.message).toContain("timed out");
    expect(findCheck(result.checks, "gitleaks")?.message).toContain("timed out");
  });

  it("fails keeps_running_after_logout on unsupported OS names", async () => {
    const client = new ClassBasedHerdrClient((params) => {
      if (params.argv[0] === "uname") {
        return fakeHcExecResult({ stdout: "FreeBSD\n" });
      }
      return defaultResponder(params);
    });
    const result = await checkTargetDevicePreflight({ client, expected: EXPECTED }, { machine: TARGET });
    expect(result.ok).toBe(false);
    expect(findCheck(result.checks, "keeps_running_after_logout")?.status).toBe("fail");
  });
});

describe("work-group-device-check gitleaks fallback", () => {
  it("falls back to plain gitleaks binary when shims omit ORCA_BOARD_GITLEAKS_BIN", async () => {
    const client = new ClassBasedHerdrClient((params) => {
      if (params.argv[0] === "cat" && params.argv[1] === "/home/dev/.local/bin/git") {
        return fakeHcExecResult({
          stdout: makeLauncher({ entry: "check-git-push.mjs", gitleaksBin: null }),
        });
      }
      if (params.argv[0] === "cat" && params.argv[1] === "/home/dev/.local/bin/gh") {
        return fakeHcExecResult({
          stdout: makeLauncher({ entry: "check-outbound-github.mjs", gitleaksBin: null }),
        });
      }
      return defaultResponder(params);
    });
    const result = await checkTargetDevicePreflight({ client, expected: EXPECTED }, { machine: TARGET });
    expect(result.ok).toBe(true);
    expect(client.calls.some((call) => call.argv[0] === "gitleaks" && call.argv[1] === "version")).toBe(true);
  });
});
