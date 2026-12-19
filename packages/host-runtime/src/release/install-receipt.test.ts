import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  detectExternalPackageManager,
  readInstallReceipt,
  resolveInstallReceiptPath,
  writeInstallReceiptAtomic,
} from "./install-receipt.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "orca-receipt-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("writes and reads install-receipt.json atomically", async () => {
  const dir = makeTempDir();
  const receipt = {
    installMethod: "official-script" as const,
    version: "0.9.0",
    releaseSeq: 9,
    buildId: "build-9",
    installedAt: "2026-12-01T00:00:00.000Z",
  };
  const writtenPath = await writeInstallReceiptAtomic(dir, receipt);
  expect(writtenPath).toBe(resolveInstallReceiptPath(dir));
  const read = await readInstallReceipt(dir);
  expect(read).toEqual({ ok: true, path: writtenPath, receipt });
});

it("reports missing and invalid receipt cleanly", async () => {
  const dir = makeTempDir();
  expect(await readInstallReceipt(dir)).toMatchObject({ ok: false, kind: "missing" });
  writeFileSync(resolveInstallReceiptPath(dir), '{"installMethod":"bogus"}\n', "utf8");
  expect(await readInstallReceipt(dir)).toMatchObject({ ok: false, kind: "invalid" });
});

it("detects external package managers from receipt and known paths", () => {
  expect(
    detectExternalPackageManager({
      receipt: {
        installMethod: "external-pm",
        version: "0.9.0",
        releaseSeq: 9,
        buildId: "b",
        installedAt: "2026-12-01T00:00:00.000Z",
      },
      installRoot: "/tmp/custom",
    }),
  ).toMatchObject({ external: true, kind: "receipt" });

  expect(detectExternalPackageManager({ execPath: "/opt/homebrew/bin/node", installRoot: "/home/user/.local/share/orca-board" })).toEqual({
    external: false,
    kind: null,
    matchedPath: null,
    reason: null,
  });
  expect(detectExternalPackageManager({ launcherPath: "/opt/homebrew/bin/orca" })).toMatchObject({ external: true, kind: "homebrew" });
  expect(detectExternalPackageManager({ installRoot: "/usr/local/Cellar/orca-board/0.9.0" })).toMatchObject({ external: true, kind: "homebrew" });
  expect(detectExternalPackageManager({ installRoot: "/home/linuxbrew/.linuxbrew/Cellar/orca-board/0.9.0" })).toMatchObject({ external: true, kind: "homebrew" });
  expect(detectExternalPackageManager({ installRoot: "/nix/store/abc-orca-board" })).toMatchObject({ external: true, kind: "nix" });
  expect(detectExternalPackageManager({ launcherPath: "/usr/bin/orca" })).toMatchObject({ external: true, kind: "system" });
  expect(detectExternalPackageManager({ installRoot: "/usr/lib/orca-board" })).toMatchObject({ external: true, kind: "system" });
  expect(detectExternalPackageManager({ installRoot: "/home/user/.local/share/orca-board", execPath: "/home/user/.local/share/orca-board/current/bin/node" })).toEqual({
    external: false,
    kind: null,
    matchedPath: null,
    reason: null,
  });
});
