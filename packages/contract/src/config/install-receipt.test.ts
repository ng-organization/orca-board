import { expect, it } from "vitest";
import { InstallReceiptSchema } from "./install-receipt.ts";

it("accepts receipt with the 5 core fields only", () => {
  const receipt = InstallReceiptSchema.parse({
    installMethod: "official-script",
    version: "0.9.0",
    releaseSeq: 9,
    buildId: "build-abc-123",
    installedAt: "2026-12-01T00:00:00.000Z",
  });
  expect(receipt.installMethod).toBe("official-script");
  expect(receipt.previousBackupPath).toBeUndefined();
});

it("accepts optional adopt backup fields and nullable releaseSeq for checkout", () => {
  const receipt = InstallReceiptSchema.parse({
    installMethod: "checkout",
    version: "checkout-1234abcd",
    releaseSeq: null,
    buildId: "build-checkout-1",
    installedAt: "2026-12-19T00:00:00.000Z",
    lastOfficialReleaseSeq: 9,
    previousVersion: "0.8.0",
    previousServiceBackup: "/state/adopt-backup/2026-12-19",
    previousBackupPath: "/data/backups/upgrade-before-adopt.sqlite",
    sourceRepo: "ng-organization/orca-board",
    launcherPath: "/home/dev/.local/bin/orca",
  });
  expect(receipt.releaseSeq).toBeNull();
  expect(receipt.lastOfficialReleaseSeq).toBe(9);
  expect(receipt.previousServiceBackup).toBe("/state/adopt-backup/2026-12-19");
});

it("rejects invalid installMethod or non-string version", () => {
  const parsed = InstallReceiptSchema.safeParse({
    installMethod: "bogus",
    version: 3,
    releaseSeq: 1,
    buildId: "b",
    installedAt: "not-a-date",
  });
  expect(parsed.success).toBe(false);
});
