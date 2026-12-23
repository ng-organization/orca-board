import { chmod, mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { PathTrustPolicy } from "../scan/path-trust.ts";
import {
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

async function writeScript(name: string, mode: number, content = "#!/bin/sh\nexit 0\n"): Promise<string> {
  const filePath = join(tempDir, name);
  await writeFile(filePath, content, "utf8");
  await chmod(filePath, mode);
  return filePath;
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
  return res.ok ? "放行了" : res.reason;
}

/** 同一个文件分别当真 gh 和真 git 核对，两边必须同一个结论。 */
async function denyReasonsAsGhAndGit(path: string, trustPolicy?: PathTrustPolicy): Promise<readonly string[]> {
  const policy = trustPolicy !== undefined ? { trustPolicy } : {};
  return [
    deniedReason(await resolvePinnedTrustedGhPaths({ ORCA_BOARD_REAL_GH: path }, policy)),
    deniedReason(
      await resolvePinnedRealBinary({
        env: { ORCA_BOARD_REAL_GIT: path },
        envVar: "ORCA_BOARD_REAL_GIT",
        shimEnvVar: "ORCA_BOARD_GIT_SHIM",
        label: "真 git",
        selfPaths: [],
        wrapperMarkers: GIT_WRAPPER_MARKERS,
        ...policy,
      }),
    ),
  ];
}

it("ORCA_BOARD_REAL_GH 未设置、空字符串或纯空白时放行并返回空路径列表", async () => {
  expect(await resolvePinnedTrustedGhPaths({})).toEqual({ ok: true, paths: [] });
  expect(await resolvePinnedTrustedGhPaths({ ORCA_BOARD_REAL_GH: "" })).toEqual({ ok: true, paths: [] });
  expect(await resolvePinnedTrustedGhPaths({ ORCA_BOARD_REAL_GH: "   \t  " })).toEqual({ ok: true, paths: [] });
});

it("标准1：other 可写（0777 / 0757）在 GH 与 GIT 同一核对下均拒绝", async () => {
  for (const mode of [0o777, 0o757] as const) {
    const bin = await writeScript(`bin-${mode.toString(8)}`, mode);
    const owner = await fileOwner(bin);
    const policy = makePolicy({ currentUid: owner.uid, currentGid: owner.gid });
    for (const reason of await denyReasonsAsGhAndGit(bin, policy)) {
      expect(reason).toContain("other 写权限");
    }
  }
});

it("标准1：共享组或查不清组可写（0775）拒绝，独占组可写放行", async () => {
  const groupWritableGh = await writeScript("gh-0775", 0o775);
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
  const bin = await writeScript("bin-foreign", 0o755);
  const owner = await fileOwner(bin);
  const policy = makePolicy({
    currentUid: owner.uid === 0 ? 1 : owner.uid + 99,
    currentGid: owner.gid + 99,
  });
  for (const reason of await denyReasonsAsGhAndGit(bin, policy)) {
    expect(reason).toContain("属主不可信");
  }
});

it("标准3：相对路径、不存在、目录、不可执行、替身脚本与自引用被拒", async () => {
  const directory = join(tempDir, "gh-dir");
  await mkdir(directory);
  const selfFile = await writeScript("self-entry", 0o755);
  // 标记写成字面量：从业务代码里取，名单少一项也看不出来。
  const markedScripts = await Promise.all(
    ["check-outbound-github.ts", "check-outbound-github.mjs"].map((marker) =>
      writeScript(`marked-${marker}`, 0o755, `#!/bin/sh\nexec node ${marker} "$@"\n`),
    ),
  );
  for (const [candidate, reason] of [
    ["relative/gh", "必须是绝对路径"],
    ...[
      join(tempDir, "missing-gh"),
      directory,
      await writeScript("gh-0644", 0o644),
      ...markedScripts,
      selfFile,
    ].map((path) => [path, "无效、不可执行或指向替身自身"] as const),
  ] as const) {
    const res = await resolvePinnedTrustedGhPaths({ ORCA_BOARD_REAL_GH: candidate }, { selfPaths: [selfFile] });
    expect(deniedReason(res), `应拒绝：${candidate}`).toContain(reason);
  }
});

it("标准4：合法 0755 与软链放行；指向 0777 目标的软链被拒", async () => {
  const realGh = await writeScript("gh-ok", 0o755);
  const owner = await fileOwner(realGh);
  let groupCallbackCalls = 0;
  const policy = makePolicy({
    currentUid: owner.uid,
    currentGid: owner.gid,
    isExclusiveUserPrivateGroup: () => {
      groupCallbackCalls += 1;
      return false;
    },
    lookupGroupMembers: () => {
      groupCallbackCalls += 1;
      return { ok: true, groupName: "never", members: [] };
    },
  });

  const resolvedGh = await realpath(realGh);
  expect(
    await resolvePinnedTrustedGhPaths({ ORCA_BOARD_REAL_GH: realGh }, { trustPolicy: policy }),
  ).toEqual({
    ok: true,
    paths: resolvedGh === realGh ? [realGh] : [realGh, resolvedGh],
  });
  expect(groupCallbackCalls).toBe(0);

  const linkGh = join(tempDir, "gh-link");
  await symlink(realGh, linkGh);
  expect(
    await resolvePinnedTrustedGhPaths({ ORCA_BOARD_REAL_GH: linkGh }, { trustPolicy: policy }),
  ).toEqual({ ok: true, paths: [linkGh, resolvedGh] });

  const badTarget = await writeScript("gh-target-0777", 0o777);
  const badLink = join(tempDir, "gh-bad-link");
  await symlink(badTarget, badLink);
  const badLinkRes = await resolvePinnedTrustedGhPaths(
    { ORCA_BOARD_REAL_GH: badLink },
    { trustPolicy: policy },
  );
  expect(badLinkRes.ok).toBe(false);
  expect(deniedReason(badLinkRes)).toContain("other 写权限");
  expect(groupCallbackCalls).toBe(0);
});
