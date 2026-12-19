import { expect, it } from "vitest";
import {
  checkGitleaksVersionOutput,
  evaluateHcVersionOutput,
  pathReferencesVersionsDir,
  validateShimLauncherContent,
  verifyShimManifestJson,
} from "./dependency-checks.ts";

it("evaluates hc semantic version against 0.1.23", () => {
  expect(evaluateHcVersionOutput("hc 0.1.23\n")).toEqual({ ok: true, version: "0.1.23", tuple: [0, 1, 23] });
  expect(evaluateHcVersionOutput("hc 0.2.0")).toEqual({ ok: true, version: "0.2.0", tuple: [0, 2, 0] });
  expect(evaluateHcVersionOutput("hc 0.1.22")).toEqual({ ok: false, reason: "too_old", version: "0.1.22" });
  expect(evaluateHcVersionOutput("hc unknown")).toEqual({ ok: false, reason: "unparseable", version: null });
});

it("checks gitleaks version with optional v prefix", () => {
  expect(checkGitleaksVersionOutput("v8.30.1\n", "8.30.1")).toEqual({ ok: true, version: "8.30.1" });
  expect(checkGitleaksVersionOutput("8.30.0", "8.30.1")).toEqual({ ok: false, expected: "8.30.1", actual: "8.30.0" });
});

it("flags shims referencing <install_root>/versions/ node path", async () => {
  const digest = "a".repeat(64);
  const stableScript = [
    "#!/bin/bash",
    `ORCA_BOARD_SHIM_DIGEST='${digest}' \\`,
    "ORCA_BOARD_NODE_BIN='/opt/orca/current/bin/node' \\",
    "exec '/opt/orca/current/bin/node' '/opt/shims/releases/v1/check-git-push.mjs' \"$@\"",
  ].join("\n");
  const versionedScript = [
    "#!/bin/bash",
    `ORCA_BOARD_SHIM_DIGEST='${digest}' \\`,
    "ORCA_BOARD_NODE_BIN='/opt/orca/versions/0.9.0/bin/node' \\",
    "exec '/opt/orca/versions/0.9.0/bin/node' '/opt/shims/releases/v1/check-git-push.mjs' \"$@\"",
  ].join("\n");

  const stable = validateShimLauncherContent({ bin: "git", shimPath: "/bin/git", raw: Buffer.from(stableScript), installRoot: "/opt/orca" });
  expect(stable.ok && !stable.info.referencesVersionsDir).toBe(true);

  const versioned = validateShimLauncherContent({ bin: "git", shimPath: "/bin/git", raw: Buffer.from(versionedScript), installRoot: "/opt/orca" });
  expect(versioned.ok && versioned.info.referencesVersionsDir).toBe(true);

  expect(pathReferencesVersionsDir("/opt/orca/versions/0.9.0/bin/node", "/opt/orca")).toBe(true);
  expect(pathReferencesVersionsDir("/opt/orca/current/bin/node", "/opt/orca")).toBe(false);
  expect(await verifyShimManifestJson('{"version":"v1"}', "v1")).toEqual({ ok: true, version: "v1" });
});
