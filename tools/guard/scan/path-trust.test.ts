import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { checkBinaryPathTrust, type PathTrustPolicy } from "./path-trust.ts";

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "orca-path-trust-"));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

async function writeScript(filePath: string, mode: number): Promise<{
  readonly uid: number;
  readonly gid: number;
}> {
  await writeFile(filePath, "#!/bin/sh\nexit 0\n", "utf8");
  await chmod(filePath, mode);
  const info = await stat(filePath);
  return { uid: info.uid, gid: info.gid };
}

it("不传 policy 时，0755、0777 与异属主 0775 不触发 loadPolicy", async () => {
  const okBin = join(tempDir, "bin-0755");
  const okOwner = await writeScript(okBin, 0o755);
  const worldBin = join(tempDir, "bin-0777");
  await writeScript(worldBin, 0o777);
  const groupBin = join(tempDir, "bin-0775");
  await writeScript(groupBin, 0o775);

  let loadCalls = 0;
  const loadPolicy = (): Promise<PathTrustPolicy> => {
    loadCalls += 1;
    return Promise.resolve({
      currentUid: okOwner.uid,
      currentGid: okOwner.gid,
      isExclusiveUserPrivateGroup: (): boolean => false,
    });
  };
  const sameIds = { currentUid: okOwner.uid, currentGid: okOwner.gid };
  const foreignIds = {
    currentUid: okOwner.uid === 0 ? 1 : okOwner.uid + 99,
    currentGid: okOwner.gid + 99,
  };

  expect(
    await checkBinaryPathTrust(okBin, { checkAncestors: false, loadPolicy, processIds: sameIds }),
  ).toBeNull();
  expect(
    await checkBinaryPathTrust(worldBin, { checkAncestors: false, loadPolicy, processIds: sameIds }),
  ).toMatch(/other 写权限/u);
  expect(
    await checkBinaryPathTrust(groupBin, { checkAncestors: false, loadPolicy, processIds: foreignIds }),
  ).toMatch(/属主不可信/u);
  expect(loadCalls).toBe(0);
});

it("不传 policy 时，属主合法的 0775 会调用一次 loadPolicy 并按其结果放行或拒绝", async () => {
  const groupBin = join(tempDir, "bin-0775");
  const owner = await writeScript(groupBin, 0o775);
  const sameIds = { currentUid: owner.uid, currentGid: owner.gid };

  let sharedLoads = 0;
  const sharedErr = await checkBinaryPathTrust(groupBin, {
    checkAncestors: false,
    processIds: sameIds,
    loadPolicy: () => {
      sharedLoads += 1;
      return Promise.resolve({
        currentUid: owner.uid,
        currentGid: owner.gid,
        isExclusiveUserPrivateGroup: (): boolean => false,
        lookupGroupMembers: () => ({
          ok: true,
          groupName: "shared-grp",
          members: [
            { name: "me", uid: owner.uid },
            { name: "other", uid: owner.uid + 1 },
          ],
        }),
      });
    },
  });
  expect(sharedLoads).toBe(1);
  expect(sharedErr).toContain("shared-grp");

  let exclusiveLoads = 0;
  const exclusiveErr = await checkBinaryPathTrust(groupBin, {
    checkAncestors: false,
    processIds: sameIds,
    loadPolicy: () => {
      exclusiveLoads += 1;
      return Promise.resolve({
        currentUid: owner.uid,
        currentGid: owner.gid,
        isExclusiveUserPrivateGroup: (): boolean => false,
        lookupGroupMembers: () => ({
          ok: true,
          groupName: "only-me",
          members: [
            { name: "root", uid: 0 },
            { name: "me", uid: owner.uid },
          ],
        }),
      });
    },
  });
  expect(exclusiveLoads).toBe(1);
  expect(exclusiveErr).toBeNull();
});

it("checkAncestors=true 时，多个 0775 层级复用同一次 loadPolicy 结果", async () => {
  const dir = join(tempDir, "nested-0775");
  await mkdir(dir);
  await chmod(dir, 0o775);
  const bin = join(dir, "tool");
  const owner = await writeScript(bin, 0o775);

  let loadCalls = 0;
  const err = await checkBinaryPathTrust(bin, {
    checkAncestors: true,
    processIds: { currentUid: owner.uid, currentGid: owner.gid },
    loadPolicy: () => {
      loadCalls += 1;
      return Promise.resolve({
        currentUid: owner.uid,
        currentGid: owner.gid,
        isExclusiveUserPrivateGroup: (): boolean => false,
        lookupGroupMembers: () => ({
          ok: true,
          groupName: "only-me",
          members: [
            { name: "root", uid: 0 },
            { name: "me", uid: owner.uid },
          ],
        }),
      });
    },
  });
  expect(loadCalls).toBe(1);
  // 外层系统临时目录可能为 1777（如 /tmp），这里只断言同一次校验内 loadPolicy 最多被调用一次，且不误报组权限问题。
  expect(err === null || /other 写权限|父目录/u.test(err)).toBe(true);
  expect(err ?? "").not.toMatch(/共享用户组|无法确认独占/u);
});
