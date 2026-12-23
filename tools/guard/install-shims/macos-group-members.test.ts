import { chmod, mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  buildMacOsDirectorySnapshot,
  loadMacOsGroupMembersLookup,
  resolveMacOsGroupMembers,
  validateLocalOnlySearchPolicy,
  type GroupMember,
  type GroupMembersLookupResult,
  type MacOsDirectorySnapshot,
  type RunDsclJsonFn,
} from "./macos-group-members.ts";
import { checkBinaryPathTrust, evaluateStatTrust } from "./shim-probes.ts";

type RecordObj = Readonly<Record<string, readonly string[]>>;

function requireOkMembers(result: GroupMembersLookupResult): readonly GroupMember[] {
  if (!result.ok) throw new Error(`预期查清组成员，实际失败：${result.reason}`);
  return result.members;
}

function requireOkSnapshot(
  result: ReturnType<typeof buildMacOsDirectorySnapshot>,
): MacOsDirectorySnapshot {
  if (!result.ok) throw new Error(`预期构建目录快照成功，实际失败：${result.reason}`);
  return result.snapshot;
}

const LOCAL_SEARCH_JSON = JSON.stringify({
  "dsAttrTypeStandard:SearchPolicy": ["dsAttrTypeStandard:NSPSearchPath"],
  "dsAttrTypeStandard:SearchPath": ["/Local/Default"],
  "dsAttrTypeStandard:NSPSearchPath": ["/Local/Default"],
  "dsAttrTypeStandard:CSPSearchPath": ["/Local/Default"],
  "dsAttrTypeStandard:LSPSearchPath": ["/Local/Default"],
});

function record(name: string | readonly string[], attrs: Readonly<Record<string, string | readonly string[]>>): RecordObj {
  return Object.fromEntries(
    Object.entries({ RecordName: name, ...attrs }).map(([key, value]) => [`dsAttrTypeStandard:${key}`, typeof value === "string" ? [value] : value]),
  );
}

function user(name: string, uid: string, gid: string, uuid: string): RecordObj {
  return record(name, { UniqueID: uid, PrimaryGroupID: gid, GeneratedUID: uuid });
}

function group(name: string | readonly string[], gid: string, uuid: string, attrs: Readonly<Record<string, string | readonly string[]>> = {}): RecordObj {
  return record(name, { PrimaryGroupID: gid, GeneratedUID: uuid, ...attrs });
}

const SAMPLE_USERS: readonly RecordObj[] = [
  user("root", "0", "0", "UUUU-0000"),
  user("nobody", "-2", "-2", "UUUU-NOBODY"),
  user("alice", "501", "20", "UUUU-ALICE"),
  user("bob", "502", "20", "UUUU-BOB"),
];

const SAMPLE_GROUPS: readonly RecordObj[] = [
  group("wheel", "0", "GGGG-WHEEL", { GroupMembership: "root" }),
  group(["admin", "BUILTIN\\Administrators"], "80", "GGGG-ADMIN", { GroupMembership: ["root", "alice"], GroupMembers: ["uuuu-0000", "UUUU-ALICE"] }),
  group("staff", "20", "GGGG-STAFF", { GroupMembership: "root" }),
  group("outer-nested", "300", "GGGG-OUTER", { GroupMembership: "alice", NestedGroups: "GGGG-INNER" }),
  group("inner-nested", "301", "GGGG-INNER", { GroupMembers: "UUUU-BOB", NestedGroups: "GGGG-OUTER" }),
  group("everyone", "12", "GGGG-EVERYONE", { Comment: "Group membership calculated by system" }),
  group("nests-dynamic", "302", "GGGG-NESTS-DYN", { NestedGroups: "GGGG-EVERYONE" }),
  group("dangling-member", "303", "GGGG-DANGLING", { GroupMembership: "ghost-user" }),
  group("dangling-nested", "304", "GGGG-DANGLING-NEST", { NestedGroups: "GGGG-DOES-NOT-EXIST" }),
];

function isSnapshotOk(groups: readonly unknown[], users: readonly unknown[]): boolean {
  return buildMacOsDirectorySnapshot({ groupsJson: JSON.stringify(groups), usersJson: JSON.stringify(users) }).ok;
}

function makeFakeDsclJson(overrides?: Partial<Record<"search" | "groups" | "users", { exitCode: number; stdout: string; timedOut?: boolean }>>): RunDsclJsonFn {
  return (args) => {
    if (args.includes("SearchPolicy")) {
      return Promise.resolve({ stderr: "", ...(overrides?.search ?? { exitCode: 0, stdout: LOCAL_SEARCH_JSON }) });
    }
    if (args.includes("/Groups")) {
      return Promise.resolve({ stderr: "", ...(overrides?.groups ?? { exitCode: 0, stdout: JSON.stringify(SAMPLE_GROUPS) }) });
    }
    return Promise.resolve({ stderr: "", ...(overrides?.users ?? { exitCode: 0, stdout: JSON.stringify(SAMPLE_USERS) }) });
  };
}

it("macOS 目录解析：独占 admin 放行，PrimaryGroupID 共享组、循环嵌套组、动态组与悬空引用全部按规则判对", async () => {
  const lookup = await loadMacOsGroupMembersLookup(makeFakeDsclJson());
  expect(lookup(80)).toEqual({
    ok: true,
    groupName: "admin",
    members: [{ name: "root", uid: 0 }, { name: "alice", uid: 501 }],
  });
  expect(requireOkMembers(lookup(20)).map((m) => m.uid).sort((a, b) => a - b)).toEqual([0, 501, 502]);
  expect(requireOkMembers(lookup(300)).map((m) => m.uid).sort((a, b) => a - b)).toEqual([501, 502]);
  expect(lookup(12)).toMatchObject({ ok: false, groupName: "everyone" });
  expect(lookup(302)).toMatchObject({ ok: false, groupName: "nests-dynamic" });
  expect(lookup(303)).toMatchObject({ ok: false, groupName: "dangling-member" });
  expect(lookup(304)).toMatchObject({ ok: false, groupName: "dangling-nested" });
  expect(lookup(9999)).toMatchObject({ ok: false });

  const policy = { currentUid: 501, currentGid: 20, isExclusiveUserPrivateGroup: (): boolean => false, lookupGroupMembers: lookup };
  expect(evaluateStatTrust({ targetPath: "/opt/homebrew/bin", uid: 501, gid: 80, mode: 0o40775, kindLabel: "父目录", policy })).toBeNull();
  expect(evaluateStatTrust({ targetPath: "/opt/homebrew/bin", uid: 501, gid: 20, mode: 0o40775, kindLabel: "父目录", policy })).toContain("staff");
  expect(evaluateStatTrust({ targetPath: "/opt/homebrew/bin", uid: 501, gid: 300, mode: 0o40775, kindLabel: "父目录", policy })).toContain("outer-nested");
  expect(evaluateStatTrust({ targetPath: "/opt/homebrew/bin", uid: 501, gid: 12, mode: 0o40775, kindLabel: "父目录", policy })).toContain("everyone");
});

it("账号名、账号 UUID、组 UUID 重复一律拒，不让后一条静默覆盖前一条", () => {
  expect(isSnapshotOk(SAMPLE_GROUPS, SAMPLE_USERS)).toBe(true);
  expect(isSnapshotOk(SAMPLE_GROUPS, [...SAMPLE_USERS, user("bob", "501", "20", "UUUU-BOB-SHADOW")])).toBe(false);
  expect(isSnapshotOk(SAMPLE_GROUPS, [...SAMPLE_USERS, user("shadow", "501", "20", "UUUU-BOB")])).toBe(false);
  expect(isSnapshotOk([...SAMPLE_GROUPS, group("empty-shadow", "399", "GGGG-INNER")], SAMPLE_USERS)).toBe(false);
});

it("组号或账号号不是整数、账号列表是空的、JSON 坏了：都拒绝，不抛异常", () => {
  expect(isSnapshotOk(SAMPLE_GROUPS, [...SAMPLE_USERS, user("charlie", "503", "abc", "UUUU-CHARLIE")])).toBe(false);
  expect(isSnapshotOk(SAMPLE_GROUPS, [...SAMPLE_USERS, user("charlie", "5o3", "20", "UUUU-CHARLIE")])).toBe(false);
  expect(isSnapshotOk([...SAMPLE_GROUPS, record("badgrp", { PrimaryGroupID: "not-a-gid" })], SAMPLE_USERS)).toBe(false);
  expect(isSnapshotOk(SAMPLE_GROUPS, [])).toBe(false);
  expect(isSnapshotOk([{ k: [123] }], SAMPLE_USERS)).toBe(false);
  const good = JSON.stringify(SAMPLE_USERS);
  expect(buildMacOsDirectorySnapshot({ groupsJson: "{not-json", usersJson: good }).ok).toBe(false);
  expect(buildMacOsDirectorySnapshot({ groupsJson: JSON.stringify(SAMPLE_GROUPS), usersJson: "{not-json" }).ok).toBe(false);
});

const ME: GroupMember = { name: "alice", uid: 501 };
const ROOT: GroupMember = { name: "root", uid: 0 };
const OTHER: GroupMember = { name: "bob", uid: 502 };

function judgeGroupWritable(ownerUid: number, gid: number, lookup: GroupMembersLookupResult): string | null {
  return evaluateStatTrust({
    targetPath: "/opt/fake-brew/bin",
    uid: ownerUid,
    gid,
    mode: 0o40775,
    kindLabel: "父目录",
    policy: {
      currentUid: ME.uid,
      currentGid: 20,
      isExclusiveUserPrivateGroup: () => false,
      lookupGroupMembers: (asked) => (asked === gid ? lookup : { ok: false, reason: `没料到会查 gid=${String(asked)}` }),
    },
  });
}

it("组可写时按组成员判断，root:wheel 也不例外：只有 root 和自己才放行；有别人、查不清都拒绝，报错写明目录、组和是谁", () => {
  for (const [ownerUid, gid] of [[ME.uid, 4242], [ROOT.uid, 4242], [ROOT.uid, 0]] as const) {
    for (const members of [[ROOT, ME], [ROOT], [ME]]) {
      expect(judgeGroupWritable(ownerUid, gid, { ok: true, groupName: "grp", members })).toBeNull();
    }
    for (const members of [[ROOT, ME, OTHER], [ME, OTHER], [OTHER]]) {
      expect(judgeGroupWritable(ownerUid, gid, { ok: true, groupName: "grp", members })).toMatch(
        new RegExp(`/opt/fake-brew/bin.*grp\\(gid=${String(gid)}\\).*bob\\(uid=502\\)`, "u"),
      );
    }
    const named = judgeGroupWritable(ownerUid, gid, { ok: false, groupName: "nested", reason: "嵌套组解析不出来" });
    expect(named).toMatch(new RegExp(`/opt/fake-brew/bin.*nested\\(gid=${String(gid)}\\).*嵌套组解析不出来`, "u"));
    expect(judgeGroupWritable(ownerUid, gid, { ok: false, reason: "查询失败" })).toMatch(
      new RegExp(`/opt/fake-brew/bin.*gid=${String(gid)}.*查询失败`, "u"),
    );
  }
});

it("SearchPolicy/SearchPath 非本地、目录超时、重复 gid 与命令失败均按 fail-closed 拒绝", async () => {
  expect(validateLocalOnlySearchPolicy(LOCAL_SEARCH_JSON)).toBeNull();
  // 搜索策略为自动（NSPSearchPath）时，即使 CSPSearchPath 仅 /Local/Default，只要 SearchPath/NSPSearchPath 含网络节点也必须拒
  const autoNetworkJson = JSON.stringify({
    "dsAttrTypeStandard:SearchPolicy": ["dsAttrTypeStandard:NSPSearchPath"],
    "dsAttrTypeStandard:SearchPath": ["/Local/Default", "/Active Directory/CORP"],
    "dsAttrTypeStandard:NSPSearchPath": ["/Local/Default", "/Active Directory/CORP"],
    "dsAttrTypeStandard:CSPSearchPath": ["/Local/Default"],
  });
  expect(validateLocalOnlySearchPolicy(autoNetworkJson)).toContain("/Active Directory/CORP");
  expect(validateLocalOnlySearchPolicy(JSON.stringify({ "dsAttrTypeStandard:SearchPath": ["/Local/Default"] }))).toContain("SearchPolicy");

  const adLookup = await loadMacOsGroupMembersLookup(makeFakeDsclJson({ search: { exitCode: 0, stdout: autoNetworkJson } }));
  expect(adLookup(80)).toMatchObject({ ok: false });

  const timeoutLookup = await loadMacOsGroupMembersLookup(makeFakeDsclJson({ groups: { exitCode: 124, stdout: "", timedOut: true } }));
  expect(timeoutLookup(80)).toMatchObject({ ok: false });

  const failLookup = await loadMacOsGroupMembersLookup(makeFakeDsclJson({ groups: { exitCode: 1, stdout: "" } }));
  expect(failLookup(80)).toMatchObject({ ok: false });

  const dupGroupsJson = JSON.stringify([record("dup1", { PrimaryGroupID: "80" }), record("dup2", { PrimaryGroupID: "80" })]);
  const snapshot = requireOkSnapshot(buildMacOsDirectorySnapshot({ groupsJson: dupGroupsJson, usersJson: JSON.stringify(SAMPLE_USERS) }));
  expect(resolveMacOsGroupMembers(snapshot, 80)).toMatchObject({ ok: false, groupName: "dup1" });
});

it("符号链接目标在 0775 权限下按 lookupGroupMembers 判断独占放行、共享照拒（Linux CI 可覆现）", async () => {
  const root = await mkdtemp(join(tmpdir(), "orca-shim-probe-symlink-"));
  try {
    const cellarBin = join(root, "Cellar", "gh", "2.80.0", "bin");
    const brewBin = join(root, "bin");
    await mkdir(cellarBin, { recursive: true });
    await mkdir(brewBin, { recursive: true });
    const targetBin = join(cellarBin, "gh");
    await writeFile(targetBin, "#!/bin/sh\necho ok\n", "utf8");
    await chmod(targetBin, 0o775);
    const linkBin = join(brewBin, "gh");
    await symlink(targetBin, linkBin);

    const { uid, gid } = await stat(targetBin);
    const judge = (members: readonly GroupMember[]): Promise<string | null> =>
      checkBinaryPathTrust(linkBin, {
        checkAncestors: false,
        policy: {
          currentUid: uid,
          currentGid: gid + 1,
          isExclusiveUserPrivateGroup: () => false,
          lookupGroupMembers: () => ({ ok: true, groupName: "admin", members }),
        },
      });
    expect(await judge([ROOT, { name: "me", uid }])).toBeNull();
    expect(await judge([ROOT, { name: "me", uid }, { name: "other", uid: uid + 1 }])).toMatch(/admin.*other/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
