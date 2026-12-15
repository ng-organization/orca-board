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
    { path: "bin/app-dir-link", kind: "symlink", linkTarget: "../app/" },
    { path: "bin/app-dot-link", kind: "symlink", linkTarget: "../app/." },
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
  expect(res.entries.get("bin/app-dir-link")).toEqual({
    kind: "symlink",
    linkTarget: "../app/",
  });
  expect(res.entries.get("bin/app-dot-link")).toEqual({
    kind: "symlink",
    linkTarget: "../app/.",
  });
});

it("rejects duplicate entries, dangling symlinks, and file-traversing symlinks", async () => {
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

it("rejects trailing slash or dot on regular-file targets, non-existent intermediate segments cancelled by .., and case-mismatched symlink targets", async () => {
  const dir = await makeTempDir();
  const invalidTargets = [
    { name: "trailing-slash.tar.gz", linkTarget: "../LICENSE/" },
    { name: "trailing-dot.tar.gz", linkTarget: "../LICENSE/." },
    { name: "ghost-parent.tar.gz", linkTarget: "../ghost/../LICENSE" },
    { name: "case-mismatch-leaf.tar.gz", linkTarget: "../license" },
    { name: "case-mismatch-dir.tar.gz", linkTarget: "../App/index.js" },
  ] as const;

  for (const item of invalidTargets) {
    const archivePath = join(dir, item.name);
    await writeFile(
      archivePath,
      gzipSync(
        encodeTarArchiveBuffer([
          { path: "LICENSE", kind: "file", content: Buffer.from("agpl", "utf8") },
          { path: "app/index.js", kind: "file", content: Buffer.from("export {};\n", "utf8") },
          { path: "bin", kind: "directory" },
          { path: "bin/bad-link", kind: "symlink", linkTarget: item.linkTarget },
        ]),
      ),
    );
    expect(await snapshotTarGzFile(archivePath)).toMatchObject({
      ok: false,
      code: "ARCHIVE_UNSAFE_ENTRIES",
      tarCode: "TAR_SYMLINK_ESCAPE",
    });
  }
});

it("rejects truncated tar streams, non-zero block padding, and trailing garbage after EOF blocks", async () => {
  const dir = await makeTempDir();
  const cleanTar = encodeTarArchiveBuffer([
    { path: "a.txt", kind: "file", content: Buffer.from("hello", "utf8") },
  ]);

  const midPayloadTruncated = join(dir, "truncated-payload.tar.gz");
  await writeFile(midPayloadTruncated, gzipSync(cleanTar.subarray(0, 512 + 3)));
  expect(await snapshotTarGzFile(midPayloadTruncated)).toMatchObject({
    ok: false,
    code: "ARCHIVE_UNSAFE_ENTRIES",
    tarCode: "TAR_MALFORMED",
  });

  const missingEofBlocks = join(dir, "truncated-eof.tar.gz");
  await writeFile(missingEofBlocks, gzipSync(cleanTar.subarray(0, 1536)));
  expect(await snapshotTarGzFile(missingEofBlocks)).toMatchObject({
    ok: false,
    code: "ARCHIVE_UNSAFE_ENTRIES",
    tarCode: "TAR_MALFORMED",
  });

  const nonZeroPaddingBytes = new Uint8Array(cleanTar);
  nonZeroPaddingBytes[512 + 16] = 0x58;
  const nonZeroPaddingArchive = join(dir, "nonzero-padding.tar.gz");
  await writeFile(nonZeroPaddingArchive, gzipSync(nonZeroPaddingBytes));
  expect(await snapshotTarGzFile(nonZeroPaddingArchive)).toMatchObject({
    ok: false,
    code: "ARCHIVE_UNSAFE_ENTRIES",
    tarCode: "TAR_MALFORMED",
  });

  const trailingBlock = new Uint8Array(512);
  trailingBlock[0] = 0x7f;
  const trailingBlockArchive = join(dir, "trailing-block.tar.gz");
  await writeFile(
    trailingBlockArchive,
    gzipSync(Buffer.concat([cleanTar, trailingBlock])),
  );
  expect(await snapshotTarGzFile(trailingBlockArchive)).toMatchObject({
    ok: false,
    code: "ARCHIVE_UNSAFE_ENTRIES",
    tarCode: "TAR_MALFORMED",
  });

  const trailingBytesArchive = join(dir, "trailing-unaligned.tar.gz");
  await writeFile(
    trailingBytesArchive,
    gzipSync(Buffer.concat([cleanTar, Buffer.from("trailing-junk", "utf8")])),
  );
  expect(await snapshotTarGzFile(trailingBytesArchive)).toMatchObject({
    ok: false,
    code: "ARCHIVE_UNSAFE_ENTRIES",
    tarCode: "TAR_MALFORMED",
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
