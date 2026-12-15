import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { encodeTarArchiveBuffer } from "@orca-board/host-runtime";
import { afterEach, expect, it } from "vitest";
import {
  extractStrictTarGz,
  inspectStrictTarGzOrThrow,
  packDirectoryToStrictTarGz,
  snapshotStrictTarGz,
} from "./tar-fs.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

it("packDirectoryToStrictTarGz, snapshotStrictTarGz, and extractStrictTarGz round-trip files, executable bits, long paths, and relative symlinks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orca-tar-fs-rt-"));
  tempDirs.push(dir);
  const src = join(dir, "src");
  const out = join(dir, "out");
  const archive = join(dir, "bundle.tar.gz");
  const longSub = join("app", "segment-".repeat(16) + "leaf");

  await mkdir(join(src, "bin"), { recursive: true });
  await mkdir(join(src, longSub), { recursive: true });
  await writeFile(join(src, "bin", "orca"), "#!/bin/sh\necho ok\n", {
    encoding: "utf8",
    mode: 0o755,
  });
  await writeFile(join(src, longSub, "data.txt"), "hello-canonical", "utf8");
  await symlink(join("..", longSub, "data.txt"), join(src, "bin", "data-link"));

  await packDirectoryToStrictTarGz(src, archive);
  await inspectStrictTarGzOrThrow(archive);
  const snap = await snapshotStrictTarGz(archive);
  await extractStrictTarGz(archive, out);

  expect(snap.get("bin/orca")).toEqual({
    kind: "file",
    executable: true,
    size: Buffer.byteLength("#!/bin/sh\necho ok\n", "utf8"),
    sha256: createHash("sha256").update("#!/bin/sh\necho ok\n", "utf8").digest("hex"),
  });
  expect(snap.get("bin/data-link")).toEqual({
    kind: "symlink",
    linkTarget: join("..", longSub, "data.txt"),
  });
  expect((await stat(join(out, "bin", "orca"))).mode & 0o111).toBe(0o111);
  expect(await readFile(join(out, longSub, "data.txt"), "utf8")).toBe("hello-canonical");
  expect(await readlink(join(out, "bin", "data-link"))).toBe(join("..", longSub, "data.txt"));
  expect(await readFile(join(out, "bin", "data-link"), "utf8")).toBe("hello-canonical");
});

it("extractStrictTarGz and snapshotStrictTarGz reject case-colliding entries and two-hop symlink escapes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orca-tar-fs-bad-"));
  tempDirs.push(dir);

  const caseArchive = join(dir, "case.tar.gz");
  await writeFile(
    caseArchive,
    gzipSync(
      encodeTarArchiveBuffer([
        { path: "bin/orca", kind: "file", content: Buffer.from("evil", "utf8") },
        { path: "bin/ORCA", kind: "file", content: Buffer.from("clean", "utf8") },
      ]),
    ),
  );
  await expect(snapshotStrictTarGz(caseArchive)).rejects.toThrow("TAR_DUPLICATE_ENTRY");
  await expect(extractStrictTarGz(caseArchive, join(dir, "out-case"))).rejects.toThrow(
    "TAR_DUPLICATE_ENTRY",
  );

  const twoHopArchive = join(dir, "twohop.tar.gz");
  await writeFile(
    twoHopArchive,
    gzipSync(
      encodeTarArchiveBuffer([
        { path: "a/b/c/s1", kind: "symlink", linkTarget: "../../.." },
        { path: "x", kind: "symlink", linkTarget: "a/b/c/s1/../../outside" },
      ]),
    ),
  );
  await expect(snapshotStrictTarGz(twoHopArchive)).rejects.toThrow(
    "TAR_SYMLINK_TRAVERSAL",
  );
  await expect(extractStrictTarGz(twoHopArchive, join(dir, "out-twohop"))).rejects.toThrow(
    "TAR_SYMLINK_TRAVERSAL",
  );
});
