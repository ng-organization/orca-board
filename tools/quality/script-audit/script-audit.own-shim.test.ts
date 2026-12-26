import { chmod, mkdir, mkdtemp, open, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  computeLauncherSha256,
  renderGhLauncherScript as renderSharedGhLauncherScript,
  renderGitLauncherScript as renderSharedGitLauncherScript,
  resolveShimInstallRecordPath,
  writeShimInstallRecordAtomic,
  type GitLauncherFastPathPolicy,
  type ShimInstallRecord,
} from "@orca-board/host-runtime";
import {
  GIT_AI_ENV_WHITELIST,
  GIT_FAST_PATH_REV_PARSE_FLAGS,
  GIT_GLOBAL_BOOLEAN_FLAGS,
  GIT_GLOBAL_EQUALS_FLAGS,
  GIT_GLOBAL_EXIT_FLAGS,
  GIT_GLOBAL_VALUE_FLAGS,
  GIT_GUARD_DENIED_ENV_KEYS,
} from "@orca-board/outbound-args";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  renderGhLauncherScript,
  renderGitLauncherScript,
  type LauncherRenderParams,
} from "../../guard/install-shims/shim-installer-render.ts";
import { computeSnapshotDigest } from "../../guard/install-shims/shim-integrity.ts";
import { runScriptAudit } from "../audit-scripts.ts";
import { day, linesAbout, markedScript, script } from "./script-audit.acceptance-test-fixture.ts";

const IS_ROOT = typeof process.getuid === "function" && process.getuid() === 0;

const FAST_PATH_POLICY: GitLauncherFastPathPolicy = {
  deniedEnvKeys: GIT_GUARD_DENIED_ENV_KEYS,
  envWhitelist: GIT_AI_ENV_WHITELIST,
  globalValueFlags: GIT_GLOBAL_VALUE_FLAGS,
  globalExitFlags: GIT_GLOBAL_EXIT_FLAGS,
  globalBooleanFlags: GIT_GLOBAL_BOOLEAN_FLAGS,
  globalEqualsFlags: GIT_GLOBAL_EQUALS_FLAGS,
  revParseFlags: GIT_FAST_PATH_REV_PARSE_FLAGS,
};

let root: string;
let homeDir: string;
let binDir: string;
let shimsDir: string;
let releaseDir: string;
let nodeBin: string;
let env: Readonly<Record<string, string>>;

async function writeText(filePath: string, content: string, mode = 0o644): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, content, { encoding: "utf8", mode });
}

async function writeSparse(filePath: string, bytes: number): Promise<void> {
  const handle = await open(filePath, "w");
  try {
    await handle.truncate(bytes);
  } finally {
    await handle.close();
  }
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

function buildParams(
  overrides: Partial<LauncherRenderParams> & { readonly digest: string; readonly version: string },
): LauncherRenderParams {
  return {
    bashBin: "/bin/bash",
    nodeBin,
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

async function writeRecordFor(params: LauncherRenderParams, gitText: string, ghText: string): Promise<ShimInstallRecord> {
  const record: ShimInstallRecord = {
    version: 1,
    shims: {
      git: {
        path: params.gitShimPath,
        sha256: computeLauncherSha256(gitText),
        version: params.version,
        digest: params.digest,
      },
      gh: {
        path: params.ghShimPath,
        sha256: computeLauncherSha256(ghText),
        version: params.version,
        digest: params.digest,
      },
    },
  };
  await writeShimInstallRecordAtomic(shimsDir, record);
  return record;
}

async function installSyntheticShims(version = "nogit-11112222"): Promise<{
  readonly params: LauncherRenderParams;
  readonly gitText: string;
  readonly ghText: string;
  readonly record: ShimInstallRecord;
}> {
  const targetReleaseDir = join(shimsDir, "releases", version);
  const digest = await createSnapshot(targetReleaseDir, version);
  const params = buildParams({ version, digest, releaseDir: targetReleaseDir });
  const gitText = renderGitLauncherScript(params);
  const ghText = renderGhLauncherScript(params);
  await writeText(nodeBin, "#!/bin/sh\necho v22.0.0\n", 0o755);
  await writeText(params.gitShimPath, gitText, 0o755);
  await writeText(params.ghShimPath, ghText, 0o755);
  const record = await writeRecordFor(params, gitText, ghText);
  return { params, gitText, ghText, record };
}

async function audit(options?: {
  readonly weekly?: boolean;
  readonly now?: Date;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeLimitMs?: number;
}) {
  return runScriptAudit({
    weekly: options?.weekly ?? false,
    env: options?.env ?? env,
    homeDir,
    now: options?.now ?? day(0),
    lookupIssue: (issueNumber) => Promise.resolve({ kind: "open", title: `#${String(issueNumber)}` }),
    ...(options?.timeLimitMs !== undefined ? { timeLimitMs: options.timeLimitMs } : {}),
  });
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "orca-own-shim-unit-"));
  homeDir = join(root, "home");
  binDir = join(homeDir, ".local", "bin");
  shimsDir = join(root, "xdg-data", "orca-board-shims");
  releaseDir = join(shimsDir, "releases", "nogit-11112222");
  nodeBin = join(shimsDir, "runtime", "node");
  env = {
    HOME: homeDir,
    XDG_CONFIG_HOME: join(root, "xdg-config"),
    XDG_DATA_HOME: join(root, "xdg-data"),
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
  it("路径里带单引号的合法 git、gh 替身（含状态目录不同）也能核对通过", async () => {
    await installSyntheticShims();
    const otherStateEnv = { ...env, XDG_STATE_HOME: join(root, "other-state") };
    const result = await audit({ env: otherStateEnv });
    expect(result.exitCode).toBe(0);
    expect(linesAbout(result.output, ".local/bin/git")).toEqual([]);
    expect(linesAbout(result.output, ".local/bin/gh")).toEqual([]);
  });

  it("英文头替身（orca setup / upgrade 渲染）与安装记录匹配时核对通过", async () => {
    const version = "nogit-aaaa2222";
    const targetReleaseDir = join(shimsDir, "releases", version);
    const digest = await createSnapshot(targetReleaseDir, version);
    const params = buildParams({ version, digest, releaseDir: targetReleaseDir });
    const gitText = renderSharedGitLauncherScript(params, FAST_PATH_POLICY);
    const ghText = renderSharedGhLauncherScript(params);
    await writeText(params.gitShimPath, gitText, 0o755);
    await writeText(params.ghShimPath, ghText, 0o755);
    await writeRecordFor(params, gitText, ghText);

    const result = await audit();
    expect(result.exitCode).toBe(0);
    expect(linesAbout(result.output, ".local/bin/git")).toEqual([]);
    expect(linesAbout(result.output, ".local/bin/gh")).toEqual([]);
  });

  it("安装记录缺失、损坏、过大或变成软链接时，一律照列「替身被改过」", async () => {
    await installSyntheticShims();
    const recordPath = resolveShimInstallRecordPath(shimsDir);

    await rm(recordPath);
    const missing = await audit();
    expect(linesAbout(missing.output, ".local/bin/git")).toEqual([expect.stringContaining("替身被改过")]);
    expect(linesAbout(missing.output, ".local/bin/gh")).toEqual([expect.stringContaining("替身被改过")]);

    await writeText(recordPath, "{broken");
    const invalid = await audit();
    expect(linesAbout(invalid.output, ".local/bin/git")).toEqual([expect.stringContaining("替身被改过")]);
    expect(linesAbout(invalid.output, ".local/bin/gh")).toEqual([expect.stringContaining("替身被改过")]);

    await writeText(recordPath, "x".repeat(20 * 1024));
    const oversized = await audit();
    expect(linesAbout(oversized.output, ".local/bin/git")).toEqual([expect.stringContaining("替身被改过")]);

    const realRecord = join(root, "outside-record.json");
    await writeText(realRecord, "{}");
    await rm(recordPath);
    await symlink(realRecord, recordPath);
    const linked = await audit();
    expect(linesAbout(linked.output, ".local/bin/git")).toEqual([expect.stringContaining("替身被改过")]);
  });

  it("把真替身原样拷到别的文件名或别的目录，照列", async () => {
    const { gitText } = await installSyntheticShims();
    await writeText(join(binDir, "git-copy.sh"), gitText, 0o755);
    const otherBin = join(homeDir, "other-bin");
    await writeText(join(otherBin, "git"), gitText, 0o755);
    await writeText(
      join(env["XDG_CONFIG_HOME"] ?? "", "orca-board", "script-audit.toml"),
      'directories = ["~/.local/bin", "~/other-bin"]\n',
    );
    const result = await audit();
    expect(linesAbout(result.output, ".local/bin/git-copy.sh")).toEqual([expect.stringContaining("没有记号")]);
    expect(linesAbout(result.output, "other-bin/git")).toEqual([expect.stringContaining("替身被改过")]);
    expect(linesAbout(result.output, ".local/bin/git：")).toEqual([]);
  });

  it("替换成 CRLF、末尾多空行、改环境变量名，或篡改安装记录的摘要/版本，都判「替身被改过」", async () => {
    const { params, gitText, ghText, record } = await installSyntheticShims();

    await writeText(params.gitShimPath, gitText.replaceAll("\n", "\r\n"), 0o755);
    expect(linesAbout((await audit()).output, ".local/bin/git")).toEqual([expect.stringContaining("替身被改过")]);

    await writeText(params.gitShimPath, `${gitText}\n`, 0o755);
    expect(linesAbout((await audit()).output, ".local/bin/git")).toEqual([expect.stringContaining("替身被改过")]);

    await writeText(params.gitShimPath, gitText, 0o755);
    await writeText(params.ghShimPath, ghText.replace("ORCA_BOARD_SHIM_DIGEST=", "ORCA_BOARD_SHIM_DIGESX="), 0o755);
    expect(linesAbout((await audit()).output, ".local/bin/gh")).toEqual([expect.stringContaining("替身被改过")]);

    await writeText(params.ghShimPath, ghText, 0o755);
    await writeShimInstallRecordAtomic(shimsDir, {
      version: 1,
      shims: {
        git: { ...record.shims.git, sha256: "0".repeat(64) },
        gh: { ...record.shims.gh, digest: "0".repeat(64) },
      },
    });
    const badRecord = await audit();
    expect(linesAbout(badRecord.output, ".local/bin/git")).toEqual([expect.stringContaining("替身被改过")]);
    expect(linesAbout(badRecord.output, ".local/bin/gh")).toEqual([expect.stringContaining("替身被改过")]);
  });

  it("manifest 版本不一致或格式损坏时判「替身被改过」，且报错不带问号乱码", async () => {
    const { gitText } = await installSyntheticShims("nogit-11112222");
    const tamperedDigest = await createSnapshot(releaseDir, "nogit-99998888");
    const mismatched = buildParams({ version: "nogit-11112222", digest: tamperedDigest });
    const nextGhText = renderGhLauncherScript(mismatched);
    await writeText(mismatched.ghShimPath, nextGhText, 0o755);
    await writeRecordFor(mismatched, gitText, nextGhText);
    const mismatchResult = await audit();
    expect(linesAbout(mismatchResult.output, ".local/bin/gh")).toEqual([expect.stringContaining("替身被改过")]);

    await writeText(join(releaseDir, "manifest.json"), "{not-json");
    const brokenManifest = await audit();
    const gitLines = linesAbout(brokenManifest.output, ".local/bin/git");
    expect(gitLines).toEqual([expect.stringContaining("替身被改过")]);
    expect(gitLines[0]).not.toContain("?");
  });

  it("快照路径被换成软链接，判「替身被改过」", async () => {
    const version = "nogit-symlink";
    const linkDir = join(shimsDir, "releases", version);
    const digest = await createSnapshot(releaseDir, version);
    await symlink(releaseDir, linkDir);
    const params = buildParams({ version, digest, releaseDir: linkDir });
    const gitText = renderGitLauncherScript(params);
    const ghText = renderGhLauncherScript(params);
    await writeText(params.gitShimPath, gitText, 0o755);
    await writeText(params.ghShimPath, ghText, 0o755);
    await writeRecordFor(params, gitText, ghText);
    const result = await audit();
    expect(linesAbout(result.output, ".local/bin/git")).toEqual([expect.stringContaining("替身被改过")]);
  });

  // 64 GB 稀疏文件几秒读不完：真去读了，时限内就查不完。
  it("假 git 替身指向含 64 GB 稀疏文件的目录时直接拦下，不去读那个目录", async () => {
    await installSyntheticShims();
    const bigDir = join(root, "big-dir");
    await mkdir(bigDir, { recursive: true });
    await createSnapshot(bigDir, "fake-big");
    await writeSparse(join(bigDir, "huge.bin"), 64 * 1024 ** 3);

    const otherBin = join(homeDir, "other-bin");
    const forgedParams = buildParams({
      version: "fake-big",
      digest: "f".repeat(64),
      gitShimPath: join(otherBin, "git"),
      releaseDir: bigDir,
    });
    await writeText(forgedParams.gitShimPath, renderGitLauncherScript(forgedParams), 0o755);
    await writeText(
      join(env["XDG_CONFIG_HOME"] ?? "", "orca-board", "script-audit.toml"),
      'directories = ["~/other-bin"]\n',
    );
    const result = await audit({ weekly: true, timeLimitMs: 3_000 });
    expect(result.timedOut).toBeUndefined();
    expect(result.output).toContain("替身被改过 1 个");
  });

  it("自家快照目录里被塞进大文件，按上限拦下，照列，提示为中文", async () => {
    await installSyntheticShims();
    await writeSparse(join(releaseDir, "huge.bin"), 9 * 1024 * 1024);
    const gitLines = linesAbout((await audit()).output, ".local/bin/git");
    expect(gitLines).toEqual([expect.stringMatching(/替身被改过.*上限.*字节/u)]);
    expect(gitLines[0]).not.toMatch(/size >|bytes/u);
  });

  it("自家快照目录文件数超过 256 个或总大小超过 32 MB 时，按上限拦下且提示不含英文", async () => {
    await installSyntheticShims();
    const extraDir = join(releaseDir, "extra");
    await mkdir(extraDir, { recursive: true });
    const fileWrites: Promise<void>[] = [];
    for (let index = 0; index < 260; index += 1) {
      fileWrites.push(writeText(join(extraDir, `f-${String(index)}.txt`), "a"));
    }
    await Promise.all(fileWrites);
    const fileCountLines = linesAbout((await audit()).output, ".local/bin/git");
    expect(fileCountLines).toEqual([expect.stringMatching(/替身被改过.*文件数超过上限.*256/u)]);
    expect(fileCountLines[0]).not.toContain("file count");

    await rm(extraDir, { recursive: true, force: true });
    await mkdir(extraDir, { recursive: true });
    const chunkWrites: Promise<void>[] = [];
    for (let index = 0; index < 5; index += 1) {
      chunkWrites.push(writeSparse(join(extraDir, `chunk-${String(index)}.bin`), 7 * 1024 * 1024));
    }
    await Promise.all(chunkWrites);
    const totalLines = linesAbout((await audit()).output, ".local/bin/git");
    expect(totalLines).toEqual([expect.stringMatching(/替身被改过.*总大小超过上限.*字节/u)]);
    expect(totalLines[0]).not.toMatch(/total size >|bytes/u);
  });

  it("安装记录改成指向另一份完好的快照，跟启动文件里写的对不上，照列", async () => {
    const { record } = await installSyntheticShims();
    const version = "nogit-55556666";
    const digest = await createSnapshot(join(shimsDir, "releases", version), version);
    await writeShimInstallRecordAtomic(shimsDir, {
      version: 1,
      shims: { ...record.shims, git: { ...record.shims.git, version, digest } },
    });
    const result = await audit();
    expect(linesAbout(result.output, ".local/bin/git")).toEqual([expect.stringContaining("替身被改过")]);
    expect(linesAbout(result.output, ".local/bin/gh")).toEqual([]);
  });

  it("超过 64 KB 且带有效记号的假替身（无论有没有安装记录）照列「替身被改过」", async () => {
    const { params, gitText } = await installSyntheticShims();
    const marker = `# ${["STOP", "GAP"].join("")}(#11)`;
    const [shebang = "", ...rest] = gitText.split("\n");
    const bloated = [shebang, marker, ...rest, `# ${"x".repeat(70_000)}`, ""].join("\n");
    await writeText(params.gitShimPath, bloated, 0o755);
    expect(linesAbout((await audit()).output, ".local/bin/git")).toEqual([
      expect.stringMatching(/替身被改过.*文件过大/u),
    ]);

    await rm(resolveShimInstallRecordPath(shimsDir));
    expect(linesAbout((await audit()).output, ".local/bin/git")).toEqual([expect.stringContaining("替身被改过")]);
  });

  it("快照 manifest.json 超过 256 KB 时按过大拦下并照列「替身被改过」", async () => {
    await installSyntheticShims();
    const manifestPath = join(releaseDir, "manifest.json");
    await writeText(manifestPath, JSON.stringify({ version: "nogit-12345678", pad: "x".repeat(270_000) }));
    const gitLines = linesAbout((await audit()).output, ".local/bin/git");
    expect(gitLines).toEqual([expect.stringMatching(/替身被改过.*快照清单过大/u)]);
  });

  it("自写 git/gh 包装脚本只含个别 ORCA_BOARD_* 变量时仍按普通脚本判断", async () => {
    const otherBin = join(homeDir, "other-bin");
    await writeText(
      join(otherBin, "gh"),
      markedScript(11, 'ORCA_BOARD_REAL_GH=/usr/bin/gh exec /usr/bin/gh "$@"'),
      0o755,
    );
    await writeText(
      join(otherBin, "git"),
      script('ORCA_BOARD_REAL_GIT=/usr/bin/git ORCA_BOARD_GITLEAKS_BIN=/usr/bin/gitleaks exec /usr/bin/git "$@"'),
      0o755,
    );
    await writeText(
      join(env["XDG_CONFIG_HOME"] ?? "", "orca-board", "script-audit.toml"),
      'directories = ["~/other-bin"]\n',
    );
    const result = await audit();
    expect(linesAbout(result.output, "other-bin/gh")).toEqual([]);
    expect(linesAbout(result.output, "other-bin/git")).toEqual([expect.stringContaining("没有记号")]);
  });

  it("每周摘要会把被改过的替身单列计数", async () => {
    const { params, ghText } = await installSyntheticShims();
    await writeText(params.ghShimPath, `${ghText}\n`, 0o755);
    const result = await audit({ weekly: true });
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("替身被改过 1 个");
  });

  it("上次记录里存过旧版本替身，升完重装照样不列", async () => {
    const { params: oldParams } = await installSyntheticShims("nogit-11112222");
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
    await installSyntheticShims("nogit-33334444");
    const result = await audit({ now: day(1) });
    expect(result.exitCode).toBe(0);
    expect(linesAbout(result.output, ".local/bin/git")).toEqual([]);
  });

  it("登记路径第一行 #! 被改坏或整份不是脚本，仍按记录核对并照列「替身被改过」；未登记路径照原规矩不列", async () => {
    const { params, gitText } = await installSyntheticShims();
    const otherBin = join(homeDir, "other-bin");
    const unrecordedGit = join(otherBin, "git");
    const unrecordedNote = join(binDir, "notes");
    await writeText(unrecordedGit, "X!/bin/bash\necho not a script\n", 0o755);
    await writeText(unrecordedNote, "hello plain text\n", 0o644);
    await writeText(
      join(env["XDG_CONFIG_HOME"] ?? "", "orca-board", "script-audit.toml"),
      'directories = ["~/.local/bin", "~/other-bin"]\n',
    );

    await writeText(params.gitShimPath, `X${gitText.slice(1)}`, 0o755);
    const corruptedShebang = await audit();
    expect(corruptedShebang.exitCode).toBe(0);
    expect(linesAbout(corruptedShebang.output, ".local/bin/git")).toEqual([expect.stringContaining("替身被改过")]);
    expect(linesAbout(corruptedShebang.output, ".local/bin/gh")).toEqual([]);
    expect(linesAbout(corruptedShebang.output, "other-bin/git")).toEqual([]);
    expect(linesAbout(corruptedShebang.output, ".local/bin/notes")).toEqual([]);

    await writeText(params.ghShimPath, "just plain text\n", 0o755);
    const plainGh = await audit();
    expect(plainGh.exitCode).toBe(0);
    expect(linesAbout(plainGh.output, ".local/bin/gh")).toEqual([expect.stringContaining("替身被改过")]);

    const linkBin = join(homeDir, "bin-link");
    await symlink(binDir, linkBin);
    await writeText(
      join(env["XDG_CONFIG_HOME"] ?? "", "orca-board", "script-audit.toml"),
      'directories = ["~/bin-link"]\n',
    );
    const viaSymlink = await audit();
    expect(viaSymlink.exitCode).toBe(0);
    expect(linesAbout(viaSymlink.output, "bin-link/git")).toEqual([expect.stringContaining("替身被改过")]);
    expect(linesAbout(viaSymlink.output, "bin-link/gh")).toEqual([expect.stringContaining("替身被改过")]);
  });

  it("读记录、读登记路径、读快照出任何错（非到点取消），只算对应替身「替身被改过」，别的脚本照查", async () => {
    const { record } = await installSyntheticShims();
    const ownTool = join(binDir, "own-tool.sh");
    await writeText(ownTool, script("echo own"), 0o755);

    // 1. 登记路径的父目录变成普通文件（ENOTDIR）、绕圈软链接（ELOOP）
    const brokenFile = join(root, "broken-file");
    await writeText(brokenFile, "x");
    await writeShimInstallRecordAtomic(shimsDir, {
      version: 1,
      shims: { ...record.shims, git: { ...record.shims.git, path: join(brokenFile, "git") } },
    });
    const enotdirRes = await audit();
    expect(enotdirRes.exitCode).toBe(0);
    expect(linesAbout(enotdirRes.output, ".local/bin/git")).toEqual([expect.stringContaining("替身被改过")]);
    expect(linesAbout(enotdirRes.output, ".local/bin/gh")).toEqual([]);
    expect(linesAbout(enotdirRes.output, "own-tool.sh")).toEqual([expect.stringContaining("没有记号")]);

    const loopPath = join(root, "loop-dir");
    await symlink(loopPath, loopPath);
    await writeShimInstallRecordAtomic(shimsDir, {
      version: 1,
      shims: { ...record.shims, git: { ...record.shims.git, path: join(loopPath, "git") } },
    });
    const eloopRes = await audit();
    expect(eloopRes.exitCode).toBe(0);
    expect(linesAbout(eloopRes.output, ".local/bin/git")).toEqual([expect.stringContaining("替身被改过")]);
    expect(linesAbout(eloopRes.output, ".local/bin/gh")).toEqual([]);
    expect(linesAbout(eloopRes.output, "own-tool.sh")).toEqual([expect.stringContaining("没有记号")]);

    // 2. 快照 manifest.json 变成目录（EISDIR）
    await writeShimInstallRecordAtomic(shimsDir, record);
    const manifestPath = join(releaseDir, "manifest.json");
    const originalManifest = await readFile(manifestPath, "utf8");
    await rm(manifestPath);
    await mkdir(manifestPath);
    const manifestDirRes = await audit();
    expect(manifestDirRes.exitCode).toBe(0);
    expect(linesAbout(manifestDirRes.output, ".local/bin/git")).toEqual([expect.stringContaining("替身被改过")]);
    expect(linesAbout(manifestDirRes.output, "own-tool.sh")).toEqual([expect.stringContaining("没有记号")]);
    await rm(manifestPath, { recursive: true });
    await writeText(manifestPath, originalManifest);
  });

  // test-guard-reason: root 下 chmod 0o000 对进程仍可读写，无法模拟无权限目录
  it.skipIf(IS_ROOT)("无权限（EACCES）读记录、登记路径父目录或快照目录时，只算对应替身「替身被改过」", async () => {
    const { record } = await installSyntheticShims();
    const ownTool = join(binDir, "own-tool.sh");
    await writeText(ownTool, script("echo own"), 0o755);
    const noAccessDir = join(root, "no-access-dir");
    await mkdir(noAccessDir);
    await chmod(noAccessDir, 0o000);
    try {
      await writeShimInstallRecordAtomic(shimsDir, {
        version: 1,
        shims: { ...record.shims, git: { ...record.shims.git, path: join(noAccessDir, "git") } },
      });
      const eaccesPathRes = await audit();
      expect(eaccesPathRes.exitCode).toBe(0);
      expect(linesAbout(eaccesPathRes.output, ".local/bin/git")).toEqual([expect.stringContaining("替身被改过")]);
      expect(linesAbout(eaccesPathRes.output, ".local/bin/gh")).toEqual([]);
      expect(linesAbout(eaccesPathRes.output, "own-tool.sh")).toEqual([expect.stringContaining("没有记号")]);

      await writeShimInstallRecordAtomic(shimsDir, record);
      await chmod(releaseDir, 0o000);
      const eaccesSnapRes = await audit();
      expect(eaccesSnapRes.exitCode).toBe(0);
      expect(linesAbout(eaccesSnapRes.output, ".local/bin/git")).toEqual([expect.stringContaining("替身被改过")]);
      expect(linesAbout(eaccesSnapRes.output, "own-tool.sh")).toEqual([expect.stringContaining("没有记号")]);
      await chmod(releaseDir, 0o755);

      await chmod(shimsDir, 0o000);
      const eaccesRecRes = await audit();
      expect(eaccesRecRes.exitCode).toBe(0);
      expect(linesAbout(eaccesRecRes.output, ".local/bin/git")).toEqual([expect.stringContaining("替身被改过")]);
      expect(linesAbout(eaccesRecRes.output, "own-tool.sh")).toEqual([expect.stringContaining("没有记号")]);
    } finally {
      await chmod(shimsDir, 0o755);
      await chmod(releaseDir, 0o755);
      await chmod(noAccessDir, 0o755);
    }
  });
});
