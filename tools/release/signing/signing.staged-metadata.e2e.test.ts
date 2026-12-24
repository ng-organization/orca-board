// Audit2 #1：暂存出的发版目录不带构建机的 pnpm 元数据。要真跑前端构建和 pnpm install，所以在 e2e 层。
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { prepareStagedReleaseApp } from "../packaging/staging.ts";
import { runReleaseKeygen } from "./sign-ops.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

it("Audit2 #1: staged release app must omit build-host pnpm metadata (.modules.yaml & .pnpm-workspace-state-v1.json)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orca-audit2-repro-"));
  tempDirs.push(dir);
  const privPath = join(dir, "keys", "release-signing.key.pem");
  const pubPath = join(dir, "release-signing.pub.pem");
  await runReleaseKeygen({
    repoRoot: REPO_ROOT,
    privateKeyPath: privPath,
    publicKeyPath: pubPath,
    env: {},
    promptPassphrase: () => Promise.resolve("repro-passphrase-2026"),
  });
  const stagingAppDir = join(dir, "app");
  await prepareStagedReleaseApp({
    repoRoot: REPO_ROOT,
    stagingAppDir,
    publicKeyPath: pubPath,
  });

  await expect(stat(join(stagingAppDir, "node_modules", ".modules.yaml"))).rejects.toThrow();
  await expect(
    stat(join(stagingAppDir, "node_modules", ".pnpm-workspace-state-v1.json")),
  ).rejects.toThrow();
});
