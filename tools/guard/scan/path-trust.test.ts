import { chmod, mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createGuardTempDir, removeGuardTempDir } from "../../testing/real-program-guard/guard-workspace.ts";
import { checkBinaryPathTrust, type PathTrustPolicy } from "./path-trust.ts";

let tempDir: string;
let owner: { readonly currentUid: number; readonly currentGid: number };
let policyLoads: number;

beforeEach(async () => {
  tempDir = await createGuardTempDir("orca-path-trust-");
  const info = await stat(tempDir);
  owner = { currentUid: info.uid, currentGid: info.gid };
  policyLoads = 0;
});

afterEach(async () => {
  await removeGuardTempDir(tempDir);
});

async function writeTool(relPath: string, mode: number): Promise<string> {
  const path = join(tempDir, relPath);
  await writeFile(path, "#!/bin/sh\nexit 0\n", "utf8");
  await chmod(path, mode);
  return path;
}

/** 组里有 root、自己，再加 otherUids 里的账号。 */
function groupPolicy(groupName: string, otherUids: readonly number[] = []): () => Promise<PathTrustPolicy> {
  return () => {
    policyLoads += 1;
    return Promise.resolve({
      ...owner,
      isExclusiveUserPrivateGroup: () => false,
      lookupGroupMembers: () => ({
        ok: true,
        groupName,
        members: [0, owner.currentUid, ...otherUids].map((uid) => ({ name: `user-${String(uid)}`, uid })),
      }),
    });
  };
}

it("0755 放行、别人可写和属主是别的账号都拒绝，三种都不用读组员表", async () => {
  const loadPolicy = groupPolicy("unused");
  const check = (path: string, processIds = owner): Promise<string | null> =>
    checkBinaryPathTrust(path, { checkAncestors: false, loadPolicy, processIds });
  const foreign = { currentUid: owner.currentUid + 99, currentGid: owner.currentGid + 99 };

  expect(await check(await writeTool("ok", 0o755))).toBeNull();
  expect(await check(await writeTool("world", 0o777))).toMatch(/other 写权限/u);
  expect(await check(await writeTool("foreign", 0o775), foreign)).toMatch(/属主不可信/u);
  expect(policyLoads).toBe(0);
});

it("组可写时读一次组员表：组里有别的账号就拒绝并点名那个组，只有自己和 root 就放行", async () => {
  const path = await writeTool("group", 0o775);
  const check = (loadPolicy: () => Promise<PathTrustPolicy>): Promise<string | null> =>
    checkBinaryPathTrust(path, { checkAncestors: false, processIds: owner, loadPolicy });

  expect(await check(groupPolicy("shared-grp", [owner.currentUid + 1]))).toContain("shared-grp");
  expect(policyLoads).toBe(1);
  expect(await check(groupPolicy("only-me"))).toBeNull();
  expect(policyLoads).toBe(2);
});

it("连上级目录一起核对时，多层 0775 只读一次组员表", async () => {
  const dir = join(tempDir, "nested");
  await mkdir(dir);
  await chmod(dir, 0o775);
  const err = await checkBinaryPathTrust(await writeTool("nested/tool", 0o775), {
    checkAncestors: true,
    processIds: owner,
    loadPolicy: groupPolicy("only-me"),
  });
  expect(policyLoads).toBe(1);
  // 外层系统临时目录可能是 1777，只要求不误报组权限。
  expect(err ?? "other 写权限").toMatch(/other 写权限|父目录/u);
  expect(err ?? "").not.toMatch(/共享用户组|无法确认独占/u);
});
