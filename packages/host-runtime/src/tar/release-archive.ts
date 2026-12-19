import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { InstalledReleaseMetadata, ReleaseManifest } from "@orca-board/contract";
import {
  findMissingManagedEntriesInVersionDir,
  fsyncFileOrDir,
} from "../files/atomic-fs.ts";
import { extractTarGzToEmptyDir } from "./tar-gz-fs.ts";

export function releaseMetadataMatchesManifest(
  metadata: InstalledReleaseMetadata,
  manifest: ReleaseManifest,
  expectedTarget: string,
): boolean {
  return (
    metadata.version === manifest.version &&
    metadata.releaseSeq === manifest.releaseSeq &&
    metadata.tag === manifest.tag &&
    metadata.commitSha === manifest.commitSha &&
    metadata.target === expectedTarget &&
    metadata.nodeVersion === manifest.nodeVersion
  );
}

export function readManifestAndSignatureFiles(
  manifestPath: string,
  signaturePath: string,
):
  | { readonly ok: true; readonly manifestBytes: Buffer; readonly signatureBytes: Buffer }
  | { readonly ok: false; readonly detail: string } {
  try {
    return {
      ok: true,
      manifestBytes: readFileSync(manifestPath),
      signatureBytes: readFileSync(signaturePath),
    };
  } catch (err: unknown) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

export async function extractArchiveIntoVersionDir(
  archivePath: string,
  versionDir: string,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly detail: string }> {
  const versionsRoot = dirname(versionDir);
  mkdirSync(versionsRoot, { recursive: true, mode: 0o755 });
  const rand = randomBytes(4).toString("hex");
  const tmpDir = join(versionsRoot, `.${basename(versionDir)}-${rand}.tmp`);
  const trashDir = join(versionsRoot, `.${basename(versionDir)}-trash-${rand}`);
  let movedOld = false;
  try {
    const extracted = await extractTarGzToEmptyDir(archivePath, tmpDir);
    if (!extracted.ok) {
      return { ok: false, detail: extracted.message };
    }
    const missing = findMissingManagedEntriesInVersionDir(tmpDir);
    if (missing.length > 0) {
      return {
        ok: false,
        detail: `extracted archive missing required entries: ${missing.join(", ")}`,
      };
    }
    if (existsSync(versionDir)) {
      renameSync(versionDir, trashDir);
      movedOld = true;
    }
    renameSync(tmpDir, versionDir);
    fsyncFileOrDir(versionsRoot, true);
    if (movedOld) {
      rmSync(trashDir, { recursive: true, force: true });
    }
    return { ok: true };
  } catch (err: unknown) {
    if (movedOld && !existsSync(versionDir) && existsSync(trashDir)) {
      renameSync(trashDir, versionDir);
    }
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}
