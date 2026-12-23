import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  checkGhInvocation,
  createDefaultDeps,
  type GuardDeps,
} from "../../check-outbound-github.ts";
import {
  buildFakePrivateConfigToml,
  createIsolatedToolBin,
} from "../../testing/fixtures/guard-runner.ts";
import {
  createGuardTempDir,
  removeGuardTempDir,
} from "../../testing/fixtures/guard-workspace.ts";

export const OUTBOUND_GH_SCRIPT = resolve(import.meta.dirname, "..", "..", "check-outbound-github.ts");

export function requireDeniedReason(
  decision: Awaited<ReturnType<typeof checkGhInvocation>>,
  message?: string,
): string {
  if (decision.action !== "deny") {
    throw new Error(message ?? `预期 decision.action 为 deny，实际为 ${decision.action}`);
  }
  return decision.reason;
}

export interface OutboundGhFixture {
  readonly tempDir: string;
  readonly fakeHomeDir: string;
  readonly fakePrivateConfigPath: string;
  readonly gitleaksPath: string;
  readonly toolBinDir: string;
  readonly createTestDeps: (overrides?: {
    readonly privateConfigPath?: string | null;
    readonly gitleaksBin?: string;
    readonly stdinText?: string;
    readonly cwd?: string;
  }) => GuardDeps;
  readonly cleanup: () => Promise<void>;
}

export async function createOutboundGhFixture(): Promise<OutboundGhFixture> {
  const tempDir = await createGuardTempDir("orca-outbound-e2e-");
  const fakeHomeDir = join(tempDir, "fake-home");
  const fakePrivateConfigPath = join(tempDir, "fake-gitleaks-private.toml");
  await writeFile(fakePrivateConfigPath, buildFakePrivateConfigToml(), "utf8");
  const tools = await createIsolatedToolBin({
    dir: join(tempDir, "tool-bin"),
    hostEnv: process.env,
    includeGitleaks: true,
  });
  if (tools.gitleaksPath === null) {
    throw new Error("测试环境未找到 gitleaks");
  }
  const toolBinDir = tools.binDir;
  const gitleaksPath = tools.gitleaksPath;

  const createTestDeps: OutboundGhFixture["createTestDeps"] = (overrides) => {
    const env: Record<string, string | undefined> = {
      PATH: toolBinDir,
      HOME: fakeHomeDir,
      ORCA_BOARD_GITLEAKS_BIN: overrides?.gitleaksBin ?? gitleaksPath,
    };
    if (overrides?.privateConfigPath !== null) {
      env["ORCA_BOARD_PRIVATE_GITLEAKS"] =
        overrides?.privateConfigPath ?? fakePrivateConfigPath;
    }
    const base = createDefaultDeps({
      env,
      homeDir: fakeHomeDir,
      cwd: overrides?.cwd ?? tempDir,
      stdinIsTTY: overrides?.stdinText === undefined,
      ...(overrides?.gitleaksBin !== undefined
        ? { gitleaksBin: overrides.gitleaksBin }
        : {}),
    });
    if (overrides?.stdinText === undefined) {
      return base;
    }
    const stdinBuf = Buffer.from(overrides.stdinText, "utf8");
    return {
      ...base,
      readStdinBytes: () => Promise.resolve(stdinBuf),
    };
  };

  return {
    tempDir,
    fakeHomeDir,
    fakePrivateConfigPath,
    gitleaksPath,
    toolBinDir,
    createTestDeps,
    cleanup: () => removeGuardTempDir(tempDir),
  };
}
