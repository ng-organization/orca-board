import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, expect, it } from "vitest";
import { snapshotTarGzFile } from "./tar-gz-snapshot.ts";
import { encodeTarArchiveBuffer } from "./tar-write.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orca-tar-gz-snap-"));
  tempDirs.push(dir);
  return dir;
}

function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

it("snapshots directories, executable and non-executable files, large files, PAX paths, and valid symlinks in memory", async () => {
  const dir = await makeTempDir();
  const archivePath = join(dir, "valid.tar.gz");
  const launcherBytes = Buffer.from("#!/bin/sh\nexec node \"$@\"\n", "utf8");
  const emptyBytes = Buffer.alloc(0);
  const largeBytes = Buffer.alloc(300 * 1024, 0x4b);
  const longDir = `app/${"nested-segment-".repeat(12)}leaf`;

  const tarBytes = encodeTarArchiveBuffer([
    { path: ".", kind: "directory" },
    { path: "bin", kind: "directory" },
    { path: "bin/orca", kind: "file", mode: 0o755, content: launcherBytes },
    { path: "app", kind: "directory" },
    { path: "app/empty.txt", kind: "file", mode: 0o644, content: emptyBytes },
    { path: longDir, kind: "directory" },
    { path: `${longDir}/payload.bin`, kind: "file", mode: 0o644, content: largeBytes },
    { path: "bin/payload-link", kind: "symlink", linkTarget: `../${longDir}/payload.bin` },
  ]);
  await writeFile(archivePath, gzipSync(tarBytes));

  const res = await snapshotTarGzFile(archivePath);
  expect(res.ok).toBe(true);
  if (!res.ok) return;

  expect(res.entries.has(".")).toBe(false);
  expect(res.entries.get("bin")).toEqual({ kind: "directory" });
  expect(res.entries.get("bin/orca")).toEqual({
    kind: "file",
    executable: true,
    size: launcherBytes.length,
    sha256: sha256Hex(launcherBytes),
  });
  expect(res.entries.get("app/empty.txt")).toEqual({
    kind: "file",
    executable: false,
    size: 0,
    sha256: sha256Hex(emptyBytes),
  });
  expect(res.entries.get(`${longDir}/payload.bin`)).toEqual({
    kind: "file",
    executable: false,
    size: largeBytes.length,
    sha256: sha256Hex(largeBytes),
  });
  expect(res.entries.get("bin/payload-link")).toEqual({
    kind: "symlink",
    linkTarget: `../${longDir}/payload.bin`,
  });
});

it("rejects duplicate entries, symlink traversal, dangling symlinks, and file-traversing symlinks", async () => {
  const dir = await makeTempDir();

  const dupArchive = join(dir, "dup.tar.gz");
  await writeFile(
    dupArchive,
    gzipSync(
      encodeTarArchiveBuffer([
        { path: "bin/orca", kind: "file", content: Buffer.from("a", "utf8") },
        { path: "bin/ORCA", kind: "file", content: Buffer.from("b", "utf8") },
      ]),
    ),
  );
  expect(await snapshotTarGzFile(dupArchive)).toMatchObject({
    ok: false,
    code: "ARCHIVE_UNSAFE_ENTRIES",
    tarCode: "TAR_DUPLICATE_ENTRY",
  });

  const danglingArchive = join(dir, "dangling.tar.gz");
  await writeFile(
    danglingArchive,
    gzipSync(
      encodeTarArchiveBuffer([
        { path: "bin", kind: "directory" },
        { path: "bin/dead", kind: "symlink", linkTarget: "../missing/target.txt" },
      ]),
    ),
  );
  expect(await snapshotTarGzFile(danglingArchive)).toMatchObject({
    ok: false,
    code: "ARCHIVE_UNSAFE_ENTRIES",
    tarCode: "TAR_SYMLINK_ESCAPE",
  });

  const fileParentArchive = join(dir, "file-parent.tar.gz");
  await writeFile(
    fileParentArchive,
    gzipSync(
      encodeTarArchiveBuffer([
        { path: "LICENSE", kind: "file", content: Buffer.from("agpl", "utf8") },
        { path: "bin", kind: "directory" },
        { path: "bin/bad", kind: "symlink", linkTarget: "../LICENSE/../bin" },
      ]),
    ),
  );
  expect(await snapshotTarGzFile(fileParentArchive)).toMatchObject({
    ok: false,
    code: "ARCHIVE_UNSAFE_ENTRIES",
    tarCode: "TAR_SYMLINK_ESCAPE",
  });
});

it("returns EXTRACT_FAILED on missing or corrupted gzip files", async () => {
  const dir = await makeTempDir();
  expect(await snapshotTarGzFile(join(dir, "missing.tar.gz"))).toMatchObject({
    ok: false,
    code: "EXTRACT_FAILED",
  });

  const corruptPath = join(dir, "corrupt.tar.gz");
  await writeFile(corruptPath, Buffer.from("not-valid-gzip", "utf8"));
  expect(await snapshotTarGzFile(corruptPath)).toMatchObject({
    ok: false,
    code: "EXTRACT_FAILED",
  });
});
