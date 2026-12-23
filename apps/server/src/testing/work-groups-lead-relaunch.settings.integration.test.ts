// 验收测试：负责人额度用完、后台换号重起以后，设置文件、角色章程、权限规则都真的投放到新负责人自己的目录，内容跟第一次起的一致。
// 真后台 + 假 herdr-core。对照物一律是同一份配置第一次起负责人时写下的文件，不写死文件名和规则内容。
// 不带设置就落到使用者的个人设置上，所以这几样投放不成时，新负责人不能起来。
// 启动命令逐项一致由旁边 launch 那份守；这里看命令指向的文件在不在、写了什么。
import { afterEach, describe, expect, it, vi } from "vitest";
import { SETTLE, runCleanups } from "./work-groups-805-test-fixture.ts";
import {
  LEAD_CHARTER, bootWithCharter, filesOf, permissionsOf, stagedPaths, startFirstLead,
  type LeadFiles, type LeadProgram, type SettingsRig,
} from "./work-groups-lead-relaunch-settings-test-fixture.ts";
import { expectRemoved, failToRelaunch, relaunchLead } from "./work-groups-lead-relaunch-test-fixture.ts";
import { runMergeCleanups } from "./work-groups-merge-1056-test-fixture.ts";

afterEach(async () => {
  await runCleanups();
  await runMergeCleanups();
});

interface Relaunched {
  readonly rig: SettingsRig;
  readonly first: LeadFiles;
  readonly next: LeadFiles;
}

/** 第一次起负责人，再让它额度用完换号重起；两次各投放了什么。 */
async function relaunched(program: LeadProgram): Promise<Relaunched> {
  const rig = await bootWithCharter(program);
  const lead = await startFirstLead(rig);
  const first = filesOf(rig, lead);
  const next = await relaunchLead(rig, lead.address);
  return { rig, first, next: filesOf(rig, next) };
}

const PROGRAMS: readonly LeadProgram[] = [
  { program: "claude_code", model: "claude-sonnet-5-5" },
  { program: "agy", model: "gemini-4-neon-high" },
];

interface StagingFailure {
  readonly what: string;
  readonly step: "write" | "after-write";
  readonly file: (first: LeadFiles) => string | undefined;
}

/** 两家程序的权限规则都写在设置文件里，所以同一个文件造两种失败：整个写不进去；写进去了，后面收紧它的命令失败。 */
const STAGING_FAILURES: readonly StagingFailure[] = [
  { what: "权限规则写不进去", step: "write", file: (first) => first.settings?.path },
  { what: "设置文件写进去了但没收拾好", step: "after-write", file: (first) => first.settings?.path },
  { what: "角色章程写不进去", step: "write", file: (first) => first.charter?.path },
];

// 标准 3：两家程序都测。
describe.each(PROGRAMS)("负责人用 $program，换号重起以后", (program) => {
  it("标准 2：权限规则真有允许和禁止的内容，第一次起时禁的一条不少", async () => {
    const { first, next } = await relaunched(program);
    const given = permissionsOf(first);
    expect([given.allow.length > 0, given.deny.length > 0], "对照物：第一次起时允许、禁止都有内容").toEqual([true, true]);
    const { allow, deny } = permissionsOf(next);
    expect(allow, "重起以后要有允许的规则").not.toEqual([]);
    expect(given.deny.filter((rule) => !deny.includes(rule)), "重起以后少了的禁止规则").toEqual([]);
  });

  it("标准 1：设置文件投放到新目录，启动命令指向它，内容跟第一次起的一致", async () => {
    const { first, next } = await relaunched(program);
    expect(first.settings?.pointedBy, "对照物：第一次起时启动命令就指着设置文件").toContain(`--settings <role-dir>/${first.settings?.path ?? ""}`);
    expect(next.settings).toEqual(first.settings);
  });

  it("标准 1：配置里的角色章程投放到新目录，启动命令指向它，内容跟第一次起的一致", async () => {
    const { first, next } = await relaunched(program);
    expect(first.charter?.content, "对照物：第一次起时就有配置里那份章程").toContain(LEAD_CHARTER);
    expect(first.charter?.pointedBy, "对照物：第一次起时启动命令就指着章程").not.toEqual([]);
    expect(next.charter).toEqual(first.charter);
  });

  it("标准 4：新旧目录不是同一个，旧目录收掉以后新负责人的设置、章程、权限规则都还在", async () => {
    const { rig, first, next } = await relaunched(program);
    expect(next.dir).not.toBe(first.dir);
    await expectRemoved(rig, first.dir, "旧负责人的投放目录");
    expect(next.contentNow(next.settings), "新负责人的设置文件（含权限规则）").toBe(first.settings?.content);
    expect(next.contentNow(next.charter), "新负责人的章程").toBe(first.charter?.content);
  });

  it.each(STAGING_FAILURES)("投放不成就不起人：$what，报重起失败，不留半截终端和目录", async ({ step, file }) => {
    const rig = await bootWithCharter(program);
    const lead = await startFirstLead(rig);
    const target = file(filesOf(rig, lead));
    if (target === undefined) throw new Error("the first lead was launched without this file");
    const [runs, paths] = [rig.h.spawn.runs.length, stagedPaths(rig)];
    const fault = rig.failStaging(target, step);
    await failToRelaunch(rig, lead.address);
    expect(fault.refused, "失败要出在投放这一步").toBeGreaterThan(0);
    expect(rig.h.spawn.runs.slice(runs).map((run) => run.params.argv), "一次都不许起新终端").toEqual([]);
    await vi.waitFor(() => { expect(stagedPaths(rig).filter((path) => !paths.includes(path)), "没投放成的目录要收干净").toEqual([]); }, SETTLE);
  });
});
