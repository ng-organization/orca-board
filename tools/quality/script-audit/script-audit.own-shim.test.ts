import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  renderGhLauncherScript,
  renderGitLauncherScript,
  type LauncherRenderParams,
} from "../../guard/install-shims/shim-installer-render.ts";
import { computeSnapshotDigest } from "../../guard/install-shims/shim-integrity.ts";
import { runScriptAudit } from "../audit-scripts.ts";
import { day, linesAbout } from "./script-audit.acceptance-test-fixture.ts";

let root: string;
let homeDir: string;
let binDir: string;
let releaseDir: string;
let env: Readonly<Record<string, string>>;

async function writeText(filePath: string, content: string, mode = 0o644): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, content, { encoding: "utf8", mode });
}

async function createSnapshot(dir: string, version: string): Promise<string> {
  await writeText(join(dir, "check-git-push.mjs"), "export {};\n");
  await writeText(join(dir, "check-outbound-github.mjs"), "export {};\n");
  await writeText(join(dir, "git-push-hooks", "pre-push"), "#!/bin/bash\nexit 0\n", 0o755);
  await writeText(
    join(dir, "manifest.json"),
    `${JSON.stringify({ version, sourceCommit: null, nodeVersion: "22.0.0" }, null, 2)}\n`,
  );
  const digest = await computeSnapshotDigest(dir);
  if (!digest.ok) throw new Error(digest.reason);
  return digest.digest;
}

function buildParams(overrides: Partial<LauncherRenderParams> & { readonly digest: string; readonly version: string }): LauncherRenderParams {
  return {
    bashBin: "/bin/bash",
    nodeBin: "/usr/bin/node",
    realGit: "/usr/bin/git",
    realGh: "/usr/bin/gh",
    gitleaksBin: "/usr/local/bin/gitleaks",
    privateConfig: join(homeDir, "o'reilly", "gitleaks-private.toml"),
    gitShimPath: join(binDir, "git"),
    ghShimPath: join(binDir, "gh"),
    releaseDir,
    ...overrides,
  };
}

async function installSyntheticShims(version = "nogit-11112222"): Promise<LauncherRenderParams> {
  const digest = await createSnapshot(releaseDir, version);
  const params = buildParams({ version, digest });
  await writeText(params.gitShimPath, renderGitLauncherScript(params), 0o755);
  await writeText(params.ghShimPath, renderGhLauncherScript(params), 0o755);
  return params;
}

async function audit(weekly = false, now = day(0)) {
  return runScriptAudit({
    weekly,
    env,
    homeDir,
    now,
    lookupIssue: () => Promise.reject(new Error("替身检查不应查 GitHub")),
  });
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "orca-own-shim-unit-"));
  homeDir = join(root, "home");
  binDir = join(homeDir, ".local", "bin");
  releaseDir = join(root, "data", "orca-board-shims", "releases", "nogit-11112222");
  env = {
    HOME: homeDir,
    XDG_CONFIG_HOME: join(root, "xdg-config"),
    XDG_STATE_HOME: join(root, "xdg-state"),
  };
  await writeText(
    join(env["XDG_CONFIG_HOME"] ?? "", "orca-board", "script-audit.toml"),
    'directories = ["~/.local/bin"]\n',
  );
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("script-audit-own-shim 边界", () => {
  it("路径里带单引号的合法 git、gh 替身也能核对通过", async () => {
    await installSyntheticShims();
    const result = await audit();
    expect(result.exitCode).toBe(0);
    expect(linesAbout(result.output, ".local/bin/git")).toEqual([]);
    expect(linesAbout(result.output, ".local/bin/gh")).toEqual([]);
  });

  it("把真替身原样拷到别的文件名或别的目录，照列", async () => {
    const params = await installSyntheticShims();
    const gitContent = renderGitLauncherScript(params);
    await writeText(join(binDir, "git-copy.sh"), gitContent, 0o755);
    const otherBin = join(homeDir, "other-bin");
    await writeText(join(otherBin, "git"), gitContent, 0o755);
    await writeText(
      join(env["XDG_CONFIG_HOME"] ?? "", "orca-board", "script-audit.toml"),
      'directories = ["~/.local/bin", "~/other-bin"]\n',
    );
    const result = await audit();
    expect(linesAbout(result.output, ".local/bin/git-copy.sh")).toEqual([expect.stringContaining("没有记号")]);
    expect(linesAbout(result.output, "other-bin/git")).toEqual([expect.stringContaining("替身被改过")]);
    expect(linesAbout(result.output, ".local/bin/git：")).toEqual([]);
  });

  it("替换成 CRLF、末尾多空行、改环境变量名，都判「替身被改过」", async () => {
    const params = await installSyntheticShims();
    const origGit = renderGitLauncherScript(params);
    const origGh = renderGhLauncherScript(params);

    await writeText(params.gitShimPath, origGit.replaceAll("\n", "\r\n"), 0o755);
    expect(linesAbout((await audit()).output, ".local/bin/git")).toEqual([expect.stringContaining("替身被改过")]);

    await writeText(params.gitShimPath, `${origGit}\n`, 0o755);
    expect(linesAbout((await audit()).output, ".local/bin/git")).toEqual([expect.stringContaining("替身被改过")]);

    await writeText(params.ghShimPath, origGh.replace("ORCA_BOARD_SHIM_DIGEST=", "ORCA_BOARD_SHIM_DIGESX="), 0o755);
    expect(linesAbout((await audit()).output, ".local/bin/gh")).toEqual([expect.stringContaining("替身被改过")]);
  });

  it("manifest 版本与替身记录的版本不一致（即使摘要对上）也判「替身被改过」", async () => {
    await installSyntheticShims("nogit-11112222");
    const tamperedDigest = await createSnapshot(releaseDir, "nogit-99998888");
    const params = buildParams({ version: "nogit-11112222", digest: tamperedDigest });
    await writeText(params.ghShimPath, renderGhLauncherScript(params), 0o755);
    const result = await audit();
    expect(linesAbout(result.output, ".local/bin/gh")).toEqual([expect.stringContaining("替身被改过")]);
  });

  it("快照路径被换成软链接，判「替身被改过」", async () => {
    const linkDir = join(root, "data", "orca-board-shims", "releases", "nogit-symlink");
    const digest = await createSnapshot(releaseDir, "nogit-symlink");
    await symlink(releaseDir, linkDir);
    const params = buildParams({ version: "nogit-symlink", digest, releaseDir: linkDir });
    await writeText(params.gitShimPath, renderGitLauncherScript(params), 0o755);
    const result = await audit();
    expect(linesAbout(result.output, ".local/bin/git")).toEqual([expect.stringContaining("替身被改过")]);
  });

  it("每周摘要会把被改过的替身单列计数", async () => {
    const params = await installSyntheticShims();
    await chmod(params.ghShimPath, 0o755);
    await writeText(params.ghShimPath, `${renderGhLauncherScript(params)}\n`, 0o755);
    const result = await audit(true);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("替身被改过 1 个");
  });

  it("上次记录里存过旧版本替身，升完重装照样不列", async () => {
    const oldParams = await installSyntheticShims("nogit-11112222");
    await writeText(
      join(env["XDG_STATE_HOME"] ?? "", "orca-board", "script-audit-record.json"),
      JSON.stringify({
        version: 1,
        lastAudit: {
          at: day(0).toISOString(),
          scripts: {
            [oldParams.gitShimPath]: { lines: 10, sha256: "0".repeat(64) },
          },
        },
        noticeAt: null,
      }),
    );
    const newReleaseDir = join(root, "data", "orca-board-shims", "releases", "nogit-33334444");
    const newDigest = await createSnapshot(newReleaseDir, "nogit-33334444");
    const newParams = buildParams({ version: "nogit-33334444", digest: newDigest, releaseDir: newReleaseDir });
    await writeText(newParams.gitShimPath, renderGitLauncherScript(newParams), 0o755);
    const result = await audit(false, day(1));
    expect(result.exitCode).toBe(0);
    expect(linesAbout(result.output, ".local/bin/git")).toEqual([]);
  });
});
