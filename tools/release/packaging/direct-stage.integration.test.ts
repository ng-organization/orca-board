import { execFile } from "node:child_process";
import { chmod, copyFile, link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { InstalledReleaseMetadataSchema, RELEASE_METADATA_FILENAME, parseJson, resolveReleaseTarget } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import {
  linkOrCopyFileWithMode,
  normalizeDirectoryTreePermissions,
  stageReleaseTargetDir,
} from "./direct-stage.ts";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function errnoError(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

it("hard-links when preferHardlink is true and source mode already matches", async () => {
  const root = await makeTempDir("orca-direct-stage-hl-");
  const src = join(root, "src-node");
  const dest = join(root, "bin", "node");
  await writeFile(src, "node-binary-bytes", "utf8");
  await chmod(src, 0o755);
  const before = await lstat(src);

  const mode = await linkOrCopyFileWithMode({ srcPath: src, destPath: dest, mode: 0o755, preferHardlink: true });
  const [srcAfter, destAfter] = [await lstat(src), await lstat(dest)];

  expect(mode).toBe("hardlink");
  expect({ dev: destAfter.dev, ino: destAfter.ino, perm: destAfter.mode & 0o777 }).toEqual({
    dev: before.dev, ino: before.ino, perm: 0o755,
  });
  expect({ perm: srcAfter.mode & 0o777, mtimeMs: srcAfter.mtimeMs }).toEqual({
    perm: before.mode & 0o777, mtimeMs: before.mtimeMs,
  });
});

it.each(["EXDEV", "EPERM", "EACCES", "EMLINK", "ENOTSUP"])(
  "falls back to copyFile + chmod(0o755) when hard link fails with %s",
  async (code) => {
    const root = await makeTempDir(`orca-direct-stage-${code}-`);
    const src = join(root, "src-node");
    const dest = join(root, "bin", "node");
    await writeFile(src, "node-fallback-bytes", "utf8");
    await chmod(src, 0o755);

    const mode = await linkOrCopyFileWithMode({
      srcPath: src, destPath: dest, mode: 0o755, preferHardlink: true,
      deps: { linkFn: () => Promise.reject(errnoError(code, `simulated ${code}`)), copyFileFn: copyFile },
    });
    const [srcStat, destStat] = [await stat(src), await stat(dest)];

    expect(mode).toBe("copy");
    expect(destStat.ino).not.toBe(srcStat.ino);
    expect(destStat.mode & 0o777).toBe(0o755);
    expect(await readFile(dest, "utf8")).toBe("node-fallback-bytes");
    expect(await readdir(join(root, "bin"))).toEqual(["node"]);
  },
);

it("propagates non-fallback link errors without leaving temp files", async () => {
  const root = await makeTempDir("orca-direct-stage-err-");
  const src = join(root, "src-node");
  const dest = join(root, "bin", "node");
  await writeFile(src, "bytes", "utf8");
  await chmod(src, 0o755);

  await expect(
    linkOrCopyFileWithMode({
      srcPath: src, destPath: dest, mode: 0o755, preferHardlink: true,
      deps: { linkFn: () => Promise.reject(errnoError("EIO", "simulated disk io error")), copyFileFn: copyFile },
    }),
  ).rejects.toThrow("simulated disk io error");
  expect(await readdir(join(root, "bin"))).toEqual([]);
});

it("copies instead of mutating source permissions when source mode differs from target mode", async () => {
  const root = await makeTempDir("orca-direct-stage-mode-");
  const src = join(root, "src-node");
  const dest = join(root, "bin", "node");
  await writeFile(src, "bytes", "utf8");
  await chmod(src, 0o775);

  const mode = await linkOrCopyFileWithMode({
    srcPath: src, destPath: dest, mode: 0o755, preferHardlink: true,
    deps: { linkFn: link, copyFileFn: copyFile },
  });
  const [srcStat, destStat] = [await stat(src), await stat(dest)];

  expect(mode).toBe("copy");
  expect(srcStat.mode & 0o777).toBe(0o775);
  expect(destStat.mode & 0o777).toBe(0o755);
  expect(destStat.ino).not.toBe(srcStat.ino);
});

it("normalizes dirs to 0755, exec files to 0755, regular files to 0644, and skips symlinks", async () => {
  const root = await makeTempDir("orca-direct-stage-norm-");
  const sub = join(root, "sub");
  await mkdir(sub, { mode: 0o700 });
  await chmod(root, 0o700);
  await writeFile(join(sub, "plain.txt"), "hello", "utf8");
  await chmod(join(sub, "plain.txt"), 0o600);
  await writeFile(join(sub, "run.sh"), "#!/bin/sh\n", "utf8");
  await chmod(join(sub, "run.sh"), 0o711);
  await symlink("plain.txt", join(sub, "link.txt"));

  await normalizeDirectoryTreePermissions(root);

  expect((await lstat(root)).mode & 0o777).toBe(0o755);
  expect((await lstat(sub)).mode & 0o777).toBe(0o755);
  expect((await lstat(join(sub, "plain.txt"))).mode & 0o777).toBe(0o644);
  expect((await lstat(join(sub, "run.sh"))).mode & 0o777).toBe(0o755);
  expect((await lstat(join(sub, "link.txt"))).isSymbolicLink()).toBe(true);
});

it("assembles a direct-staged directory with hard-linked local node and rejects non-empty stageDir", async () => {
  const root = await makeTempDir("orca-direct-stage-dir-");
  const commitSha = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT })).stdout.trim();
  const [localNodeBin, pubKeyPath, stageDir] = [join(root, "local-node"), join(root, "pub.pem"), join(root, "stage")];
  await writeFile(localNodeBin, "#!/bin/sh\necho v26.13.1\n", "utf8");
  await chmod(localNodeBin, 0o755);
  await writeFile(pubKeyPath, "test-pub\n", "utf8");
  const target = resolveReleaseTarget(process.platform, process.arch) ?? "linux-x64";

  const result = await stageReleaseTargetDir({
    repoRoot: REPO_ROOT, version: "0.0.0", releaseSeq: 1, tag: "v0.0.0",
    commitSha, nodeVersion: "26.13.1", stageDir, publicKeyPath: pubKeyPath, target, localNodeBin,
    stageApp: async ({ stagingAppDir }) => {
      const dist = join(stagingAppDir, "apps", "board", "dist");
      await mkdir(join(dist, "assets"), { recursive: true });
      await chmod(dist, 0o700);
      await writeFile(join(dist, "index.html"), '<!doctype html><script src="/assets/a.js"></script>', "utf8");
      await writeFile(join(dist, "assets", "a.js"), "console.log('ok');\n", "utf8");
      await chmod(join(dist, "assets", "a.js"), 0o600);
    },
  });

  expect(result.nodeLinkMode).toBe("hardlink");
  const [srcStat, stagedNodeStat] = [await stat(localNodeBin), await stat(join(stageDir, "bin", "node"))];
  expect({ dev: stagedNodeStat.dev, ino: stagedNodeStat.ino }).toEqual({ dev: srcStat.dev, ino: srcStat.ino });
  expect((await lstat(join(stageDir, "bin", "orca"))).mode & 0o777).toBe(0o755);
  expect((await lstat(join(stageDir, "app", "apps", "board", "dist"))).mode & 0o777).toBe(0o755);
  expect((await lstat(join(stageDir, "app", "apps", "board", "dist", "assets", "a.js"))).mode & 0o777).toBe(0o644);
  const meta = parseJson(await readFile(join(stageDir, RELEASE_METADATA_FILENAME), "utf8"), InstalledReleaseMetadataSchema);
  expect(meta).toMatchObject({ version: "0.0.0", releaseSeq: 1, target, commitSha, buildId: result.buildId });

  const nonEmptyDir = join(root, "non-empty");
  await mkdir(nonEmptyDir, { recursive: true });
  await writeFile(join(nonEmptyDir, "keep.txt"), "x", "utf8");
  await expect(
    stageReleaseTargetDir({
      repoRoot: REPO_ROOT, version: "0.0.0", releaseSeq: 1, tag: "v0.0.0",
      commitSha, nodeVersion: "26.13.1", stageDir: nonEmptyDir, publicKeyPath: pubKeyPath, target, localNodeBin,
    }),
  ).rejects.toThrow("必须不存在或为空");

  const moved = join(root, "moved-stage");
  await rename(stageDir, moved);
  expect((await stat(join(moved, "bin", "node"))).ino).toBe(srcStat.ino);
});
