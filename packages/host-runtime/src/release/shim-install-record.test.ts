import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeLauncherSha256,
  isValidShimReleaseVersion,
  readShimInstallRecord,
  resolveShimInstallRecordPath,
  shimInstallRecordsEqual,
  writeShimInstallRecordAtomic,
  type ShimInstallRecord,
} from "./shim-install-record.ts";
import { computeSnapshotDigest } from "./shim-snapshot-integrity.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeRecord(overrides?: Partial<ShimInstallRecord["shims"]["git"]>): ShimInstallRecord {
  const gitHash = computeLauncherSha256("#!/bin/bash\necho git\n");
  const ghHash = computeLauncherSha256("#!/bin/bash\necho gh\n");
  const digest = "a".repeat(64);
  return {
    version: 1,
    shims: {
      git: {
        path: "/tmp/example-bin/git",
        sha256: gitHash,
        version: "abc12345-deadbeef",
        digest,
        ...overrides,
      },
      gh: {
        path: "/tmp/example-bin/gh",
        sha256: ghHash,
        version: "abc12345-deadbeef",
        digest,
      },
    },
  };
}

function seedMinimalSnapshot(dir: string, extraText = "export {};\n"): void {
  mkdirSync(join(dir, "git-push-hooks"), { recursive: true });
  writeFileSync(join(dir, "check-git-push.mjs"), extraText, "utf8");
  writeFileSync(join(dir, "check-outbound-github.mjs"), "export {};\n", "utf8");
  writeFileSync(join(dir, "git-push-hooks", "pre-push"), "#!/bin/sh\nexit 0\n", "utf8");
  writeFileSync(join(dir, "manifest.json"), '{"version":"1.0.0"}\n', "utf8");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("shim-install-record", () => {
  it("writes and reads a valid install record atomically with 0644 mode", async () => {
    const shimsDir = makeTempDir("orca-shim-rec-");
    const record = makeRecord();
    const recordPath = await writeShimInstallRecordAtomic(shimsDir, record);
    expect(recordPath).toBe(resolveShimInstallRecordPath(shimsDir));
    expect(statSync(recordPath).mode & 0o777).toBe(0o644);
    const loaded = await readShimInstallRecord(shimsDir);
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(shimInstallRecordsEqual(loaded.record, record)).toBe(true);
    }
  });

  it("reports missing, invalid, symlink, and oversized records without throwing", async () => {
    const shimsDir = makeTempDir("orca-shim-rec-err-");
    expect(await readShimInstallRecord(shimsDir)).toMatchObject({ ok: false, kind: "missing" });

    const recordPath = resolveShimInstallRecordPath(shimsDir);
    writeFileSync(recordPath, "{broken json", "utf8");
    expect(await readShimInstallRecord(shimsDir)).toMatchObject({ ok: false, kind: "invalid" });

    writeFileSync(recordPath, JSON.stringify({ ...makeRecord(), extra: true }), "utf8");
    expect(await readShimInstallRecord(shimsDir)).toMatchObject({ ok: false, kind: "invalid" });

    writeFileSync(recordPath, JSON.stringify(makeRecord({ version: "../escape" })), "utf8");
    expect(await readShimInstallRecord(shimsDir)).toMatchObject({ ok: false, kind: "invalid" });

    writeFileSync(recordPath, "x".repeat(1024), "utf8");
    expect(await readShimInstallRecord(shimsDir, { maxBytes: 128 })).toMatchObject({ ok: false, kind: "too_large" });

    const realTarget = join(shimsDir, "real-record.json");
    writeFileSync(realTarget, JSON.stringify(makeRecord()), "utf8");
    rmSync(recordPath);
    symlinkSync(realTarget, recordPath);
    expect(await readShimInstallRecord(shimsDir)).toMatchObject({ ok: false, kind: "invalid" });
  });

  it("rejects invalid release version names and unsafe write payloads", async () => {
    expect(isValidShimReleaseVersion("nogit-11112222")).toBe(true);
    expect(isValidShimReleaseVersion("1.0.0")).toBe(true);
    for (const bad of ["", ".", "..", "a/b", "a\\b", "a\nb", "a\0b", "v".repeat(129)]) {
      expect(isValidShimReleaseVersion(bad)).toBe(false);
    }
    const shimsDir = makeTempDir("orca-shim-rec-write-");
    await expect(writeShimInstallRecordAtomic(shimsDir, makeRecord({ path: "relative/git" }))).rejects.toThrow();
    await expect(writeShimInstallRecordAtomic(shimsDir, makeRecord({ sha256: "not-a-hash" }))).rejects.toThrow();
    expect(readFileSync).toBeDefined();
  });

  it("enforces file count, per-file size, total size limits and AbortSignal in computeSnapshotDigest", async () => {
    const dir = makeTempDir("orca-snap-lim-");
    seedMinimalSnapshot(dir, "x".repeat(1024));

    const fileLimit = await computeSnapshotDigest(dir, { limits: { maxFiles: 3 } });
    expect(fileLimit.ok).toBe(false);

    const perFileLimit = await computeSnapshotDigest(dir, { limits: { maxFileBytes: 512 } });
    expect(perFileLimit.ok).toBe(false);

    const totalLimit = await computeSnapshotDigest(dir, { limits: { maxTotalBytes: 1024 } });
    expect(totalLimit.ok).toBe(false);

    const okResult = await computeSnapshotDigest(dir, {
      limits: { maxFiles: 10, maxFileBytes: 4096, maxTotalBytes: 8192 },
    });
    expect(okResult.ok).toBe(true);

    const controller = new AbortController();
    controller.abort();
    await expect(computeSnapshotDigest(dir, { signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
  });
});
