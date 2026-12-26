import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  computeLauncherSha256,
  readShimInstallRecord,
  resolveShimInstallRecordPath,
} from "./shim-install-record.ts";
import { computeSnapshotDigest, lockSnapshotReadonly, unlockTreeWritable } from "./shim-snapshot-integrity.ts";
import { installShimsFromSnapshot } from "./shim-snapshot-install.ts";
import { installRuntimeNodeAtomic } from "../leak-guard/shim-runtime-node.ts";
import type { GitLauncherFastPathPolicy } from "./shim-launcher-render.ts";

const FAST_PATH_POLICY: GitLauncherFastPathPolicy = {
  deniedEnvKeys: new Set(["GIT_EXTERNAL_DIFF"]),
  envWhitelist: new Set(["HOME", "PATH", "ORCA_BOARD_GIT_DEPTH"]),
  globalValueFlags: new Set(["-C", "-c"]),
  globalExitFlags: new Set(["--version", "--help"]),
  globalBooleanFlags: new Set(["--no-pager"]),
  globalEqualsFlags: new Set(["--git-dir"]),
  revParseFlags: new Set(["--show-toplevel"]),
};

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedSnapshot(dir: string, version: string, extra = "export const v = 1;\n"): void {
  mkdirSync(join(dir, "git-push-hooks"), { recursive: true });
  writeFileSync(join(dir, "check-git-push.mjs"), extra, "utf8");
  writeFileSync(join(dir, "check-outbound-github.mjs"), "export {};\n", "utf8");
  writeFileSync(join(dir, "git-push-hooks", "pre-push"), "#!/bin/sh\nexit 0\n", "utf8");
  chmodSync(join(dir, "git-push-hooks", "pre-push"), 0o755);
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify({ version })}\n`, "utf8");
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await unlockTreeWritable(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

it("installs full bash fast-path shims bound to standalone <shimsDir>/runtime/node and stays idempotent", async () => {
  const root = makeTempDir("orca-shim-inst-");
  const snapSrc = join(root, "src-shims");
  const installRoot = join(root, "install");
  const binDir = join(root, "bin");
  const shimsDir = join(root, "shims");
  const fakeGitleaks = join(root, "gitleaks");
  const fakeNode = join(installRoot, "current", "bin", "node");
  seedSnapshot(snapSrc, "1.0.0");
  mkdirSync(join(installRoot, "current", "bin"), { recursive: true });
  writeFileSync(fakeNode, "#!/bin/sh\necho v26.1.0\n", "utf8");
  chmodSync(fakeNode, 0o755);
  writeFileSync(fakeGitleaks, "#!/bin/sh\necho 8.30.1\n", "utf8");
  chmodSync(fakeGitleaks, 0o755);

  const first = await installShimsFromSnapshot({
    snapshotSourceDir: snapSrc, gitleaksSourcePath: fakeGitleaks,
    installRoot, binDir, shimsDir, privateConfigPath: join(root, "private.toml"),
    fastPathPolicy: FAST_PATH_POLICY, envPath: `${binDir}:/usr/bin:/bin`,
  });
  expect(first.changed).toBe(true);
  const gitShim = readFileSync(first.gitShimPath, "utf8");
  expect(gitShim).toContain("set -euo pipefail");
  expect(gitShim).toContain("ORCA_BOARD_GIT_DEPTH");
  expect(gitShim).toContain('"$real_git" -ef "$shim_self"');
  expect(gitShim).toContain("--show-toplevel");
  expect(gitShim).toContain(`'${join(shimsDir, "runtime", "node")}'`);
  expect(gitShim).not.toContain("/versions/");
  expect(gitShim).not.toContain("/current/bin/node");

  const second = await installShimsFromSnapshot({
    snapshotSourceDir: snapSrc, gitleaksSourcePath: fakeGitleaks,
    installRoot, binDir, shimsDir, privateConfigPath: join(root, "private.toml"),
    fastPathPolicy: FAST_PATH_POLICY, envPath: `${binDir}:/usr/bin:/bin`,
  });
  expect(second.changed).toBe(false);
  expect(readFileSync(second.gitShimPath, "utf8")).toBe(gitShim);

  const record = await readShimInstallRecord(shimsDir);
  expect(record.ok).toBe(true);
  if (record.ok) {
    expect(record.record.shims.git.path).toBe(first.gitShimPath);
    expect(record.record.shims.git.sha256).toBe(computeLauncherSha256(gitShim));
    expect(record.record.shims.git.digest).toBe(first.digest);
    expect(record.record.shims.gh.path).toBe(first.ghShimPath);
    expect(record.record.shims.gh.sha256).toBe(computeLauncherSha256(readFileSync(first.ghShimPath, "utf8")));
  }

  rmSync(resolveShimInstallRecordPath(shimsDir));
  const repaired = await installShimsFromSnapshot({
    snapshotSourceDir: snapSrc, gitleaksSourcePath: fakeGitleaks,
    installRoot, binDir, shimsDir, privateConfigPath: join(root, "private.toml"),
    fastPathPolicy: FAST_PATH_POLICY, envPath: `${binDir}:/usr/bin:/bin`,
  });
  expect(repaired.changed).toBe(true);
  expect((await readShimInstallRecord(shimsDir)).ok).toBe(true);
});

it("replaces an existing read-only (0555/0444) snapshot cleanly without EACCES", async () => {
  const root = makeTempDir("orca-shim-ro-");
  const snapSrc = join(root, "src-shims");
  const installRoot = join(root, "install");
  const binDir = join(root, "bin");
  const shimsDir = join(root, "shims");
  seedSnapshot(snapSrc, "1.0.0", "export const v = 1;\n");
  const fakeNode = join(installRoot, "current", "bin", "node");
  mkdirSync(join(installRoot, "current", "bin"), { recursive: true });
  writeFileSync(fakeNode, "#!/bin/sh\necho v26.1.0\n", "utf8");
  chmodSync(fakeNode, 0o755);
  const first = await installShimsFromSnapshot({
    snapshotSourceDir: snapSrc, gitleaksSourcePath: null,
    installRoot, binDir, shimsDir, privateConfigPath: join(root, "private.toml"),
    fastPathPolicy: FAST_PATH_POLICY, envPath: "/usr/bin:/bin",
  });
  await lockSnapshotReadonly(first.releaseDir);

  seedSnapshot(snapSrc, "1.0.0", "export const v = 2;\n");
  const updated = await installShimsFromSnapshot({
    snapshotSourceDir: snapSrc, gitleaksSourcePath: null,
    installRoot, binDir, shimsDir, privateConfigPath: join(root, "private.toml"),
    fastPathPolicy: FAST_PATH_POLICY, envPath: "/usr/bin:/bin",
  });
  expect(updated.changed).toBe(true);
  expect(updated.digest).not.toBe(first.digest);
  const digest = await computeSnapshotDigest(updated.releaseDir);
  expect(digest.ok && digest.digest === updated.digest).toBe(true);
  expect(existsSync(updated.gitShimPath)).toBe(true);
});

it("installs <shimsDir>/runtime/node via hardlink or copy fallback and folds nodeVersion into shim digest", async () => {
  const root = makeTempDir("orca-shim-node-");
  const snapSrc = join(root, "src-shims");
  const installRoot = join(root, "install");
  const binDir = join(root, "bin");
  const shimsDir = join(root, "shims");
  const fakeNode = join(root, "bundled-node");
  seedSnapshot(snapSrc, "1.0.0");
  writeFileSync(fakeNode, "#!/bin/sh\necho v26.1.0\n", { mode: 0o755 });
  const r1 = await installShimsFromSnapshot({
    snapshotSourceDir: snapSrc,
    gitleaksSourcePath: null,
    installRoot,
    binDir,
    shimsDir,
    privateConfigPath: join(root, "private.toml"),
    fastPathPolicy: FAST_PATH_POLICY,
    nodeSourcePath: fakeNode,
    nodeVersion: "26.1.0",
    envPath: "/usr/bin:/bin",
  });
  expect(r1.nodeBinPath).toBe(join(shimsDir, "runtime", "node"));
  expect(statSync(r1.nodeBinPath).ino).toBe(statSync(fakeNode).ino);
  expect(readFileSync(r1.gitShimPath, "utf8")).toContain(r1.nodeBinPath);
  expect(readFileSync(r1.ghShimPath, "utf8")).toContain(`ORCA_BOARD_NODE_BIN='${r1.nodeBinPath}'`);
  const r2 = await installShimsFromSnapshot({
    snapshotSourceDir: snapSrc,
    gitleaksSourcePath: null,
    installRoot,
    binDir,
    shimsDir,
    privateConfigPath: join(root, "private.toml"),
    fastPathPolicy: FAST_PATH_POLICY,
    nodeSourcePath: fakeNode,
    nodeVersion: "26.2.0",
    forceCopyNode: true,
    envPath: "/usr/bin:/bin",
  });
  expect(r2.changed).toBe(true);
  expect(r2.digest).not.toBe(r1.digest);
  expect(statSync(r2.nodeBinPath).ino).not.toBe(statSync(fakeNode).ino);
});

it("unlockTreeWritable leaves hard-linked file mode intact and preserves +x on single-link files", async () => {
  const root = makeTempDir("orca-unlock-hardlink-");
  const sourceFile = join(root, "source-node");
  const roDir = join(root, "ro-dir");
  const linkedFile = join(roDir, "node");
  const singleExec = join(roDir, "single-exec");

  writeFileSync(sourceFile, "#!/bin/sh\necho ok\n", "utf8");
  chmodSync(sourceFile, 0o755);
  mkdirSync(roDir);
  linkSync(sourceFile, linkedFile);
  writeFileSync(singleExec, "#!/bin/sh\necho ok\n", "utf8");
  chmodSync(singleExec, 0o555);
  chmodSync(roDir, 0o555);

  await unlockTreeWritable(roDir);

  expect(statSync(roDir).mode & 0o777).toBe(0o700);
  expect(statSync(sourceFile).mode & 0o777).toBe(0o755);
  expect(statSync(linkedFile).mode & 0o777).toBe(0o755);
  expect(statSync(singleExec).mode & 0o777).toBe(0o755);
  rmSync(roDir, { recursive: true, force: true });
  expect(existsSync(roDir)).toBe(false);
  expect(statSync(sourceFile).mode & 0o777).toBe(0o755);
});

it.each([false, true])(
  "installRuntimeNodeAtomic syncs companion libnode files with 0644 mode and skips repeat writes (forceCopy=%s)",
  async (forceCopy) => {
    const root = makeTempDir("orca-libnode-sync-");
    const srcBinDir = join(root, "src", "bin");
    const srcLibDir = join(root, "src", "lib");
    const runtimeDir = join(root, "runtime");
    const srcNode = join(srcBinDir, "node");
    const srcDylib = join(srcBinDir, "libnode.147.dylib");
    const srcSo = join(srcLibDir, "libnode.so.1");

    mkdirSync(srcBinDir, { recursive: true });
    mkdirSync(srcLibDir, { recursive: true });
    writeFileSync(srcNode, "#!/bin/sh\necho v26.13.1\n", { mode: 0o755 });
    writeFileSync(srcDylib, "fake-dylib-bytes", { mode: 0o644 });
    writeFileSync(srcSo, "fake-so-bytes", { mode: 0o644 });

    const runtimeNode = join(runtimeDir, "node");
    const first = await installRuntimeNodeAtomic({
      realSrcNode: srcNode,
      runtimeNodePath: runtimeNode,
      forceCopy,
    });
    expect(first).toBe(true);
    expect(existsSync(runtimeNode)).toBe(true);
    expect(readFileSync(join(runtimeDir, "libnode.147.dylib"), "utf8")).toBe("fake-dylib-bytes");
    expect(readFileSync(join(runtimeDir, "libnode.so.1"), "utf8")).toBe("fake-so-bytes");
    expect(statSync(join(runtimeDir, "libnode.147.dylib")).mode & 0o777).toBe(0o644);
    expect(statSync(join(runtimeDir, "libnode.so.1")).mode & 0o777).toBe(0o644);

    const expectHardlinked = !forceCopy;
    expect(statSync(runtimeNode).ino === statSync(srcNode).ino).toBe(expectHardlinked);
    expect(statSync(join(runtimeDir, "libnode.147.dylib")).ino === statSync(srcDylib).ino).toBe(expectHardlinked);
    expect(statSync(join(runtimeDir, "libnode.so.1")).ino === statSync(srcSo).ino).toBe(expectHardlinked);

    const second = await installRuntimeNodeAtomic({
      realSrcNode: srcNode,
      runtimeNodePath: runtimeNode,
      forceCopy: false,
    });
    expect(second).toBe(false);
  },
);
