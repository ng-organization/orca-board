import { createHash, verify } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  RELEASE_CHECKSUMS_FILENAME,
  RELEASE_MANIFEST_FILENAME,
  RELEASE_TARGETS,
  ReleaseManifestSchema,
  buildReleaseSigningPayload,
  formatReleaseArchiveFilename,
  formatReleaseChecksums,
  parseJson,
  resolveReleaseTarget,
  serializeReleaseManifest,
} from "@orca-board/contract";
import {
  encodeTarEndOfArchive,
  encodeTarEntryHeader,
  encodeTarPadding,
} from "@orca-board/host-runtime";
import { afterAll, afterEach, expect, it } from "vitest";
import { parseEd25519SpkiPublicKey } from "../signing/crypto.ts";
import { runReleaseSignDirectory } from "../signing/sign-ops.ts";
import {
  buildPackedReleaseFixture,
  clonePackedReleaseDir,
  type BuildPackedReleaseFixtureOptions,
  type PackedReleaseFixture,
} from "./release-fixture.e2e-helper.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const E2E_PASSPHRASE = "ephemeral-e2e-passphrase-2026";
const perTestDirs: string[] = [];
const fixtureDirs: string[] = [];

async function removeDirs(dirs: string[]): Promise<void> {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

afterEach(async () => {
  await removeDirs(perTestDirs);
});

afterAll(async () => {
  await removeDirs(fixtureDirs);
});

let sharedFixturePromise: Promise<PackedReleaseFixture> | undefined;

function getSharedPackedFixture(): Promise<PackedReleaseFixture> {
  const options: BuildPackedReleaseFixtureOptions = {
    repoRoot: REPO_ROOT,
    passphrase: E2E_PASSPHRASE,
    tempDirs: fixtureDirs,
  };
  sharedFixturePromise ??= buildPackedReleaseFixture(options);
  return sharedFixturePromise;
}

function appendFileToCanonicalTarGz(
  compressedBytes: Uint8Array,
  normalizedPath: string,
  content: Uint8Array,
): Buffer {
  const tarBytes = gunzipSync(compressedBytes);
  const endMarker = encodeTarEndOfArchive();
  if (tarBytes.length < endMarker.length) {
    throw new Error("Unexpected truncated tar archive in test fixture.");
  }
  const tailSlice = tarBytes.subarray(tarBytes.length - endMarker.length);
  if (tailSlice.some((byte) => byte !== 0)) {
    throw new Error("Expected canonical zero end-of-archive blocks in test fixture.");
  }
  const bodyWithoutTail = tarBytes.subarray(0, tarBytes.length - endMarker.length);
  const entryHeader = encodeTarEntryHeader({
    normalizedPath,
    kind: "file",
    size: content.length,
    mode: 0o644,
  });
  const tamperedTar = Buffer.concat([
    bodyWithoutTail,
    entryHeader,
    content,
    encodeTarPadding(content.length),
    endMarker,
  ]);
  return gzipSync(tamperedTar);
}

async function injectBackdoorIntoArchive(params: {
  readonly outDir: string;
  readonly filename: string;
}): Promise<void> {
  const archivePath = join(params.outDir, params.filename);
  const tamperedBytes = appendFileToCanonicalTarGz(
    await readFile(archivePath),
    "app/BACKDOOR.js",
    Buffer.from("evil();\n", "utf8"),
  );
  await writeFile(archivePath, tamperedBytes);

  const manifestPath = join(params.outDir, RELEASE_MANIFEST_FILENAME);
  const manifest = parseJson(await readFile(manifestPath, "utf8"), ReleaseManifestSchema);
  const updated = {
    ...manifest,
    artifacts: manifest.artifacts.map((a) =>
      a.filename === params.filename
        ? {
            ...a,
            sha256: createHash("sha256").update(tamperedBytes).digest("hex"),
            sizeBytes: tamperedBytes.length,
          }
        : a,
    ),
  };
  await writeFile(manifestPath, serializeReleaseManifest(updated), "utf8");
  await writeFile(
    join(params.outDir, RELEASE_CHECKSUMS_FILENAME),
    formatReleaseChecksums(updated),
    "utf8",
  );
}

// Packing and the pre-signing rebuild are separate tests so each stays inside the e2e timeout.
it("packages one archive per release target from clean git commit", async () => {
  const fx = await getSharedPackedFixture();
  expect(fx.packed.archivePaths).toHaveLength(RELEASE_TARGETS.length);
});

it("verifies the packed archives 1-to-1 against a clean rebuild before signing them", async () => {
  const fx = await getSharedPackedFixture();
  const workDir = await mkdtemp(join(tmpdir(), "orca-release-e2e-ok-"));
  perTestDirs.push(workDir);
  const outDir = await clonePackedReleaseDir(fx, join(workDir, "dist-release"));

  const signed = await runReleaseSignDirectory({
    repoRoot: REPO_ROOT,
    artifactsDir: outDir,
    privateKeyPath: fx.privPath,
    publicKeyPath: fx.pubPath,
    minPreviousSeq: 0,
    localNodeBin: fx.nodeShim,
    env: {},
    promptPassphrase: () => Promise.resolve(E2E_PASSPHRASE),
  });
  const pubKey = parseEd25519SpkiPublicKey(await readFile(fx.pubPath, "utf8"));
  const manifestText = await readFile(signed.manifestPath, "utf8");
  expect(
    verify(
      null,
      Buffer.from(buildReleaseSigningPayload(manifestText), "utf8"),
      pubKey.keyObject,
      Buffer.from(signed.signature.signatureBase64, "base64"),
    ),
  ).toBe(true);
});

it("rejects backdoored archives whose manifest/checksums were forged, before prompting passphrase", async () => {
  const fx = await getSharedPackedFixture();
  const workDir = await mkdtemp(join(tmpdir(), "orca-release-e2e-tamper-"));
  perTestDirs.push(workDir);
  const outDir = await clonePackedReleaseDir(fx, join(workDir, "dist-release"));

  const hostTarget = resolveReleaseTarget(process.platform, process.arch) ?? "linux-x64";
  const hostFilename = formatReleaseArchiveFilename("0.1.0", hostTarget);
  await injectBackdoorIntoArchive({ outDir, filename: hostFilename });

  let promptedAfterTamper = false;
  await expect(
    runReleaseSignDirectory({
      repoRoot: REPO_ROOT,
      artifactsDir: outDir,
      privateKeyPath: fx.privPath,
      publicKeyPath: fx.pubPath,
      minPreviousSeq: 0,
      localNodeBin: fx.nodeShim,
      env: {},
      promptPassphrase: () => {
        promptedAfterTamper = true;
        return Promise.resolve(E2E_PASSPHRASE);
      },
    }),
  ).rejects.toThrow("BACKDOOR.js");
  expect(promptedAfterTamper).toBe(false);
});
