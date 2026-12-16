import { createHash } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { RELEASE_TARGETS } from "@orca-board/contract";
import { afterAll, expect, it } from "vitest";
import {
  buildPackedReleaseFixture,
  type BuildPackedReleaseFixtureOptions,
  type PackedReleaseFixture,
} from "../packaging/release-fixture.e2e-helper.ts";
import { snapshotStrictTarGz } from "../packaging/tar-fs.ts";
import {
  RELEASE_THIRD_PARTY_NOTICES_FILENAME,
  THIRD_PARTY_NOTICES_REPO_PATH,
  checkBundledBoardPackages,
  collectBundledBoardPackages,
} from "./third-party-notices.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const E2E_PASSPHRASE = "ephemeral-notices-e2e-passphrase-2026";
const fixtureDirs: string[] = [];

let sharedBundledPackagesPromise: Promise<readonly string[]> | undefined;
let sharedPackedFixturePromise: Promise<PackedReleaseFixture> | undefined;

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function getSharedBundledPackages(): Promise<readonly string[]> {
  sharedBundledPackagesPromise ??= collectBundledBoardPackages(REPO_ROOT);
  return sharedBundledPackagesPromise;
}

function getSharedPackedFixture(): Promise<PackedReleaseFixture> {
  const options: BuildPackedReleaseFixtureOptions = {
    repoRoot: REPO_ROOT,
    passphrase: E2E_PASSPHRASE,
    tempDirs: fixtureDirs,
    skipSmokeTest: true,
  };
  sharedPackedFixturePromise ??= buildPackedReleaseFixture(options);
  return sharedPackedFixturePromise;
}

async function readRepoThirdPartyNoticesText(): Promise<string> {
  return readFile(join(REPO_ROOT, THIRD_PARTY_NOTICES_REPO_PATH), "utf8");
}

afterAll(async () => {
  while (fixtureDirs.length > 0) {
    const dir = fixtureDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

it("records every third-party npm package bundled into the board build in docs/reference/third-party-notices.md", async () => {
  expect(THIRD_PARTY_NOTICES_REPO_PATH).toBe("docs/reference/third-party-notices.md");
  expect(RELEASE_THIRD_PARTY_NOTICES_FILENAME).toBe("THIRD_PARTY_NOTICES.md");

  const [noticesMarkdown, bundledPackages] = await Promise.all([
    readRepoThirdPartyNoticesText(),
    getSharedBundledPackages(),
  ]);

  expect(noticesMarkdown.trim().length).toBeGreaterThan(0);
  expect(bundledPackages.length).toBeGreaterThan(0);
  expect(bundledPackages).toContain("react");
  expect(bundledPackages).toContain("react-dom");
  expect(bundledPackages.filter((pkg) => pkg.startsWith("@orca-board/"))).toEqual([]);
  expect([...new Set(bundledPackages)].sort(compareCodeUnits)).toEqual(bundledPackages);

  expect(
    checkBundledBoardPackages({
      noticesMarkdown,
      bundledPackages,
    }),
  ).toEqual({
    ok: true,
    missingPackages: [],
  });
});

it("reports missing packages when a bundled dependency is omitted from third-party notices", async () => {
  const [noticesMarkdown, bundledPackages] = await Promise.all([
    readRepoThirdPartyNoticesText(),
    getSharedBundledPackages(),
  ]);

  const noticesWithoutReact = noticesMarkdown
    .split("\n")
    .filter((line) => !/react/iu.test(line))
    .join("\n");

  const missingReactResult = checkBundledBoardPackages({
    noticesMarkdown: noticesWithoutReact,
    bundledPackages,
  });
  expect(missingReactResult.ok).toBe(false);
  expect(missingReactResult.missingPackages).toContain("react");

  const unregisteredPackage = "unregistered-example-pkg";
  expect(
    checkBundledBoardPackages({
      noticesMarkdown,
      bundledPackages: [...bundledPackages, unregisteredPackage],
    }),
  ).toEqual({
    ok: false,
    missingPackages: [unregisteredPackage],
  });
});

it("packs THIRD_PARTY_NOTICES.md matching docs/reference/third-party-notices.md at the top level of every release target archive", async () => {
  const [fx, noticesBytes] = await Promise.all([
    getSharedPackedFixture(),
    readFile(join(REPO_ROOT, THIRD_PARTY_NOTICES_REPO_PATH)),
  ]);

  expect(fx.packed.archivePaths).toHaveLength(RELEASE_TARGETS.length);

  const expectedSha256 = createHash("sha256").update(noticesBytes).digest("hex");
  const expectedNotice = {
    kind: "file",
    executable: false,
    size: noticesBytes.length,
    sha256: expectedSha256,
  };

  const results = await Promise.all(
    fx.packed.archivePaths.map(async (archivePath) => {
      const snapshot = await snapshotStrictTarGz(archivePath);
      return {
        archive: basename(archivePath),
        notice: snapshot.get(RELEASE_THIRD_PARTY_NOTICES_FILENAME),
      };
    }),
  );

  expect(results).toEqual(
    fx.packed.archivePaths.map((archivePath) => ({
      archive: basename(archivePath),
      notice: expectedNotice,
    })),
  );
});
