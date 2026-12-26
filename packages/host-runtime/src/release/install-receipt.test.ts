import { afterEach, expect, it, vi } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { resolveSystemHomeDir } from "../paths/data-locations.ts";
import { OwnerCopyCollisionError } from "../paths/owner-copy.ts";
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
  vi.unstubAllEnvs();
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

it("blocks writing install-receipt.json into owner default paths during isolated run", async () => {
  vi.stubEnv("ORCA_ISOLATED_RUN", "1");
  const ownerRoot = join(resolveSystemHomeDir(), ".local", "share", "orca-board");
  const receipt = {
    installMethod: "official-script" as const,
    version: "0.9.0",
    releaseSeq: 9,
    buildId: "build-9",
    installedAt: "2026-12-01T00:00:00.000Z",
  };
  await expect(writeInstallReceiptAtomic(ownerRoot, receipt)).rejects.toBeInstanceOf(OwnerCopyCollisionError);
});

it("reports missing and invalid receipt cleanly", async () => {
  const dir = makeTempDir();
  expect(await readInstallReceipt(dir)).toMatchObject({ ok: false, kind: "missing" });
  writeFileSync(resolveInstallReceiptPath(dir), '{"installMethod":"bogus"}\n', "utf8");
  expect(await readInstallReceipt(dir)).toMatchObject({ ok: false, kind: "invalid" });
});

it("detects external package managers from receipt, install root, launcher, and CLI entry paths", () => {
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

  expect(detectExternalPackageManager({
    execPath: "/opt/homebrew/bin/node",
    entryPath: "/Users/dev/orca-board/apps/cli/src/bin.ts",
    entryRealPath: "/Users/dev/orca-board/apps/cli/src/bin.ts",
    installRoot: "/home/user/.local/share/orca-board",
  })).toEqual({ external: false, kind: null, matchedPath: null, reason: null });
  expect(detectExternalPackageManager({ entryPath: "/opt/homebrew/bin/orca" })).toMatchObject({ external: true, kind: "homebrew" });
  expect(detectExternalPackageManager({ entryRealPath: "/opt/homebrew/Cellar/orca-board/0.9.0/libexec/bin.ts" })).toMatchObject({ external: true, kind: "homebrew" });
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

it("writes install-receipt.json with temp fsync, chmod, rename, and directory fsync in order", async () => {
  const dir = makeTempDir();
  const events: string[] = [];
  vi.resetModules();
  vi.doMock("node:fs", async (importOriginal) => {
    const real = await importOriginal<typeof import("node:fs")>();
    const trackedFds = new Map<number, "file" | "dir">();
    return {
      ...real,
      openSync: (...args: Parameters<typeof real.openSync>) => {
        const fd = real.openSync(...args);
        const target = String(args[0]);
        trackedFds.set(fd, target === dir ? "dir" : "file");
        events.push(target === dir ? "open:dir" : "open:tmp");
        return fd;
      },
      writeSync: (...args: Parameters<typeof real.writeSync>) => {
        events.push("write:tmp");
        return real.writeSync(...args);
      },
      fsyncSync: (fd: number) => {
        events.push(`fsync:${trackedFds.get(fd) ?? "other"}`);
        real.fsyncSync(fd);
      },
      closeSync: (fd: number) => {
        const kind = trackedFds.get(fd) ?? "other";
        trackedFds.delete(fd);
        events.push(`close:${kind}`);
        real.closeSync(fd);
      },
      chmodSync: (...args: Parameters<typeof real.chmodSync>) => {
        events.push("chmod:tmp");
        real.chmodSync(...args);
      },
      renameSync: (...args: Parameters<typeof real.renameSync>) => {
        events.push("rename");
        real.renameSync(...args);
      },
    };
  });
  try {
    const mod = await import("./install-receipt.ts");
    await mod.writeInstallReceiptAtomic(dir, {
      installMethod: "official-script",
      version: "0.9.0",
      releaseSeq: 9,
      buildId: "build-9",
      installedAt: "2026-12-01T00:00:00.000Z",
    });
    expect(events).toEqual([
      "open:tmp",
      "write:tmp",
      "fsync:file",
      "close:file",
      "chmod:tmp",
      "rename",
      "open:dir",
      "fsync:dir",
      "close:dir",
    ]);
  } finally {
    vi.doUnmock("node:fs");
    vi.resetModules();
  }
});
