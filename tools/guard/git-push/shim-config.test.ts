import { chmod, mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { PathTrustPolicy } from "../install-shims/shim-probes.ts";
import {
  GH_WRAPPER_MARKERS,
  GIT_WRAPPER_MARKERS,
  resolvePinnedRealBinary,
  resolvePinnedTrustedGhPaths,
  type AbsolutePathResult,
  type TrustedGhPathsResult,
} from "./shim-config.ts";

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "orca-shim-config-"));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

async function writeScript(filePath: string, content: string, mode: number): Promise<void> {
  await writeFile(filePath, content, "utf8");
  await chmod(filePath, mode);
}

async function fileOwner(filePath: string): Promise<{ readonly uid: number; readonly gid: number }> {
  const info = await stat(filePath);
  return { uid: info.uid, gid: info.gid };
}

function makePolicy(params: {
  readonly currentUid: number;
  readonly currentGid: number;
  readonly isExclusiveUserPrivateGroup?: (gid: number) => boolean;
  readonly lookupGroupMembers?: PathTrustPolicy["lookupGroupMembers"];
}): PathTrustPolicy {
  return {
    currentUid: params.currentUid,
    currentGid: params.currentGid,
    isExclusiveUserPrivateGroup: params.isExclusiveUserPrivateGroup ?? ((): boolean => false),
    ...(params.lookupGroupMembers !== undefined ? { lookupGroupMembers: params.lookupGroupMembers } : {}),
  };
}

function deniedReason(res: TrustedGhPathsResult | AbsolutePathResult): string {
  return res.ok ? "" : res.reason;
}

it("ORCA_BOARD_REAL_GH 未设置、空字符串或纯空白时放行并返回空路径列表", async () => {
  expect(await resolvePinnedTrustedGhPaths({})).toEqual({ ok: true, paths: [] });
  expect(await resolvePinnedTrustedGhPaths({ ORCA_BOARD_REAL_GH: "" })).toEqual({ ok: true, paths: [] });
  expect(await resolvePinnedTrustedGhPaths({ ORCA_BOARD_REAL_GH: "   \t  " })).toEqual({ ok: true, paths: [] });
});

it("标准1：other 可写（0777 / 0757）在 GH 与 GIT 同一核对下均拒绝", async () => {
  for (const mode of [0o777, 0o757] as const) {
    const ghBin = join(tempDir, `gh-${mode.toString(8)}`);
    const gitBin = join(tempDir, `git-${mode.toString(8)}`);
    await writeScript(ghBin, "#!/bin/sh\nexit 0\n", mode);
    await writeScript(gitBin, "#!/bin/sh\nexit 0\n", mode);
    const owner = await fileOwner(ghBin);
    const policy = makePolicy({ currentUid: owner.uid, currentGid: owner.gid });

    const ghRes = await resolvePinnedTrustedGhPaths({ ORCA_BOARD_REAL_GH: ghBin }, { trustPolicy: policy });
    expect(ghRes.ok).toBe(false);
    expect(deniedReason(ghRes)).toMatch(/other 写权限|不可信/u);

    const gitRes = await resolvePinnedRealBinary({
      env: { ORCA_BOARD_REAL_GIT: gitBin },
      envVar: "ORCA_BOARD_REAL_GIT",
      shimEnvVar: "ORCA_BOARD_GIT_SHIM",
      label: "真 git",
      selfPaths: [],
      wrapperMarkers: GIT_WRAPPER_MARKERS,
      trustPolicy: policy,
    });
    expect(gitRes.ok).toBe(false);
    expect(deniedReason(gitRes)).toMatch(/other 写权限|不可信/u);
  }
});

it("标准1：共享组或查不清组可写（0775）拒绝，独占组可写放行", async () => {
  const groupWritableGh = join(tempDir, "gh-0775");
  await writeScript(groupWritableGh, "#!/bin/sh\nexit 0\n", 0o775);
  const owner = await fileOwner(groupWritableGh);

  const sharedPolicy = makePolicy({
    currentUid: owner.uid,
    currentGid: owner.gid,
    lookupGroupMembers: () => ({
      ok: true,
      groupName: "shared-grp",
      members: [
        { name: "me", uid: owner.uid },
        { name: "other", uid: owner.uid + 1 },
      ],
    }),
  });
  const sharedRes = await resolvePinnedTrustedGhPaths({ ORCA_BOARD_REAL_GH: groupWritableGh }, { trustPolicy: sharedPolicy });
  expect(sharedRes.ok).toBe(false);
  expect(deniedReason(sharedRes)).toContain("shared-grp");

  const unknownPolicy = makePolicy({
    currentUid: owner.uid,
    currentGid: owner.gid,
    lookupGroupMembers: () => ({ ok: false, reason: "查不清组成员" }),
  });
  const unknownRes = await resolvePinnedTrustedGhPaths({ ORCA_BOARD_REAL_GH: groupWritableGh }, { trustPolicy: unknownPolicy });
  expect(unknownRes.ok).toBe(false);
  expect(deniedReason(unknownRes)).toContain("无法确认独占");

  const linuxSharedRes = await resolvePinnedTrustedGhPaths(
    { ORCA_BOARD_REAL_GH: groupWritableGh },
    { trustPolicy: makePolicy({ currentUid: owner.uid, currentGid: owner.gid }) },
  );
  expect(linuxSharedRes.ok).toBe(false);
  expect(deniedReason(linuxSharedRes)).toContain("共享用户组写权限");

  const exclusivePolicy = makePolicy({
    currentUid: owner.uid,
    currentGid: owner.gid,
    lookupGroupMembers: () => ({
      ok: true,
      groupName: "only-me",
      members: [
        { name: "root", uid: 0 },
        { name: "me", uid: owner.uid },
      ],
    }),
  });
  const resolvedGroupWritable = await realpath(groupWritableGh);
  expect(
    await resolvePinnedTrustedGhPaths({ ORCA_BOARD_REAL_GH: groupWritableGh }, { trustPolicy: exclusivePolicy }),
  ).toEqual({
    ok: true,
    paths: resolvedGroupWritable === groupWritableGh ? [groupWritableGh] : [groupWritableGh, resolvedGroupWritable],
  });
});

it("标准2：属主既非 root 也非当前账号时，ORCA_BOARD_REAL_GH 与 ORCA_BOARD_REAL_GIT 同路拒绝", async () => {
  const ghBin = join(tempDir, "gh-foreign");
  const gitBin = join(tempDir, "git-foreign");
  await writeScript(ghBin, "#!/bin/sh\nexit 0\n", 0o755);
  await writeScript(gitBin, "#!/bin/sh\nexit 0\n", 0o755);
  const owner = await fileOwner(ghBin);
  const foreignUid = owner.uid === 0 ? 1 : owner.uid + 99;
  const policy = makePolicy({ currentUid: foreignUid, currentGid: owner.gid + 99 });

  const ghRes = await resolvePinnedTrustedGhPaths({ ORCA_BOARD_REAL_GH: ghBin }, { trustPolicy: policy });
  expect(ghRes.ok).toBe(false);
  expect(deniedReason(ghRes)).toContain("属主不可信");

  const gitRes = await resolvePinnedRealBinary({
    env: { ORCA_BOARD_REAL_GIT: gitBin },
    envVar: "ORCA_BOARD_REAL_GIT",
    shimEnvVar: "ORCA_BOARD_GIT_SHIM",
    label: "真 git",
    selfPaths: [],
    wrapperMarkers: GIT_WRAPPER_MARKERS,
    trustPolicy: policy,
  });
  expect(gitRes.ok).toBe(false);
  expect(deniedReason(gitRes)).toContain("属主不可信");
});

it("标准3：相对路径、不存在、目录、不可执行、替身脚本与自引用被拒", async () => {
  const dirAsGh = join(tempDir, "gh-dir");
  await mkdir(dirAsGh);
  const nonExec = join(tempDir, "gh-0644");
  await writeScript(nonExec, "#!/bin/sh\nexit 0\n", 0o644);
  const shimMarked = join(tempDir, "gh-shim");
  await writeScript(shimMarked, `#!/bin/sh\n# ${GH_WRAPPER_MARKERS[0] ?? "check-outbound-github.ts"}\n`, 0o755);
  const selfFile = join(tempDir, "check-outbound-github.ts");
  await writeScript(selfFile, "export const x = 1;\n", 0o755);

  for (const candidate of ["relative/gh", join(tempDir, "missing-gh"), dirAsGh, nonExec, shimMarked, selfFile]) {
    const res = await resolvePinnedTrustedGhPaths({ ORCA_BOARD_REAL_GH: candidate }, { selfPaths: [selfFile] });
    expect(res.ok, `应拒绝：${candidate}`).toBe(false);
  }
});

it("标准4：合法 0755 与软链放行且不触发组查询；指向 0777 目标的软链被拒", async () => {
  const realGh = join(tempDir, "gh-ok");
  await writeScript(realGh, "#!/bin/sh\nexit 0\n", 0o755);
  const owner = await fileOwner(realGh);
  let groupLookupCalls = 0;
  const countingPolicy = makePolicy({
    currentUid: owner.uid,
    currentGid: owner.gid,
    isExclusiveUserPrivateGroup: () => {
      groupLookupCalls += 1;
      return false;
    },
    lookupGroupMembers: () => {
      groupLookupCalls += 1;
      return { ok: true, groupName: "never", members: [] };
    },
  });

  const resolvedGh = await realpath(realGh);
  expect(
    await resolvePinnedTrustedGhPaths({ ORCA_BOARD_REAL_GH: realGh }, { trustPolicy: countingPolicy }),
  ).toEqual({
    ok: true,
    paths: resolvedGh === realGh ? [realGh] : [realGh, resolvedGh],
  });
  expect(groupLookupCalls).toBe(0);

  const linkGh = join(tempDir, "gh-link");
  await symlink(realGh, linkGh);
  expect(
    await resolvePinnedTrustedGhPaths({ ORCA_BOARD_REAL_GH: linkGh }, { trustPolicy: countingPolicy }),
  ).toEqual({ ok: true, paths: [linkGh, resolvedGh] });

  const badTarget = join(tempDir, "gh-target-0777");
  await writeScript(badTarget, "#!/bin/sh\nexit 0\n", 0o777);
  const badLink = join(tempDir, "gh-bad-link");
  await symlink(badTarget, badLink);
  const badLinkRes = await resolvePinnedTrustedGhPaths(
    { ORCA_BOARD_REAL_GH: badLink },
    { trustPolicy: countingPolicy },
  );
  expect(badLinkRes.ok).toBe(false);
  expect(deniedReason(badLinkRes)).toContain("other 写权限");
  expect(groupLookupCalls).toBe(0);
});
